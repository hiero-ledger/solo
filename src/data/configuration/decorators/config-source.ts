// SPDX-License-Identifier: Apache-2.0

import {type ConfigSource as ConfigurationSource} from '../spi/config-source.js';
import {type ObjectMapper} from '../../mapper/api/object-mapper.js';

export type ConfigSourceConstructor = new (mapper: ObjectMapper) => ConfigurationSource;

/** Class annotation for configuration sources contributed by imported modules. */
export class ConfigSource {
  private static readonly constructors: Set<ConfigSourceConstructor> = new Set();

  public static register(this: void, source: ConfigSourceConstructor): void {
    ConfigSource.constructors.add(source);
  }

  public static registered(): ConfigSourceConstructor[] {
    return [...ConfigSource.constructors];
  }
}
