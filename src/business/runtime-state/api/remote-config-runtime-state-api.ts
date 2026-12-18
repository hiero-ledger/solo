// SPDX-License-Identifier: Apache-2.0

import {type RemoteConfigLoadOptions} from './remote-config-load-options.js';
import {
  type ClusterReferenceName,
  type ClusterReferences,
  type ClusterScope,
  type Context,
  type DeploymentName,
  type Optional,
} from '../../../types/index.js';
import {type NamespaceName} from '../../../types/namespace/namespace-name.js';
import {type ConfigMap} from '../../../integration/kube/resources/config-map/config-map.js';
import {type NodeAlias, type NodeAliases} from '../../../types/aliases.js';
import {type LedgerPhase} from '../../../data/schema/model/remote/ledger-phase.js';
import {type ConsensusNode} from '../../../core/model/consensus-node.js';
import {type ComponentFactoryApi} from '../../../core/config/remote/api/component-factory-api.js';
import {type RemoteConfig} from '../config/remote/remote-config.js';
import {type ComponentTypes} from '../../../core/config/remote/enumerations/component-types.js';
import {type SemanticVersion} from '../../utils/semantic-version.js';
import {type DeploymentPhase} from '../../../data/schema/model/remote/deployment-phase.js';

export interface RemoteConfigRuntimeStateApi {
  configuration?: RemoteConfig;

  getClusterRefs(scope?: ClusterScope): ClusterReferences;
  getContexts(scope?: ClusterScope): Context[];
  getConsensusNodes(): ConsensusNode[];
  deleteComponents(): Promise<void>;
  getNamespace(): NamespaceName;
  getLeaseContext(): Context;

  isLoaded(): boolean;
  unload(): void;
  load(namespace?: NamespaceName, context?: Context): Promise<void>;
  persist(): Promise<void>;

  create(
    command: string,
    ledgerPhase: LedgerPhase,
    nodeAliases: NodeAliases,
    namespace: NamespaceName,
    deployment: DeploymentName,
    clusterReference: ClusterReferenceName,
    context: Context,
    dnsBaseDomain: string,
    dnsConsensusNodePattern: string,
    chartVersion?: string,
  ): Promise<void>;

  createFromExisting(
    namespace: NamespaceName,
    clusterReference: ClusterReferenceName,
    deployment: DeploymentName,
    componentFactory: ComponentFactoryApi,
    dnsBaseDomain: string,
    dnsConsensusNodePattern: string,
    existingClusterContext: Context,
    command: string,
    nodeAliases: NodeAliases,
  ): Promise<void>;

  addCommandToHistory(command: string): void;
  createConfigMap(namespace: NamespaceName, context: Context): Promise<ConfigMap>;

  remoteConfigExists(namespace: NamespaceName, context: Context): Promise<boolean>;
  populateFromExisting(namespace: NamespaceName, context: Context): Promise<void>;

  loadAndValidate(options: RemoteConfigLoadOptions): Promise<void>;

  extractContextFromConsensusNodes(nodeAlias: NodeAlias): Optional<string>;

  updateComponentVersion(type: ComponentTypes, version: SemanticVersion<string>): void;

  getComponentVersion(type: ComponentTypes): SemanticVersion<string>;

  getComponentPhasesMap(): Map<ComponentTypes, DeploymentPhase>;
}
