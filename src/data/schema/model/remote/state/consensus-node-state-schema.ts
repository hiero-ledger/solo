// SPDX-License-Identifier: Apache-2.0

import {Exclude, Expose} from 'class-transformer';
import {BaseStateSchema, type ComponentStateFields} from './base-state-schema.js';
import {PriorityMapping} from '../../../../../types/index.js';

@Exclude()
export class ConsensusNodeStateSchema extends BaseStateSchema {
  @Expose()
  public blockNodeMap: PriorityMapping[];

  @Expose()
  public externalBlockNodeMap: PriorityMapping[];

  public constructor(
    fields?: Partial<ComponentStateFields>,
    blockNodeMap?: PriorityMapping[],
    externalBlockNodeMap?: PriorityMapping[],
  ) {
    super(fields);
    this.blockNodeMap = blockNodeMap || [];
    this.externalBlockNodeMap = externalBlockNodeMap || [];
  }
}
