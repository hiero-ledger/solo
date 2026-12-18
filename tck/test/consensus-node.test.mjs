// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {CONSENSUS_NODE_CONTAINER, Companions} from '../src/companions.mjs';
import {Contract, Failure} from '../src/contract.mjs';
import {PodState} from '../src/pods.mjs';
import {Probe} from '../src/probe.mjs';

const sha = 'a'.repeat(40);
const version = '0.80.0-tck.38712.1';
const policy = {default: null, supported: []};
const failure = (reason, pattern) => error =>
  error instanceof Failure && error.reason === reason && (!pattern || pattern.test(error.message));

function lane(overrides = {}) {
  const values = {
    '--component': 'consensus-node',
    '--candidate-version': version,
    '--candidate-build-path': 'cn/data',
    '--solo-version': sha,
    ...overrides,
  };
  return Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .flat();
}

// A consensus node build's `data` folder: the jars Solo copies into every node pod.
function build(context, {library = true} = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'solo-tck-cn-'));
  context.after(() => rmSync(directory, {recursive: true, force: true}));
  for (const folder of library ? ['apps', 'lib'] : ['apps']) {
    mkdirSync(path.join(directory, 'data', folder), {recursive: true});
    writeFileSync(path.join(directory, 'data', folder, `${folder}.jar`), `${folder} ${version}`);
  }
  return path.join(directory, 'data');
}

test('the consensus-node lane takes exactly its build path and version, and no override of itself', () => {
  const options = Contract.inputs(lane(), policy);
  assert.equal(options.component, 'consensus-node');
  assert.equal(options['candidate-build-path'], 'cn/data');
  for (const [overrides, pattern] of [
    [{'--candidate-build-path': undefined}, /requires candidate-build-path/],
    [{'--candidate-image': 'registry.example/cn:1.0.0'}, /does not take candidate-image/],
    [{'--consensus-node-version': 'v0.80.0'}, /would override the consensus-node candidate/],
    [{'--block-node-version': '0.47.0'}, /overrides block-node, which the consensus-node lane does not deploy/],
    [{'--relay-version': '0.82.0'}, /overrides relay, which the consensus-node lane does not deploy/],
  ]) {
    assert.throws(() => Contract.inputs(lane(overrides), policy), failure('invalid', pattern));
  }
  assert.equal(Contract.inputs(lane({'--mirror-node-version': 'v0.167.1'}), policy)['mirror-node-version'], 'v0.167.1');
  assert.throws(
    () =>
      Contract.inputs(['--component', 'js-sdk', '--candidate-packages', '/sdk', '--candidate-build-path', 'x'], policy),
    failure('invalid', /does not take candidate-build-path/),
  );
});

test('the candidate build is hashed and wired into Falcon as the consensus node', async context => {
  const data = build(context);
  const candidate = await Companions.candidate(
    'consensus-node',
    Contract.inputs(lane({'--candidate-build-path': data}), policy),
  );
  assert.equal(candidate.role, 'candidate');
  assert.deepEqual(Object.keys(candidate.artifacts.buildPath.jars).toSorted(), ['apps/apps.jar', 'lib/lib.jar']);
  const falcon = Companions.falcon([candidate]);
  assert.equal(falcon.values, `setup:\n  --local-build-path: ${JSON.stringify(data)}\n`);
  assert.deepEqual(falcon.flags, ['--consensus-node-version', `v${version}`]);
});

test('a candidate build with no lib jars is rejected as the candidate inputs, before any cluster exists', async context => {
  const data = build(context, {library: false});
  await assert.rejects(
    Companions.candidate('consensus-node', Contract.inputs(lane({'--candidate-build-path': data}), policy)),
    failure('invalid', /^Invalid candidate inputs: candidate\.buildPath .* has no lib\/\*\.jar$/),
  );
});

test('a node pod whose jars differ from the build names the candidate, and a companion build names Solo', () => {
  const expected = {'apps/apps.jar': 'a'.repeat(64)};
  const observed = {'apps/apps.jar': 'b'.repeat(64)};
  assert.throws(
    () => Companions.compareJars(expected, observed, 'network-node1-0', 'candidate'),
    failure('candidate', /consensus-node candidate was not observed running: network-node1-0 jars differ/),
  );
  assert.throws(() => Companions.compareJars(expected, observed, 'network-node1-0'), failure('solo'));
});

test('a crash of the node container names the candidate; one of any other container does not', () => {
  const pod = (labels, container) => ({
    metadata: {name: 'network-node1-0', uid: 'u', labels},
    spec: {containers: [{name: container, image: 'ghcr.io/hashgraph/solo-containers/ubi8-init-java21:0.43.0'}]},
    status: {
      containerStatuses: [
        {name: container, restartCount: 3, ready: false, state: {waiting: {reason: 'CrashLoopBackOff'}}},
      ],
    },
  });
  const crash = (labels, container) => () =>
    new PodState([], [CONSENSUS_NODE_CONTAINER]).observe(pod(labels, container));
  assert.throws(crash({'solo.hedera.com/type': 'network-node'}, 'root-container'), failure('candidate', /Crash loop/));
  assert.throws(crash({'solo.hedera.com/type': 'network-node'}, 'record-stream-uploader'), failure('unknown'));
  assert.throws(crash({'solo.hedera.com/type': 'haproxy'}, 'root-container'), failure('unknown'));
});

test('the consensus-node lane names the candidate for its transactions and its own probes, not for mirror reads', () => {
  assert.deepEqual(
    ['setup', 'P5', 'P6', 'P7', 'P8'].map(probe => Probe.reason('consensus-node', probe)),
    ['unknown', 'candidate', 'unknown', 'candidate', 'candidate'],
  );
});
