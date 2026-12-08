// SPDX-License-Identifier: Apache-2.0

import {Exclude, Expose} from 'class-transformer';
import {BaseStateSchema, type ComponentStateFields} from './base-state-schema.js';

@Exclude()
export class ExplorerStateSchema extends BaseStateSchema {
  @Expose()
  public version: string;

  public constructor(fields?: Partial<ComponentStateFields>, version?: string) {
    super(fields);
    this.version = version;
  }
}
