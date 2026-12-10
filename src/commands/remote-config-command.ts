// SPDX-License-Identifier: Apache-2.0

import {inject, injectable} from 'tsyringe-neo';
import {InjectTokens} from '../core/dependency-injection/inject-tokens.js';
import {patchInject} from '../core/dependency-injection/container-helper.js';
import {type RemoteConfigRuntimeStateApi} from '../business/runtime-state/api/remote-config-runtime-state-api.js';
import {type LocalConfigRuntimeState} from '../business/runtime-state/config/local/local-config-runtime-state.js';
import {type Deployment} from '../business/runtime-state/config/local/deployment.js';
import {type ConfigManager} from '../core/config-manager.js';
import {SoloErrors} from '../core/errors/solo-errors.js';
import {type SoloLogger} from '../core/logging/solo-logger.js';
import {promptTheUserForDeployment} from '../core/resolvers.js';
import {type K8Factory} from '../integration/kube/k8-factory.js';
import {type ArgvStruct} from '../types/aliases.js';
import {
  type ClusterReferenceName,
  type Context,
  type DeploymentName,
  type NamespaceNameAsString,
} from '../types/index.js';
import {Flags as flags} from './flags.js';

/** Resolves command-line defaults before loading remote deployment state. */
@injectable()
export class RemoteConfigCommand {
  public constructor(
    @inject(InjectTokens.RemoteConfigRuntimeState) private readonly remoteConfig: RemoteConfigRuntimeStateApi,
    @inject(InjectTokens.ConfigManager) private readonly configManager: ConfigManager,
    @inject(InjectTokens.LocalConfigRuntimeState) private readonly localConfig: LocalConfigRuntimeState,
    @inject(InjectTokens.K8Factory) private readonly k8Factory: K8Factory,
    @inject(InjectTokens.SoloLogger) private readonly logger: SoloLogger,
  ) {
    this.remoteConfig = patchInject(remoteConfig, InjectTokens.RemoteConfigRuntimeState, this.constructor.name);
    this.configManager = patchInject(configManager, InjectTokens.ConfigManager, this.constructor.name);
    this.localConfig = patchInject(localConfig, InjectTokens.LocalConfigRuntimeState, this.constructor.name);
    this.k8Factory = patchInject(k8Factory, InjectTokens.K8Factory, this.constructor.name);
    this.logger = patchInject(logger, InjectTokens.SoloLogger, this.constructor.name);
  }

  public async loadAndValidate(
    argv: ArgvStruct,
    validate: boolean = true,
    skipConsensusNodesValidation: boolean = true,
  ): Promise<void> {
    await this.setDefaultNamespaceAndDeploymentIfNotSet(argv);
    this.setDefaultContextIfNotSet();
    // A later configManager.update(argv) must retain the resolved context, even when loading fails.
    argv[flags.context.name] ||= this.configManager.getFlag<Context>(flags.context);

    await this.remoteConfig.loadAndValidate({
      deployment: this.configManager.getFlag(flags.deployment),
      namespace: this.configManager.getFlag(flags.namespace),
      context: this.configManager.getFlag(flags.context),
      commandHistory: validate ? `${argv._?.join(' ')} ${flags.stringifyArgv(argv)}`.trimEnd() : '',
      chartVersion: argv[flags.soloChartVersion.name] as string | undefined,
      validate,
      skipConsensusNodesValidation,
    });
  }

  private async setDefaultNamespaceAndDeploymentIfNotSet(argv: ArgvStruct): Promise<void> {
    let namespaceFromConfig: NamespaceNameAsString = this.configManager.getFlag(flags.namespace);
    let deploymentName: DeploymentName = this.configManager.getFlag(flags.deployment);
    const deploymentFromArgv: DeploymentName = argv[flags.deployment.name] as DeploymentName;
    const namespaceFromArgv: NamespaceNameAsString = argv[flags.namespace.name] as NamespaceNameAsString;

    // Keep config manager in sync when deployment/namespace are resolved directly in argv by caller logic.
    if (!deploymentName && deploymentFromArgv) {
      this.configManager.setFlag(flags.deployment, deploymentFromArgv);
      deploymentName = deploymentFromArgv;
    }

    // Keep config manager in sync when namespace is resolved directly in argv by caller logic.
    // argv takes precedence over the default namespace that middleware may have set from kubectl context.
    if (namespaceFromArgv) {
      this.configManager.setFlag(flags.namespace, namespaceFromArgv);
      namespaceFromConfig = namespaceFromArgv;
    }

    if (namespaceFromConfig && deploymentName) {
      return;
    }

    if (!deploymentName) {
      deploymentName = await promptTheUserForDeployment(this.configManager, undefined, this.localConfig);
      // TODO: Fix once we have the DataManager,
      //       without this the user will be prompted a second time for the deployment
      argv[flags.deployment.name] = deploymentName;
      this.logger.warn(
        `Deployment name not found in flags or local config, setting it in argv and config manager to: ${deploymentName}`,
      );
      this.configManager.setFlag(flags.deployment, deploymentName);
    }

    // TODO: Current quick fix for commands where namespace is not passed
    const currentDeployment: Deployment = this.localConfig.configuration.deploymentByName(deploymentName);

    const namespace: NamespaceNameAsString = currentDeployment.namespace;

    this.logger.warn(`Namespace not found in flags, setting it to: ${namespace}`);
    this.configManager.setFlag(flags.namespace, namespace);
    argv[flags.namespace.name] = namespace;
  }

  private setDefaultContextIfNotSet(): void {
    if (this.configManager.hasFlag(flags.context)) {
      return;
    }

    let context: Context;
    try {
      context = this.getContextForFirstCluster();
    } catch {
      context = this.k8Factory.default().contexts().readCurrent();
    }

    if (!context) {
      throw new SoloErrors.internal.remoteConfigContextUnavailable();
    }

    this.logger.warn(`Context not found in flags, setting it to: ${context}`);
    this.configManager.setFlag(flags.context, context);
  }

  private getContextForFirstCluster(): Context {
    const deploymentName: DeploymentName = this.configManager.getFlag(flags.deployment);

    const clusterReference: ClusterReferenceName =
      this.localConfig.configuration.deploymentByName(deploymentName)?.clusters?.get(0)?.toString() ??
      this.k8Factory.default().clusters().readCurrent();

    const context: Context = this.localConfig.configuration.clusterRefs.get(clusterReference)?.toString();

    this.logger.debug(`Using context ${context} for cluster ${clusterReference} for deployment ${deploymentName}`);

    return context;
  }
}
