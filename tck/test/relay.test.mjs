// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {Companions} from '../src/companions.mjs';
import {Contract, Failure} from '../src/contract.mjs';
import {Probe} from '../src/probe.mjs';
import {CHAIN_ID, RelayClient} from '../src/relay-client.mjs';

const sha = 'a'.repeat(40);
const version = '0.84.0-tck.38712.1';
const image = `ghcr.io/hiero-ledger/hiero-json-rpc-relay:${version}`;
const policy = {default: null, supported: []};
const failure = (reason, pattern) => error =>
  error instanceof Failure && error.reason === reason && (!pattern || pattern.test(error.message));

function lane(overrides = {}) {
  const values = {
    '--component': 'relay',
    '--candidate-version': version,
    '--candidate-image': image,
    '--candidate-archive': 'relay/images.tar',
    '--candidate-chart-dir': 'relay/charts',
    '--solo-version': sha,
    ...overrides,
  };
  return Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .flat();
}

const candidate = {
  role: 'candidate',
  component: 'relay',
  version,
  artifacts: {image: {reference: image, images: [image]}},
};

function relayPod(workload, overrides = {}) {
  return {
    name: `relay-1-${workload}-0`,
    ready: true,
    labels: {'app.kubernetes.io/instance': 'relay-1', 'app.kubernetes.io/name': workload},
    containers: [
      {name: workload, image, imagePullPolicy: 'Never', running: true, ready: true, imageID: `sha256:${workload}`},
    ],
    ...overrides,
  };
}

async function listen(server, context) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => server.close());
  return server.address().port;
}

// A JSON-RPC endpoint answering each method from `answers`: a value, or a function of the call count. Methods are
// looked up in Maps, so a request's method name never addresses an object property.
async function relay(context, answers) {
  const calls = new Map();
  const replies = new Map(Object.entries(answers));
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => (body += chunk));
    request.on('end', () => {
      const {id, method} = JSON.parse(body);
      calls.set(method, (calls.get(method) ?? 0) + 1);
      const reply = replies.get(method);
      const answer = typeof reply === 'function' ? reply(calls.get(method)) : reply;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({jsonrpc: '2.0', id, ...answer}));
    });
  });
  return {url: `http://127.0.0.1:${await listen(server, context)}`, calls};
}

// A minimal WebSocket server: text frames only, enough for one JSON-RPC subscription. `onMessage` gets each request
// and a `send` for replies and notifications.
async function webSocket(context, onMessage) {
  const server = createServer();
  const sockets = new Set();
  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const send = object => {
      const payload = Buffer.from(JSON.stringify(object));
      const header =
        payload.length < 126
          ? Buffer.from([129, payload.length])
          : Buffer.from([129, 126, payload.length >> 8, payload.length % 256]);
      socket.write(Buffer.concat([header, payload]));
    };
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] % 16;
        let length = buffer[1] % 128;
        let offset = 2;
        if (length === 126) {
          length = buffer.readUInt16BE(2);
          offset = 4;
        }
        if (buffer.length < offset + 4 + length) {
          return;
        }
        const mask = buffer.subarray(offset, offset + 4);
        const payload = Buffer.from(
          buffer.subarray(offset + 4, offset + 4 + length).map((byte, index) => byte ^ mask[index % 4]),
        );
        buffer = buffer.subarray(offset + 4 + length);
        if (opcode === 8) {
          socket.end();
          return;
        }
        if (opcode === 1) {
          onMessage(JSON.parse(payload.toString('utf8')), send);
        }
      }
    });
  });
  context.after(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
  });
  return `ws://127.0.0.1:${await listen(server, context)}`;
}

test('the relay lane takes exactly its image inputs and no override of itself', () => {
  assert.equal(Contract.inputs(lane(), policy)['candidate-image'], image);
  for (const [overrides, pattern] of [
    [{'--candidate-archive': undefined}, /requires candidate-archive/],
    [{'--candidate-packages': '/sdk'}, /does not take candidate-packages/],
    [{'--relay-version': '0.82.0'}, /would override the relay candidate/],
    [{'--block-node-version': '0.47.0'}, /overrides block-node, which the relay lane does not deploy/],
  ]) {
    assert.throws(() => Contract.inputs(lane(overrides), policy), failure('invalid', pattern));
  }
  assert.equal(Contract.inputs(lane({'--mirror-node-version': 'v0.167.1'}), policy)['mirror-node-version'], 'v0.167.1');
});

test('P3 requires both the HTTP relay and the WebSocket server to run the candidate', () => {
  assert.deepEqual(
    Companions.observeImages(candidate, [relayPod('relay'), relayPod('ws')]).containers.map(entry => entry.container),
    ['relay', 'ws'],
  );
  const released = 'ghcr.io/hiero-ledger/hiero-json-rpc-relay:0.82.0';
  for (const [name, pods, pattern] of [
    ['a chart without ws', [relayPod('relay')], /no running, Ready application container runs the ws workload/],
    [
      'ws left on a released image',
      [relayPod('relay'), relayPod('ws', {containers: [{...relayPod('ws').containers[0], image: released}]})],
      /relay-1-ws-0\/ws ran .*0\.82\.0 instead/,
    ],
    [
      'a relay pulled instead of loaded',
      [
        relayPod('relay', {containers: [{...relayPod('relay').containers[0], imagePullPolicy: 'Always'}]}),
        relayPod('ws'),
      ],
      /imagePullPolicy is not Never/,
    ],
  ]) {
    assert.throws(() => Companions.observeImages(candidate, pods), failure('candidate', pattern), name);
  }
});

