// SPDX-License-Identifier: Apache-2.0

import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {Contract, Failure, EXIT, EXPLORER_URL, MIRROR_URL} from './contract.mjs';
import {Processes} from './process.mjs';

export class Probe {
  static transactionPath(id) {
    return `/api/v1/transactions/${id.accountId}-${id.validStart.seconds}-${String(id.validStart.nanos).padStart(9, '0')}`;
  }

  static async mirror(base, apiPath, check, timeout = 120_000) {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      try {
        const response = await fetch(`${base}${apiPath}`, {
          signal: AbortSignal.timeout(Math.min(5000, Math.max(1, end - Date.now()))),
        });
        last = `HTTP ${response.status}`;
        if (response.ok && check(await response.json())) {
          return;
        }
      } catch (error) {
        last = error.message; /* Retry delayed mirror ingestion until the fixed deadline. */
      }
      await delay(Math.min(1000, Math.max(0, end - Date.now())));
    }
    throw new Failure('candidate', `Mirror did not confirm ${apiPath} within ${timeout}ms (${last})`);
  }

  static transferMatches(body, transfer) {
    return body.transactions?.some(
      transaction =>
        transaction.result === 'SUCCESS' &&
        transaction.transfers?.some(item => item.account === '0.0.2' && item.amount === transfer.amount) &&
        transaction.transfers?.some(item => item.account === transfer.account && item.amount <= -transfer.amount),
    );
  }

  static messageMatches(body, expected) {
    return (
      body.sequence_number?.toString() === expected.sequence &&
      Buffer.from(body.message || '', 'base64').toString('utf8') === expected.message
    );
  }

  static recordLoadReceipt(load, index, value) {
    load.successful++;
    const name = index % 2 ? 'lastMessage' : 'lastTransfer';
    if (index > (load[`${name}Index`] ?? -1)) {
      load[name] = value;
      load[`${name}Index`] = index;
    }
  }

  static async readbacks(base, transactions) {
    await Promise.all([
      Probe.mirror(base, transactions.transfer.path, body => Probe.transferMatches(body, transactions.transfer)),
      Probe.mirror(base, transactions.message.path, body => Probe.messageMatches(body, transactions.message)),
    ]);
  }

  // Who a failed probe points at when its error does not say. In the js-sdk lane the candidate is the client, so a
  // failed transaction names it, while Solo's account setup (P7) does not. In the mirror-node lane the consensus side
  // and Solo are released, so only a failed mirror read names the candidate. In the solo lane Solo's account work (P7)
  // is the candidate's; a failed transaction or read does not say whether Solo or the network it deployed is wrong.
  static reason(lane, probe) {
    if (lane === 'js-sdk') {
      return probe === 'P7' ? 'unknown' : 'candidate';
    }
    if (lane === 'solo') {
      return probe === 'P7' ? 'candidate' : 'unknown';
    }
    return ['P6', 'P7'].includes(probe) ? 'candidate' : 'unknown';
  }

  // A contract whose runtime code returns the 32-byte word 42, so a web3 call can only answer from this run's state.
  // Init code copies the 10-byte runtime (PUSH1 0x2a, PUSH1 0, MSTORE, PUSH1 0x20, PUSH1 0, RETURN) and returns it.
  static CONTRACT_INIT_CODE = '600a600c600039600a6000f3602a60005260206000f3';
  static CONTRACT_RESULT = `0x${'2a'.padStart(64, '0')}`;

  static topicMatches(body, topicId) {
    return body.topic_id === topicId;
  }

  static callMatches(body) {
    return body.result?.toLowerCase() === Probe.CONTRACT_RESULT;
  }

  // POSTs a web3 contract call until it returns the expected result or the deadline passes.
  static async call(base, request, timeout = 60_000) {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      try {
        const response = await fetch(`${base}/api/v1/contracts/call`, {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(Math.min(5000, Math.max(1, end - Date.now()))),
        });
        const body = await response.json().catch(() => ({}));
        last = `HTTP ${response.status} ${JSON.stringify(body).slice(0, 200)}`;
        if (response.ok && Probe.callMatches(body)) {
          return body;
        }
      } catch (error) {
        last = error.message; /* Retry until the importer has ingested the contract or the deadline passes. */
      }
      await delay(Math.min(1000, Math.max(0, end - Date.now())));
    }
    throw new Failure(
      'candidate',
      `web3 contracts/call did not return ${Probe.CONTRACT_RESULT} within ${timeout}ms (${last})`,
    );
  }

  // Subscribes through the mirror gRPC module and resolves once it streams the expected topic message.
  static subscribe(sdk, client, expected, timeout = 60_000) {
    return new Promise((resolve, reject) => {
      // The handle exists only after subscribe() returns; an error reported during the call has nothing to close.
      const subscription = {};
      const finish = error => {
        clearTimeout(timer);
        subscription.handle?.unsubscribe();
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(
        () =>
          finish(
            new Failure(
              'candidate',
              `Mirror gRPC did not stream topic message ${expected.sequence} within ${timeout}ms`,
            ),
          ),
        timeout,
      );
      subscription.handle = new sdk.TopicMessageQuery()
        .setTopicId(expected.topicId)
        .setStartTime(0)
        .setMaxAttempts(5)
        .subscribe(
          client,
          (_message, error) => finish(new Failure('candidate', `Mirror gRPC subscription failed: ${error.message}`)),
          message => {
            if (
              message.sequenceNumber.toString() === expected.sequence &&
              Buffer.from(message.contents).toString('utf8') === expected.message
            ) {
              finish();
            }
          },
        );
    });
  }
}

