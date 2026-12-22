// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Companions, MIRROR_NODE_MODULES, MIRROR_NODE_RUNNING_MODULES} from '../src/companions.mjs';
import {Contract, Failure} from '../src/contract.mjs';
import {PodState} from '../src/pods.mjs';
import {Probe} from '../src/probe.mjs';
import {Processes} from '../src/process.mjs';

const sha = 'a'.repeat(40);
const version = '0.168.0-tck.38712.1';
const image = `gcr.io/mirrornode/hedera-mirror:${version}`;
const modules = MIRROR_NODE_MODULES.map(module => `gcr.io/mirrornode/hedera-mirror-${module}:${version}`);
const policy = {default: null, supported: []};
const failure = (reason, pattern) => error =>
  error instanceof Failure && error.reason === reason && (!pattern || pattern.test(error.message));

function lane(overrides = {}) {
  const values = {
    '--component': 'mirror-node',
    '--candidate-version': version,
    '--candidate-image': image,
    '--candidate-archive': 'mn/images.tar',
    '--candidate-chart-dir': 'mn/charts',
    '--solo-version': sha,
    ...overrides,
  };
  return Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .flat();
}

// A Mirror Node checkout's build output: the six-image archive and the chart folder Solo installs from.
async function workspace(context, {tags = modules, chart = true} = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'solo-tck-mirror-'));
  context.after(() => rmSync(directory, {recursive: true, force: true}));
  const charts = path.join(directory, 'mn/charts');
  mkdirSync(path.join(charts, 'hedera-mirror'), {recursive: true});
  if (chart) {
    writeFileSync(path.join(charts, 'hedera-mirror/Chart.yaml'), 'name: hedera-mirror\nversion: 0.168.0\n');
  }
  const source = path.join(directory, 'archive');
  mkdirSync(source);
  writeFileSync(path.join(source, 'manifest.json'), JSON.stringify([{RepoTags: tags, Layers: []}]));
  await Processes.command('tar', ['-cf', path.join(directory, 'mn/images.tar'), '-C', source, 'manifest.json']);
  return directory;
}

async function candidate(directory, overrides = {}) {
  const options = Contract.inputs(
    lane({
      '--candidate-archive': path.join(directory, 'mn/images.tar'),
      '--candidate-chart-dir': path.join(directory, 'mn/charts'),
      ...overrides,
    }),
    policy,
  );
  return Companions.candidate('mirror-node', options);
}

test('the mirror-node lane takes exactly its image, archive, chart and version inputs', () => {
  const options = Contract.inputs(lane(), policy);
  assert.equal(options.component, 'mirror-node');
  assert.equal(options['candidate-image'], image);
  for (const [overrides, pattern] of [
    [{'--candidate-chart-dir': undefined}, /requires candidate-chart-dir/],
    [{'--candidate-version': undefined, '--candidate-image': undefined}, /requires candidate-version, candidate-image/],
    [{'--candidate-packages': '/sdk'}, /does not take candidate-packages/],
    [{'--mirror-node-version': 'v0.167.1'}, /would override the mirror-node candidate/],
    [
      {'--component': 'explorer'},
      /Unsupported component explorer; this kit implements js-sdk, mirror-node, relay, block-node, consensus-node, solo/,
    ],
  ]) {
    assert.throws(() => Contract.inputs(lane(overrides), policy), failure('invalid', pattern));
  }
  assert.throws(
    () =>
      Contract.inputs(['--component', 'js-sdk', '--candidate-packages', '/sdk', '--candidate-image', image], {
        default: '0.93.0',
        supported: ['0.93.0'],
      }),
    failure('invalid', /does not take candidate-image/),
  );
  assert.equal(
    Contract.inputs(lane({'--consensus-node-version': 'v0.80.0'}), policy)['consensus-node-version'],
    'v0.80.0',
  );
});

