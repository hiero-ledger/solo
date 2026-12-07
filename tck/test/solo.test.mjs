// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Companions, LANE_COMPONENTS} from '../src/companions.mjs';
import {Contract, Failure} from '../src/contract.mjs';
import {Packages} from '../src/packages.mjs';
import {Probe} from '../src/probe.mjs';
import {Processes} from '../src/process.mjs';

// No Solo release is selected in the solo lane, so it must not need one to be supported.
const policy = {default: null, supported: []};
const arguments_ = ['--component', 'solo', '--candidate-solo', '/solo.tgz'];
const failure = (reason, pattern) => error =>
  error instanceof Failure && error.reason === reason && (!pattern || pattern.test(error.message));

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
    mkdirSync(path.dirname(path.join(source, 'package', filename)), {recursive: true});
    writeFileSync(path.join(source, 'package', filename), text);
  }
  const archive = path.join(directory, `${name}.tgz`);
  await Processes.command('tar', ['-czf', archive, '-C', source, 'package']);
  return archive;
}

function cli(directory, extra) {
  const script = fileURLToPath(new URL('../src/run.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, ...extra], {
    env: {...process.env, RUNNER_TEMP: directory},
    shell: false,
    encoding: 'utf8',
    timeout: 10_000,
  });
  const file = /Result: (.+tck-result.json)/.exec(run.stdout)?.[1];
  return {run, file, result: file && JSON.parse(readFileSync(file, 'utf8'))};
}

test('the solo lane takes candidate-solo, selects no Solo release and keeps companion overrides', () => {
  const options = Contract.inputs([...arguments_, '--consensus-node-version', 'v0.79.2'], policy);
  assert.equal(options['candidate-solo'], '/solo.tgz');
  assert.equal(options['solo-version'], undefined);
  assert.equal(options.unreleased, false);
  assert.equal(options['consensus-node-version'], 'v0.79.2');
  assert.throws(
    () => Contract.inputs(['--component', 'solo'], policy),
    error => failure('invalid', /requires candidate-solo/)(error) && error.lane === 'solo',
  );
  for (const [extra, pattern] of [
    [['--solo-version', '0.100.0'], /--solo-version would override the solo candidate/],
    [['--solo-version', 'a'.repeat(40)], /--solo-version would override the solo candidate/],
    [['--solo-tarball', '/other.tgz'], /--solo-tarball would override the solo candidate/],
    [['--candidate-packages', '/sdk'], /does not take candidate-packages/],
    [['--mirror-node-version', 'latest'], /Invalid mirror-node-version/],
    [['--cluster-name', 'production'], /cluster-name/],
  ]) {
    assert.throws(() => Contract.inputs([...arguments_, ...extra], policy), failure('invalid', pattern));
  }
  // Other lanes still take candidate-solo as a foreign input.
  assert.throws(
    () => Contract.inputs(['--component', 'js-sdk', '--candidate-packages', '/sdk', '--candidate-solo', '/x'], policy),
    failure('invalid', /does not take candidate-solo/),
  );
});

test('a candidate Solo rejecting only the kit’s own arguments names the candidate', () => {
  assert.equal(Contract.classifyDeploy({exitCode: 2}, undefined, true, true), 'candidate');
  // With a caller override, Solo may have rejected the caller's input.
  assert.equal(Contract.classifyDeploy({exitCode: 2}, undefined, true, false), 'invalid');
  // Every other rule is unchanged.
  assert.equal(Contract.classifyDeploy({exitCode: 1}, undefined, false, true), 'environment');
  assert.equal(Contract.classifyDeploy({exitCode: 1}, {pods: ['node-0'], candidate: false}, true, true), 'unknown');
});

test('only Solo’s own account work names the solo candidate', () => {
  assert.deepEqual(
    ['P5', 'P6', 'P7', 'P8'].map(probe => Probe.reason('solo', probe)),
    ['unknown', 'unknown', 'candidate', 'unknown'],
  );
});

test('the solo lane deploys consensus and mirror node companions and rejects any other', async context => {
  assert.deepEqual(LANE_COMPONENTS.solo, ['consensus-node', 'mirror-node']);
  const directory = fixture(context);
  const manifest = path.join(directory, 'companions.json');
  writeFileSync(manifest, JSON.stringify({schemaVersion: 1, components: [{component: 'block-node'}]}));
  await assert.rejects(Companions.load(manifest, 'solo'), failure('invalid', /does not deploy block-node/));
});

test('real npm install proves the installed Solo is the candidate tarball; tampering fails', async context => {
  const root = fixture(context);
  // As Solo's build does, dist/ carries its own copy of package.json beside the binary.
  const metadata = {name: '@hiero-ledger/solo', version: '1.2.3-pr.1', bin: {solo: 'dist/solo.js'}};
  const solo = await tarball(root, 'solo', metadata, {
    'dist/solo.js': '#!/usr/bin/env node\n',
    'dist/package.json': JSON.stringify(metadata),
  });
  const candidate = await Packages.solo(solo, 'candidate-solo');
  assert.equal(candidate.version, '1.2.3-pr.1');
  assert.equal(candidate.integrity, Packages.integrity(solo));
  const directory = path.join(root, 'installed');
  mkdirSync(directory);
  await Packages.install(directory, `file:${candidate.file}`, {}, {timeout: 30_000});
  const proof = Packages.soloIdentity(directory, candidate);
  assert.equal(proof.version, '1.2.3-pr.1');
  assert.equal(proof.integrity, candidate.integrity);
  assert.throws(() => Packages.soloIdentity(directory, {...candidate, version: '1.2.3'}), failure('candidate'));
  const lockfile = path.join(directory, 'package-lock.json');
  const lock = JSON.parse(readFileSync(lockfile, 'utf8'));
  lock.packages['node_modules/@hiero-ledger/solo'].integrity = 'sha512-wrong';
  writeFileSync(lockfile, JSON.stringify(lock));
  assert.throws(() => Packages.soloIdentity(directory, candidate), failure('candidate'));
  const other = await tarball(root, 'other', {name: '@hiero-ledger/sdk', version: '1.0.0'});
  await assert.rejects(Packages.solo(other, 'candidate-solo'), failure('invalid', /not a Solo package/));
  await assert.rejects(Packages.solo(path.join(root, 'missing.tgz'), 'candidate-solo'), failure('invalid'));
});

test('CLI rejects a candidate that is not Solo before touching a cluster and reports the solo lane', async context => {
  const directory = fixture(context);
  const other = await tarball(directory, 'other', {name: '@hiero-ledger/sdk', version: '1.0.0'});
  const {run, file, result} = cli(directory, ['--component', 'solo', '--candidate-solo', other]);
  assert.equal(run.status, 2, run.stderr);
  assert.equal(result.lane, 'solo');
  assert.equal(result.reason, 'invalid');
  assert.match(result.probes.P1.message, /candidate-solo is not a Solo package/);
  assert.equal(result.cleanup.cluster.detail, 'No owned cluster was created; nothing deleted');
  assert.match(readFileSync(path.join(path.dirname(file), 'junit.xml'), 'utf8'), /<testsuite name="Solo TCK solo"/);
});

test('CLI rejects a Solo release selection in the solo lane and still reports the lane', context => {
  const directory = fixture(context);
  const {run, result} = cli(directory, [...arguments_, '--solo-version', '0.100.0']);
  assert.equal(run.status, 2, run.stderr);
  assert.equal(result.lane, 'solo');
  assert.match(result.probes.P1.message, /--solo-version would override the solo candidate/);
});
