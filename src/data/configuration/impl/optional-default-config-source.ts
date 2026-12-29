// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import {LayeredModelConfigSource} from './layered-model-config-source.js';
import {YamlFileStorageBackend} from '../../backend/impl/yaml-file-storage-backend.js';
import {type Refreshable} from '../spi/refreshable.js';
import {type SchemaDefinition} from '../../schema/migration/api/schema-definition.js';
import {type ObjectMapper} from '../../mapper/api/object-mapper.js';
import {PathEx} from '../../../business/utils/path-ex.js';

/** Operator overrides from an optional YAML file such as `~/.solo/solo-config.yaml`. */
export class OptionalDefaultConfigSource<T extends object> extends LayeredModelConfigSource<T> implements Refreshable {
  private readonly filePath: string;

  public constructor(fileName: string, basePath: string, schema: SchemaDefinition<T>, mapper: ObjectMapper) {
    // The storage backend requires the directory even on a fresh install without an operator file.
    fs.mkdirSync(basePath, {recursive: true});
    super(fileName, schema, new YamlFileStorageBackend(basePath), mapper);
    this.filePath = PathEx.join(basePath, fileName);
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

  public override async load(): Promise<void> {
    if (!fs.existsSync(this.filePath)) {
      this.modelData = await this.schema.transform({});
      this.loadProperties(this.modelData, (): string => `Config file '${this.key}'`);
      return;
    }
    await super.load();
  }
}
