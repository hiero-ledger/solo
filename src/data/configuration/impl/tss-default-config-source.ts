// SPDX-License-Identifier: Apache-2.0

import {ConfigSource} from '../decorators/config-source.js';
import {DefaultConfigSource} from './default-config-source.js';
import {TssSchema} from '../../schema/model/solo/tss-schema.js';
import {type SoloConfigSchema} from '../../schema/model/solo/solo-config-schema.js';

/** Supplies TSS and WRAPS defaults from their schema. */
@ConfigSource.register
export class TssDefaultConfigSource extends DefaultConfigSource {
  protected defaults(): Pick<SoloConfigSchema, 'tss'> {
    return {tss: new TssSchema()};
  }
}
