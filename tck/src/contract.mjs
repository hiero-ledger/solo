// SPDX-License-Identifier: Apache-2.0

import {parseArgs} from 'node:util';

export const PROBES = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8'];
// Reported when the run failed before its component named a supported lane.
export const UNKNOWN_LANE = 'unknown lane';
// `solo`: a deployed value does not match its input; P3 assigns it to a branch companion that never ran.
export const EXIT = {candidate: 1, invalid: 2, environment: 3, kit: 4, unknown: 5, solo: 6};
// Probes that run and are recorded but cannot fail the run. None in any lane yet.
export const REPORT_ONLY = [];
// Raise when a tck-result.json field is removed, renamed or changes meaning.
export const SCHEMA_VERSION = 1;
export const PACKAGES = ['@hiero-ledger/sdk', '@hiero-ledger/proto', '@hiero-ledger/cryptography'];
// Solo one-shot's fixed Mirror REST and Explorer ports; never read from run state, so probes cannot be redirected.
export const MIRROR_URL = 'http://127.0.0.1:38081';
export const EXPLORER_URL = 'http://127.0.0.1:38080';
const IMAGE_INPUTS = ['candidate-version', 'candidate-image', 'candidate-archive', 'candidate-chart-dir'];
const MEBIBYTE = 1024 ** 2;
// Each lane's candidate inputs, its own version override (which it may not take), the other components it deploys
// (whose overrides and branch builds it accepts) and the optional components its topology turns on. An `installed`
// candidate is part of Solo's own npm install: its identity (P3) is proven before deploying, and Solo's account work
// is the lane's P7, since the candidate runs it. `minimumSolo` is the first Solo release the lane can pass with.
//
// `memoryCeilings` caps the memory peak of each candidate container, by container name (design §8): the lane's
// highest observed peak plus 25%, rounded up to a whole MiB. Only the candidate's containers have one, because a
// companion's memory is not the candidate's to answer for. The js-sdk and solo candidates are npm packages that run in
// the kit, not in a container.
export const LANES = {
  'js-sdk': {inputs: ['candidate-packages'], companions: ['consensus-node', 'mirror-node'], installed: true},
  'mirror-node': {
    inputs: IMAGE_INPUTS,
    ownVersion: 'mirror-node-version',
    companions: ['consensus-node'],
    explorer: true,
    // Before 0.101.0 (#6504) Solo gives a JVM build's modules the native images' memory limits, so they are OOMKilled.
    minimumSolo: '0.101.0',
    memoryCeilings: {
      grpc: 428 * MEBIBYTE,
      importer: 564 * MEBIBYTE,
      rest: 52 * MEBIBYTE,
      restjava: 488 * MEBIBYTE,
      web3: 535 * MEBIBYTE,
    },
  },
  relay: {
    inputs: IMAGE_INPUTS,
    ownVersion: 'relay-version',
    companions: ['consensus-node', 'mirror-node'],
    relay: true,
    memoryCeilings: {relay: 108 * MEBIBYTE, ws: 142 * MEBIBYTE},
  },
  'block-node': {
    inputs: IMAGE_INPUTS,
    ownVersion: 'block-node-version',
    companions: ['consensus-node', 'mirror-node'],
    blockNode: true,
    memoryCeilings: {'block-node-server': 627 * MEBIBYTE},
  },
  'consensus-node': {
    inputs: ['candidate-version', 'candidate-build-path'],
    ownVersion: 'consensus-node-version',
    companions: ['mirror-node'],
    memoryCeilings: {'root-container': 2288 * MEBIBYTE},
  },
  // Solo itself, as a packed build, with its own defaults: the Solo compatibility check (design §13).
  solo: {inputs: ['candidate-solo'], companions: [], installed: true},
};
// The version override input of each component a lane can deploy.
export const VERSION_INPUTS = {
  'consensus-node': 'consensus-node-version',
  'mirror-node': 'mirror-node-version',
  'block-node': 'block-node-version',
  relay: 'relay-version',
};
const CANDIDATE_INPUTS = [...new Set(Object.values(LANES).flatMap(lane => lane.inputs))];
export const LIMITS = {
  total: 1_200_000,
  cleanup: 180_000,
  setup: 180_000,
  deploy: 480_000,
  probes: 180_000,
  load: 180_000,
};

