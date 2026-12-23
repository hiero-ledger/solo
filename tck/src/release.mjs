// SPDX-License-Identifier: Apache-2.0

// Release verification for the kit Solo co-releases (design §6.3, §6.4). The Solo release workflow runs these steps;
// any failure blocks the release, so a published kit ref and its supported list are always the ones verified.
import {spawnSync} from 'node:child_process';
import {appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual, parseArgs} from 'node:util';
import {MIRROR_NODE_MODULES} from './companions.mjs';
import {Contract, LANES, LIMITS} from './contract.mjs';
import {Processes} from './process.mjs';

const kit = fileURLToPath(new URL('..', import.meta.url));
const repository = path.dirname(kit);
const VERSION = /^\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?$/;
// A development Solo commit for controls that fail before Solo is fetched. A commit skips the supported-list check, so
// these controls never depend on the `default` the release is about to write, and the commit itself is never fetched.
const CONTROL_SOLO_COMMIT = '0'.repeat(40);
// An image-built candidate's four inputs. Their files are never read: each control using them fails on the inputs alone.
const CONTROL_IMAGE_INPUTS = directory => [
  '--candidate-version',
  '0.0.0-tck.0.0',
  '--candidate-image',
  'registry.example/candidate:0.0.0-tck.0.0',
  '--candidate-archive',
  path.join(directory, 'images.tar'),
  '--candidate-chart-dir',
  path.join(directory, 'charts'),
];

