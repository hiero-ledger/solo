// SPDX-License-Identifier: Apache-2.0

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {type SinonStub} from 'sinon';
import sinon from 'sinon';
import {expect} from 'chai';
import {describe, it, afterEach} from 'mocha';
import {BrewPackageManager} from '../../../../src/core/package-managers/brew-package-manager.js';
import {ShellRunner} from '../../../../src/core/shell-runner.js';
import {SubprocessEnvironment} from '../../../../src/core/subprocess-environment.js';

describe('BrewPackageManager', (): void => {
  afterEach((): void => {
    sinon.restore();
    SubprocessEnvironment.resetForTesting();
  });

  it('install registers the brew shellenv variables and PATH directories as session state', async (): Promise<void> => {
    const previousPath: string = process.env.PATH ?? '';
    const previousHomebrewPrefix: string | undefined = process.env.HOMEBREW_PREFIX;
    const runStub: SinonStub = sinon
      .stub(ShellRunner.prototype, 'run')
      .callsFake(async (_command: string, arguments_: string[] = []): Promise<string[]> => {
        if (arguments_[0] === 'shellenv') {
          return [
            'export HOMEBREW_PREFIX="/home/linuxbrew/.linuxbrew";',
            'export PATH="/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin${PATH+:$PATH}";',
          ];
        }
        return [];
      });

    const packageManager: BrewPackageManager = new BrewPackageManager();
    const available: boolean = await packageManager.install();

    expect(available).to.be.true;
    expect(runStub.called).to.be.true;
    expect(SubprocessEnvironment.sessionVariable('HOMEBREW_PREFIX')).to.equal('/home/linuxbrew/.linuxbrew');
    expect(SubprocessEnvironment.currentPath()).to.equal(
      ['/home/linuxbrew/.linuxbrew/bin', '/home/linuxbrew/.linuxbrew/sbin', previousPath].join(path.delimiter),
    );
    // The global process environment must remain untouched.
    expect(process.env.PATH).to.equal(previousPath);
    expect(process.env.HOMEBREW_PREFIX).to.equal(previousHomebrewPrefix);
  });

  it('installs the published bottle from the pinned formula and can retry a partial download', async (): Promise<void> => {
    const tapDirectory: string = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-pinned-tap-'));
    const tap: string = 'solo/pinned-podman-6-2-0';
    const formulaPath: string = path.join(tapDirectory, 'Formula', 'podman.rb');
    let attempts: number = 0;
    const run: SinonStub = sinon
      .stub(ShellRunner.prototype, 'run')
      .callsFake(async (command: string, arguments_: string[] = []): Promise<string[]> => {
        if (command === 'curl') {
          expect(arguments_.at(-1)).to.equal(
            'https://raw.githubusercontent.com/Homebrew/homebrew-core/revision/Formula/p/podman.rb',
          );
          const destination: string = arguments_[arguments_.indexOf('--output') + 1];
          fs.writeFileSync(destination, 'formula with upstream bottle checksums');
          if (++attempts === 1) {
            throw new Error('interrupted download');
          }
        }
        return [tapDirectory];
      });
    try {
      const manager: BrewPackageManager = new BrewPackageManager();
      await expect(manager.installPinnedPackage('podman', '6.2.0', 'revision')).to.be.rejectedWith(
        'interrupted download',
      );
      expect(fs.existsSync(formulaPath)).to.be.false;
      await manager.installPinnedPackage('podman', '6.2.0', 'revision');
      expect(fs.readFileSync(formulaPath, 'utf8')).to.equal('formula with upstream bottle checksums');
      expect(run.lastCall.args[1]).to.deep.equal(['install', '--force-bottle', `${tap}/podman`]);
      expect(fs.readdirSync(tapDirectory)).to.deep.equal(['Formula']);
    } finally {
      fs.rmSync(tapDirectory, {recursive: true, force: true});
    }
  });
});
