// SPDX-License-Identifier: Apache-2.0

import {createHash} from 'node:crypto';
import {createReadStream, lstatSync, readFileSync, readdirSync, statSync} from 'node:fs';
import path from 'node:path';
import {Failure, LANES} from './contract.mjs';
import {Processes} from './process.mjs';

// Raise only with a new manifest shape; schema version 1 is design §4.1.
export const COMPANION_SCHEMA_VERSION = 1;
// Every module image Solo expands a Mirror Node image prefix into; the archive must hold all of them.
export const MIRROR_NODE_MODULES = ['importer', 'grpc', 'rest', 'rest-java', 'web3', 'monitor'];
// Modules Solo's one-shot Mirror Node runs; the monitor stays off with the pinger.
export const MIRROR_NODE_RUNNING_MODULES = ['importer', 'grpc', 'rest', 'rest-java', 'web3'];
// Artifact fields and Falcon wiring per companion type (design §4.1).
export const COMPANIONS = {
  'consensus-node': {
    required: ['buildPath'],
    optional: [],
    section: 'setup',
    versionFlag: 'consensus-node-version',
    versionPrefix: 'v',
  },
  'mirror-node': {
    required: ['image', 'archive', 'chartDir'],
    optional: [],
    section: 'mirrorNode',
    versionFlag: 'mirror-node-version',
    versionPrefix: 'v',
    chartFlag: 'mirror-node-chart-dir',
    // Solo installs this chart from inside the chart directory it is given.
    chart: 'hedera-mirror',
  },
  'block-node': {
    // Without a chart folder Solo installs the published chart at the per-run version, which no release carries;
    // --chart-version is the same Solo setting as --block-node-version, so it cannot pin a released chart instead.
    required: ['image', 'archive', 'chartDir'],
    optional: [],
    section: 'blockNode',
    versionFlag: 'block-node-version',
    versionPrefix: '',
    chartFlag: 'block-node-chart-dir',
    // Solo installs this chart from inside the chart directory it is given.
    chart: 'block-node-server',
    // The pods of Solo's block node release, by the label Solo selects them with.
    workloads: {'block-node': {'app.kubernetes.io/instance': 'block-node-1'}},
  },
  relay: {
    // Without a chart folder Solo installs the published chart at the per-run version, which no release carries.
    required: ['image', 'archive', 'chartDir'],
    optional: [],
    section: 'relayNode',
    versionFlag: 'relay-version',
    versionPrefix: '',
    chartFlag: 'relay-chart-dir',
    // Solo installs this chart from inside the chart directory it is given.
    chart: 'hedera-json-rpc',
    // The umbrella chart's two workloads, the HTTP relay and the WebSocket server, both running the one image.
    workloads: {
      relay: {'app.kubernetes.io/instance': 'relay-1', 'app.kubernetes.io/name': 'relay'},
      ws: {'app.kubernetes.io/instance': 'relay-1', 'app.kubernetes.io/name': 'ws'},
    },
  },
};
// The candidate inputs that carry a candidate's artifacts, by manifest field.
const CANDIDATE_FIELDS = {
  image: 'candidate-image',
  archive: 'candidate-archive',
  chartDir: 'candidate-chart-dir',
  buildPath: 'candidate-build-path',
};
// Where Solo installs a local consensus node build inside each node pod's root container.
export const CONSENSUS_NODE_DATA = '/opt/hgcapp/services-hedera/HapiApp2.0/data';
// The container a local consensus node build runs in, and the label of the pods that hold it.
export const CONSENSUS_NODE_CONTAINER = {labels: {'solo.hedera.com/type': 'network-node'}, name: 'root-container'};

const VERSION = /^\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)?$/;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const COMMIT = /^[\da-f]{40}$/;
// A tagged image reference without a digest, following the Docker reference grammar.
const IMAGE = /^[a-z\d]+(?:[._-][a-z\d]+)*(?::\d+)?(?:\/[a-z\d]+(?:(?:[._]|__|-+)[a-z\d]+)*)*:\w[\w.-]{0,127}$/;