test('the mirror-node lane rejects a Solo release before 0.101.0, which OOMKills a JVM build', () => {
  const releases = {default: '0.101.0', supported: ['0.101.0', '0.100.0']};
  assert.throws(
    () => Contract.inputs(lane({'--solo-version': '0.100.0'}), releases),
    failure('invalid', /^The mirror-node lane requires Solo 0\.101\.0 or later, not 0\.100\.0\.$/),
  );
  assert.equal(Contract.inputs(lane({'--solo-version': '0.101.0'}), releases)['solo-version'], '0.101.0');
  assert.equal(Contract.inputs(lane({'--solo-version': undefined}), releases)['solo-version'], '0.101.0');
  // A Solo commit is not a release, so its caller answers for it.
  assert.equal(Contract.inputs(lane(), policy)['solo-version'], sha);
  // The other lanes still run with 0.100.0.
  assert.equal(
    Contract.inputs(['--component', 'js-sdk', '--candidate-packages', '/sdk', '--solo-version', '0.100.0'], releases)[
      'solo-version'
    ],
    '0.100.0',
  );
});

test('the candidate is validated like a manifest entry and wired into Falcon as its own component', async context => {
  const directory = await workspace(context);
  const loaded = await candidate(directory);
  assert.equal(loaded.role, 'candidate');
  assert.deepEqual(loaded.artifacts.image, {reference: image, images: modules});
  assert.equal(loaded.artifacts.chartDir.path, path.join(directory, 'mn/charts'));
  const {values, flags} = Companions.falcon([loaded], {mirrorNode: {'--pinger': false}});
  assert.match(
    values,
    /^mirrorNode:\n {2}--pinger: false\n {2}--component-image: "gcr.io\/mirrornode\/hedera-mirror:0.168.0-tck.38712.1"\n/,
  );
  assert.match(values, /--component-image-archive: ".*mn\/images.tar"/);
  assert.match(values, /--mirror-node-chart-dir: ".*mn\/charts"/);
  assert.deepEqual(flags, ['--mirror-node-version', `v${version}`]);
});

for (const [name, setup, overrides, pattern] of [
  ['a version that is not semver', {}, {'--candidate-version': 'main'}, /candidate-version main must be a semver/],
  [
    'an image tag other than the version',
    {},
    {'--candidate-image': 'gcr.io/mirrornode/hedera-mirror:0.167.1'},
    /tag 0.167.1 must equal version/,
  ],
  ['a single module image', {}, {'--candidate-image': modules[0]}, /prefix Solo expands/],
  ['an archive without the monitor', {tags: modules.slice(0, 5)}, {}, /does not hold .*hedera-mirror-monitor/],
  ['a chart folder without hedera-mirror', {chart: false}, {}, /has no hedera-mirror\/Chart.yaml/],
]) {
  test(`candidate rejection before any cluster exists: ${name}`, async context => {
    const directory = await workspace(context, setup);
    await assert.rejects(
      candidate(directory, overrides),
      failure('invalid', new RegExp(`^Invalid candidate inputs: .*${pattern.source}`)),
    );
  });
}

const pods = (overrides = {}) =>
  MIRROR_NODE_RUNNING_MODULES.map(module => ({
    name: `mirror-1-${module}-0`,
    component: module,
    ready: true,
    containers: [
      {
        name: module,
        image: `gcr.io/mirrornode/hedera-mirror-${module}:${version}`,
        imagePullPolicy: 'Never',
        running: true,
        ready: true,
        ...overrides[module],
      },
    ],
  }));

test('P3 names the candidate when a module does not run it, and records that the monitor is off', () => {
  const loaded = {role: 'candidate', component: 'mirror-node', artifacts: {image: {reference: image, images: modules}}};
  assert.equal(Companions.observeImages(loaded, pods()).monitorRunning, false);
  for (const scenario of [
    pods({web3: {image: 'gcr.io/mirrornode/hedera-mirror-web3:0.167.1'}}),
    pods({grpc: {imagePullPolicy: 'IfNotPresent'}}),
    pods().filter(pod => !pod.name.includes('rest-java')),
    // An importer that already exited inside a pod still reported Ready proves nothing about ingestion.
    pods({importer: {running: false, ready: false}}),
    pods({importer: {init: true, running: false, ready: false}}),
    // A second importer replica is identified by its workload, so a release image from another registry is caught.
    [
      ...pods(),
      {
        ...pods()[0],
        name: 'mirror-1-importer-1',
        containers: [{...pods()[0].containers[0], image: 'docker.io/hashgraph/hedera-mirror-importer:0.167.1'}],
      },
    ],
  ]) {
    assert.throws(
      () => Companions.observeImages(loaded, scenario),
      error =>
        failure('candidate', /The mirror-node candidate was not observed running/)(error) && error.probe === 'P3',
    );
  }
});

