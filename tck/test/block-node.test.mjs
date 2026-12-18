// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import http2 from 'node:http2';
import {test} from 'node:test';
import {BlockNodeClient} from '../src/block-node-client.mjs';
import {Companions} from '../src/companions.mjs';
import {Contract, Failure} from '../src/contract.mjs';
import {Probe} from '../src/probe.mjs';

const sha = 'a'.repeat(40);
const version = '0.48.0-tck.38712.1';
const image = `ghcr.io/hiero-ledger/hiero-block-node-solo-dev:${version}`;
const policy = {default: null, supported: []};
const failure = (reason, pattern) => error =>
  error instanceof Failure && error.reason === reason && (!pattern || pattern.test(error.message));

function lane(overrides = {}) {
  const values = {
    '--component': 'block-node',
    '--candidate-version': version,
    '--candidate-image': image,
    '--candidate-archive': 'bn/images.tar',
    '--candidate-chart-dir': 'bn/charts',
    '--solo-version': sha,
    ...overrides,
  };
  return Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .flat();
}

// A protobuf field: a varint (number or bigint) or a length-delimited payload (Buffer).
function field(number, value) {
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([BlockNodeClient.varint((number << 3) | 2), BlockNodeClient.varint(value.length), value]);
  }
  return Buffer.concat([BlockNodeClient.varint(number << 3), BlockNodeClient.varint(value)]);
}

const candidate = {
  role: 'candidate',
  component: 'block-node',
  version,
  artifacts: {image: {reference: image, images: [image]}},
};

function blockNodePod(overrides = {}) {
  return {
    name: 'block-node-1-0',
    ready: true,
    labels: {'app.kubernetes.io/instance': 'block-node-1', 'app.kubernetes.io/name': 'block-node-server'},
    containers: [
      {name: 'init-storage-dirs', image: 'busybox:1.36.1', imagePullPolicy: 'IfNotPresent', init: true},
      {name: 'block-node-server', image, imagePullPolicy: 'Never', running: true, ready: true, imageID: 'sha256:bn'},
    ],
    ...overrides,
  };
}

test('the block-node lane takes exactly its image inputs and no override of itself', () => {
  assert.equal(Contract.inputs(lane(), policy)['candidate-image'], image);
  for (const [overrides, pattern] of [
    [{'--candidate-chart-dir': undefined}, /requires candidate-chart-dir/],
    [{'--candidate-build-path': 'cn/data'}, /does not take candidate-build-path/],
    [{'--block-node-version': '0.47.0'}, /would override the block-node candidate/],
    [{'--relay-version': '0.82.0'}, /overrides relay, which the block-node lane does not deploy/],
  ]) {
    assert.throws(() => Contract.inputs(lane(overrides), policy), failure('invalid', pattern));
  }
  assert.equal(
    Contract.inputs(lane({'--consensus-node-version': 'v0.80.0'}), policy)['consensus-node-version'],
    'v0.80.0',
  );
});

test('P3 checks every Block Node pod Solo selects and ignores the busybox init container', () => {
  assert.deepEqual(Companions.observeImages(candidate, [blockNodePod()]).containers, [
    {pod: 'block-node-1-0', container: 'block-node-server', image, imageID: 'sha256:bn'},
  ]);
  const released = 'ghcr.io/hiero-ledger/hiero-block-node-solo-dev:0.47.0';
  for (const [name, pods, pattern] of [
    [
      'a released image',
      [blockNodePod({containers: [{...blockNodePod().containers[1], image: released}]})],
      /block-node-1-0\/block-node-server ran .*0\.47\.0 instead/,
    ],
    [
      'a pull instead of the loaded archive',
      [blockNodePod({containers: [{...blockNodePod().containers[1], imagePullPolicy: 'IfNotPresent'}]})],
      /imagePullPolicy is not Never/,
    ],
    [
      'no Ready Block Node',
      [blockNodePod({ready: false})],
      /no running, Ready application container runs the block-node/,
    ],
    ['no Block Node at all', [], /no running, Ready application container runs the block-node workload/],
  ]) {
    assert.throws(() => Companions.observeImages(candidate, pods), failure('candidate', pattern), name);
  }
});