export class Companions {
  // `subject` names the input that was rejected: the manifest, or the lane's own candidate inputs.
  static #invalid(message, subject = 'companion-builds') {
    return new Failure('invalid', `Invalid ${subject}: ${message}`);
  }

  // A companion Solo was handed but did not run names Solo (design §10.2); a candidate that is not running is the
  // failed identity check of design §7.1, which names the candidate.
  static #unobserved(companion, detail) {
    return companion.role === 'candidate'
      ? new Failure('candidate', `The ${companion.component} candidate was not observed running: ${detail}`, {
          probe: 'P3',
        })
      : new Failure('solo', `Supplied ${companion.component} companion was never observed running: ${detail}`, {
          probe: 'P3',
        });
  }

  // A kubectl failure says nothing about the companion, so it is reported as the environment's.
  static async #kubectl(arguments_, timeout, action, runtime) {
    try {
      return await Processes.command('kubectl', arguments_, {...runtime, timeout});
    } catch (error) {
      if (runtime.signal?.aborted) {
        throw error;
      }
      throw new Failure('environment', `Cannot ${action}: ${error.message}`, {probe: 'P3', cause: error});
    }
  }

  static #object(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  static #fields(value, allowed, label) {
    if (!Companions.#object(value)) {
      throw Companions.#invalid(`${label} must be a JSON object`);
    }
    const unknown = Object.keys(value).filter(key => !allowed.includes(key));
    if (unknown.length > 0) {
      throw Companions.#invalid(
        `${label} has unknown field(s) ${unknown.join(', ')}; allowed: ${allowed.join(', ')}. ` +
          'The manifest is not a passthrough for Helm values or CLI flags.',
      );
    }
  }

  static #directory(directory) {
    try {
      return statSync(directory).isDirectory();
    } catch {
      return false; /* A missing path is reported as a missing artifact by the caller. */
    }
  }

  static async #sha256(file) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) {
      hash.update(chunk);
    }
    return hash.digest('hex');
  }

  // Same line format as sha256sum, so a digest can be reproduced from its file list.
  static #digest(files) {
    const lines = Object.entries(files)
      .toSorted(([left], [right]) => (left < right ? -1 : 1))
      .map(([name, hash]) => `${hash}  ${name}\n`);
    return createHash('sha256').update(lines.join('')).digest('hex');
  }

  // Same tag rule as Solo: a colon after the last slash starts the tag, so a registry port is never a tag.
  static #split(image) {
    const name = image.split('@', 1)[0];
    const colon = name.lastIndexOf(':');
    return colon > name.lastIndexOf('/')
      ? {repository: name.slice(0, colon), tag: name.slice(colon + 1)}
      : {repository: name, tag: ''};
  }

  static images(component, image, modules = MIRROR_NODE_MODULES) {
    if (component !== 'mirror-node') {
      return [image];
    }
    const {repository, tag} = Companions.#split(image);
    return modules.map(module => `${repository}-${module}:${tag}`);
  }

  static async #buildPath(directory, label, subject) {
    const jars = {};
    for (const folder of ['apps', 'lib']) {
      const location = path.join(directory, folder);
      const names = Companions.#directory(location)
        ? readdirSync(location).filter(name => name.endsWith('.jar') && statSync(path.join(location, name)).isFile())
        : [];
      if (names.length === 0) {
        throw Companions.#invalid(`${label}.buildPath ${directory} has no ${folder}/*.jar`, subject);
      }
      for (const name of names) {
        jars[`${folder}/${name}`] = await Companions.#sha256(path.join(location, name));
      }
    }
    return {path: directory, sha256: Companions.#digest(jars), jars};
  }

  static async #chartDirectory(directory, chart, label, subject) {
    if (!Companions.#directory(directory)) {
      throw Companions.#invalid(`${label}.chartDir ${directory} is not a directory`, subject);
    }
    if (chart && !statSync(path.join(directory, chart, 'Chart.yaml'), {throwIfNoEntry: false})?.isFile()) {
      throw Companions.#invalid(`${label}.chartDir ${directory} has no ${chart}/Chart.yaml`, subject);
    }
    const files = {};
    for (const name of readdirSync(directory, {recursive: true})) {
      if (lstatSync(path.join(directory, name)).isFile()) {
        files[name.split(path.sep).join('/')] = await Companions.#sha256(path.join(directory, name));
      }
    }
    return {path: directory, sha256: Companions.#digest(files), files: Object.keys(files).length};
  }

  static async #archive(file, images, label, subject, runtime) {
    if (!statSync(file, {throwIfNoEntry: false})?.isFile()) {
      throw Companions.#invalid(`${label}.archive ${file} is not a file`, subject);
    }
    let tags;
    try {
      const manifest = JSON.parse(await Processes.command('tar', ['-xOf', file, 'manifest.json'], runtime));
      tags = manifest.flatMap(entry => entry.RepoTags ?? []);
    } catch (error) {
      if (runtime.signal?.aborted) {
        throw error;
      }
      throw Companions.#invalid(`${label}.archive ${file} is not a docker save archive: ${error.message}`, subject);
    }
    const missing = images.filter(image => !tags.includes(image));
    if (missing.length > 0) {
      throw Companions.#invalid(
        `${label}.archive ${file} does not hold ${missing.join(', ')}` +
          (images.length > 1 ? '; Mirror Node archives must hold the full module set' : ''),
        subject,
      );
    }
    return {path: file, sha256: await Companions.#sha256(file)};
  }

  static #image(entry, label, subject) {
    if (!IMAGE.test(entry.image)) {
      throw Companions.#invalid(`${label}.image ${entry.image} is not a tagged image reference`, subject);
    }
    const {repository, tag} = Companions.#split(entry.image);
    if (tag !== entry.version) {
      throw Companions.#invalid(`${label}.image tag ${tag} must equal version ${entry.version}`, subject);
    }
    if (entry.component === 'mirror-node' && MIRROR_NODE_MODULES.some(module => repository.endsWith(`-${module}`))) {
      throw Companions.#invalid(
        `${label}.image must be the prefix Solo expands into every Mirror Node module image`,
        subject,
      );
    }
    return {reference: entry.image, images: Companions.images(entry.component, entry.image)};
  }

  static async #entry(entry, label, base, runtime, subject) {
    const definition = COMPANIONS[entry.component];
    const artifacts = {};
    for (const field of definition.required) {
      if (entry[field] === undefined) {
        throw Companions.#invalid(`${label} is missing artifact ${field}`, subject);
      }
    }
    for (const field of [...definition.required, ...definition.optional]) {
      if (entry[field] !== undefined && (typeof entry[field] !== 'string' || !entry[field].trim())) {
        throw Companions.#invalid(`${label}.${field} must be a non-empty string`, subject);
      }
    }
    if (entry.buildPath !== undefined) {
      artifacts.buildPath = await Companions.#buildPath(path.resolve(base, entry.buildPath), label, subject);
    }
    if (entry.image !== undefined) {
      artifacts.image = Companions.#image(entry, label, subject);
      artifacts.archive = await Companions.#archive(
        path.resolve(base, entry.archive),
        artifacts.image.images,
        label,
        subject,
        runtime,
      );
    }
    if (entry.chartDir !== undefined) {
      artifacts.chartDir = await Companions.#chartDirectory(
        path.resolve(base, entry.chartDir),
        definition.chart,
        label,
        subject,
      );
    }
    return {
      component: entry.component,
      version: entry.version,
      source: entry.source && {repository: entry.source.repository, commit: entry.source.commit},
      // The kit cannot see the caller's checkout; it verifies what ran, not what it was built from.
      sourceShaVerified: false,
      artifacts,
    };
  }

  // The lane's own candidate, validated as its manifest entry would be (design §4.1 candidate inputs).
  // Its paths resolve against the working directory, as the caller's workspace paths do.
  static async candidate(component, options, runtime = {}) {
    const subject = 'candidate inputs';
    const version = options['candidate-version'];
    if (!VERSION.test(version)) {
      throw Companions.#invalid(`candidate-version ${version} must be a semver version`, subject);
    }
    const entry = {component, version};
    for (const [field, input] of Object.entries(CANDIDATE_FIELDS)) {
      if (options[input] !== undefined) {
        entry[field] = options[input];
      }
    }
    // A caller's workflow identifies the candidate's source; the kit records it but cannot verify it.
    if (process.env.GITHUB_REPOSITORY && process.env.GITHUB_SHA) {
      entry.source = {repository: process.env.GITHUB_REPOSITORY, commit: process.env.GITHUB_SHA};
    }
    return {
      role: 'candidate',
      ...(await Companions.#entry(entry, 'candidate', process.cwd(), runtime, subject)),
    };
  }

  static async load(file, lane, overrides = {}, runtime = {}) {
    const manifestPath = path.resolve(file);
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      throw Companions.#invalid(`cannot read ${manifestPath}: ${error.message}`);
    }
    Companions.#fields(manifest, ['schemaVersion', 'components'], 'manifest');
    if (manifest.schemaVersion !== COMPANION_SCHEMA_VERSION) {
      throw Companions.#invalid(
        `unsupported schemaVersion ${JSON.stringify(manifest.schemaVersion)}; supported: ${COMPANION_SCHEMA_VERSION}`,
      );
    }
    if (!Array.isArray(manifest.components) || manifest.components.length === 0) {
      throw Companions.#invalid('components must be a non-empty array');
    }
    const seen = new Set();
    for (const [index, entry] of manifest.components.entries()) {
      const label = `components[${index}]`;
      if (!Companions.#object(entry) || !Object.hasOwn(COMPANIONS, entry.component)) {
        throw Companions.#invalid(
          `${label} has unsupported component ${JSON.stringify(entry?.component)}; supported: ${Object.keys(COMPANIONS).join(', ')}`,
        );
      }
      const definition = COMPANIONS[entry.component];
      Companions.#fields(
        entry,
        ['component', 'source', 'version', ...definition.required, ...definition.optional],
        label,
      );
      if (entry.component === lane) {
        throw Companions.#invalid(`${label} is the ${lane} candidate; supply it through the candidate inputs`);
      }
      if (seen.has(entry.component)) {
        throw Companions.#invalid(`${label} duplicates component ${entry.component}`);
      }
      seen.add(entry.component);
      // A companion outside its lane's topology could never run.
      if (!LANES[lane]?.companions.includes(entry.component)) {
        throw Companions.#invalid(`the ${lane} lane does not deploy ${entry.component}`);
      }
      if (overrides[definition.versionFlag]) {
        throw Companions.#invalid(
          `--${definition.versionFlag} overrides ${entry.component}, which the manifest already supplies`,
        );
      }
      Companions.#fields(entry.source, ['repository', 'commit'], `${label}.source`);
      if (typeof entry.source.repository !== 'string' || !REPOSITORY.test(entry.source.repository)) {
        throw Companions.#invalid(`${label}.source.repository must be owner/name`);
      }
      if (typeof entry.source.commit !== 'string' || !COMMIT.test(entry.source.commit)) {
        throw Companions.#invalid(`${label}.source.commit must be a full 40-character commit SHA`);
      }
      if (typeof entry.version !== 'string' || !VERSION.test(entry.version)) {
        throw Companions.#invalid(`${label}.version must be a semver version`);
      }
    }
    const base = path.dirname(manifestPath);
    const components = [];
    for (const [index, entry] of manifest.components.entries()) {
      components.push(await Companions.#entry(entry, `components[${index}]`, base, runtime));
    }
    return {manifest: {path: manifestPath, sha256: await Companions.#sha256(manifestPath)}, components};
  }

  // Falcon section keys and top-level flags for the supplied companions; the manifest adds nothing else.
  static falcon(components, laneSections = {}) {
    const sections = structuredClone(laneSections);
    const flags = [];
    for (const {component, version, artifacts} of components) {
      const definition = COMPANIONS[component];
      const section = (sections[definition.section] ??= {});
      if (artifacts.buildPath) {
        section['--local-build-path'] = artifacts.buildPath.path;
      }
      if (artifacts.image) {
        section['--component-image'] = artifacts.image.reference;
        section['--component-image-archive'] = artifacts.archive.path;
      }
      if (artifacts.chartDir) {
        section[`--${definition.chartFlag}`] = artifacts.chartDir.path;
      }
      flags.push(`--${definition.versionFlag}`, `${definition.versionPrefix}${version}`);
    }
    // JSON scalars are valid YAML, so paths and references cannot change the document's structure.
    const values = Object.entries(sections)
      .map(
        ([name, keys]) =>
          `${name}:\n${Object.entries(keys)
            .map(([key, value]) => `  ${key}: ${JSON.stringify(value)}\n`)
            .join('')}`,
      )
      .join('');
    return {values, flags};
  }

  // Hashes only the jars that exist, so a missing build reaches compareJars instead of failing the exec.
  static hashScript(directory = CONSENSUS_NODE_DATA) {
    return (
      `cd ${directory} 2>/dev/null || exit 0; files=; ` +
      'for file in apps/*.jar lib/*.jar; do if [ -f "$file" ]; then files="$files $file"; fi; done; ' +
      'if [ -z "$files" ]; then exit 0; fi; ' +
      // Same tool fallback as Solo's saved-state hashing; each prints `<hex>  <file>` or `<hex> *<file>`.
      'if command -v sha256sum >/dev/null; then sha256sum $files; ' +
      'elif command -v shasum >/dev/null; then shasum -a 256 $files; ' +
      'else openssl dgst -sha256 -r $files; fi'
    );
  }

  static parseChecksums(output) {
    const files = {};
    for (const line of output.split('\n').filter(Boolean)) {
      const match = /^([\da-f]{64}) [ *](.+)$/.exec(line.trim());
      if (!match) {
        throw new Failure('kit', `Unexpected checksum output: ${line}`, {probe: 'P3'});
      }
      files[match[2]] = match[1];
    }
    return files;
  }

  static #sample(names) {
    return names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');
  }

  // A candidate build whose jars differ is the candidate's failed identity check; a companion's is Solo's.
  static compareJars(expected, observed, pod, role = 'companion') {
    const missing = Object.keys(expected).filter(name => !Object.hasOwn(observed, name));
    const extra = Object.keys(observed).filter(name => !Object.hasOwn(expected, name));
    const changed = Object.keys(expected).filter(
      name => Object.hasOwn(observed, name) && observed[name] !== expected[name],
    );
    const differences = [
      missing.length > 0 && `missing ${Companions.#sample(missing)}`,
      extra.length > 0 && `unexpected ${Companions.#sample(extra)}`,
      changed.length > 0 && `different ${Companions.#sample(changed)}`,
    ].filter(Boolean);
    if (differences.length > 0) {
      throw Companions.#unobserved(
        {component: 'consensus-node', role},
        `${pod} jars differ from buildPath: ${differences.join('; ')}`,
      );
    }
  }

  static #label(containers) {
    return containers.map(container => `${container.pod}/${container.name}`).join(', ');
  }

  // The workload an application container belongs to, as its chart labels its pod: a Mirror Node module by its
  // component label, a Relay or Block Node workload by the release labels Solo selects it with.
  static #workload(component, pod, container) {
    if (container.init) {
      return;
    }
    if (component === 'mirror-node') {
      return MIRROR_NODE_MODULES.includes(pod.component) ? pod.component : undefined;
    }
    return Object.entries(COMPANIONS[component].workloads).find(([, labels]) =>
      Object.entries(labels).every(([key, value]) => pod.labels?.[key] === value),
    )?.[0];
  }

  static observeImages(companion, pods) {
    const {component, artifacts} = companion;
    const mirror = component === 'mirror-node';
    const expected = new Map(artifacts.image.images.map(image => [Companions.#split(image).repository, image]));
    // A workload is identified by the labels its chart sets, not by its image, so every replica of it is checked, even
    // one running a release image from another registry. Any other container counts only when it runs one of the
    // candidate's repositories in a Ready pod.
    const containers = pods.flatMap(pod =>
      pod.containers
        .map(container => ({
          pod: pod.name,
          podReady: pod.ready,
          workload: Companions.#workload(component, pod, container),
          ...container,
        }))
        .filter(
          container => container.workload || (pod.ready && expected.has(Companions.#split(container.image).repository)),
        ),
    );
    const workloadImage = workload =>
      mirror ? Companions.images(component, artifacts.image.reference, [workload])[0] : artifacts.image.reference;
    const fallback = containers.filter(
      container =>
        container.image !==
        (container.workload
          ? workloadImage(container.workload)
          : expected.get(Companions.#split(container.image).repository)),
    );
    if (fallback.length > 0) {
      throw Companions.#unobserved(
        companion,
        `${Companions.#label(fallback)} ran ${[...new Set(fallback.map(container => container.image))].join(', ')} instead; there is no release fallback`,
      );
    }
    const pulled = containers.filter(container => container.imagePullPolicy !== 'Never');
    if (pulled.length > 0) {
      throw Companions.#unobserved(
        companion,
        `${Companions.#label(pulled)} may pull instead of using the loaded archive (imagePullPolicy is not Never)`,
      );
    }
    if (mirror) {
      // Solo turns the monitor off with the pinger (design §12 step 5), so a deployed monitor fails P3. The candidate's
      // own chart is the only change from a released deployment; for a companion nothing names the cause.
      const monitor = containers.filter(
        container =>
          container.workload === 'monitor' || Companions.#split(container.image).repository.endsWith('-monitor'),
      );
      if (monitor.length > 0) {
        throw new Failure(
          companion.role === 'candidate' ? 'candidate' : 'unknown',
          `The ${companion.component} ${companion.role === 'candidate' ? 'candidate' : 'companion'} runs the monitor ` +
            `(${Companions.#label(monitor)}), which Solo turns off with the pinger`,
          {probe: 'P3'},
        );
      }
    }
    // Only a running, ready application container in a Ready pod proves its module serves; an importer that already
    // exited, or an init container using a module image, does not.
    const serving = containers.filter(
      container => !container.init && container.podReady && container.running && container.ready,
    );
    // Every workload must serve: each running Mirror Node module, or each workload of a Relay or Block Node release.
    const workloads = mirror ? MIRROR_NODE_RUNNING_MODULES : Object.keys(COMPANIONS[component].workloads);
    const missing = workloads
      .filter(workload => !serving.some(container => container.workload === workload))
      .map(workload => (mirror ? workloadImage(workload) : `the ${workload} workload`));
    if (missing.length > 0) {
      throw Companions.#unobserved(companion, `no running, Ready application container runs ${missing.join(', ')}`);
    }
    return {
      containers: containers.map(({pod, name, image, imageID}) => ({pod, container: name, image, imageID})),
      // Kept for schema version 1: a passing P3 has proven the monitor is off.
      ...(mirror && {monitorRunning: false}),
    };
  }

  static async #observeJars(companion, runtime) {
    const listing = JSON.parse(
      await Companions.#kubectl(
        [
          'get',
          'pods',
          '-n',
          'solo-tck',
          '-l',
          Object.entries(CONSENSUS_NODE_CONTAINER.labels)
            .map(([key, value]) => `${key}=${value}`)
            .join(','),
          '-o',
          'json',
        ],
        10_000,
        'list the consensus node pods',
        runtime,
      ),
    );
    const names = listing.items.map(item => item.metadata.name);
    if (names.length === 0) {
      throw Companions.#unobserved(companion, 'no consensus node pod exists');
    }
    const pods = [];
    for (const name of names) {
      const output = await Companions.#kubectl(
        [
          'exec',
          '-n',
          'solo-tck',
          name,
          '-c',
          CONSENSUS_NODE_CONTAINER.name,
          '--',
          'sh',
          '-c',
          Companions.hashScript(),
        ],
        60_000,
        `hash the jars in ${name}`,
        runtime,
      );
      const observed = Companions.parseChecksums(output);
      Companions.compareJars(companion.artifacts.buildPath.jars, observed, name, companion.role);
      pods.push({pod: name, sha256: Companions.#digest(observed)});
    }
    return {pods};
  }

  // Proves every supplied companion and image-built candidate ran its supplied artifact. A companion never observed
  // fails as solo, a candidate as candidate.
  static async observe(components, pods, runtime) {
    for (const companion of components) {
      companion.observed = companion.artifacts.buildPath
        ? await Companions.#observeJars(companion, runtime)
        : Companions.observeImages(companion, pods);
    }
  }
}
