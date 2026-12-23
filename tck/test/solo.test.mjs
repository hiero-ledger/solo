// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Contract, Failure} from '../src/contract.mjs';
import {Packages} from '../src/packages.mjs';
import {Processes} from '../src/process.mjs';
import {Probe} from '../src/probe.mjs';

const policy = {default: '0.102.0', supported: ['0.102.0', '0.101.0']};
const failure = (reason, pattern) => error =>
  error instanceof Failure && error.reason === reason && (!pattern || pattern.test(error.message));

function lane(overrides = {}) {
  const values = {'--component': 'solo', '--candidate-solo': 'solo.tgz', ...overrides};
  return Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .flat();
}

function fixture(context) {
  const directory = mkdtempSync(path.join(tmpdir(), 'solo-tck-solo-'));
  context.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
}

async function tarball(directory, name, metadata, files = {}) {
  const source = path.join(directory, name);
  mkdirSync(path.join(source, 'package'), {recursive: true});
  writeFileSync(path.join(source, 'package/package.json'), JSON.stringify(metadata));
  for (const [filename, text] of Object.entries(files)) {
    writeFileSync(path.join(source, 'package', filename), text);
  }
  const archive = path.join(directory, `${name}.tgz`);
  await Processes.command('tar', ['-czf', archive, '-C', source, 'package']);
  return archive;
}

test('the solo lane takes only its Solo build, with no release, tarball or companion override', () => {
  const options = Contract.inputs(lane(), policy);
  assert.equal(options.component, 'solo');
  assert.equal(options['candidate-solo'], 'solo.tgz');
  assert.equal(options['solo-version'], undefined);
  assert.equal(options.unreleased, false);
  // No release policy selects the Solo under test, so an empty one is no reason to reject it.
  assert.equal(Contract.inputs(lane(), {default: null, supported: []}).component, 'solo');
  for (const [overrides, pattern] of [
    [{'--candidate-solo': undefined}, /requires candidate-solo/],
    [{'--solo-version': '0.102.0'}, /does not take solo-version/],
    [{'--solo-version': 'a'.repeat(40), '--solo-tarball': 'other.tgz'}, /does not take solo-version, solo-tarball/],
    [{'--candidate-packages': '/sdk'}, /does not take candidate-packages/],
    [{'--consensus-node-version': 'v0.79.2'}, /overrides consensus-node, which the solo lane does not deploy/],
    [{'--mirror-node-version': 'v0.167.1'}, /overrides mirror-node, which the solo lane does not deploy/],
    [{'--relay-version': '0.82.0'}, /overrides relay, which the solo lane does not deploy/],
  ]) {
    assert.throws(() => Contract.inputs(lane(overrides), policy), failure('invalid', pattern));
  }
  assert.throws(
    () => Contract.inputs(['--component', 'js-sdk', '--candidate-packages', '/sdk', '--candidate-solo', 'x'], policy),
    failure('invalid', /does not take candidate-solo/),
  );
});

test("a deploy Solo rejects names Solo in the solo lane, since the kit's inputs are the contract", () => {
  assert.equal(Contract.classifyDeploy({exitCode: 2}, undefined, true, 'solo'), 'candidate');
  assert.equal(Contract.classifyDeploy({exitCode: 2}, undefined, true, 'js-sdk'), 'invalid');
  assert.equal(Contract.classifyDeploy({exitCode: 1}, {pods: [], candidate: false}, false, 'solo'), 'environment');
  // A failed deploy that Solo did not reject does not say whether Solo or a component is wrong.
  assert.equal(Contract.classifyDeploy({exitCode: 1}, {pods: ['node1'], candidate: false}, true, 'solo'), 'unknown');
});

test("only Solo's account work names Solo; its transactions run on its pinned SDK against released components", () => {
  assert.equal(Probe.reason('solo', 'P7'), 'candidate');
  for (const probe of ['P5', 'P6', 'P8']) {
    assert.equal(Probe.reason('solo', probe), 'unknown', probe);
  }
  assert.equal(Probe.reason('js-sdk', 'P7'), 'unknown');
});

test('real npm install proves Solo is the candidate build; tampering or a non-Solo tarball fails', async context => {
  const root = fixture(context);
  const sdk = await tarball(
    root,
    'sdk',
    {name: '@hiero-ledger/sdk', version: '2.90.1', exports: {import: './index.mjs', require: './index.cjs'}},
    {'index.mjs': 'export const sdk = true;', 'index.cjs': 'exports.sdk = true;'},
  );
  const file = await tarball(root, 'solo', {
    name: '@hiero-ledger/solo',
    version: '0.103.0-pr.1',
    dependencies: {'@hiero-ledger/sdk': `file:${sdk}`},
  });
  const candidate = await Packages.solo(file, 'candidate-solo', {timeout: 10_000});
  assert.equal(candidate.version, '0.103.0-pr.1');
  assert.equal(candidate.integrity, Packages.integrity(file));
  const directory = path.join(root, 'installed');
  mkdirSync(directory);
  await Packages.install(directory, `file:${file}`, {}, {timeout: 30_000});
  const proof = await Packages.identity(directory, {'@hiero-ledger/solo': candidate});
  assert.deepEqual(
    proof.packages.map(entry => entry.name),
    ['@hiero-ledger/solo'],
  );
  assert.equal(proof.soloVersion, '0.103.0-pr.1');
  assert.match(proof.imported, /index.mjs$/);
  const lockfile = path.join(directory, 'package-lock.json');
  const lock = JSON.parse(readFileSync(lockfile, 'utf8'));
  lock.packages['node_modules/@hiero-ledger/solo'].integrity = 'sha512-wrong';
  writeFileSync(lockfile, JSON.stringify(lock));
  await assert.rejects(
    Packages.identity(directory, {'@hiero-ledger/solo': candidate}),
    failure('candidate', /exactly one copy of the @hiero-ledger\/solo candidate/),
  );
  await assert.rejects(
    Packages.solo(sdk, 'candidate-solo'),
    failure('invalid', /^candidate-solo is not a Solo package$/),
  );
  await assert.rejects(
    Packages.solo(path.join(root, 'missing.tgz'), 'candidate-solo'),
    failure('invalid', /^candidate-solo is not a readable npm pack tarball/),
  );
});

test('CLI rejects a candidate-solo that is not Solo at P1, without touching a cluster', async context => {
  const directory = fixture(context);
  const notSolo = await tarball(directory, 'not-solo', {name: '@hiero-ledger/sdk', version: '2.90.1'});
  const script = fileURLToPath(new URL('../src/run.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--component', 'solo', '--candidate-solo', notSolo], {
    env: {...process.env, RUNNER_TEMP: directory},
    shell: false,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(run.status, 2, run.stderr);
  const file = /Result: (.+tck-result.json)/.exec(run.stdout)[1];
  const result = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(result.lane, 'solo');
  assert.equal(result.reason, 'invalid');
  assert.equal(result.probes.P1.status, 'fail');
  assert.match(result.error, /candidate-solo is not a Solo package/);
  assert.equal(result.cleanup.cluster.detail, 'No owned cluster was created; nothing deleted');
});