function pod(container, status) {
  return {
    kind: 'Pod',
    metadata: {name: `${container.name}-0`, uid: container.name},
    spec: {containers: [container]},
    status: {
      phase: 'Running',
      conditions: [{type: 'Ready', status: 'True'}],
      containerStatuses: [{name: container.name, ...status}],
    },
  };
}

test('P3 fails when the monitor Solo turns off with the pinger is deployed', () => {
  const monitor = {
    name: 'mirror-1-monitor-0',
    component: 'monitor',
    ready: true,
    containers: [{name: 'monitor', image: modules[5], imagePullPolicy: 'Never', running: true, ready: true}],
  };
  for (const [role, reason] of [
    ['candidate', 'candidate'],
    ['companion', 'unknown'],
  ]) {
    const loaded = {role, component: 'mirror-node', artifacts: {image: {reference: image, images: modules}}};
    assert.throws(
      () => Companions.observeImages(loaded, [...pods(), monitor]),
      error => failure(reason, /runs the monitor \(mirror-1-monitor-0\/monitor\)/)(error) && error.probe === 'P3',
    );
  }
});

test('the pod state records whether each container is an init container, running and ready', () => {
  const importer = {name: 'importer', image: modules[0]};
  const migrate = {name: 'migrate', image: modules[0]};
  const value = pod(importer, {restartCount: 0, ready: true, state: {running: {}}});
  value.metadata.labels = {'app.kubernetes.io/component': 'importer'};
  value.spec.initContainers = [migrate];
  value.status.initContainerStatuses = [
    {name: 'migrate', restartCount: 0, ready: false, state: {terminated: {exitCode: 0}}},
  ];
  const state = new PodState(modules);
  state.observe(value);
  assert.equal(state.pods.get('importer-0').component, 'importer');
  assert.deepEqual(
    state.pods.get('importer-0').containers.map(({name, init, running, ready}) => ({name, init, running, ready})),
    [
      {name: 'migrate', init: true, running: false, ready: false},
      {name: 'importer', init: false, running: true, ready: true},
    ],
  );
});

test('a crash, OOM or missing image of a candidate container names the candidate; a post-deploy restart does not', () => {
  const candidateContainer = {name: 'importer', image: modules[0]};
  const postgres = {name: 'postgresql', image: 'docker.io/bitnami/postgresql:17.2.0'};
  for (const [status, candidateReason, otherReason] of [
    [{restartCount: 2, state: {waiting: {reason: 'CrashLoopBackOff'}}}, 'candidate', 'unknown'],
    [{restartCount: 0, state: {terminated: {reason: 'OOMKilled'}}}, 'candidate', 'unknown'],
    [{restartCount: 0, state: {waiting: {reason: 'ErrImageNeverPull'}}}, 'candidate', 'environment'],
  ]) {
    assert.throws(() => new PodState(modules).observe(pod(candidateContainer, status)), failure(candidateReason));
    assert.throws(() => new PodState(modules).observe(pod(postgres, status)), failure(otherReason));
  }
  const state = new PodState(modules);
  state.observe(pod(candidateContainer, {restartCount: 0, state: {running: {}}}));
  state.deployed();
  // One restart is not evidence against the candidate: a dependency can cause it (design §10).
  assert.throws(
    () => state.observe(pod(candidateContainer, {restartCount: 1, state: {running: {}}})),
    failure('unknown'),
  );
});

test('only a failed mirror read names the mirror-node candidate; the js-sdk lane keeps its attribution', () => {
  assert.deepEqual(
    ['setup', 'P5', 'P6', 'P7', 'P8'].map(probe => Probe.reason('mirror-node', probe)),
    ['unknown', 'unknown', 'candidate', 'candidate', 'unknown'],
  );
  assert.deepEqual(
    ['P5', 'P6', 'P7', 'P8'].map(probe => Probe.reason('js-sdk', probe)),
    ['candidate', 'candidate', 'unknown', 'candidate'],
  );
});

