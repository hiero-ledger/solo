// SPDX-License-Identifier: Apache-2.0

import {Exclude, Expose} from 'class-transformer';
import {BaseStateSchema, type ComponentStateFields} from './base-state-schema.js';
import {NodeId} from '../../../../../types/aliases.js';

@Exclude()
export class RelayNodeStateSchema extends BaseStateSchema {
  @Expose()
  public consensusNodeIds: number[];

  public constructor(fields?: Partial<ComponentStateFields>, consensusNodeIds?: NodeId[]) {
    super(fields);
    this.consensusNodeIds = consensusNodeIds;
  }
}
