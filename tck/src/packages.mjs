// SPDX-License-Identifier: Apache-2.0

import {createHash} from 'node:crypto';
import {readFileSync, readdirSync, realpathSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Failure, PACKAGES} from './contract.mjs';
import {Processes} from './process.mjs';

export class Packages {
  static integrity(file) {
    return `sha512-${createHash('sha512').update(readFileSync(file)).digest('base64')}`;
  }

  static async packSolo(checkout, destination, runtime) {
    // npm 10 can run prepare even with ignore-scripts, polluting --json output.
    await Processes.command('npm', ['pack', '--ignore-scripts', '--pack-destination', destination], {
      ...runtime,
      cwd: checkout,
    });
    const files = readdirSync(destination).filter(filename => filename.endsWith('.tgz'));
    if (files.length !== 1) {
      throw new Failure('kit', 'Solo pack must produce exactly one tarball in its fresh destination');
    }
    return path.join(destination, files[0]);
  }

  // An `npm pack` tarball of Solo: the solo lane's candidate, or the local-only --solo-tarball.
  static async solo(tarball, input, runtime) {
    const file = path.resolve(tarball);
    let metadata;
    try {
      metadata = JSON.parse(await Processes.command('tar', ['-xOf', file, 'package/package.json'], runtime));
    } catch (error) {
      throw new Failure('invalid', `${input} is not a readable npm package: ${error.message}`, {cause: error});
    }
    if (metadata.name !== '@hiero-ledger/solo') {
      throw new Failure('invalid', `${input} is not a Solo package`);
    }
    return {file, version: metadata.version, integrity: Packages.integrity(file)};
  }

  // The solo lane's P3 (design §7.2): the installed Solo is the candidate's version, and its single copy in the lock
  // carries the candidate tarball's integrity.
  static soloIdentity(directory, candidate) {
    const lock = JSON.parse(readFileSync(path.join(directory, 'package-lock.json'), 'utf8'));
    const copies = Object.entries(lock.packages).filter(([key]) => key.endsWith('node_modules/@hiero-ledger/solo'));
    if (copies.length !== 1 || copies[0][1].integrity !== candidate.integrity) {
      throw new Failure(
        'candidate',
        `Solo must contain exactly one copy of the candidate tarball (${candidate.integrity}).`,
      );
    }
    const installed = path.join(directory, 'node_modules/@hiero-ledger/solo');
    const version = JSON.parse(readFileSync(path.join(installed, 'package.json'), 'utf8')).version;
    if (version !== candidate.version) {
      throw new Failure('candidate', `Installed Solo is ${version}, not the candidate ${candidate.version}.`);
    }
    // Solo's build copies its package.json into dist/, so the binary's nearest package root is not the installation.
    const binary = path.relative(realpathSync(installed), realpathSync(path.join(directory, 'node_modules/.bin/solo')));
    if (binary.startsWith('..') || path.isAbsolute(binary)) {
      throw new Failure('candidate', 'The solo binary does not run the installed candidate.');
    }
    return {version, integrity: copies[0][1].integrity, location: copies[0][0]};
  }

  static async candidates(directory, runtime) {
    const packages = {};
    try {
      for (const filename of readdirSync(directory).filter(file => file.endsWith('.tgz'))) {
        const file = realpathSync(path.resolve(directory, filename));
        const metadata = JSON.parse(await Processes.command('tar', ['-xOf', file, 'package/package.json'], runtime));
        if (!PACKAGES.includes(metadata.name)) {
          throw new Error(`Unexpected package ${metadata.name}`);
        }
        if (packages[metadata.name]) {
          throw new Error(`Multiple tarballs for ${metadata.name}`);
        }
        if (!/^\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)?$/.test(metadata.version)) {
          throw new Error(`Invalid version for ${metadata.name}`);
        }
        packages[metadata.name] = {file, version: metadata.version, integrity: Packages.integrity(file)};
      }
      for (const name of PACKAGES) {
        if (!packages[name]) {
          throw new Error(`Missing tarball for ${name}`);
        }
      }
    } catch (error) {
      throw new Failure('invalid', `Invalid candidate-packages: ${error.message}`, {cause: error});
    }
    return packages;
  }

  static async install(directory, solo, packages, runtime) {
    writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify(
        {
          private: true,
          dependencies: {'@hiero-ledger/solo': solo},
          overrides: Object.fromEntries(Object.entries(packages).map(([name, value]) => [name, `file:${value.file}`])),
        },
        null,
        2,
      ),
    );
    await Processes.command('npm', ['install', '--no-audit', '--no-fund'], {...runtime, cwd: directory});
  }

  static #packageRoot(file, name) {
    for (
      let directory = path.dirname(file);
      directory !== path.dirname(directory);
      directory = path.dirname(directory)
    ) {
      const metadata = path.join(directory, 'package.json');
      try {
        if (JSON.parse(readFileSync(metadata, 'utf8')).name === name) {
          return realpathSync(directory);
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      }
    }
    throw new Failure('candidate', `No ${name} package root for ${file}`);
  }

  static async identity(directory, packages, runtime) {
    const lock = JSON.parse(readFileSync(path.join(directory, 'package-lock.json'), 'utf8'));
    const evidence = [];
    for (const [name, candidate] of Object.entries(packages)) {
      const copies = Object.entries(lock.packages).filter(([key]) => key.endsWith(`node_modules/${name}`));
      if (copies.length !== 1 || copies[0][1].integrity !== candidate.integrity) {
        throw new Failure(
          'candidate',
          `Solo must contain exactly one copy of the ${name} candidate tarball (${candidate.integrity}).`,
        );
      }
      evidence.push({name, version: copies[0][1].version, integrity: copies[0][1].integrity, location: copies[0][0]});
    }
    const {required, imported, soloVersion} = await Packages.sdk(directory, runtime);
    const expected = realpathSync(path.join(directory, 'node_modules/@hiero-ledger/sdk'));
    for (const file of [required, imported]) {
      if (Packages.#packageRoot(file, '@hiero-ledger/sdk') !== expected) {
        throw new Failure('candidate', `Solo resolves the wrong SDK: ${file}`);
      }
    }
    return {packages: evidence, required, imported, soloVersion};
  }

  // The SDK Solo's own `require` and `import` resolve. Outside the js-sdk lane it is the probe SDK: the one the
  // selected Solo release ships, so it is pinned by the Solo version rather than chosen by the caller.
  static async sdk(directory, runtime) {
    const solo = path.join(directory, 'node_modules/@hiero-ledger/solo');
    const required = createRequire(path.join(solo, 'package.json')).resolve('@hiero-ledger/sdk');
    const resolved = await Processes.command(
      process.execPath,
      ['--input-type=module', '--eval', 'console.log(import.meta.resolve("@hiero-ledger/sdk"))'],
      {...runtime, cwd: solo},
    );
    const imported = fileURLToPath(resolved.trim());
    return {
      required,
      imported,
      version: JSON.parse(
        readFileSync(path.join(Packages.#packageRoot(imported, '@hiero-ledger/sdk'), 'package.json'), 'utf8'),
      ).version,
      soloVersion: JSON.parse(readFileSync(path.join(solo, 'package.json'), 'utf8')).version,
    };
  }
}