test('JSON-RPC answers are checked, and an error or a missing result names the candidate', async context => {
  const {url, calls} = await relay(context, {
    eth_chainId: {result: CHAIN_ID},
    eth_blockNumber: count => ({result: `0x${(9 + count).toString(16)}`}),
    eth_gasPrice: {error: {code: -32_603, message: 'boom'}},
    eth_syncing: {},
  });
  assert.equal(await RelayClient.call(url, 'eth_chainId'), CHAIN_ID);
  assert.equal(
    await RelayClient.until(url, 'eth_blockNumber', [], value => BigInt(value) > 11n, 'advance past block 11'),
    '0xc',
  );
  assert.equal(calls.get('eth_blockNumber'), 3);
  await assert.rejects(
    RelayClient.call(url, 'eth_gasPrice'),
    failure('candidate', /eth_gasPrice returned error -32603: boom/),
  );
  await assert.rejects(RelayClient.call(url, 'eth_syncing'), failure('candidate', /without a result/));
  await assert.rejects(
    RelayClient.until(url, 'eth_chainId', [], () => false, 'change chain', 1500),
    failure('candidate', /did not change chain within 1500ms/),
  );
  assert.throws(() => RelayClient.quantity('12', 'eth_blockNumber'), failure('candidate', /not a quantity/));
  await assert.rejects(
    RelayClient.call('http://127.0.0.1:1', 'eth_chainId', [], 500),
    failure('candidate', /did not answer/),
  );
});

test('a receipt passes only as the successful receipt of the transaction sent', () => {
  const sent = {
    hash: '0xAB',
    from: '0x00000000000000000000000000000000000004d2',
    to: '0x0000000000000000000000000000000000000400',
  };
  const receipt = {
    status: '0x1',
    transactionHash: '0xab',
    from: sent.from.toUpperCase().replace('0X', '0x'),
    to: sent.to,
  };
  assert.ok(RelayClient.receiptMatches(receipt, sent));
  for (const change of [{status: '0x0'}, {transactionHash: '0xac'}, {to: sent.from}, {from: sent.to}]) {
    assert.equal(RelayClient.receiptMatches({...receipt, ...change}, sent), false, JSON.stringify(change));
  }
  assert.equal(RelayClient.receiptMatches(null, sent), false);
});

test('the newHeads subscription reaches the receipt’s block and unsubscribes', async context => {
  const url = await webSocket(context, (request, send) => {
    if (request.method === 'eth_subscribe') {
      assert.deepEqual(request.params, ['newHeads']);
      send({jsonrpc: '2.0', id: request.id, result: '0xsub'});
      for (const number of ['0x5', '0x9']) {
        send({jsonrpc: '2.0', method: 'eth_subscription', params: {subscription: '0xsub', result: {number}}});
      }
    } else if (request.method === 'eth_unsubscribe') {
      send({jsonrpc: '2.0', id: request.id, result: request.params[0] === '0xsub'});
    }
  });
  const subscription = await RelayClient.subscribe(url);
  try {
    assert.equal(subscription.subscription, '0xsub');
    assert.equal(await subscription.reach(7n), 9n);
    await assert.rejects(
      subscription.reach(10n, 300),
      failure('candidate', /did not reach block 10 within 300ms \(last 9\)/),
    );
    await subscription.unsubscribe();
  } finally {
    subscription.close();
  }
});

test('a refused subscription names the candidate', async context => {
  const url = await webSocket(context, (request, send) =>
    send({jsonrpc: '2.0', id: request.id, error: {code: -32_601, message: 'newHeads disabled'}}),
  );
  await assert.rejects(
    RelayClient.subscribe(url),
    failure('candidate', /eth_subscribe returned error -32601: newHeads disabled/),
  );
});

test('the relay lane names the candidate only for its own probes, and the EVM sender’s key is redacted', () => {
  assert.deepEqual(
    ['setup', 'P5', 'P6', 'P7', 'P8'].map(probe => Probe.reason('relay', probe)),
    ['unknown', 'unknown', 'unknown', 'candidate', 'unknown'],
  );
  assert.equal(
    Contract.redact(`solo ledger account create --ecdsa-private-key 0x${'ab'.repeat(32)} --set-alias`),
    'solo ledger account create --ecdsa-private-key <REDACTED_TEST_KEY> --set-alias',
  );
});

test('a forwarded port reaches a probe address only as a TCP port number', () => {
  assert.equal(Probe.localPort({relayHttpPort: 41_234}, 'relayHttpPort'), 41_234);
  assert.equal(Probe.localPort({}, 'relayHttpPort'), undefined);
  for (const value of ['41234', '41234@evil.example', 0, 65_536, 1.5, null]) {
    assert.throws(() => Probe.localPort({relayHttpPort: value}, 'relayHttpPort'), failure('kit'));
  }
});