test('rest-java and web3 probes accept only this run’s topic and contract result', async context => {
  let calls = 0;
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/v1/contracts/call') {
      calls++;
      // The importer has not ingested the contract on the first call.
      response.statusCode = calls === 1 ? 404 : 200;
      response.end(
        JSON.stringify(calls === 1 ? {_status: {messages: [{message: 'Not found'}]}} : {result: Probe.CONTRACT_RESULT}),
      );
    } else {
      response.end(JSON.stringify({topic_id: '0.0.1002'}));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  await Probe.mirror(base, '/api/v1/topics/0.0.1002', body => Probe.topicMatches(body, '0.0.1002'), 100);
  await assert.rejects(
    Probe.mirror(base, '/api/v1/topics/0.0.1003', body => Probe.topicMatches(body, '0.0.1003'), 50),
    failure('candidate'),
  );
  assert.deepEqual(await Probe.call(base, {to: '0x', data: '0x'}, 5000), {result: Probe.CONTRACT_RESULT});
  assert.equal(calls, 2);
  assert.equal(Probe.callMatches({result: `0x${'0'.repeat(64)}`}), false);
  assert.equal(Probe.CONTRACT_RESULT, `0x${'0'.repeat(62)}2a`);
});

// A stand-in SDK whose subscription replays the given messages, then an optional terminal error.
const fake = ({messages = [], error}) => ({
  TopicMessageQuery: class {
    setTopicId() {
      return this;
    }
    setStartTime() {
      return this;
    }
    setMaxAttempts() {
      return this;
    }
    subscribe(_client, onError, onMessage) {
      setImmediate(() => {
        for (const message of messages) {
          onMessage(message);
        }
        if (error) {
          onError(undefined, new Error(error));
        }
      });
      return {unsubscribe: () => {}};
    }
  },
});

const message = (sequence, text) => ({sequenceNumber: sequence, contents: Buffer.from(text)});

test('the gRPC probe passes only on the run’s message and names the candidate when the stream fails', async () => {
  const expected = {topicId: '0.0.1002', sequence: '1', message: 'solo-tck run'};
  await Probe.subscribe(fake({messages: [message(1, 'other'), message(1, 'solo-tck run')]}), {}, expected, 1000);
  await assert.rejects(
    Probe.subscribe(fake({error: '14 UNAVAILABLE'}), {}, expected, 1000),
    failure('candidate', /subscription failed: 14 UNAVAILABLE/),
  );
  await assert.rejects(
    Probe.subscribe(fake({messages: [message(2, 'solo-tck run')]}), {}, expected, 30),
    failure('candidate', /did not stream/),
  );
});

