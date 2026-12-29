// SPDX-License-Identifier: Apache-2.0

import {SoloErrors} from '../../../core/errors/solo-errors.js';
import {type ConfigSource} from '../spi/config-source.js';
import {type ObjectMapper} from '../../mapper/api/object-mapper.js';
import {type StorageBackend} from '../../backend/api/storage-backend.js';
import {Forest} from '../../key/lexer/forest.js';
import {ConfigurationError} from '../api/configuration-error.js';
import {type ClassConstructor} from '../../../business/utils/class-constructor.type.js';
import {type LexerLeafNode} from '../../key/lexer/lexer-leaf-node.js';
import {type LexerInternalNode} from '../../key/lexer/lexer-internal-node.js';
import {plainToInstance} from 'class-transformer';
import {ReflectAssist} from '../../../business/utils/reflect-assist.js';
import {type Node} from '../../key/lexer/node.js';
import {DeclaredTypeCoercer} from '../../key/declared-type-coercer.js';
import {ConfigKeyFormatter} from '../../key/config-key-formatter.js';
import {type KeyFormatter} from '../../key/key-formatter.js';

export abstract class LayeredConfigSource implements ConfigSource {
  /**
   * The forest model of the configuration keys and values.
   * @protected
   */
  protected forest: Forest;

  /** Dotted paths this source cannot supply. A path also excludes its descendants. */
  protected readonly excludedKeys: readonly string[] = [];

  protected constructor(
    public readonly backend: StorageBackend | undefined,
    protected readonly mapper: ObjectMapper,
    public readonly prefix?: string,
  ) {
    if (!mapper) {
      throw new SoloErrors.internal.argumentGuard('ObjectMapper is required');
    }
  }

  public abstract get name(): string;
  public abstract get ordinal(): number;

  public asBoolean(key: string): boolean | null {
    const stringValue: string = this.forest.valueFor(key);

    if (!stringValue || stringValue.trim().length === 0) {
      return null;
    }

    const value: unknown = ReflectAssist.coerce(stringValue);
    if (typeof value === 'boolean') {
      return value as boolean;
    } else if (typeof value === 'string') {
      return value === 'true';
    } else if (typeof value === 'number') {
      return value !== 0;
    } else if (typeof value === 'object') {
      if (value === null || value === undefined) {
        return null;
      }
      return true;
    }

    throw new ConfigurationError('value is not a boolean');
  }

  public asNumber(key: string): number | null {
    const stringValue: string = this.forest.valueFor(key);

    if (!stringValue || stringValue.trim().length === 0) {
      return null;
    }

    const value: unknown = ReflectAssist.coerce(stringValue);
    if (typeof value === 'number') {
      return value as number;
    } else if (typeof value === 'object' && (value === null || value === undefined)) {
      return null;
    }

    throw new ConfigurationError('value is not a number');
  }

  public asObject<T>(cls: ClassConstructor<T>, key?: string): T {
    if (!cls) {
      throw new ConfigurationError('class constructor is required');
    }

    if (!this.forest) {
      return null;
    }

    try {
      let object: object = null;

      if (key) {
        const node: Node = this.forest.nodeFor(key);

        if (!node) {
          return null;
        }

        object = node.isLeaf()
          ? (DeclaredTypeCoercer.readLeafValue(node.path(), (node as LexerLeafNode).value) as object)
          : (node as LexerInternalNode).toObject();
      } else {
        object = this.forest.toObject();
      }

      return this.mapper.fromObject(cls, object);
    } catch (error) {
      throw new ConfigurationError('Failed to convert value to object', error);
    }
  }

  public asObjectArray<T extends Array<T>>(cls: ClassConstructor<T>, key: string): T[] {
    if (!cls) {
      throw new ConfigurationError('class constructor is required');
    }

    if (!key) {
      throw new ConfigurationError('key is required');
    }

    const node: Node = this.forest.nodeFor(key);
    if (!node) {
      return null;
    }

    if (!node.isArray()) {
      throw new ConfigurationError('value is not an array');
    }

    try {
      const objectArray: object[] = (node as LexerInternalNode).toObject() as object[];
      return plainToInstance(cls, objectArray);
    } catch (error) {
      throw new ConfigurationError('Failed to convert value to object array', error);
    }
  }

  public asString(key: string): string | null {
    return this.forest.valueFor(key) || null;
  }

  public asStringArray(key: string): string[] | null {
    if (!key) {
      throw new ConfigurationError('key is required');
    }

    const node: Node = this.forest.nodeFor(key);
    if (!node) {
      return null;
    }

    if (!node.isArray()) {
      throw new ConfigurationError('value is not an array');
    }

    try {
      return (node as LexerInternalNode).toObject() as string[];
    } catch (error) {
      throw new ConfigurationError('Failed to convert value to object array', error);
    }
  }

  public properties(): Map<string, string> {
    return new Map<string, string>(this.forest.toFlatMap());
  }

  public propertyNames(): Set<string> {
    return new Set(this.forest.toFlatMap().keys());
  }

  protected loadProperties(data: object, originFor: (key: string) => string): void {
    const flattened: Map<string, string> = this.mapper.toFlatKeyMap(data);
    this.removeExcludedKeys(flattened);
    DeclaredTypeCoercer.coerce(flattened, originFor);
    this.forest = Forest.from(flattened);
  }

  protected removeExcludedKeys(data: Map<string, string>): string[] {
    const removed: string[] = [];
    if (this.excludedKeys.length === 0) {
      return removed;
    }

    for (const key of data.keys()) {
      if (this.isExcludedKey(key)) {
        data.delete(key);
        removed.push(key);
      }
    }
    return removed;
  }

  protected isExcludedKey(key: string): boolean {
    const formatter: KeyFormatter = ConfigKeyFormatter.instance();
    const normalizedKey: string = formatter.normalize(key).toLowerCase();
    return this.excludedKeys.some((excludedKey: string): boolean => {
      const path: string = formatter.normalize(excludedKey).toLowerCase();
      // An ancestor supplied as a single value can carry the excluded path inside it.
      return (
        normalizedKey === path ||
        normalizedKey.startsWith(path + formatter.separator) ||
        path.startsWith(normalizedKey + formatter.separator)
      );
    });
  }

  public abstract load(): Promise<void>;
}
