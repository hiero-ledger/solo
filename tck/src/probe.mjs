// SPDX-License-Identifier: Apache-2.0

import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {BlockNodeClient} from './block-node-client.mjs';
import {Contract, Failure, EXIT, EXPLORER_URL, LANES, MIRROR_URL} from './contract.mjs';
import {Processes} from './process.mjs';
import {CHAIN_ID, RelayClient} from './relay-client.mjs';

// One HBAR, the value of the relay lane's EVM transfer, in tinybars and in the Relay's 18-decimal unit.
const HBAR_TINYBARS = 100_000_000;
const HBAR_WEIBARS = 10n ** 18n;

export class Probe {
  static transactionPath(id) {
    return `/api/v1/transactions/${id.accountId}-${id.validStart.seconds}-${String(id.validStart.nanos).padStart(9, '0')}`;
  }

  // `reason` names who a read that never returns the run's data points at: the mirror read-back is the candidate's in
  // the lanes whose candidate produces it, and nobody's in particular where Mirror Node is a released companion.
  static async mirror(base, apiPath, check, timeout = 120_000, reason = 'candidate') {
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
    throw new Failure(reason, `Mirror did not confirm ${apiPath} within ${timeout}ms (${last})`);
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

  static async readbacks(base, transactions, reason = 'candidate') {
    await Promise.all([
      Probe.mirror(
        base,
        transactions.transfer.path,
        body => Probe.transferMatches(body, transactions.transfer),
        120_000,
        reason,
      ),
      Probe.mirror(
        base,
        transactions.message.path,
        body => Probe.messageMatches(body, transactions.message),
        120_000,
        reason,
      ),
    ]);
  }

  // The probes whose failure names the candidate when the error does not say, per lane (each lane spec's Attribution).
  // Mirror-node: only a failed mirror read. Relay: its own JSON-RPC probes. Block-node: the mirror read-back, which
  // can only arrive through it, and its own probes. Consensus-node: every consensus transaction, which it executes.
  // Solo: its account work. Its transactions run on Solo's pinned SDK against released components, so a failed one
  // does not say whether Solo is wrong.
  static CANDIDATE_PROBES = {
    'mirror-node': ['P6', 'P7'],
    relay: ['P7'],
    'block-node': ['P6', 'P7'],
    'consensus-node': ['P5', 'P7', 'P8'],
    solo: ['P7'],
  };

  // Who a failed probe points at when its error does not say. In the js-sdk lane the candidate is the client, so a
  // failed transaction names it, while Solo's account setup (P7) does not. Elsewhere the lane's candidate probes do.
  static reason(lane, probe) {
    if (lane === 'js-sdk') {
      return probe === 'P7' ? 'unknown' : 'candidate';
    }
    return Probe.CANDIDATE_PROBES[lane]?.includes(probe) ? 'candidate' : 'unknown';
  }

  // A local port the kit forwarded, as the run configuration records it: absent when the lane forwards none, and
  // otherwise only ever a TCP port number, so no other value from the file reaches a probe's address.
  static localPort(configuration, key) {
    const value = configuration[key];
    if (value === undefined) {
      return;
    }
    if (!Number.isInteger(value) || value < 1 || value > 65_535) {
      throw new Failure('kit', `Run configuration ${key} is not a port: ${JSON.stringify(value)}`);
    }
    return value;
  }

  // A Mirror Node timestamp, `<seconds>.<nanoseconds>`, as nanoseconds.
  static timestamp(value) {
    const [seconds, nanos = ''] = String(value).split('.');
    return BigInt(seconds) * 1_000_000_000n + BigInt(nanos.padEnd(9, '0').slice(0, 9) || '0');
  }

  static blockHolds(block, timestamp) {
    const at = Probe.timestamp(timestamp);
    return (
      block?.timestamp?.from !== undefined &&
      Probe.timestamp(block.timestamp.from) <= at &&
      (block.timestamp.to === null || block.timestamp.to === undefined || at <= Probe.timestamp(block.timestamp.to))
    );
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
  // The kit's own forward to the candidate's HTTP relay, opened for the relay lane's probe and load stages.
  const relayUrl = `http://127.0.0.1:${Probe.localPort(configuration, 'relayHttpPort')}`;
  const sdk = await import(pathToFileURL(configuration.sdkEntry).href);
  const stateFile = path.join(directory, 'account.json');
  const evidenceFile = path.join(directory, 'probe-results.json');
  const evidence = mode === 'load' ? JSON.parse(readFileSync(evidenceFile, 'utf8')) : {probes: {}};
  let account;
  let key;
  let client;
  // Keys the run generates; no error message or evidence may carry them.
  const secrets = [];
  const redact = message => Contract.redact(message, [key?.toStringDer(), ...secrets]);
  const save = () => {
    writeFileSync(`${evidenceFile}.tmp`, JSON.stringify(evidence, null, 2));
    renameSync(`${evidenceFile}.tmp`, evidenceFile);
  };
  // Account setup outside the installed-candidate lanes is timed like a probe but is not one of P1-P8.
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
        message: redact(error.message),
      });
      throw error;
    }
  };
  const lane = configuration.lane;
  // A consensus-side failure names the candidate only when the candidate is the client.
  const consensus = Probe.reason(lane, 'P5');
  // A failure of Solo's own account work names the candidate only when Solo is the candidate.
  const soloReason = lane === 'solo' ? 'candidate' : 'unknown';
  // getReceipt retries a receipt that reads UNKNOWN until consensus, about a second on a one-node network, within the
  // client's attempts. The SDK treats a 127.0.0.1 network as local and waits its 250 ms minimum backoff between
  // attempts, without growing it, so ten attempts gave a receipt 2.5 seconds and a slow contract create ran out. Sixty
  // span the 15 second request timeout, which is the bound on every request.
  const connect = () => {
    const value = sdk.Client.forNetwork({'127.0.0.1:35211': '0.0.3'})
      .setOperator(account, key)
      .setMaxAttempts(60)
      .setRequestTimeout(15_000);
    const mirrorGrpcPort = Probe.localPort(configuration, 'mirrorGrpcPort');
    if (mirrorGrpcPort) {
      value.setMirrorNetwork([`127.0.0.1:${mirrorGrpcPort}`]);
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
      throw new Failure(soloReason, 'Solo account create returned no accountId');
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
      throw new Failure(
        lane === 'solo' ? soloReason : consensus,
        'AccountInfoQuery does not contain the key Solo installed',
      );
    }
    evidence.accountId = id;
  };
  // A lane probe's named check, timed and saved as it completes so a later failure keeps the earlier evidence.
  const timed = async (checks, name, operation) => {
    const started = performance.now();
    checks[name] = {...(await operation()), milliseconds: Math.round(performance.now() - started)};
    save();
  };
  const mirrorReason = Probe.reason(lane, 'P6');
  // The mirror-node lane's own probes: each module the candidate runs answers with this run's data (lane spec P7).
  const mirrorModules = async () => {
    const checks = (evidence.mirrorModules = {});
    await timed(checks, 'grpc', async () => {
      await Probe.subscribe(sdk, client, {topicId: evidence.topicId, ...evidence.message});
      return {topicId: evidence.topicId, sequence: evidence.message.sequence};
    });
    await timed(checks, 'restJava', async () => {
      await Probe.mirror(
        MIRROR_URL,
        `/api/v1/topics/${evidence.topicId}`,
        body => Probe.topicMatches(body, evidence.topicId),
        60_000,
      );
      return {path: `/api/v1/topics/${evidence.topicId}`};
    });
    await timed(checks, 'web3', async () => {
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
    await timed(checks, 'explorer', async () => {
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
  // The relay lane's own probes: the candidate answers JSON-RPC with this run's data (relay lane spec P7).
  const relayProbes = async () => {
    const checks = (evidence.relay = {});
    await timed(checks, 'chain', async () => {
      const chainId = await RelayClient.call(relayUrl, 'eth_chainId');
      if (chainId !== CHAIN_ID) {
        throw new Failure('candidate', `Relay eth_chainId returned ${JSON.stringify(chainId)}, not ${CHAIN_ID}`);
      }
      return {chainId};
    });
    await timed(checks, 'blocks', async () => {
      const first = RelayClient.quantity(await RelayClient.call(relayUrl, 'eth_blockNumber'), 'eth_blockNumber');
      // An idle network closes no record file, so no block follows; a transfer every few seconds makes them. A record
      // file closes only when a transaction lands in a later period, so one transfer alone may not be enough.
      const end = Date.now() + 60_000;
      let transfers = 0;
      let last = first;
      while (Date.now() < end) {
        await transfer(1);
        transfers++;
        await delay(2500);
        last = RelayClient.quantity(await RelayClient.call(relayUrl, 'eth_blockNumber'), 'eth_blockNumber');
        if (last > first) {
          return {first: first.toString(), later: last.toString(), transfers};
        }
      }
      throw new Failure(
        'candidate',
        `Relay eth_blockNumber stayed at ${last} for 60000ms while ${transfers} transfers reached consensus`,
      );
    });
    // The probe SDK depends on ethers, so the signer is the one Solo's own installation ships.
    const {Wallet, Transaction} = createRequire(configuration.sdkEntry)('ethers');
    const wallet = Wallet.createRandom();
    secrets.push(wallet.privateKey.slice(2), wallet.privateKey);
    await timed(checks, 'sender', async () => {
      let output;
      try {
        output = await Processes.command(
          configuration.soloBinary,
          [
            'ledger',
            'account',
            'create',
            '--deployment',
            'solo-tck',
            '--ecdsa-private-key',
            wallet.privateKey.slice(2),
            '--set-alias',
            '--hbar-amount',
            '100',
          ],
          {env: process.env, timeout: 60_000, secret: true, group: false},
        );
      } catch (error) {
        // Creating the sender is Solo's account work, attributed as the account setup is.
        throw new Failure('unknown', `Solo could not create the EVM sender: ${error.message}`, {cause: error});
      }
      const id = /"accountId"\s*:\s*"(\d+\.\d+\.\d+)"/.exec(output)?.[1];
      if (!id) {
        throw new Failure('unknown', 'Solo account create for the EVM sender returned no accountId');
      }
      return {accountId: id, address: wallet.address};
    });
    const subscription = await RelayClient.subscribe(
      `ws://127.0.0.1:${Probe.localPort(configuration, 'relayWebSocketPort')}`,
    );
    try {
      checks.subscription = {id: subscription.subscription};
      let sent;
      let receipt;
      await timed(checks, 'transfer', async () => {
        const to = `0x${account.toEvmAddress()}`;
        const nonce = RelayClient.quantity(
          await RelayClient.call(relayUrl, 'eth_getTransactionCount', [wallet.address, 'latest']),
          'eth_getTransactionCount',
        );
        const gasPrice = RelayClient.quantity(await RelayClient.call(relayUrl, 'eth_gasPrice'), 'eth_gasPrice');
        const raw = await wallet.signTransaction({
          type: 2,
          chainId: BigInt(CHAIN_ID),
          nonce: Number(nonce),
          to,
          value: HBAR_WEIBARS,
          gasLimit: 100_000n,
          maxFeePerGas: gasPrice,
          maxPriorityFeePerGas: gasPrice,
        });
        sent = {hash: Transaction.from(raw).hash, from: wallet.address, to};
        const hash = await RelayClient.call(relayUrl, 'eth_sendRawTransaction', [raw]);
        if (typeof hash !== 'string' || hash.toLowerCase() !== sent.hash.toLowerCase()) {
          throw new Failure('candidate', `Relay eth_sendRawTransaction returned ${hash}, not ${sent.hash}`);
        }
        receipt = await RelayClient.until(
          relayUrl,
          'eth_getTransactionReceipt',
          [sent.hash],
          value => value !== null,
          `return a receipt for ${sent.hash}`,
        );
        if (!RelayClient.receiptMatches(receipt, sent)) {
          throw new Failure(
            'candidate',
            `Relay receipt for ${sent.hash} is not a successful receipt of the transfer sent: ` +
              JSON.stringify({
                status: receipt.status,
                transactionHash: receipt.transactionHash,
                from: receipt.from,
                to: receipt.to,
              }),
          );
        }
        evidence.relayBlock = BigInt(receipt.blockNumber).toString();
        return {...sent, blockNumber: evidence.relayBlock, status: receipt.status};
      });
      await timed(checks, 'mirror', async () => {
        const apiPath = `/api/v1/contracts/results/${sent.hash}`;
        try {
          await Probe.mirror(
            MIRROR_URL,
            apiPath,
            body => body.result === 'SUCCESS' && Number(body.amount) === HBAR_TINYBARS,
          );
        } catch (error) {
          // The Relay already reported the transfer successful; a missing mirror record names nobody in particular.
          throw new Failure('unknown', error.message, {cause: error});
        }
        return {path: apiPath};
      });
      await timed(checks, 'heads', async () => {
        const head = await subscription.reach(BigInt(evidence.relayBlock));
        await subscription.unsubscribe();
        return {head: head.toString(), notifications: subscription.heads.length};
      });
    } finally {
      subscription.close();
    }
  };
  // The block-node lane's own probes: blocks advance through the candidate, which serves the block holding the run's
  // transfer. The Block Node serves a block only after it has verified it (block-node lane spec P7).
  const blockNodeProbes = async () => {
    const checks = (evidence.blockNode = {});
    const port = Probe.localPort(configuration, 'blockNodePort');
    const call = async operation => {
      try {
        return await operation();
      } catch (error) {
        throw new Failure('candidate', `Block Node ${error.message}`, {cause: error});
      }
    };
    await timed(checks, 'advance', async () => {
      const first = await call(() => BlockNodeClient.serverStatus(port));
      const end = Date.now() + 60_000;
      while (Date.now() < end) {
        await delay(1000);
        const later = await call(() => BlockNodeClient.serverStatus(port));
        if (later.lastAvailableBlock > first.lastAvailableBlock) {
          return {first: first.lastAvailableBlock.toString(), later: later.lastAvailableBlock.toString()};
        }
      }
      throw new Failure(
        'candidate',
        `Block Node lastAvailableBlock stayed at ${first.lastAvailableBlock} for 60000ms; no new block was verified`,
      );
    });
    await timed(checks, 'block', async () => {
      let transaction;
      let block;
      try {
        await Probe.mirror(
          MIRROR_URL,
          evidence.transfer.path,
          body => (transaction = body.transactions?.find(item => item.result === 'SUCCESS')) !== undefined,
          30_000,
        );
        // Which block a timestamp filter matches depends on the field it filters; keep whichever holds the transfer.
        for (const query of ['lte:%s&order=desc', 'gte:%s&order=asc']) {
          const apiPath = `/api/v1/blocks?timestamp=${query.replace('%s', transaction.consensus_timestamp)}&limit=1`;
          await Probe.mirror(
            MIRROR_URL,
            apiPath,
            body => {
              block = body.blocks?.find(item => Probe.blockHolds(item, transaction.consensus_timestamp));
              return Array.isArray(body.blocks);
            },
            30_000,
          );
          if (block) {
            break;
          }
        }
      } catch (error) {
        // Mirror REST already returned this transfer (P6); a failed block lookup is Mirror Node's, not the candidate's.
        throw new Failure('unknown', `Mirror block lookup for the P5 transfer failed: ${error.message}`, {
          cause: error,
        });
      }
      if (!block) {
        throw new Failure('unknown', `Mirror REST has no block holding ${transaction.consensus_timestamp}`);
      }
      const end = Date.now() + 60_000;
      let answer;
      while (Date.now() < end) {
        answer = await call(() => BlockNodeClient.getBlock(port, block.number));
        if (answer.block) {
          break;
        }
        await delay(1000);
      }
      if (!answer.block) {
        throw new Failure(
          'candidate',
          `Block Node getBlock ${block.number} returned status ${answer.status}, not the block, for 60000ms`,
        );
      }
      if (!BlockNodeClient.holds(answer.block, Buffer.from(transaction.transaction_hash, 'base64'))) {
        throw new Failure(
          'candidate',
          `Block ${block.number} from the Block Node does not hold the P5 transfer ${evidence.transfer.path}`,
        );
      }
      return {block: block.number, transfer: evidence.transfer.path, bytes: answer.block.length};
    });
  };
  // The consensus-node lane's own probes: the candidate reports its version and executes a contract (consensus-node
  // lane spec P7). Both are answered by the candidate alone.
  const consensusNodeProbes = async () => {
    const checks = (evidence.consensusNode = {});
    await timed(checks, 'version', async () => {
      let info;
      try {
        info = await new sdk.NetworkVersionInfoQuery().execute(client);
      } catch (error) {
        throw new Failure('candidate', `NetworkVersionInfoQuery failed: ${error.message}`, {cause: error});
      }
      const {major, minor, patch} = info.servicesVersion;
      const reported = `${major}.${minor}.${patch}`;
      const expected = configuration.candidateVersion.split(/[-+]/, 1)[0];
      if (reported !== expected) {
        throw new Failure(
          'candidate',
          `NetworkVersionInfoQuery reports services ${reported}, not the candidate's ${expected}`,
        );
      }
      return {services: reported};
    });
    await timed(checks, 'evm', async () => {
      const created = await receipt(
        await new sdk.ContractCreateTransaction()
          .setBytecode(Buffer.from(Probe.CONTRACT_INIT_CODE, 'hex'))
          .setGas(200_000)
          .execute(client),
      );
      let result;
      try {
        result = await new sdk.ContractCallQuery().setContractId(created.contractId).setGas(30_000).execute(client);
      } catch (error) {
        throw new Failure('candidate', `ContractCallQuery failed: ${error.message}`, {cause: error});
      }
      const returned = `0x${Buffer.from(result.bytes).toString('hex')}`;
      if (returned !== Probe.CONTRACT_RESULT) {
        throw new Failure('candidate', `ContractCallQuery returned ${returned}, not ${Probe.CONTRACT_RESULT}`);
      }
      return {contractId: created.contractId.toString(), result: returned};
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
      // With an installed candidate Solo's account work is the lane probe; elsewhere it only prepares the signer.
      await (LANES[lane].installed ? probe('P7', setup) : probe('setup', setup));
      await probe('P5', async () => {
        evidence.transfer = await transfer(100_000_000);
        const topic = await receipt(await new sdk.TopicCreateTransaction().execute(client));
        if (!topic.topicId) {
          throw new Failure(consensus, 'Topic creation returned no topic ID');
        }
        evidence.topicId = topic.topicId.toString();
        evidence.message = await message(evidence.topicId, `solo-tck ${configuration.candidateSha} ${Date.now()}`);
      });
      await probe('P6', () => Probe.readbacks(MIRROR_URL, evidence, mirrorReason));
      const lanes = {
        'mirror-node': mirrorModules,
        relay: relayProbes,
        'block-node': blockNodeProbes,
        'consensus-node': consensusNodeProbes,
      };
      if (lanes[lane]) {
        await probe('P7', lanes[lane]);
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
        await Probe.readbacks(MIRROR_URL, {transfer: load.lastTransfer, message: load.lastMessage}, mirrorReason);
        if (lane === 'relay') {
          // The Relay still serves after the load, and its chain has not gone backwards from the P7 transfer.
          const head = RelayClient.quantity(await RelayClient.call(relayUrl, 'eth_blockNumber'), 'eth_blockNumber');
          if (head < BigInt(evidence.relayBlock)) {
            throw new Failure('candidate', `Relay eth_blockNumber ${head} is behind the P7 transfer's block`);
          }
          load.relayBlock = head.toString();
        }
        load.elapsedMilliseconds = Math.round(performance.now() - started);
      });
    } else {
      throw new Failure('kit', `Unknown probe worker mode ${mode}`);
    }
  } catch (error) {
    evidence.reason = error.reason || Probe.reason(configuration.lane, evidence.currentProbe);
    evidence.error = redact(error.message);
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
