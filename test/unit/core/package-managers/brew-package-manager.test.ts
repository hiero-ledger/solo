// SPDX-License-Identifier: Apache-2.0

import path from 'node:path';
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

  it('installs the regular formula when it supplies the pin', async (): Promise<void> => {
    const runStub: SinonStub = sinon.stub(ShellRunner.prototype, 'run').resolves([]);
    runStub.onFirstCall().resolves(['{"formulae":[{"versions":{"stable":"6.2.0"}}]}']);

    await new BrewPackageManager().installPinnedPackage('podman', '6.2.0');

    expect(runStub.callCount).to.equal(2);
    expect(runStub.secondCall.args[1]).to.deep.equal(['install', 'podman']);
    expect(runStub.secondCall.args[2].environmentVariablesToAppend.HOMEBREW_NO_AUTO_UPDATE).to.equal('1');
  });

  it('replaces an extracted formula on retry and links the historical keg', async (): Promise<void> => {
    const runStub: SinonStub = sinon.stub(ShellRunner.prototype, 'run').resolves([]);
    runStub.onFirstCall().resolves(['{"formulae":[{"versions":{"stable":"6.3.0"}}]}']);
    runStub.withArgs('brew', ['tap']).resolves(['solo/pinned']);

    await new BrewPackageManager().installPinnedPackage('podman', '6.2.0');

    const calls: string[] = runStub.getCalls().map((call: sinon.SinonSpyCall): string => call.args[1].join(' '));
    expect(calls).to.include('extract --force --version=6.2.0 podman solo/pinned');
    expect(calls.slice(-2)).to.deep.equal([
      'install solo/pinned/podman@6.2.0',
      'link --force solo/pinned/podman@6.2.0',
    ]);
  });

  it('links an already installed versioned keg without extracting again', async (): Promise<void> => {
    const runStub: SinonStub = sinon.stub(ShellRunner.prototype, 'run').resolves([]);
    runStub.onFirstCall().resolves(['{"formulae":[{"versions":{"stable":"6.3.0"}}]}']);
    runStub.onSecondCall().resolves(['podman@6.2.0 6.2.0']);

    await new BrewPackageManager().installPinnedPackage('podman', '6.2.0');

    expect(runStub.callCount).to.equal(3);
    expect(runStub.thirdCall.args[1]).to.deep.equal(['link', '--force', 'solo/pinned/podman@6.2.0']);
  });
});
