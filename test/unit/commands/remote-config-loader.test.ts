// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {beforeEach, describe, it} from 'mocha';
import sinon, {type SinonStub} from 'sinon';
import {type RemoteConfigRuntimeStateApi} from '../../../src/business/runtime-state/api/remote-config-runtime-state-api.js';
import {Deployment} from '../../../src/business/runtime-state/config/local/deployment.js';
import {type LocalConfigRuntimeState} from '../../../src/business/runtime-state/config/local/local-config-runtime-state.js';
import {Flags} from '../../../src/commands/flags.js';
import {RemoteConfigLoader} from '../../../src/commands/remote-config-loader.js';
import {ConfigManager} from '../../../src/core/config-manager.js';
import {RemoteConfigContextUnavailableError} from '../../../src/core/errors/classes/internal/remote-config-context-unavailable-error.js';
import {type SoloLogger} from '../../../src/core/logging/solo-logger.js';
import {DeploymentSchema} from '../../../src/data/schema/model/local/deployment-schema.js';
import {type K8Factory} from '../../../src/integration/kube/k8-factory.js';
import {NamespaceName} from '../../../src/types/namespace/namespace-name.js';
import {type ArgvStruct} from '../../../src/types/aliases.js';

describe('RemoteConfigLoader', (): void => {
  let load: SinonStub;
  let command: RemoteConfigLoader;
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
    command = new RemoteConfigLoader(
      {loadAndValidate: load} as unknown as RemoteConfigRuntimeStateApi,
      configManager,
      localConfig,
      {} as K8Factory,
      logger,
    );
  });

  const buildLoader: (deploymentByName: (name: string) => unknown, k8Factory: K8Factory) => RemoteConfigLoader = (
    deploymentByName: (name: string) => unknown,
    k8Factory: K8Factory,
  ): RemoteConfigLoader => {
    const logger: SoloLogger = {debug: sinon.stub(), warn: sinon.stub()} as unknown as SoloLogger;
    const manager: ConfigManager = new ConfigManager(logger);
    const localConfig: LocalConfigRuntimeState = {
      configuration: {deploymentByName, clusterRefs: new Map<string, string>()},
    } as unknown as LocalConfigRuntimeState;
    return new RemoteConfigLoader(
      {loadAndValidate: load} as unknown as RemoteConfigRuntimeStateApi,
      manager,
      localConfig,
      k8Factory,
      logger,
    );
  };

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

  it('prompts for the single local deployment and records it in argv and config when none is set', async (): Promise<void> => {
    const argv: ArgvStruct = {_: ['network', 'deploy'], $0: 'solo'};

    await command.loadAndValidate(argv);

    expect(configManager.getFlag(Flags.deployment)).to.equal('demo');
    expect(argv).to.include({deployment: 'demo', namespace: 'demo-ns'});
    expect(load.firstCall.args[0]).to.deep.include({deployment: 'demo', namespace: NamespaceName.of('demo-ns')});
  });

  it('falls back to the current kube context when the deployment has no cluster mapping', async (): Promise<void> => {
    const k8Factory: K8Factory = {
      default: (): unknown => ({
        clusters: (): unknown => ({
          readCurrent: (): string => {
            throw new Error('no current cluster');
          },
        }),
        contexts: (): unknown => ({readCurrent: (): string => 'fallback-context'}),
      }),
    } as unknown as K8Factory;
    const loader: RemoteConfigLoader = buildLoader(
      (): unknown => ({clusters: {get: (): undefined => undefined}, namespace: 'demo-ns'}),
      k8Factory,
    );
    const argv: ArgvStruct = {_: ['network', 'deploy'], deployment: 'demo', namespace: 'explicit-ns'};

    await loader.loadAndValidate(argv);

    expect(argv.context).to.equal('fallback-context');
  });

  it('throws RemoteConfigContextUnavailableError when no context can be resolved', async (): Promise<void> => {
    const k8Factory: K8Factory = {
      default: (): unknown => ({
        clusters: (): unknown => ({
          readCurrent: (): string => {
            throw new Error('no current cluster');
          },
        }),
        contexts: (): unknown => ({readCurrent: (): undefined => undefined}),
      }),
    } as unknown as K8Factory;
    const loader: RemoteConfigLoader = buildLoader(
      (): unknown => ({clusters: {get: (): undefined => undefined}, namespace: 'demo-ns'}),
      k8Factory,
    );
    const argv: ArgvStruct = {_: ['network', 'deploy'], deployment: 'demo', namespace: 'explicit-ns'};

    await expect(loader.loadAndValidate(argv)).to.be.rejectedWith(RemoteConfigContextUnavailableError);
    expect(load.called).to.equal(false);
  });
});