test('a port-forward reports its local port, and one that never forwards is the environment’s failure', async context => {
  const directory = mkdtempSync(path.join(tmpdir(), 'solo-tck-forward-'));
  context.after(() => rmSync(directory, {recursive: true, force: true}));
  writeFileSync(
    path.join(directory, 'kubectl'),
    '#!/bin/sh\nif [ -n "$FORWARD_FAIL" ]; then echo "error: services \\"x\\" not found" >&2; exit 1; fi\n' +
      'echo "Forwarding from 127.0.0.1:41234 -> 5600"\nexec sleep 30\n',
    {mode: 0o755},
  );
  const environment = {...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}`};
  const tunnel = await Processes.forward('service/mirror-1-grpc', 5600, {env: environment, timeout: 5000});
  assert.equal(tunnel.port, 41_234);
  tunnel.stop();
  await assert.rejects(
    Processes.forward('service/x', 5600, {env: {...environment, FORWARD_FAIL: '1'}, timeout: 5000}),
    failure('environment', /port-forward service\/x: exited 1: .*not found/),
  );
});

test('CLI rejects an invalid mirror-node candidate before touching a cluster and reports the lane', async context => {
  const directory = await workspace(context, {chart: false});
  const script = fileURLToPath(new URL('../src/run.mjs', import.meta.url));
  const run = spawnSync(
    process.execPath,
    [
      script,
      ...lane({
        '--candidate-archive': path.join(directory, 'mn/images.tar'),
        '--candidate-chart-dir': path.join(directory, 'mn/charts'),
      }),
    ],
    {env: {...process.env, RUNNER_TEMP: directory}, shell: false, encoding: 'utf8', timeout: 10_000},
  );
  assert.equal(run.status, 2, run.stderr);
  const file = /Result: (.+tck-result.json)/.exec(run.stdout)[1];
  const result = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(result.lane, 'mirror-node');
  assert.equal(result.reason, 'invalid');
  assert.match(result.probes.P1.message, /has no hedera-mirror\/Chart.yaml/);
  assert.equal(result.cleanup.cluster.detail, 'No owned cluster was created; nothing deleted');
  const junit = readFileSync(path.join(path.dirname(file), 'junit.xml'), 'utf8');
  assert.match(junit, /<testsuite name="Solo TCK mirror-node"/);
  assert.match(readFileSync(path.join(path.dirname(file), 'summary.md'), 'utf8'), /^## Solo TCK mirror-node/);
});

test('a mirror-node run rejected by input validation still reports its lane', context => {
  const directory = mkdtempSync(path.join(tmpdir(), 'solo-tck-mirror-'));
  context.after(() => rmSync(directory, {recursive: true, force: true}));
  assert.throws(
    () => Contract.inputs(lane({'--candidate-chart-dir': undefined}), policy),
    error => failure('invalid', /requires candidate-chart-dir/)(error) && error.lane === 'mirror-node',
  );
  const script = fileURLToPath(new URL('../src/run.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, ...lane({'--candidate-chart-dir': undefined})], {
    env: {...process.env, RUNNER_TEMP: directory},
    shell: false,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(run.status, 2, run.stderr);
  const file = /Result: (.+tck-result.json)/.exec(run.stdout)[1];
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).lane, 'mirror-node');
  const junit = readFileSync(path.join(path.dirname(file), 'junit.xml'), 'utf8');
  assert.match(junit, /<testsuite name="Solo TCK mirror-node"/);
  assert.match(junit, /classname="solo-tck\.mirror-node"/);
});

test('a run whose component names no lane reports the unknown lane, never js-sdk', () => {
  const junit = Contract.junit({probes: {P1: {status: 'fail', message: 'Unsupported component'}}});
  assert.match(junit, /<testsuite name="Solo TCK unknown lane"/);
  assert.doesNotMatch(junit, /js-sdk/);
});

test('a failed account setup is reported on its own and leaves P5-P8 unreached', () => {
  const passed = {status: 'pass', milliseconds: 1000};
  const result = {
    lane: 'mirror-node',
    probes: {P1: passed, P2: passed, P3: passed},
    sdk: {setup: {status: 'fail', milliseconds: 2000, message: 'Solo account create returned no accountId'}},
  };
  assert.equal(Contract.unattributedProbe(result, 'probes'), undefined);
  const junit = Contract.junit(result);
  assert.match(junit, /tests="9" failures="1" skipped="5"/);
  assert.match(junit, /name="setup" time="2"><failure message="Solo account create returned no accountId"\/>/);
  for (const id of ['P4', 'P5', 'P6', 'P7', 'P8']) {
    assert.match(junit, new RegExp(`name="${id}" time="0"><skipped message="Not reached; overall run failed"/>`));
  }
  // Without setup evidence an unrecorded failure is still charged to the stage's probe.
  assert.equal(Contract.unattributedProbe({probes: {P1: passed}}, 'probes'), 'P7');
  assert.equal(Contract.unattributedProbe({probes: {P1: passed}, sdk: {setup: passed}}, 'load'), 'P8');
  assert.equal(Contract.unattributedProbe({probes: {P5: {status: 'fail'}}, sdk: {setup: passed}}, 'probes'), undefined);
  assert.match(Contract.junit({lane: 'js-sdk', probes: {}}), /tests="8"/);
});
