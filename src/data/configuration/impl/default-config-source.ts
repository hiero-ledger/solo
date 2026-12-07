// SPDX-License-Identifier: Apache-2.0

import {type ObjectMapper} from '../../mapper/api/object-mapper.js';
import {LayeredConfigSource} from './layered-config-source.js';
import {type Refreshable} from '../spi/refreshable.js';

/** Built-in defaults contributed by a Solo module. */
export abstract class DefaultConfigSource extends LayeredConfigSource implements Refreshable {
  public constructor(mapper: ObjectMapper) {
    super(undefined, mapper);
  }

  public get name(): string {
    return this.constructor.name;
  }

  public get ordinal(): number {
    return 0;
  }

  public async refresh(): Promise<void> {
    await this.load();
  }

  public async load(): Promise<void> {
    this.loadProperties(await this.defaults(), (): string => `Defaults from '${this.name}'`);
  }

  protected abstract defaults(): object | Promise<object>;
}
