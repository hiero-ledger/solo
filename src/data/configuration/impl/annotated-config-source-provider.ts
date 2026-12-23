// SPDX-License-Identifier: Apache-2.0

import {type ConfigSource as ConfigurationSource} from '../spi/config-source.js';
import {type ObjectMapper} from '../../mapper/api/object-mapper.js';
import {ConfigSource, type ConfigSourceConstructor} from '../decorators/config-source.js';

/** Creates fresh instances from the source classes registered by their modules. */
export class AnnotatedConfigSourceProvider {
  public static createSources(mapper: ObjectMapper): ConfigurationSource[] {
    return ConfigSource.registered().map((source: ConfigSourceConstructor): ConfigurationSource => new source(mapper));
  }
}
