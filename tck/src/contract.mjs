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
// Each lane's candidate inputs, the companion override it may not take (its own component) and its topology.
export const LANES = {
  'js-sdk': {inputs: ['candidate-packages'], explorer: false},
  'mirror-node': {
    inputs: ['candidate-version', 'candidate-image', 'candidate-archive', 'candidate-chart-dir'],
    ownVersion: 'mirror-node-version',
    explorer: true,
  },
  // The candidate is Solo itself, so no Solo release is selected and the supported list does not apply.
  solo: {inputs: ['candidate-solo'], ownVersion: 'solo-version', explorer: false},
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
            'consensus-node-version',
            'mirror-node-version',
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
    const soloLane = values.component === 'solo';
    if (soloLane && values['solo-tarball']) {
      throw invalid('--solo-tarball would override the solo candidate; the lane always installs candidate-solo.');
    }
    const version = soloLane ? undefined : values['solo-version'] || policy.default;
    const commit = typeof version === 'string' && /^[0-9a-f]{40}$/.test(version);
    if (!soloLane && !commit && !policy.supported.includes(version)) {
      throw invalid(
        `Unsupported Solo ${version ?? '(no default yet)'}. Supported: ${policy.supported.join(', ') || 'none; use an explicit Solo commit SHA during development'}.`,
      );
    }
    if (values['solo-tarball'] && !commit) {
      throw invalid('The local-only solo-tarball option requires its explicit 40-character solo-version source SHA.');
    }
    const cluster = values['cluster-name'] || 'solo-cluster';
    if (cluster !== 'solo-cluster' && !/^solo-tck-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cluster)) {
      throw invalid('Local cluster-name must start with solo-tck- and contain lowercase letters, digits and hyphens.');
    }
    for (const name of ['consensus-node-version', 'mirror-node-version']) {
      if (values[name] && !/^v?\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?$/.test(values[name])) {
        throw invalid(`Invalid ${name}: ${values[name]}`);
      }
    }
    return {...values, 'solo-version': version, cluster, unreleased: commit};
  }

  // Since Solo 0.98.0 (#6415) a rejected input exits with 2. Solo never deletes its Kind cluster, and kind removes
  // one it failed to create, so a deploy that left no cluster failed before any candidate pod existed. Otherwise
  // only pod evidence names the candidate: an SDK rejection during Solo startup does not prove whether the SDK or
  // Solo is wrong. When Solo is the candidate and parsed none of the caller's inputs (`ownInputs`), rejecting the kit's
  // fixed arguments or its own defaults is the candidate breaking the CLI contract, not a bad input.
  static classifyDeploy(error, notReady, clusterExists = true, ownInputs = false) {
    if (error.exitCode === 2) {
      return ownInputs ? 'candidate' : 'invalid';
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
      .replaceAll(/((?:--ed25519-private-key|--operator-key)[=\s]+)[\da-f]{32,}/gi, '$1<REDACTED_TEST_KEY>');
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
    const cases = PROBES.map(id => {
      const probe = result.probes[id];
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
    return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="Solo TCK ${lane}" tests="8" failures="${failures}" skipped="${skipped}">${cases.join('')}</testsuite>\n`;
  }
}
