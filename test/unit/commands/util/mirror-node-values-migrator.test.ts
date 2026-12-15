// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {describe, it} from 'mocha';

import {MirrorNodeValuesMigrator} from '../../../../src/commands/util/mirror-node-values-migrator.js';

describe('MirrorNodeValuesMigrator', (): void => {
  it('removes embedded Redis settings and preserves legacy block endpoints until their boundary', (): void => {
    const importer: Record<string, unknown> = {
      podAnnotations: {marker: 'preserved'},
      config: {hiero: {mirror: {importer: {block: {nodes: [{host: 'example'}]}}}}},
    };
    const values: Record<string, unknown> = {
      importer: {...importer, env: {CUSTOM: 'keep', SPRING_DATA_REDIS_SENTINEL_NODES: 'mirror-1-redis:26379'}},
      redis: {timeout: 30, sentinel: {enabled: true}},
      db: {owner: {password: 'preserved'}},
    };

    const migrated: Record<string, unknown> = MirrorNodeValuesMigrator.migrateSharedResources(values);
    expect(migrated).to.deep.equal({
      importer: {...importer, env: {CUSTOM: 'keep'}},
      redis: {timeout: 30},
      db: values['db'],
    });
    expect(values).to.have.property('redis');
    expect(MirrorNodeValuesMigrator.migrateBlockNodeEndpoints(migrated)).to.have.nested.property(
      'importer.config.hiero.mirror.importer.block.nodes[0].endpoints[0].host',
      'example',
    );
  });

  describe('migrateBlockNodeEndpoints', (): void => {
    it('moves nodes[].host/port into endpoints[] under both configuration roots', (): void => {
      const values: Record<string, unknown> = {
        importer: {
          config: {
            hiero: {mirror: {importer: {block: {nodes: [{host: 'bn-1', port: 1234, requiresTls: true}]}}}},
            hedera: {mirror: {importer: {block: {nodes: [{host: 'bn-2'}]}}}},
          },
        },
      };

      const migrated: any = MirrorNodeValuesMigrator.migrateBlockNodeEndpoints(values);

      expect(migrated.importer.config.hiero.mirror.importer.block.nodes).to.deep.equal([
        {endpoints: [{host: 'bn-1', port: 1234, requiresTls: true}]},
      ]);
      expect(migrated.importer.config.hedera.mirror.importer.block.nodes).to.deep.equal([
        {endpoints: [{host: 'bn-2'}]},
      ]);
    });

    it('keeps every other install-time value and does not modify its input', (): void => {
      const values: Record<string, unknown> = {
        importer: {
          podAnnotations: {marker: 'x'},
          config: {hiero: {mirror: {importer: {block: {nodes: [{host: 'a'}]}}}}},
        },
        web3: {replicas: 2},
      };
      const original: string = JSON.stringify(values);

      const migrated: any = MirrorNodeValuesMigrator.migrateBlockNodeEndpoints(values);

      expect(migrated.importer.podAnnotations).to.deep.equal({marker: 'x'});
      expect(migrated.web3).to.deep.equal({replicas: 2});
      expect(JSON.stringify(values)).to.equal(original);
    });

    it('leaves nodes already using endpoints[] untouched', (): void => {
      const nodes: object[] = [{endpoints: [{host: 'a', port: 1, requiresTls: false}]}];
      const values: Record<string, unknown> = {
        importer: {config: {hiero: {mirror: {importer: {block: {nodes}}}}}},
      };

      const migrated: any = MirrorNodeValuesMigrator.migrateBlockNodeEndpoints(values);

      expect(migrated.importer.config.hiero.mirror.importer.block.nodes).to.deep.equal(nodes);
    });

    it('drops the stale importer env vars Solo generated for the legacy schema only', (): void => {
      const values: Record<string, unknown> = {
        importer: {
          env: {
            HIERO_MIRROR_IMPORTER_BLOCK_NODES_0_HOST: 'bn',
            HIERO_MIRROR_IMPORTER_BLOCK_NODES_0_PORT: 1,
            SPRING_PROFILES_ACTIVE: 'kubernetes',
          },
        },
      };

      const migrated: any = MirrorNodeValuesMigrator.migrateBlockNodeEndpoints(values);

      expect(migrated.importer.env).to.deep.equal({SPRING_PROFILES_ACTIVE: 'kubernetes'});
    });

    it('preserves downloader settings when block-node integration is enabled', (): void => {
      const values: Record<string, unknown> = {
        importer: {
          env: {HEDERA_MIRROR_IMPORTER_BLOCK_NODES_0_HOST: 'bn', SPRING_PROFILES_ACTIVE: 'blocknode', CUSTOM: 'kept'},
          config: {
            hiero: {
              mirror: {
                importer: {downloader: {record: {enabled: false}, balance: {enabled: false}}},
              },
            },
          },
        },
      };

      const migrated: any = MirrorNodeValuesMigrator.migrateBlockNodeEndpoints(values);

      expect(migrated.importer.env).to.deep.equal({CUSTOM: 'kept'});
      expect(migrated.importer.config.hiero.mirror.importer.downloader).to.deep.equal({
        record: {enabled: false},
        balance: {enabled: false},
      });
    });

    it('drops generated downloader settings when block-node integration is disabled', (): void => {
      const values: Record<string, unknown> = {
        importer: {
          env: {HIERO_MIRROR_IMPORTER_BLOCK_NODES_0_HOST: 'legacy-block-node'},
          config: {
            hiero: {
              mirror: {
                importer: {
                  block: {nodes: [{host: 'legacy-block-node'}]},
                  downloader: {record: {enabled: false}, balance: {enabled: false}},
                },
              },
            },
          },
        },
      };

      const migrated: any = MirrorNodeValuesMigrator.migrateBlockNodeEndpoints(values, true);

      expect(migrated.importer.config.hiero.mirror.importer.downloader).to.deep.equal({record: {}, balance: {}});
    });

    it('preserves a user-configured block source and its disabled downloaders when Solo has no block node', (): void => {
      const downloader: Record<string, {enabled: boolean}> = {record: {enabled: false}, balance: {enabled: false}};
      const values: Record<string, unknown> = {
        importer: {
          env: {SPRING_PROFILES_ACTIVE: 'blocknode'},
          config: {hedera: {mirror: {importer: {block: {enabled: true, nodes: [{host: 'external'}]}, downloader}}}},
        },
      };

      expect(MirrorNodeValuesMigrator.migrateBlockNodeEndpoints(values, true)).to.deep.equal({
        importer: {
          env: {SPRING_PROFILES_ACTIVE: 'blocknode'},
          config: {
            hedera: {
              mirror: {importer: {block: {enabled: true, nodes: [{endpoints: [{host: 'external'}]}]}, downloader}},
            },
          },
        },
      });
    });

    it('keeps downloader settings when no legacy block-node values identify them as generated', (): void => {
      const values: Record<string, unknown> = {
        importer: {
          config: {
            hiero: {
              mirror: {
                importer: {downloader: {record: {enabled: false}, balance: {enabled: false}}},
              },
            },
          },
        },
      };

      const migrated: any = MirrorNodeValuesMigrator.migrateBlockNodeEndpoints(values, true);

      expect(migrated.importer.config.hiero.mirror.importer.downloader).to.deep.equal({
        record: {enabled: false},
        balance: {enabled: false},
      });
    });

    it('drops generated downloader settings when legacy block-node environment values identify them', (): void => {
      const values: Record<string, unknown> = {
        importer: {
          env: {HIERO_MIRROR_IMPORTER_BLOCK_NODES_0_HOST: 'legacy-block-node'},
          config: {
            hiero: {
              mirror: {
                importer: {downloader: {record: {enabled: false}, balance: {enabled: false}}},
              },
            },
          },
        },
      };

      const migrated: any = MirrorNodeValuesMigrator.migrateBlockNodeEndpoints(values, true);

      expect(migrated.importer.config.hiero.mirror.importer.downloader).to.deep.equal({record: {}, balance: {}});
    });

    it('keeps a SPRING_PROFILES_ACTIVE the user chose', (): void => {
      const migrated: any = MirrorNodeValuesMigrator.migrateBlockNodeEndpoints({
        importer: {env: {SPRING_PROFILES_ACTIVE: 'custom'}},
      });

      expect(migrated.importer.env).to.deep.equal({SPRING_PROFILES_ACTIVE: 'custom'});
    });

    it('returns values without an importer section unchanged', (): void => {
      expect(MirrorNodeValuesMigrator.migrateBlockNodeEndpoints({db: {name: 'x'}})).to.deep.equal({db: {name: 'x'}});
    });
  });

  describe('dropModuleImages', (): void => {
    it('removes the image block of every module and keeps other values', (): void => {
      const values: any = {
        importer: {image: {registry: 'r', repository: 'x', tag: '1', pullPolicy: 'Never'}, podAnnotations: {a: 'b'}},
        web3: {image: {tag: '1'}},
        db: {name: 'x'},
      };

      const result: any = MirrorNodeValuesMigrator.dropModuleImages(values);

      expect(result).to.deep.equal({importer: {podAnnotations: {a: 'b'}}, web3: {}, db: {name: 'x'}});
      expect(values.importer.image.repository).to.equal('x');
    });
  });
});