export class Failure extends Error {
  constructor(reason, message, options) {
    super(message, options);
    this.reason = reason;
    // The probe a failure belongs to when its stage alone does not identify it.
    this.probe = options?.probe;
    // The lane a rejected input belongs to, so a run that fails input validation still reports its lane.
    this.lane = options?.lane;
  }
}

export class Contract {
  // Orders two Solo versions; a prerelease sorts before its release.
  static compare(left, right) {
    const [a, b] = [left, right].map(version => version.split('-', 1)[0].split('.').map(Number));
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || Number(right.includes('-')) - Number(left.includes('-'));
  }

  // Whether a lane can run with a Solo release. A Solo commit is not a release, so the caller answers for it.
  static supports(lane, solo) {
    const minimum = LANES[lane].minimumSolo;
    return !minimum || Contract.compare(solo, minimum) >= 0;
  }

  static inputs(arguments_, policy) {
    let values;
    try {
      ({values} = parseArgs({
        args: arguments_,
        options: Object.fromEntries(
          [
            'component',
            ...CANDIDATE_INPUTS,
            'solo-version',
            'solo-tarball',
            'cluster-name',
            ...Object.values(VERSION_INPUTS),
            'companion-builds',
          ].map(name => [name, {type: 'string'}]),
        ),
      }));
    } catch (error) {
      throw new Failure('invalid', error.message);
    }
    if (!Object.hasOwn(LANES, values.component ?? '')) {
      throw new Failure(
        'invalid',
        `Unsupported component ${values.component}; this kit implements ${Object.keys(LANES).join(', ')}.`,
      );
    }
    const lane = LANES[values.component];
    const invalid = message => new Failure('invalid', message, {lane: values.component});
    const missing = lane.inputs.filter(name => !values[name]);
    if (missing.length > 0) {
      throw invalid(`The ${values.component} lane requires ${missing.join(', ')}.`);
    }
    const foreign = CANDIDATE_INPUTS.filter(name => values[name] && !lane.inputs.includes(name));
    if (foreign.length > 0) {
      throw invalid(`The ${values.component} lane does not take ${foreign.join(', ')}.`);
    }
    if (lane.ownVersion && values[lane.ownVersion]) {
      throw invalid(
        `--${lane.ownVersion} would override the ${values.component} candidate; the lane always deploys the candidate.`,
      );
    }
    for (const [component, name] of Object.entries(VERSION_INPUTS)) {
      if (values[name] && component !== values.component && !lane.companions.includes(component)) {
        throw invalid(`--${name} overrides ${component}, which the ${values.component} lane does not deploy.`);
      }
    }
    let version;
    let commit = false;
    if (values.component === 'solo') {
      // The candidate is the Solo under test, so no release policy selects one.
      const given = ['solo-version', 'solo-tarball'].filter(name => values[name]);
      if (given.length > 0) {
        throw invalid(`The solo lane runs the Solo build in candidate-solo; it does not take ${given.join(', ')}.`);
      }
    } else {
      version = values['solo-version'] || policy.default;
      commit = typeof version === 'string' && /^[0-9a-f]{40}$/.test(version);
      if (!commit && !policy.supported.includes(version)) {
        throw invalid(
          `Unsupported Solo ${version ?? '(no default yet)'}. Supported: ${policy.supported.join(', ') || 'none; use an explicit Solo commit SHA during development'}.`,
        );
      }
      if (!commit && !Contract.supports(values.component, version)) {
        throw invalid(`The ${values.component} lane requires Solo ${lane.minimumSolo} or later, not ${version}.`);
      }
      if (values['solo-tarball'] && !commit) {
        throw invalid('The local-only solo-tarball option requires its explicit 40-character solo-version source SHA.');
      }
    }
    const cluster = values['cluster-name'] || 'solo-cluster';
    if (cluster !== 'solo-cluster' && !/^solo-tck-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cluster)) {
      throw invalid('Local cluster-name must start with solo-tck- and contain lowercase letters, digits and hyphens.');
    }
    for (const name of Object.values(VERSION_INPUTS)) {
      if (values[name] && !/^v?\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?$/.test(values[name])) {
        throw invalid(`Invalid ${name}: ${values[name]}`);
      }
    }
    return {...values, 'solo-version': version, cluster, unreleased: commit};
  }

  // Since Solo 0.98.0 (#6415) a rejected input exits with 2. In the solo lane the caller supplies only Solo, and the
  // kit's own deploy inputs are the contract, so a rejection names the candidate. Solo never deletes its Kind
  // cluster, and kind removes one it failed to create, so a deploy that left no cluster failed before any candidate
  // pod existed. Otherwise only pod evidence names the candidate: an SDK rejection during Solo startup does not prove
  // whether the SDK or Solo is wrong.
  static classifyDeploy(error, notReady, clusterExists = true, lane) {
    if (error.exitCode === 2) {
      return lane === 'solo' ? 'candidate' : 'invalid';
    }
    if (!clusterExists) {
      return 'environment';
    }
    return notReady?.candidate ? 'candidate' : 'unknown';
  }

  static redact(text, secrets = []) {
    let result = String(text);
    for (const secret of secrets.filter(Boolean)) {
      result = result.split(secret).join('<REDACTED>');
    }
    return result
      .replaceAll(/302e020100300506032b657004220420[\da-f]{64}/gi, '<REDACTED_TEST_KEY>')
      .replaceAll(
        /((?:privateKey|ed25519PrivateKey|ecdsaPrivateKey|operatorKey)["']?\s*[:=]\s*["']?)[\da-f]{32,}/gi,
        '$1<REDACTED_TEST_KEY>',
      )
      .replaceAll(
        /((?:--ed25519-private-key|--ecdsa-private-key|--operator-key)[=\s]+)(?:0x)?[\da-f]{32,}/gi,
        '$1<REDACTED_TEST_KEY>',
      );
  }

  static complete(result, watchFailure) {
    if (result.incomplete) {
      throw new Failure('unknown', 'An interrupted run cannot pass');
    }
    if (watchFailure) {
      throw watchFailure;
    }
    const reportOnly = result.reportOnly ?? [];
    if (!PROBES.every(id => reportOnly.includes(id) || result.probes[id]?.status === 'pass')) {
      throw new Failure('kit', 'Cannot pass: at least one required probe did not pass.');
    }
  }

  // The probe a failure in the probes or load stage is charged to when nothing recorded it. A failed account setup
  // outside the installed-candidate lanes is not a probe: the result records it as `sdk.setup`, and P5-P8 stay unreached.
  static unattributedProbe(result, stage) {
    if (result.sdk?.setup?.status === 'fail' || Object.values(result.probes).some(probe => probe.status === 'fail')) {
      return;
    }
    return stage === 'load' ? 'P8' : 'P7';
  }

  static #xml(text) {
    return (
      String(text)
        // XML 1.0 forbids these control characters even when escaped.
        // eslint-disable-next-line no-control-regex
        .replaceAll(/[\u0000-\u0008\u000B-\u001F]/g, '')
        .replaceAll(
          /[&<>"']/g,
          character => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'})[character],
        )
    );
  }

  static junit(result) {
    const lane = result.lane ?? UNKNOWN_LANE;
    const reportOnly = result.reportOnly ?? [];
    let failures = 0;
    let skipped = 0;
    // Account setup outside the installed-candidate lanes is reported as its own case when it ran, so its failure is not lost.
    const setup = result.sdk?.setup;
    const cases = [...(setup ? ['setup'] : []), ...PROBES].map(id => {
      const probe = id === 'setup' ? setup : result.probes[id];
      let content = '';
      if (probe?.status === 'fail' && reportOnly.includes(id)) {
        // A report-only probe must not read as passed, nor fail the suite.
        skipped++;
        content = `<skipped message="Report-only probe failed: ${Contract.#xml(probe.message)}"/>`;
      } else if (probe?.status === 'fail') {
        failures++;
        content = `<failure message="${Contract.#xml(probe.message)}"/>`;
      } else if (!probe) {
        skipped++;
        content = '<skipped message="Not reached; overall run failed"/>';
      }
      return `<testcase classname="solo-tck.${lane}" name="${id}" time="${(probe?.milliseconds || 0) / 1000}">${content}</testcase>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="Solo TCK ${lane}" tests="${cases.length}" failures="${failures}" skipped="${skipped}">${cases.join('')}</testsuite>\n`;
  }
}
