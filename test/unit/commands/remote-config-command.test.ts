// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {beforeEach, describe, it} from 'mocha';
import sinon, {type SinonStub} from 'sinon';
import {type RemoteConfigRuntimeStateApi} from '../../../src/business/runtime-state/api/remote-config-runtime-state-api.js';
import {Deployment} from '../../../src/business/runtime-state/config/local/deployment.js';
import {type LocalConfigRuntimeState} from '../../../src/business/runtime-state/config/local/local-config-runtime-state.js';
import {Flags} from '../../../src/commands/flags.js';
import {RemoteConfigCommand} from '../../../src/commands/remote-config-command.js';
import {ConfigManager} from '../../../src/core/config-manager.js';
import {type SoloLogger} from '../../../src/core/logging/solo-logger.js';
import {DeploymentSchema} from '../../../src/data/schema/model/local/deployment-schema.js';
import {type K8Factory} from '../../../src/integration/kube/k8-factory.js';
import {NamespaceName} from '../../../src/types/namespace/namespace-name.js';
import {type ArgvStruct} from '../../../src/types/aliases.js';

describe('RemoteConfigCommand', (): void => {
  let load: SinonStub;
  let command: RemoteConfigCommand;
  let configManager: ConfigManager;

  beforeEach((): void => {
    load = sinon.stub().resolves();
    const logger: SoloLogger = {debug: sinon.stub(), warn: sinon.stub()} as unknown as SoloLogger;
    configManager = new ConfigManager(logger);
    const deployment: Deployment = new Deployment(new DeploymentSchema('demo', 'demo-ns', ['cluster-a']));
    const localConfig: LocalConfigRuntimeState = {
      configuration: {
        deployments: [deployment],
        deploymentByName: (): Deployment => deployment,
        clusterRefs: new Map([['cluster-a', 'demo-context']]),
      },
    } as unknown as LocalConfigRuntimeState;
    command = new RemoteConfigCommand(
      {loadAndValidate: load} as unknown as RemoteConfigRuntimeStateApi,
      configManager,
      localConfig,
      {} as K8Factory,
      logger,
    );
  });

  it('sends resolved targeting and masked history to the runtime, including inferred flags', async (): Promise<void> => {
    const argv: ArgvStruct = {
      _: ['mirror', 'node', 'add'],
      [Flags.operatorKey.name]: 'private-value',
      [Flags.soloChartVersion.name]: '3.2.1',
      $0: 'solo',
    };
    await command.loadAndValidate(argv, true, false);

    expect(argv).to.include({deployment: 'demo', namespace: 'demo-ns', context: 'demo-context'});
    expect(load.firstCall.args).to.deep.equal([
      {
        deployment: 'demo',
        namespace: NamespaceName.of('demo-ns'),
        context: 'demo-context',
        commandHistory:
          'mirror node add --operator-key *** --solo-chart-version 3.2.1 --deployment demo --namespace demo-ns --context demo-context',
        chartVersion: '3.2.1',
        validate: true,
        skipConsensusNodesValidation: false,
      },
    ]);
  });

  it('keeps the explicit namespace and inferred context even when a load without validation fails', async (): Promise<void> => {
    configManager.setFlag(Flags.namespace, 'middleware-default');
    const argv: ArgvStruct = {_: ['network', 'destroy'], deployment: 'demo', namespace: 'explicit-ns'};
    load.rejects(new Error('unavailable'));
    await expect(command.loadAndValidate(argv, false)).to.be.rejectedWith('unavailable');

    expect(argv.context).to.equal('demo-context');
    expect(configManager.getFlag(Flags.namespace)).to.deep.equal(NamespaceName.of('explicit-ns'));
    expect(load.firstCall.args[0]).to.deep.include({
      namespace: NamespaceName.of('explicit-ns'),
      context: 'demo-context',
      commandHistory: '',
      validate: false,
    });
  });
});