export class Release {
  // Negative controls for the implemented lanes (§6.4 step 3). Each must fail with its exit code and reason, and with
  // its own error: every control here fails `invalid`, so the reason alone cannot tell one rejection from another.
  // `arguments` receives an empty directory for the control's inputs. A control without a `lane` runs the js-sdk lane
  // with the released SDK as its candidate; one with a `lane` supplies that lane's inputs itself. The controls that
  // need a deployment are proven by the lane runs and the lane unit tests.
  static CONTROLS = [
    {
      name: 'An unsupported Solo version',
      arguments: () => ['--solo-version', '0.0.0'],
      exit: 2,
      reason: 'invalid',
      error: /^Unsupported Solo 0\.0\.0\./,
    },
    {
      name: 'A missing branch-companion input',
      arguments: directory => [
        '--solo-version',
        CONTROL_SOLO_COMMIT,
        '--companion-builds',
        path.join(directory, 'absent.json'),
      ],
      exit: 2,
      reason: 'invalid',
      error: /^Invalid companion-builds: cannot read .*absent\.json/,
    },
    {
      name: 'A missing branch-companion artifact',
      arguments: directory => {
        const manifest = path.join(directory, 'companions.json');
        const consensusNode = {
          component: 'consensus-node',
          source: {repository: 'hiero-ledger/hiero-consensus-node', commit: 'c'.repeat(40)},
          version: '0.0.0',
          buildPath: 'absent',
        };
        writeFileSync(manifest, JSON.stringify({schemaVersion: 1, components: [consensusNode]}));
        return ['--solo-version', CONTROL_SOLO_COMMIT, '--companion-builds', manifest];
      },
      exit: 2,
      reason: 'invalid',
      error: /^Invalid companion-builds: components\[0\]\.buildPath .*absent has no apps\/\*\.jar$/,
    },
    {
      name: 'A relay-version override in the relay lane',
      lane: 'relay',
      arguments: directory => [
        '--solo-version',
        CONTROL_SOLO_COMMIT,
        ...CONTROL_IMAGE_INPUTS(directory),
        '--relay-version',
        '0.82.0',
      ],
      exit: 2,
      reason: 'invalid',
      error: /^--relay-version would override the relay candidate/,
    },
    {
      name: 'A block-node-version override in the block-node lane',
      lane: 'block-node',
      arguments: directory => [
        '--solo-version',
        CONTROL_SOLO_COMMIT,
        ...CONTROL_IMAGE_INPUTS(directory),
        '--block-node-version',
        '0.47.0',
      ],
      exit: 2,
      reason: 'invalid',
      error: /^--block-node-version would override the block-node candidate/,
    },
    {
      name: 'A consensus-node candidate build with no jars',
      lane: 'consensus-node',
      arguments: directory => {
        mkdirSync(path.join(directory, 'data'));
        return [
          '--solo-version',
          CONTROL_SOLO_COMMIT,
          '--candidate-version',
          '0.0.0-tck.0.0',
          '--candidate-build-path',
          path.join(directory, 'data'),
        ];
      },
      exit: 2,
      reason: 'invalid',
      error: /^Invalid candidate inputs: candidate\.buildPath .*data has no apps\/\*\.jar$/,
    },
    {
      name: 'A module image missing from the mirror-node archive',
      lane: 'mirror-node',
      arguments: directory => {
        const [, version, , image, , archive, , charts] = CONTROL_IMAGE_INPUTS(directory);
        mkdirSync(path.join(charts, 'hedera-mirror'), {recursive: true});
        writeFileSync(path.join(charts, 'hedera-mirror', 'Chart.yaml'), 'name: hedera-mirror\n');
        // A docker save manifest holding every module image but the monitor.
        const prefix = image.slice(0, image.lastIndexOf(':'));
        const tags = MIRROR_NODE_MODULES.filter(module => module !== 'monitor').map(
          module => `${prefix}-${module}:${version}`,
        );
        writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify([{RepoTags: tags}]));
        spawnSync('tar', ['-cf', archive, '-C', directory, 'manifest.json'], {shell: false});
        return ['--solo-version', CONTROL_SOLO_COMMIT, ...CONTROL_IMAGE_INPUTS(directory)];
      },
      exit: 2,
      reason: 'invalid',
      error:
        /^Invalid candidate inputs: candidate\.archive .*images\.tar does not hold \S+-monitor:0\.0\.0-tck\.0\.0; Mirror Node archives must hold the full module set$/,
    },
  ];

  // The negative controls that need a deployment (§6.4 step 3). Each runs alone, on a runner with Docker and Kind,
  // against the Solo being released; `prepare` builds its inputs in an empty directory and returns the lane's inputs.
  static DEPLOY_CONTROLS = [
    {
      id: 'companion-override-rejected',
      name: 'A companion override Solo rejects',
      lane: 'js-sdk',
      prepare: async directory => {
        await Release.#sdk({checkout: repository}, directory);
        // Older than the mirror node Solo's TSS-Nova consensus node needs (MINIMUM_MIRROR_NODE_VERSION_FOR_SHA256_HASHING
        // in version.ts), so Solo's own compatibility check rejects it after the kit accepted a well-formed version.
        return ['--candidate-packages', directory, '--mirror-node-version', 'v0.165.0'];
      },
      exit: 2,
      reason: 'invalid',
      error: /Unsupported component version combination/,
    },
    {
      id: 'candidate-exits-at-start',
      name: 'A candidate image whose process exits at start',
      lane: 'relay',
      // The relay chart runs the image's own entrypoint, for the relay and the WebSocket server alike.
      prepare: directory => Release.#brokenRelay(directory, ['ENTRYPOINT ["node", "-e", "process.exit(1)"]', 'CMD []']),
      exit: 1,
      reason: 'candidate',
      // The kit's own crash-loop check, or Solo giving up first on a candidate whose process exited non-zero.
      error: /Crash loop.*: \S*relay\S*\/(relay|ws)$|^Candidate not Ready: \S*relay/,
    },
    {
      id: 'candidate-never-ready',
      name: 'A candidate image that starts but never becomes Ready',
      lane: 'relay',
      // Stays up without serving, so no probe passes; the startup probe restarts it until the kit gives up on it.
      prepare: directory =>
        Release.#brokenRelay(directory, ['ENTRYPOINT ["node", "-e", "setInterval(() => {}, 60000)"]', 'CMD []']),
      exit: 1,
      reason: 'candidate',
      error: /(Crash loop.*|Candidate not Ready): \S*relay/,
    },
  ];

  // The lanes a Solo release is verified in. Each installs that release, so the solo lane, whose candidate is a Solo
  // build, would test it again: it gates Solo pull requests instead (design §13).
  static LANES = Object.keys(LANES).filter(lane => lane !== 'solo');

  // What each component lane verifies a Solo release with: the component release that Solo release pins in version.ts,
  // as its project published it, so no candidate is retagged (§6.4 step 2). An image lane checks out the release tag for
  // its chart folder and saves `images` (default: `image`); `image` is the reference the lane is given.
  static COMPONENTS = {
    'consensus-node': {constant: 'HEDERA_PLATFORM_VERSION'},
    'mirror-node': {
      constant: 'MIRROR_NODE_VERSION',
      repository: 'hiero-ledger/hiero-mirror-node',
      image: version => `gcr.io/mirrornode/hedera-mirror:${version}`,
      images: version => MIRROR_NODE_MODULES.map(module => `gcr.io/mirrornode/hedera-mirror-${module}:${version}`),
    },
    relay: {
      constant: 'HEDERA_JSON_RPC_RELAY_VERSION',
      repository: 'hiero-ledger/hiero-json-rpc-relay',
      image: version => `ghcr.io/hiero-ledger/hiero-json-rpc-relay:${version}`,
    },
    'block-node': {
      constant: 'BLOCK_NODE_VERSION',
      repository: 'hiero-ledger/hiero-block-node',
      image: version => `ghcr.io/hiero-ledger/hiero-block-node-solo-dev:${version}`,
    },
  };

  // A failed linux-x64 binary already fails the installer job; these prove the Solo release kept its own assets.
  static ASSETS = ['install.sh', 'SHA256SUMS', 'solo-linux-x64'];

  // Solo's support window: README "Current Releases" rows whose end of support has not passed.
  static window(readme, today) {
    const section = /^### Current Releases\n([\s\S]*?)(?=^#)/m.exec(`${readme}\n#`)?.[1] ?? '';
    const versions = [];
    for (const line of section.split('\n')) {
      const row = /^\|\s*(\d+\.\d+\.\d+)(?:\s*\(LTS\))?\s*\|.*\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*$/.exec(line);
      if (row && row[2] >= today) {
        versions.push(row[1]);
      }
    }
    if (!section.includes('| Solo Version')) {
      throw new Error('README has no Current Releases table; the support window cannot be read');
    }
    return new Set(versions);
  }

  // Which Solo releases this kit must pass with before it ships, each in every lane it supports: the supported releases
  // still in the window, and the release being cut, built from the verified commit. A prerelease is verified against
  // the list but never admitted.
  static plan(policy, {version, commit, readme, today, lanes = Release.LANES}) {
    if (!VERSION.test(version)) {
      throw new Error(`Invalid release version: ${version}`);
    }
    if (!/^[\da-f]{40}$/.test(commit)) {
      throw new Error(`The verified commit must be a full SHA: ${commit}`);
    }
    const window = Release.window(readme, today);
    const releases = policy.supported
      .filter(solo => solo !== version && window.has(solo))
      .map(solo => ({solo, source: 'npm'}));
    if (!version.includes('-')) {
      releases.push({solo: version, source: 'release'});
    }
    const entries = releases
      .toSorted((left, right) => Contract.compare(right.solo, left.solo))
      .flatMap(release => Release.supportedLanes(release.solo, lanes).map(lane => ({...release, lane})));
    return {version, commit, entries, controls: Release.DEPLOY_CONTROLS.map(control => control.id)};
  }

  // The lanes that verify the kit with a Solo release: each of the given lanes that release supports.
  static supportedLanes(solo, lanes = Release.LANES) {
    return lanes.filter(lane => Contract.supports(lane, solo));
  }

  // The kit-development runs: each supported release in every lane it supports, the solo lane included, whose
  // candidate is that release itself.
  static development(policy) {
    return policy.supported.flatMap(solo =>
      Release.supportedLanes(solo, Object.keys(LANES)).map(lane => ({solo, lane})),
    );
  }

  static #matches(result, entry, commit) {
    if (result.lane !== entry.lane) {
      return false;
    }
    return entry.source === 'release'
      ? result.soloSource?.kind === 'local-tarball' && result.soloSource.sourceSha === commit
      : result.soloSource?.kind === 'release' && result.soloSource.version === entry.solo;
  }

  // The supported list the release commits. The release being cut must pass every lane. A supported release that fails
  // a lane leaves the list (§6.3: a failing release stays out), and only a later release can admit it again. A missing
  // or ambiguous result proves nothing about either, so it blocks the release.
  static admit(plan, results) {
    const failures = [];
    const dropped = new Map();
    for (const entry of plan.entries) {
      const matching = results.filter(result => Release.#matches(result, entry, plan.commit));
      if (matching.length !== 1) {
        failures.push(`Solo ${entry.solo} ${entry.lane}: expected one lane result, found ${matching.length}`);
      } else if (matching[0].outcome !== 'pass') {
        const failure = `Solo ${entry.solo} ${entry.lane}: ${matching[0].reason || 'fail'}: ${matching[0].error || 'no error recorded'}`;
        if (entry.source === 'release') {
          failures.push(failure);
        } else {
          dropped.set(entry.solo, [...(dropped.get(entry.solo) ?? []), failure]);
        }
      }
    }
    if (failures.length > 0) {
      throw new Error(`TCK release verification failed; the release is blocked.\n- ${failures.join('\n- ')}`);
    }
    const supported = [...new Set(plan.entries.map(entry => entry.solo))].filter(solo => !dropped.has(solo));
    return {policy: {default: supported[0] ?? null, supported}, dropped: [...dropped.values()].flat()};
  }

  // Bound the release-notes section this workflow owns, so a re-run replaces it instead of adding another.
  static NOTES = ['<!-- solo-tck -->', '<!-- /solo-tck -->'];

  // Commit titles already put kit changes in Solo's release notes. The supported list and default change inside the
  // release commit, which no title describes, so the release notes state them (§6.2).
  static notes(previous, policy, {version, tagCommit}) {
    const changes = [
      ...policy.supported.filter(solo => !previous.supported.includes(solo)).map(solo => `added ${solo}`),
      ...previous.supported.filter(solo => !policy.supported.includes(solo)).map(solo => `removed ${solo}`),
    ];
    const lines = [Release.NOTES[0], '### Solo TCK', ''];
    if (policy.supported.length === 0) {
      lines.push('No Solo release is supported yet; callers pass a full Solo commit SHA as `solo-version`.');
    } else {
      lines.push(
        `Supported Solo releases: ${policy.supported.join(', ')} (${changes.join('; ') || 'unchanged'}).`,
        `Default Solo release: ${policy.default} (${
          policy.default === previous.default ? 'unchanged' : `was ${previous.default ?? 'none'}`
        }).`,
      );
    }
    lines.push('', `Pin this kit with \`uses: hiero-ledger/solo/tck@${tagCommit} # v${version}\`.`, Release.NOTES[1]);
    return lines.join('\n');
  }

  static withNotes(body, section) {
    const [start, end] = Release.NOTES.map(marker => body.indexOf(marker));
    const kept =
      start === -1 ? body.trimEnd() : `${body.slice(0, start).trimEnd()}${body.slice(end + Release.NOTES[1].length)}`;
    return `${kept.trimEnd()}\n\n${section}\n`;
  }

  static kitFiles(files) {
    if (!files.includes('package.json')) {
      throw new Error('The package listing has no package.json; it cannot prove what the package holds');
    }
    return files.filter(file => file === 'tck' || file.startsWith('tck/'));
  }

  // What the release published must be what was verified (§6.1 step 5). A mismatch needs a corrected release;
  // a published action ref is immutable.
  static readback({version, policy, branch, releaseFiles}, published) {
    const problems = [];
    if (published.tagCommit) {
      const unverified = published.changedFiles.filter(file => !releaseFiles.includes(file));
      if (unverified.length > 0) {
        problems.push(`The release commit changed files that were not verified: ${unverified.join(', ')}`);
      }
      if (!isDeepStrictEqual(published.policy, policy)) {
        problems.push(
          `tck/solo-versions.json at the tag is ${JSON.stringify(published.policy)}, verified ${JSON.stringify(policy)}`,
        );
      }
      if (published.kitVersion !== version) {
        problems.push(`tck/package.json at the tag is version ${published.kitVersion}, not ${version}`);
      }
      if (!published.action) {
        problems.push(`GitHub does not serve tck/action.yml at ${published.tagCommit}`);
      }
      if (!published.body?.includes(`hiero-ledger/solo/tck@${published.tagCommit}`)) {
        problems.push(`The release notes of v${version} have no Solo TCK section pinning ${published.tagCommit}`);
      }
    } else {
      problems.push(`Tag v${version} does not exist`);
    }
    const missing = Release.ASSETS.filter(asset => !published.assets.includes(asset));
    if (missing.length > 0) {
      problems.push(`Release v${version} is missing Solo assets: ${missing.join(', ')}`);
    }
    if (branch === 'main' && !version.includes('-') && published.latest !== `v${version}`) {
      problems.push(`releases/latest is ${published.latest}, not v${version}`);
    }
    if (problems.length > 0) {
      throw new Error(`Published release does not match what was verified.\n- ${problems.join('\n- ')}`);
    }
  }

  static controls(candidatePackages) {
    const environment = {...process.env};
    // A control's own failing run must not write the calling job's outputs or summary.
    delete environment.GITHUB_OUTPUT;
    delete environment.GITHUB_STEP_SUMMARY;
    return Release.CONTROLS.map(control => {
      const temporary = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), 'solo-tck-control-'));
      try {
        // Inputs live beside the run's own RUNNER_TEMP, never inside it, so the run cannot touch them.
        const inputs = path.join(temporary, 'inputs');
        const runnerTemporary = path.join(temporary, 'run');
        mkdirSync(inputs);
        mkdirSync(runnerTemporary);
        const lane = control.lane
          ? ['--component', control.lane]
          : ['--component', 'js-sdk', '--candidate-packages', candidatePackages];
        const run = spawnSync(
          process.execPath,
          [path.join(kit, 'src/run.mjs'), ...lane, ...control.arguments(inputs)],
          {env: {...environment, RUNNER_TEMP: runnerTemporary}, shell: false, encoding: 'utf8', timeout: 120_000},
        );
        const file = /Result: (.+tck-result\.json)/.exec(run.stdout ?? '')?.[1];
        return Release.#verdict(control, run.status, file ? JSON.parse(readFileSync(file, 'utf8')) : {});
      } finally {
        rmSync(temporary, {recursive: true, force: true});
      }
    });
  }

  // A control passes only on its expected exit code and reason, and an error naming the rejection it is for.
  static #verdict(control, status, {reason, error} = {}) {
    return {
      name: control.name,
      expected: {exit: control.exit, reason: control.reason, error: control.error.source},
      observed: {exit: status, reason, error},
      passed: status === control.exit && reason === control.reason && control.error.test(error ?? ''),
    };
  }

  // Runs one deploy control against a Solo selection, keeping the run's evidence in `<out>/evidence`.
  static async #deployControl(values) {
    const control = Release.DEPLOY_CONTROLS.find(entry => entry.id === values.control);
    if (!control) {
      throw new Error(
        `Unknown control ${values.control}; expected ${Release.DEPLOY_CONTROLS.map(entry => entry.id).join(', ')}`,
      );
    }
    const out = path.resolve(values.out);
    const [inputs, evidence] = ['inputs', 'evidence'].map(name => path.join(out, name));
    for (const directory of [inputs, evidence]) {
      mkdirSync(directory, {recursive: true});
    }
    const lane = await control.prepare(inputs);
    const environment = {...process.env, RUNNER_TEMP: evidence};
    // The control's own failing run must not write the calling job's outputs or summary.
    delete environment.GITHUB_OUTPUT;
    delete environment.GITHUB_STEP_SUMMARY;
    const solo = ['--solo-version', values['solo-version']];
    if (values['solo-tarball']) {
      solo.push('--solo-tarball', values['solo-tarball']);
    }
    const run = spawnSync(
      process.execPath,
      [path.join(kit, 'src/run.mjs'), '--component', control.lane, ...lane, ...solo],
      {
        env: environment,
        shell: false,
        stdio: 'inherit',
        timeout: LIMITS.total + 300_000,
      },
    );
    const [result] = Release.#results(evidence);
    rmSync(inputs, {recursive: true, force: true});
    return Release.#verdict(control, run.status, result);
  }

  // One listing and one read per result, with no separate check of a path that could change in between.
  static #results(directory) {
    return readdirSync(directory, {recursive: true})
      .filter(file => path.basename(file) === 'tck-result.json')
      .map(file => JSON.parse(readFileSync(path.join(directory, file), 'utf8')));
  }

  static async #npmJson(arguments_) {
    return JSON.parse(await Processes.command('npm', [...arguments_, '--json'], {timeout: 120_000}));
  }

  // A file as a Solo release ships it: from the checkout being released (`--checkout`), or from the tag of a published
  // release (`--solo`).
  static async #pinned(values, file) {
    if (values.checkout) {
      return readFileSync(path.join(values.checkout, file), 'utf8');
    }
    const tag = `v${values.solo}`;
    const tagCommit = await Release.#tagCommit(tag);
    if (!tagCommit) {
      throw new Error(`Tag ${tag} does not exist; its ${file} cannot be read`);
    }
    return Release.#run('git', ['show', `${tagCommit}:${file}`]);
  }

  // The version a Solo release's version.ts pins for a component, without a leading `v`.
  static pinnedVersion(source, constant) {
    const pinned = new RegExp(String.raw`^export const ${constant}: string = .*\|\| '([^']+)';$`, 'm').exec(
      source,
    )?.[1];
    const version = pinned?.replace(/^v/, '');
    if (!version || !VERSION.test(version)) {
      throw new Error(`version.ts pins no ${constant} release: ${pinned ?? 'not found'}`);
    }
    return version;
  }

  // The run.mjs inputs of a lane's candidate prepared in `directory`.
  static candidateArguments(lane, version, directory) {
    if (lane === 'js-sdk') {
      return ['--candidate-packages', directory];
    }
    if (lane === 'consensus-node') {
      return ['--candidate-version', version, '--candidate-build-path', path.join(directory, 'build', 'data')];
    }
    if (!Release.COMPONENTS[lane]?.image) {
      throw new Error(`Unknown lane ${lane}; expected ${Release.LANES.join(', ')}`);
    }
    return [
      '--candidate-version',
      version,
      '--candidate-image',
      Release.COMPONENTS[lane].image(version),
      '--candidate-archive',
      path.join(directory, 'candidate.tar'),
      '--candidate-chart-dir',
      path.join(directory, 'source', 'charts'),
    ];
  }

  // The same inputs as GitHub step outputs, named as the action's inputs, for a caller that runs the lane with `uses:`.
  static candidateOutputs(candidate) {
    const lines = [];
    for (let index = 0; index < candidate.length; index += 2) {
      lines.push(`${candidate[index].replace(/^--/, '')}=${candidate[index + 1]}\n`);
    }
    return lines.join('');
  }

  // The released SDK a Solo release ships with, and the proto and cryptography versions that SDK pins.
  static async #sdk(values, directory) {
    const sdk = JSON.parse(await Release.#pinned(values, 'package.json')).dependencies['@hiero-ledger/sdk'];
    const pinned = await Release.#npmJson(['view', `@hiero-ledger/sdk@${sdk}`, 'dependencies']);
    await Processes.command(
      'npm',
      [
        'pack',
        `@hiero-ledger/sdk@${sdk}`,
        `@hiero-ledger/proto@${pinned['@hiero-ledger/proto']}`,
        `@hiero-ledger/cryptography@${pinned['@hiero-ledger/cryptography']}`,
        '--pack-destination',
        directory,
      ],
      {timeout: 120_000},
    );
    return sdk;
  }

  // The relay release that the checkout pins, rebuilt with `instructions` appended under the same reference, so the lane
  // loads a candidate that is broken in a known way.
  static async #brokenRelay(directory, instructions) {
    const relay = Release.COMPONENTS.relay;
    const version = Release.pinnedVersion(readFileSync(path.join(repository, 'version.ts'), 'utf8'), relay.constant);
    await Release.#images(relay, version, directory, [`FROM ${relay.image(version)}`, ...instructions]);
    return Release.candidateArguments('relay', version, directory);
  }

  // A released component's images, saved for this runner's platform, and its release tag's chart folder. A
  // `dockerfile` rebuilds the single image on top of the release, under the same reference.
  static async #images(component, version, directory, dockerfile) {
    await Processes.command(
      'git',
      [
        'clone',
        '--quiet',
        '--depth',
        '1',
        '--branch',
        `v${version}`,
        `https://github.com/${component.repository}.git`,
        path.join(directory, 'source'),
      ],
      {timeout: 300_000},
    );
    const images = component.images?.(version) ?? [component.image(version)];
    for (const image of images) {
      await Processes.command('docker', ['pull', '--quiet', image], {timeout: 600_000});
    }
    if (dockerfile) {
      const context = path.join(directory, 'build');
      mkdirSync(context);
      writeFileSync(path.join(context, 'Dockerfile'), `${dockerfile.join('\n')}\n`);
      await Processes.command('docker', ['build', '--quiet', '--tag', images[0], context], {timeout: 600_000});
    }
    // A pulled image is multi-platform, but only this platform was downloaded. Saving the whole index leaves Kind's
    // `ctr import --all-platforms` looking for layers the archive does not hold.
    const architecture = await Processes.command('docker', ['version', '--format', '{{.Server.Arch}}']);
    await Processes.command(
      'docker',
      [
        'save',
        '--platform',
        `linux/${architecture.trim()}`,
        '--output',
        path.join(directory, 'candidate.tar'),
        ...images,
      ],
      {timeout: 600_000},
    );
  }

  // A released consensus node build's `data` folder, which Solo installs into its own runtime image.
  static async #build(version, directory) {
    const archive = path.join(directory, 'build.zip');
    const minor = version.split('.').slice(0, 2).join('.');
    await Processes.command(
      'curl',
      [
        '--fail',
        '--silent',
        '--show-error',
        '--location',
        '--output',
        archive,
        `https://builds.hedera.com/node/software/v${minor}/build-v${version}.zip`,
      ],
      {timeout: 600_000},
    );
    await Processes.command('unzip', ['-q', archive, '-d', path.join(directory, 'build')], {timeout: 300_000});
    rmSync(archive);
  }

  // Prepares a lane's candidate from the releases a Solo release pins, and writes its run.mjs inputs to
  // `arguments.json` in the same folder and, in a workflow, to the step's outputs.
  static async #candidate(values) {
    const lane = values.lane;
    if (!Release.LANES.includes(lane)) {
      throw new Error(`Unknown lane ${lane}; expected ${Release.LANES.join(', ')}`);
    }
    if (Boolean(values.checkout) === Boolean(values.solo)) {
      throw new Error('Give exactly one of --checkout and --solo');
    }
    const directory = path.resolve(values.out);
    mkdirSync(directory, {recursive: true});
    let version;
    if (lane === 'js-sdk') {
      version = await Release.#sdk(values, directory);
    } else {
      const component = Release.COMPONENTS[lane];
      version = Release.pinnedVersion(await Release.#pinned(values, 'version.ts'), component.constant);
      await (component.image ? Release.#images(component, version, directory) : Release.#build(version, directory));
    }
    const candidate = Release.candidateArguments(lane, version, directory);
    writeFileSync(path.join(directory, 'arguments.json'), `${JSON.stringify(candidate)}\n`);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, Release.candidateOutputs(candidate));
    }
    console.log(`Solo TCK release: prepared the ${lane} ${version} candidate in ${directory}`);
  }

  static async #exclusion(values) {
    let files;
    if (values.tarball) {
      const listing = await Processes.command('tar', ['-tzf', values.tarball], {timeout: 60_000});
      files = listing
        .split('\n')
        .filter(Boolean)
        .map(file => file.replace(/^package\//, ''));
    } else {
      // npm can run prepare despite --ignore-scripts and print before its JSON.
      const output = await Processes.command('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
        cwd: repository,
        timeout: 120_000,
      });
      files = JSON.parse(output.slice(output.search(/^\[/m)))[0].files.map(file => file.path);
    }
    const kitFiles = Release.kitFiles(files);
    if (kitFiles.length > 0) {
      throw new Error(`The Solo npm package must exclude tck/, but holds: ${kitFiles.join(', ')}`);
    }
    console.log('Solo TCK release: the Solo npm package excludes tck/');
  }

  static async #run(program, arguments_) {
    const output = await Processes.command(program, arguments_, {cwd: repository, timeout: 60_000});
    return output.trim();
  }

  // The commit a release tag names, or undefined when the tag does not exist (yet, in a dry run).
  static async #tagCommit(tag) {
    try {
      await Release.#run('git', ['fetch', '--no-tags', 'origin', `+refs/tags/${tag}:refs/tags/${tag}`]);
      return await Release.#run('git', ['rev-parse', `${tag}^{commit}`]);
    } catch {
      // The caller reports a missing tag in its own terms.
      return;
    }
  }

  static async #notes(values) {
    const tag = `v${values.version}`;
    const github = process.env.GITHUB_REPOSITORY;
    const tagCommit = await Release.#tagCommit(tag);
    const section = Release.notes(
      JSON.parse(await Release.#run('git', ['show', `${values.commit}:tck/solo-versions.json`])),
      JSON.parse(readFileSync(values.policy, 'utf8')),
      {version: values.version, tagCommit: tagCommit ?? '<release commit SHA>'},
    );
    console.log(section);
    if (values.publish) {
      if (!tagCommit) {
        throw new Error(`Tag ${tag} does not exist; its release notes cannot be updated`);
      }
      const body = await Release.#run('gh', [
        'release',
        'view',
        tag,
        '--repo',
        github,
        '--json',
        'body',
        '--jq',
        '.body',
      ]);
      const file = path.join(
        mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), 'solo-tck-notes-')),
        'notes.md',
      );
      writeFileSync(file, Release.withNotes(body, section));
      await Release.#run('gh', ['release', 'edit', tag, '--repo', github, '--notes-file', file]);
    }
  }

  static async #readback(values) {
    const git = arguments_ => Release.#run('git', arguments_);
    const gh = arguments_ => Release.#run('gh', arguments_);
    const tag = `v${values.version}`;
    const github = process.env.GITHUB_REPOSITORY;
    const published = {assets: [], changedFiles: [], tagCommit: await Release.#tagCommit(tag)};
    if (published.tagCommit) {
      const changed = await git(['diff', '--name-only', values.commit, published.tagCommit]);
      published.changedFiles = changed.split('\n').filter(Boolean);
      published.policy = JSON.parse(await git(['show', `${published.tagCommit}:tck/solo-versions.json`]));
      published.kitVersion = JSON.parse(await git(['show', `${published.tagCommit}:tck/package.json`])).version;
      try {
        await gh(['api', `repos/${github}/contents/tck/action.yml?ref=${published.tagCommit}`, '--jq', '.name']);
        published.action = true;
      } catch {
        // An action GitHub cannot serve is reported by readback as a problem.
        published.action = false;
      }
    }
    try {
      const release = JSON.parse(await gh(['release', 'view', tag, '--repo', github, '--json', 'assets,body']));
      published.assets = release.assets.map(asset => asset.name);
      published.body = release.body;
      published.latest = await gh(['api', `repos/${github}/releases/latest`, '--jq', '.tag_name']);
    } catch {
      // A missing release leaves no assets, which readback reports.
    }
    const releaserc = JSON.parse(readFileSync(path.join(repository, '.releaserc'), 'utf8'));
    const releaseFiles = releaserc.plugins.find(plugin => plugin[0] === '@semantic-release/git')[1].assets;
    Release.readback(
      {
        version: values.version,
        policy: JSON.parse(readFileSync(values.policy, 'utf8')),
        branch: values.branch,
        releaseFiles,
      },
      published,
    );
    console.log(`Solo TCK release: ${tag} publishes the verified kit and supported list`);
  }

  static async main(arguments_) {
    const [command, ...rest] = arguments_;
    const {values} = parseArgs({
      args: rest,
      options: {
        ...Object.fromEntries(
          [
            'version',
            'commit',
            'out',
            'solo',
            'checkout',
            'lane',
            'tarball',
            'plan',
            'results',
            'policy',
            'branch',
            'candidate-packages',
            'control',
            'solo-version',
            'solo-tarball',
          ].map(name => [name, {type: 'string'}]),
        ),
        publish: {type: 'boolean'},
      },
    });
    switch (command) {
      case 'plan': {
        const plan = Release.plan(JSON.parse(readFileSync(path.join(kit, 'solo-versions.json'), 'utf8')), {
          version: values.version,
          commit: values.commit,
          readme: readFileSync(path.join(repository, 'README.md'), 'utf8'),
          today: new Date().toISOString().slice(0, 10),
        });
        writeFileSync(values.out, `${JSON.stringify(plan, null, 2)}\n`);
        console.log(
          `Solo TCK release: verify ${plan.entries.map(entry => entry.solo).join(', ') || 'no Solo release'}`,
        );
        break;
      }
      case 'development': {
        const runs = Release.development(JSON.parse(readFileSync(path.join(kit, 'solo-versions.json'), 'utf8')));
        writeFileSync(values.out, `${JSON.stringify(runs)}\n`);
        console.log(`Solo TCK release: ${runs.map(run => `${run.lane} with Solo ${run.solo}`).join(', ') || 'no run'}`);
        break;
      }
      case 'candidate': {
        await Release.#candidate(values);
        break;
      }
      case 'controls': {
        const results = Release.controls(path.resolve(values['candidate-packages']));
        writeFileSync(values.out, `${JSON.stringify(results, null, 2)}\n`);
        for (const result of results) {
          console.log(`${result.passed ? 'pass' : 'FAIL'}: ${result.name} ${JSON.stringify(result.observed)}`);
        }
        if (!results.every(result => result.passed)) {
          throw new Error('A negative control did not fail with its expected exit code, reason and error');
        }
        break;
      }
      case 'control': {
        const result = await Release.#deployControl(values);
        writeFileSync(path.join(path.resolve(values.out), 'control.json'), `${JSON.stringify(result, null, 2)}\n`);
        console.log(`${result.passed ? 'pass' : 'FAIL'}: ${result.name} ${JSON.stringify(result.observed)}`);
        if (!result.passed) {
          throw new Error('The negative control did not fail with its expected exit code, reason and error');
        }
        break;
      }
      case 'exclusion': {
        await Release.#exclusion(values);
        break;
      }
      case 'admit': {
        const plan = JSON.parse(readFileSync(values.plan, 'utf8'));
        const {policy, dropped} = Release.admit(plan, Release.#results(values.results));
        writeFileSync(values.out, `${JSON.stringify(policy, null, 2)}\n`);
        for (const failure of dropped) {
          console.log(`Solo TCK release: dropped from supported: ${failure}`);
        }
        console.log(`Solo TCK release: supported ${policy.supported.join(', ') || 'none'}; default ${policy.default}`);
        break;
      }
      case 'notes': {
        await Release.#notes(values);
        break;
      }
      case 'readback': {
        await Release.#readback(values);
        break;
      }
      default: {
        throw new Error(
          `Unknown command ${command}; expected plan, candidate, controls, control, exclusion, admit, notes or readback`,
        );
      }
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    await Release.main(process.argv.slice(2));
  } catch (error) {
    console.error(`Solo TCK release: ${error.message}`);
    process.exitCode = 1;
  }
}
