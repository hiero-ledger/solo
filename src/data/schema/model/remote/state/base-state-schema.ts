// SPDX-License-Identifier: Apache-2.0

import {Exclude, Expose, Transform, type TransformFnParams} from 'class-transformer';
import {Transformations} from '../../utils/transformations.js';
import {type DeploymentPhase} from '../deployment-phase.js';
import {
  type ClusterReferenceName,
  type ComponentId,
  type NamespaceNameAsString,
  type PortForwardConfig,
} from '../../../../../types/index.js';

export type ComponentStateFields = Pick<
  BaseStateSchema,
  'id' | 'namespace' | 'cluster' | 'phase' | 'portForwardConfigs'
>;

@Exclude()
export class BaseStateSchema {
  public id: ComponentId;
  public namespace: NamespaceNameAsString;
  public cluster: ClusterReferenceName;
  public phase: DeploymentPhase;
  public portForwardConfigs: PortForwardConfig[];

  public constructor(fields?: Partial<ComponentStateFields>) {
    this.persistedMetadata = fields;
  }

  // Remote ConfigMap YAML stores the shared fields under metadata.
  @Expose({name: 'metadata'})
  @Transform((parameters: TransformFnParams): ComponentStateFields => {
    const metadata: ComponentStateFields = parameters.value;
    if (metadata?.phase === undefined || metadata.phase === null) {
      return metadata;
    }

    return {
      ...metadata,
      phase: Transformations.DeploymentPhase({...parameters, value: metadata.phase}) as DeploymentPhase,
    };
  })
  private get persistedMetadata(): ComponentStateFields {
    const {id, namespace, cluster, phase, portForwardConfigs} = this;
    return {id, namespace, cluster, phase, portForwardConfigs};
  }

  private set persistedMetadata(fields: Partial<ComponentStateFields>) {
    if (fields) {
      const {id, namespace, cluster, phase, portForwardConfigs} = fields;
      this.id = id;
      this.namespace = namespace;
      this.cluster = cluster;
      this.phase = phase;
      this.portForwardConfigs = portForwardConfigs;
    }
  }
}