async function worker(mode, directory) {
  const configuration = JSON.parse(readFileSync(path.join(directory, 'configuration.json'), 'utf8'));
  const sdk = await import(pathToFileURL(configuration.sdkEntry).href);
  const stateFile = path.join(directory, 'account.json');
  const evidenceFile = path.join(directory, 'probe-results.json');
  const evidence = mode === 'load' ? JSON.parse(readFileSync(evidenceFile, 'utf8')) : {probes: {}};
  let account;
  let key;
  let client;
  const save = () => {
    writeFileSync(`${evidenceFile}.tmp`, JSON.stringify(evidence, null, 2));
    renameSync(`${evidenceFile}.tmp`, evidenceFile);
  };
  // Account setup outside the js-sdk lane is timed like a probe but is not one of P1-P8.
  const record = (id, value) => {
    if (id === 'setup') {
      evidence.setup = value;
    } else {
      evidence.probes[id] = value;
    }
  };
  const probe = async (id, operation) => {
    evidence.currentProbe = id;
    save();
    const started = performance.now();
    try {
      const value = await operation();
      record(id, {status: 'pass', milliseconds: Math.round(performance.now() - started)});
      save();
      return value;
    } catch (error) {
      record(id, {
        status: 'fail',
        milliseconds: Math.round(performance.now() - started),
        message: Contract.redact(error.message, [key?.toStringDer()]),
      });
      throw error;
    }
  };
  const lane = configuration.lane;
  // A consensus-side failure names the candidate only when the candidate is the client.
  const consensus = Probe.reason(lane, 'P5');
  // getReceipt retries a receipt that reads UNKNOWN until consensus, about a second on a one-node network, within the
  // client's attempts. Three attempts back off for under a second, so a contract create often ran out. Ten, the SDK
  // default, back off for about 40 seconds.
  const connect = () => {
    const value = sdk.Client.forNetwork({'127.0.0.1:35211': '0.0.3'})
      .setOperator(account, key)
      .setMaxAttempts(10)
      .setRequestTimeout(15_000);
    if (configuration.mirrorGrpcPort) {
      value.setMirrorNetwork([`127.0.0.1:${configuration.mirrorGrpcPort}`]);
    }
    return value;
  };
  const receipt = async response => {
    const value = await response.getReceipt(client);
    if (value.status.toString() !== 'SUCCESS') {
      throw new Failure(consensus, `Receipt ${response.transactionId}: ${value.status}`);
    }
    return value;
  };
  // Solo creates a funded account and installs a new ED25519 key, which then signs every probe transaction.
  const setup = async () => {
    const output = await Processes.command(
      configuration.soloBinary,
      ['ledger', 'account', 'create', '--deployment', 'solo-tck', '--hbar-amount', '100'],
      {
        env: process.env,
        timeout: 60_000,
        secret: true,
        group: false,
      },
    );
    const id = /"accountId"\s*:\s*"(\d+\.\d+\.\d+)"/.exec(output)?.[1];
    if (!id) {
      throw new Failure(Probe.reason(lane, evidence.currentProbe), 'Solo account create returned no accountId');
    }
    account = sdk.AccountId.fromString(id);
    key = sdk.PrivateKey.generateED25519();
    await Processes.command(
      configuration.soloBinary,
      [
        'ledger',
        'account',
        'update',
        '--deployment',
        'solo-tck',
        '--account-id',
        id,
        '--ed25519-private-key',
        key.toStringDer(),
      ],
      {env: process.env, timeout: 60_000, secret: true, group: false},
    );
    writeFileSync(stateFile, JSON.stringify({accountId: id, key: key.toStringDer()}), {mode: 0o600});
    client = connect();
    const info = await new sdk.AccountInfoQuery().setAccountId(account).execute(client);
    if (info.key.toString() !== key.publicKey.toString()) {
      // In the solo lane Solo installed the key and ships the SDK that reads it back: both sides are the candidate.
      throw new Failure(
        lane === 'solo' ? 'candidate' : consensus,
        'AccountInfoQuery does not contain the key Solo installed',
      );
    }
    evidence.accountId = id;
  };
  // The mirror-node lane's own probes: each module the candidate runs answers with this run's data (lane spec P7).
  const mirrorModules = async () => {
    const checks = (evidence.mirrorModules = {});
    const timed = async (name, operation) => {
      const started = performance.now();
      checks[name] = {...(await operation()), milliseconds: Math.round(performance.now() - started)};
      save();
    };
    await timed('grpc', async () => {
      await Probe.subscribe(sdk, client, {topicId: evidence.topicId, ...evidence.message});
      return {topicId: evidence.topicId, sequence: evidence.message.sequence};
    });
    await timed('restJava', async () => {
      await Probe.mirror(
        MIRROR_URL,
        `/api/v1/topics/${evidence.topicId}`,
        body => Probe.topicMatches(body, evidence.topicId),
        60_000,
      );
      return {path: `/api/v1/topics/${evidence.topicId}`};
    });
    await timed('web3', async () => {
      let contractId;
      try {
        const response = await new sdk.ContractCreateTransaction()
          .setBytecode(Buffer.from(Probe.CONTRACT_INIT_CODE, 'hex'))
          .setGas(200_000)
          .execute(client);
        const created = await receipt(response);
        contractId = created.contractId;
      } catch (error) {
        // Creating the contract is consensus work, so its failure says nothing about the mirror node.
        throw new Failure('unknown', `Contract create for the web3 probe failed: ${error.message}`, {cause: error});
      }
      const to = `0x${contractId.toEvmAddress()}`;
      await Probe.call(MIRROR_URL, {to, data: '0x', estimate: false, block: 'latest'});
      return {contractId: contractId.toString(), to, result: Probe.CONTRACT_RESULT};
    });
    await timed('explorer', async () => {
      try {
        await Probe.mirror(
          EXPLORER_URL,
          evidence.transfer.path,
          body => Probe.transferMatches(body, evidence.transfer),
          60_000,
        );
      } catch (error) {
        // Mirror REST already returned this transfer (P6), so a failed proxied read points at Explorer, not the candidate.
        throw new Failure('unknown', `Explorer ${error.message}`, {cause: error});
      }
      return {path: evidence.transfer.path};
    });
  };
  const transfer = async amount => {
    const response = await new sdk.TransferTransaction()
      .addHbarTransfer(account, sdk.Hbar.fromTinybars(-amount))
      .addHbarTransfer('0.0.2', sdk.Hbar.fromTinybars(amount))
      .execute(client);
    await receipt(response);
    return {path: Probe.transactionPath(response.transactionId), amount, account: account.toString()};
  };
  const message = async (topic, content) => {
    const response = await new sdk.TopicMessageSubmitTransaction()
      .setTopicId(topic)
      .setMessage(content)
      .execute(client);
    const received = await receipt(response);
    const sequence = received.topicSequenceNumber.toString();
    return {path: `/api/v1/topics/${topic}/messages/${sequence}`, sequence, message: content};
  };
  try {
    if (mode === 'probes') {
      // In the js-sdk and solo lanes Solo's account work is the lane probe; elsewhere it only prepares the signer.
      await (['js-sdk', 'solo'].includes(lane) ? probe('P7', setup) : probe('setup', setup));
      await probe('P5', async () => {
        evidence.transfer = await transfer(100_000_000);
        const topic = await receipt(await new sdk.TopicCreateTransaction().execute(client));
        if (!topic.topicId) {
          throw new Failure(consensus, 'Topic creation returned no topic ID');
        }
        evidence.topicId = topic.topicId.toString();
        evidence.message = await message(evidence.topicId, `solo-tck ${configuration.candidateSha} ${Date.now()}`);
      });
      await probe('P6', () => Probe.readbacks(MIRROR_URL, evidence));
      if (lane === 'mirror-node') {
        await probe('P7', mirrorModules);
      }
    } else if (mode === 'load') {
      const stored = JSON.parse(readFileSync(stateFile, 'utf8'));
      account = sdk.AccountId.fromString(stored.accountId);
      key = sdk.PrivateKey.fromStringDer(stored.key);
      client = connect();
      await probe('P8', async () => {
        const started = performance.now();
        const active = new Set();
        let failure;
        const load = (evidence.load = {
          durationMilliseconds: 120_000,
          transactionsPerSecond: 20,
          submitted: 0,
          successful: 0,
          maxScheduleLagMilliseconds: 0,
        });
        for (let index = 0; index < 2400 && !failure; index++) {
          const target = started + index * 50;
          await delay(Math.max(0, target - performance.now()));
          const lag = performance.now() - target;
          load.maxScheduleLagMilliseconds = Math.max(load.maxScheduleLagMilliseconds, Math.round(lag));
          if (lag > 1000 || active.size >= 200) {
            throw new Failure('unknown', 'The load generator could not sustain 20 transactions per second');
          }
          load.submitted++;
          const operation = (index % 2 ? message(evidence.topicId, `solo-tck load ${index}`) : transfer(1000))
            .then(value => Probe.recordLoadReceipt(load, index, value))
            .catch(error => {
              failure ||= error;
            })
            .finally(() => active.delete(operation));
          active.add(operation);
          if (index % 20 === 0) {
            save();
          }
        }
        await Promise.all(active);
        if (failure) {
          throw failure;
        }
        await delay(Math.max(0, started + 120_000 - performance.now()));
        if (load.submitted !== 2400 || load.successful !== 2400) {
          throw new Failure(consensus, 'Not all 2400 load transactions received SUCCESS');
        }
        await Probe.readbacks(MIRROR_URL, {transfer: load.lastTransfer, message: load.lastMessage});
        load.elapsedMilliseconds = Math.round(performance.now() - started);
      });
    } else {
      throw new Failure('kit', `Unknown probe worker mode ${mode}`);
    }
  } catch (error) {
    evidence.reason = error.reason || Probe.reason(configuration.lane, evidence.currentProbe);
    evidence.error = Contract.redact(error.message, [key?.toStringDer()]);
    process.exitCode = EXIT[evidence.reason];
  } finally {
    client?.close();
    delete evidence.currentProbe;
    save();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await worker(...process.argv.slice(2));
}