test('a block holds the run’s transaction when one payload at any depth hashes to its Mirror Node hash', () => {
  const signed = Buffer.from('signed transaction bytes of the P5 transfer');
  const hash = createHash('sha384').update(signed).digest();
  // Block { items: BlockItem { event_transaction: EventTransaction { application_transaction: <signed> } } }.
  const block = Buffer.concat([field(1, field(4, field(1, signed))), field(1, field(2, Buffer.from('header')))]);
  assert.ok(BlockNodeClient.holds(block, hash));
  assert.equal(BlockNodeClient.holds(block, createHash('sha384').update('another').digest()), false);
  // Bytes that are not a message are kept as a payload but not walked.
  assert.equal(BlockNodeClient.fields(Buffer.from([255])), undefined);
  assert.deepEqual(BlockNodeClient.fields(field(2, 300n)), [{number: 2, type: 0, value: 300n}]);
});

test('Mirror Node timestamps decide which block holds a transaction', () => {
  const block = {timestamp: {from: '1700000000.000000100', to: '1700000002.000000000'}};
  assert.equal(Probe.timestamp('1700000000.5'), 1_700_000_000_500_000_000n);
  assert.ok(Probe.blockHolds(block, '1700000001.123456789'));
  assert.ok(Probe.blockHolds(block, '1700000000.000000100'));
  assert.equal(Probe.blockHolds(block, '1700000000.000000099'), false);
  assert.equal(Probe.blockHolds(block, '1700000002.000000001'), false);
  assert.ok(Probe.blockHolds({timestamp: {from: '1700000000.0', to: null}}, '1700000009.0'));
});

test('the Block Node client reads server status and blocks over gRPC, and reports gRPC errors', async context => {
  const signed = Buffer.from('the run’s transfer');
  const block = field(1, field(4, field(1, signed)));
  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('end', () => {
      const request = Buffer.concat(chunks).subarray(5);
      const reply = message => {
        const header = Buffer.alloc(5);
        header.writeUInt32BE(message.length, 1);
        stream.respond({':status': 200, 'content-type': 'application/grpc'}, {waitForTrailers: true});
        stream.on('wantTrailers', () => stream.sendTrailers({'grpc-status': '0'}));
        stream.end(Buffer.concat([header, message]));
      };
      if (headers[':path'] === '/org.hiero.block.api.BlockNodeService/serverStatus') {
        reply(Buffer.concat([field(1, 0n), field(2, 41n)]));
      } else if (headers[':path'] === '/org.hiero.block.api.BlockAccessService/getBlock') {
        const [{value: number}] = BlockNodeClient.fields(request);
        reply(number === 41n ? Buffer.concat([field(1, 1n), field(2, block)]) : field(1, 4n));
      } else {
        stream.respond({':status': 200, 'content-type': 'application/grpc', 'grpc-status': '12'}, {endStream: true});
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => server.close());
  const {port} = server.address();
  assert.deepEqual(await BlockNodeClient.serverStatus(port), {firstAvailableBlock: 0n, lastAvailableBlock: 41n});
  const found = await BlockNodeClient.getBlock(port, 41);
  assert.equal(found.status, 1n);
  assert.ok(BlockNodeClient.holds(found.block, createHash('sha384').update(signed).digest()));
  assert.deepEqual(await BlockNodeClient.getBlock(port, 42), {status: 4n});
  await assert.rejects(BlockNodeClient.unary(port, 'unknown.Service/method', Buffer.alloc(0)), /grpc-status 12/);
});

test('the block-node lane names the candidate for the read-back through it and its own probes', () => {
  assert.deepEqual(
    ['setup', 'P5', 'P6', 'P7', 'P8'].map(probe => Probe.reason('block-node', probe)),
    ['unknown', 'unknown', 'candidate', 'candidate', 'unknown'],
  );
});
