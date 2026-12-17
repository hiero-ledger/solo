// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {afterEach, beforeEach, describe, it} from 'mocha';
import sinon from 'sinon';
import {container} from 'tsyringe-neo';
import {BlockNodeCommand} from '../../../src/commands/block-node.js';
import {Flags as flags} from '../../../src/commands/flags.js';
import * as constants from '../../../src/core/constants.js';
import {SemanticVersion} from '../../../src/business/utils/semantic-version.js';
import {ComponentTypes} from '../../../src/core/config/remote/enumerations/component-types.js';
import {ClusterSchema} from '../../../src/data/schema/model/common/cluster-schema.js';
import {DeploymentPhase} from '../../../src/data/schema/model/remote/deployment-phase.js';
import {BlockNodeStateSchema} from '../../../src/data/schema/model/remote/state/block-node-state-schema.js';
import {type HelmChartValues} from '../../../src/integration/helm/model/values.js';
import {Templates} from '../../../src/core/templates.js';
import {NamespaceName} from '../../../src/types/namespace/namespace-name.js';
import {resetForTest} from '../../test-container.js';
import fs from 'node:fs';
import os from 'node:os';
import {PathEx} from '../../../src/business/utils/path-ex.js';
import * as versions from '../../../version.js';

interface BlockNodeK8Stub {
  services: () => BlockNodeServicesStub;
  manifests: () => BlockNodeManifestsStub;
}

interface BlockNodeConfigMapsK8Stub {
  configMaps: () => {update: sinon.SinonStub};
}

interface BlockNodeServicesStub {
  read: (namespace: NamespaceName, name: string) => Promise<{spec: {clusterIP: string}}>;
}

interface BlockNodeManifestsStub {
  patchObject: sinon.SinonStub;
}

interface BlockNodeCommandInternal {
  chartManager: {
    isChartInstalled: sinon.SinonStub;
  };
  k8Factory: {
    getK8: (context: string) => BlockNodeK8Stub;
  };
  remoteConfig: {
    getClusterRefs?: () => Map<string, string>;
    getConsensusNodes?: () => Array<{name: string}>;
    configuration: {
      clusters: ClusterSchema[];
      versions?: {
        consensusNode: SemanticVersion<string> | string;
      };
      components?: {
        state: {
          blockNodes: {
            id: number;
            cluster: string;
          }[];
        };
      };
      state: {
        tssEnabled: boolean;
        blockNodes: {
          id: number;
          cluster: string;
        }[];
        mirrorNodes?: {
          id: number;
        }[];
      };
    };
  };
  inferBlockNodeId: (id: number | undefined, clusterReference?: string) => number;
  patchBlockNodePeerHostAliases: (clusterReference: string, patchEmptyAliases: boolean) => Promise<boolean>;
  inferDestroyData: (
    id: number,
    namespace: NamespaceName,
    context: string,
  ) => Promise<{id: number; releaseName: string; isChartInstalled: boolean; isLegacyChartInstalled: boolean}>;
  prepareValuesArgForBlockNode: (
    configuration: Record<string, unknown>,
    consensusNodeVersion?: string,
  ) => Promise<HelmChartValues>;
  getLivenessCheckPortNumber: (chartVersion: string, componentImage?: string, componentImageArchive?: string) => number;
  isLocalImageAvailableInDocker: (componentImage: string) => boolean;
  updateBlockNodeVersionInRemoteConfig: (config: Record<string, unknown>) => Promise<void>;
  isComponentImageAvailableForKind: (componentImage: string, componentImageArchive?: string) => boolean;
  applyComponentImageVersion: (config: Record<string, unknown>) => Promise<string | undefined>;
}

describe('BlockNodeCommand unit tests', (): void => {
  let blockNodeCommand: BlockNodeCommand;
  let testCacheDirectory: string | undefined;

  beforeEach((): void => {
    resetForTest();
    blockNodeCommand = container.resolve(BlockNodeCommand);
  });

  afterEach((): void => {
    if (testCacheDirectory) {
      fs.rmSync(testCacheDirectory, {recursive: true, force: true});
      testCacheDirectory = undefined;
    }
  });

  it('should configure peer block node sources under the chart backfill values path', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    blockNodeCommandInternal.remoteConfig = {
      getConsensusNodes: (): Array<{name: string}> => [],
      configuration: {
        clusters: [new ClusterSchema('cluster-a', 'solo-ns', 'deployment', 'cluster.local')],
        versions: {
          consensusNode: '0.75.1',
        },
        state: {
          tssEnabled: false,
          blockNodes: [
            {
              id: 1,
              cluster: 'cluster-a',
            },
          ],
        },
      },
    };

    const chartValues: HelmChartValues = await blockNodeCommandInternal.prepareValuesArgForBlockNode({
      blockNodeTssOverlay: false,
      valuesFile: undefined,
      releaseName: 'block-node-2',
      namespace: NamespaceName.of('solo-ns'),
    });

    const valueArguments: string[] = chartValues.toArguments();

    expect(valueArguments).to.include('blockNode.backfill.sources[0].address=block-node-1.solo-ns.svc.cluster.local');
    expect(valueArguments).to.include(`blockNode.backfill.sources[0].port=${constants.BLOCK_NODE_PORT}`);
    expect(valueArguments).to.include('blockNode.backfill.sources[0].priority=1');
    expect(valueArguments).to.not.include('blockNode.sources[0].address=block-node-1.solo-ns.svc.cluster.local');
  });

  it('infers the block node on the targeted cluster when destroying without an explicit id', (): void => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    blockNodeCommandInternal.remoteConfig = {
      configuration: {
        clusters: [],
        components: {
          state: {
            blockNodes: [
              {id: 1, cluster: 'cluster-alpha'},
              {id: 2, cluster: 'cluster-beta'},
            ],
          },
        },
        state: {tssEnabled: false, blockNodes: []},
      },
    } as unknown as BlockNodeCommandInternal['remoteConfig'];

    // `--cluster-ref <c>` picks that cluster's block node, not the first one in the list.
    expect(blockNodeCommandInternal.inferBlockNodeId(undefined, 'cluster-beta')).to.equal(2);
    expect(blockNodeCommandInternal.inferBlockNodeId(undefined, 'cluster-alpha')).to.equal(1);
    // An explicit id always wins, and with no cluster it falls back to the first block node.
    expect(blockNodeCommandInternal.inferBlockNodeId(5, 'cluster-alpha')).to.equal(5);
    // A cluster with no block node throws rather than silently picking another cluster's block node.
    expect((): number => blockNodeCommandInternal.inferBlockNodeId(undefined, 'cluster-gamma')).to.throw(
      'cluster-gamma',
    );
  });

  it('should use the compatible readiness port for block node chart versions', (): void => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;

    expect(blockNodeCommandInternal.getLivenessCheckPortNumber('0.38.0')).to.equal(constants.BLOCK_NODE_PORT);
    expect(blockNodeCommandInternal.getLivenessCheckPortNumber('0.39.0')).to.equal(constants.BLOCK_NODE_HEALTH_PORT);
  });

  it('should use a semver tag on a Kind-attached local registry image to pick the readiness port', (): void => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;

    expect(
      blockNodeCommandInternal.getLivenessCheckPortNumber('0.38.0', 'localhost:5001/block-node-server:0.40.0'),
    ).to.equal(constants.BLOCK_NODE_HEALTH_PORT);
  });

  it('should ignore a tagless local registry ref (implicit latest) when picking the readiness port', (): void => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;

    expect(blockNodeCommandInternal.getLivenessCheckPortNumber('0.38.0', 'localhost:5001/block-node-server')).to.equal(
      constants.BLOCK_NODE_PORT,
    );
  });

  it('should ignore a plain remote-registry componentImage tag when picking the readiness port', (): void => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;

    expect(
      blockNodeCommandInternal.getLivenessCheckPortNumber('0.38.0', 'ghcr.io/hiero-ledger/block-node-server:0.40.0'),
    ).to.equal(constants.BLOCK_NODE_PORT);
  });

  it('should use a semver tag on an archive-sourced remote-registry componentImage to pick the readiness port', (): void => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;

    expect(
      blockNodeCommandInternal.getLivenessCheckPortNumber(
        '0.38.0',
        'ghcr.io/hiero-ledger/block-node-server:0.40.0',
        '/tmp/block-node-server.tar',
      ),
    ).to.equal(constants.BLOCK_NODE_HEALTH_PORT);
  });

  it('should not throw for a tagless archive-sourced remote-registry componentImage when picking the readiness port', (): void => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;

    expect(
      blockNodeCommandInternal.getLivenessCheckPortNumber(
        '0.38.0',
        'ghcr.io/hiero-ledger/block-node-server',
        '/tmp/block-node-server.tar',
      ),
    ).to.equal(constants.BLOCK_NODE_PORT);
  });

  it('should record an archive-sourced remote-registry componentImage version in remote config', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    const updateComponentVersionStub: sinon.SinonStub = sinon.stub();
    blockNodeCommandInternal.remoteConfig = {
      updateComponentVersion: updateComponentVersionStub,
      persist: sinon.stub().resolves(),
    } as unknown as BlockNodeCommandInternal['remoteConfig'];

    await blockNodeCommandInternal.updateBlockNodeVersionInRemoteConfig({
      chartVersion: '0.38.0',
      componentImage: 'ghcr.io/hiero-ledger/block-node-server:0.40.0',
      componentImageArchive: '/tmp/block-node-server.tar',
    });

    expect(updateComponentVersionStub).to.have.been.calledOnce;
    const [, version]: [unknown, SemanticVersion<string>] = updateComponentVersionStub.firstCall.args as [
      unknown,
      SemanticVersion<string>,
    ];
    expect(version.toString()).to.equal('0.40.0');
  });

  it('should not throw for a tagless archive-sourced remote-registry componentImage when recording the remote config version', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    const updateComponentVersionStub: sinon.SinonStub = sinon.stub();
    blockNodeCommandInternal.remoteConfig = {
      updateComponentVersion: updateComponentVersionStub,
      persist: sinon.stub().resolves(),
    } as unknown as BlockNodeCommandInternal['remoteConfig'];

    await blockNodeCommandInternal.updateBlockNodeVersionInRemoteConfig({
      chartVersion: '0.38.0',
      componentImage: 'ghcr.io/hiero-ledger/block-node-server',
      componentImageArchive: '/tmp/block-node-server.tar',
    });

    expect(updateComponentVersionStub).to.have.been.calledOnce;
    const [, version]: [unknown, SemanticVersion<string>] = updateComponentVersionStub.firstCall.args as [
      unknown,
      SemanticVersion<string>,
    ];
    expect(version.toString()).to.equal('0.38.0');
  });

  it('should ignore a plain remote-registry componentImage without an archive when recording the remote config version', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    const updateComponentVersionStub: sinon.SinonStub = sinon.stub();
    blockNodeCommandInternal.remoteConfig = {
      updateComponentVersion: updateComponentVersionStub,
      persist: sinon.stub().resolves(),
    } as unknown as BlockNodeCommandInternal['remoteConfig'];

    await blockNodeCommandInternal.updateBlockNodeVersionInRemoteConfig({
      chartVersion: '0.38.0',
      componentImage: 'ghcr.io/hiero-ledger/block-node-server:0.40.0',
    });

    expect(updateComponentVersionStub).to.have.been.calledOnce;
    const [, version]: [unknown, SemanticVersion<string>] = updateComponentVersionStub.firstCall.args as [
      unknown,
      SemanticVersion<string>,
    ];
    expect(version.toString()).to.equal('0.38.0');
  });

  it('should accept the component image flags on upgrade', (): void => {
    expect(BlockNodeCommand.UPGRADE_FLAGS_LIST.optional).to.include.members([
      flags.componentImage,
      flags.componentImageArchive,
    ]);
  });

  it('should record an upgrade archive-sourced componentImage version in remote config', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    const updateComponentVersionStub: sinon.SinonStub = sinon.stub();
    blockNodeCommandInternal.remoteConfig = {
      updateComponentVersion: updateComponentVersionStub,
      persist: sinon.stub().resolves(),
    } as unknown as BlockNodeCommandInternal['remoteConfig'];

    await blockNodeCommandInternal.updateBlockNodeVersionInRemoteConfig({
      upgradeVersion: '0.38.0',
      componentImage: 'ghcr.io/hiero-ledger/block-node-server:0.40.0',
      componentImageArchive: '/tmp/block-node-server.tar',
    });

    expect(updateComponentVersionStub).to.have.been.calledOnce;
    const [, version]: [unknown, SemanticVersion<string>] = updateComponentVersionStub.firstCall.args as [
      unknown,
      SemanticVersion<string>,
    ];
    expect(version.toString()).to.equal('0.40.0');
  });

  it('should set the release config map VERSION to a Kind-loaded componentImage tag', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    const updateStub: sinon.SinonStub = sinon.stub().resolves();
    blockNodeCommandInternal.k8Factory = {
      getK8: (): BlockNodeConfigMapsK8Stub => ({configMaps: (): {update: sinon.SinonStub} => ({update: updateStub})}),
    } as unknown as BlockNodeCommandInternal['k8Factory'];
    sinon.stub(blockNodeCommandInternal, 'isComponentImageAvailableForKind').returns(true);

    const tag: string | undefined = await blockNodeCommandInternal.applyComponentImageVersion({
      componentImage: 'block-node-server:0.45.0',
      componentImageArchive: undefined,
      context: 'kind-solo',
      namespace: NamespaceName.of('solo-ns'),
      releaseName: 'block-node-0',
    });

    expect(tag).to.equal('0.45.0');
    expect(updateStub).to.have.been.calledOnceWith(NamespaceName.of('solo-ns'), 'block-node-0-config', {
      VERSION: '0.45.0',
    });
  });

  it('should leave the release config map VERSION alone for a registry-pulled componentImage', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    const updateStub: sinon.SinonStub = sinon.stub().resolves();
    blockNodeCommandInternal.k8Factory = {
      getK8: (): BlockNodeConfigMapsK8Stub => ({configMaps: (): {update: sinon.SinonStub} => ({update: updateStub})}),
    } as unknown as BlockNodeCommandInternal['k8Factory'];
    sinon.stub(blockNodeCommandInternal, 'isComponentImageAvailableForKind').returns(false);

    const tag: string | undefined = await blockNodeCommandInternal.applyComponentImageVersion({
      componentImage: 'ghcr.io/hiero-ledger/block-node-server:0.45.0',
      componentImageArchive: undefined,
      context: 'kind-solo',
      namespace: NamespaceName.of('solo-ns'),
      releaseName: 'block-node-1',
    });

    expect(tag).to.be.undefined;
    expect(updateStub).to.not.have.been.called;
  });

  it('should configure the RSA mirror bootstrap source for block-stream consensus versions', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    blockNodeCommandInternal.remoteConfig = {
      getConsensusNodes: (): Array<{name: string}> => [],
      configuration: {
        clusters: [],
        versions: {
          consensusNode: '0.75.1',
        },
        state: {
          tssEnabled: false,
          blockNodes: [],
          mirrorNodes: [
            {
              id: 2,
            },
          ],
        },
      },
    };

    const chartValues: HelmChartValues = await blockNodeCommandInternal.prepareValuesArgForBlockNode({
      blockNodeTssOverlay: true,
      valuesFile: undefined,
      releaseName: 'block-node-1',
      namespace: NamespaceName.of('solo-ns'),
    });

    const valueArguments: string[] = chartValues.toArguments();

    expect(valueArguments).to.include('--set-literal');
    expect(valueArguments).to.include(
      'blockNode.config.ROSTER_BOOTSTRAP_RSA_MIRROR_NODE_BASE_URL=http://mirror-2-restjava:80',
    );
  });

  it('should inject the RSA bootstrap file when cache keys are available', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    testCacheDirectory = fs.mkdtempSync(PathEx.join(os.tmpdir(), 'solo-block-node-test-'));
    const keysDirectory: string = PathEx.join(testCacheDirectory, 'keys');
    fs.mkdirSync(keysDirectory, {recursive: true});
    fs.copyFileSync(
      PathEx.joinWithRealPath('test', 'data', 'pem', 'keys', 's-public-node1.pem'),
      PathEx.join(keysDirectory, 's-public-node1.pem'),
    );

    blockNodeCommandInternal.remoteConfig = {
      getConsensusNodes: (): Array<{name: string}> => [
        {
          name: 'node1',
        },
      ],
      configuration: {
        clusters: [],
        versions: {
          consensusNode: '0.75.1',
        },
        state: {
          tssEnabled: false,
          blockNodes: [],
        },
      },
    };

    const chartValues: HelmChartValues = await blockNodeCommandInternal.prepareValuesArgForBlockNode({
      blockNodeTssOverlay: true,
      cacheDir: testCacheDirectory,
      valuesFile: undefined,
      releaseName: 'block-node-1',
      namespace: NamespaceName.of('solo-ns'),
    });

    const valueArguments: string[] = chartValues.toArguments();
    const valuesFile: string | undefined = valueArguments.find((argument: string): boolean =>
      argument.endsWith('block-node-1-rsa-bootstrap-values.yaml'),
    );

    expect(valuesFile).to.not.equal(undefined);
    if (!valuesFile) {
      throw new Error('RSA bootstrap values file was not generated');
    }
    const rsaBootstrapValues: string = fs.readFileSync(valuesFile, 'utf8');
    expect(rsaBootstrapValues).to.contain('rsa-bootstrap-roster.json');
    expect(rsaBootstrapValues).to.contain('[ ! -s /application-state-pvc/rsa-bootstrap-roster.json ]');
    expect(rsaBootstrapValues).to.contain('RSAPubKey');
    expect(rsaBootstrapValues).to.contain('application-state-storage');
  });

  it('should not configure the RSA mirror bootstrap source before TSS-era consensus versions', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    blockNodeCommandInternal.remoteConfig = {
      getConsensusNodes: (): Array<{name: string}> => [],
      configuration: {
        clusters: [],
        versions: {
          consensusNode: '0.73.0',
        },
        state: {
          tssEnabled: false,
          blockNodes: [],
          mirrorNodes: [
            {
              id: 2,
            },
          ],
        },
      },
    };

    const chartValues: HelmChartValues = await blockNodeCommandInternal.prepareValuesArgForBlockNode({
      blockNodeTssOverlay: true,
      valuesFile: undefined,
      releaseName: 'block-node-1',
      namespace: NamespaceName.of('solo-ns'),
    });

    const valueArguments: string[] = chartValues.toArguments();

    expect(valueArguments).to.not.include(
      'blockNode.config.ROSTER_BOOTSTRAP_RSA_MIRROR_NODE_BASE_URL=http://mirror-2-restjava:80',
    );
  });

  it('should configure a Kind-attached local registry image with a Never pull policy', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    blockNodeCommandInternal.remoteConfig = {
      getConsensusNodes: (): Array<{name: string}> => [],
      configuration: {
        clusters: [],
        state: {
          tssEnabled: false,
          blockNodes: [],
        },
      },
    };
    sinon.stub(blockNodeCommandInternal, 'isLocalImageAvailableInDocker').returns(true);

    const chartValues: HelmChartValues = await blockNodeCommandInternal.prepareValuesArgForBlockNode({
      blockNodeTssOverlay: false,
      componentImage: 'localhost:5001/block-node-server:0.38.0',
      valuesFile: undefined,
      releaseName: 'block-node-1',
      namespace: NamespaceName.of('solo-ns'),
    });

    const valueArguments: string[] = chartValues.toArguments();
    expect(valueArguments).to.include('image.registry=localhost:5001');
    expect(valueArguments).to.include('image.repository=localhost:5001/block-node-server');
    expect(valueArguments).to.include('image.tag=0.38.0');
    expect(valueArguments).to.include('image.pullPolicy=Never');
  });

  it('should preserve unqualified local image references', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    blockNodeCommandInternal.remoteConfig = {
      getConsensusNodes: (): Array<{name: string}> => [],
      configuration: {
        clusters: [],
        state: {
          tssEnabled: false,
          blockNodes: [],
        },
      },
    };
    sinon.stub(blockNodeCommandInternal, 'isLocalImageAvailableInDocker').returns(true);

    const chartValues: HelmChartValues = await blockNodeCommandInternal.prepareValuesArgForBlockNode({
      blockNodeTssOverlay: false,
      componentImage: 'block-node-server:0.38.0',
      valuesFile: undefined,
      releaseName: 'block-node-1',
      namespace: NamespaceName.of('solo-ns'),
    });

    const valueArguments: string[] = chartValues.toArguments();
    expect(valueArguments).to.include('image.repository=block-node-server');
    expect(valueArguments).to.include('image.tag=0.38.0');
    expect(valueArguments).to.include('image.pullPolicy=Never');
  });

  it('should configure an archived image with a Never pull policy', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    testCacheDirectory = fs.mkdtempSync(PathEx.join(os.tmpdir(), 'solo-block-node-image-archive-test-'));
    const componentImageArchive: string = PathEx.join(testCacheDirectory, 'block-node-server.tar');
    fs.writeFileSync(componentImageArchive, 'image archive');
    blockNodeCommandInternal.remoteConfig = {
      getConsensusNodes: (): Array<{name: string}> => [],
      configuration: {
        clusters: [],
        state: {
          tssEnabled: false,
          blockNodes: [],
        },
      },
    };

    const chartValues: HelmChartValues = await blockNodeCommandInternal.prepareValuesArgForBlockNode({
      blockNodeTssOverlay: false,
      componentImage: 'ghcr.io/hiero-ledger/block-node-server:0.38.0',
      componentImageArchive,
      valuesFile: undefined,
      releaseName: 'block-node-1',
      namespace: NamespaceName.of('solo-ns'),
    });

    const valueArguments: string[] = chartValues.toArguments();
    expect(valueArguments).to.include('image.registry=ghcr.io');
    expect(valueArguments).to.include('image.repository=ghcr.io/hiero-ledger/block-node-server');
    expect(valueArguments).to.include('image.tag=0.38.0');
    expect(valueArguments).to.include('image.pullPolicy=Never');
  });

  it('should preserve tagless local registry refs with implicit latest tags', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    blockNodeCommandInternal.remoteConfig = {
      getConsensusNodes: (): Array<{name: string}> => [],
      configuration: {
        clusters: [],
        state: {
          tssEnabled: false,
          blockNodes: [],
        },
      },
    };
    sinon.stub(blockNodeCommandInternal, 'isLocalImageAvailableInDocker').returns(true);

    const chartValues: HelmChartValues = await blockNodeCommandInternal.prepareValuesArgForBlockNode({
      blockNodeTssOverlay: false,
      componentImage: 'localhost:5001/block-node-server',
      valuesFile: undefined,
      releaseName: 'block-node-1',
      namespace: NamespaceName.of('solo-ns'),
    });

    const valueArguments: string[] = chartValues.toArguments();
    expect(valueArguments).to.include('image.registry=localhost:5001');
    expect(valueArguments).to.include('image.repository=localhost:5001/block-node-server');
    expect(valueArguments).to.include('image.tag=latest');
    expect(valueArguments).to.include('image.pullPolicy=Never');
  });

  it('should use the block node release name as the Helm instance label selector', (): void => {
    const labels: string[] = Templates.renderBlockNodeLabels(1);

    expect(labels).to.deep.equal(['app.kubernetes.io/instance=block-node-1']);
  });

  it('should patch block node StatefulSets with peer host aliases', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    const patchObjectStub: sinon.SinonStub = sinon.stub().resolves();

    blockNodeCommandInternal.k8Factory = {
      getK8: (context: string): BlockNodeK8Stub => {
        expect(context).to.equal('kind-cluster-a');
        return {
          services: (): BlockNodeServicesStub => {
            return {
              read: async (namespace: NamespaceName, name: string): Promise<{spec: {clusterIP: string}}> => {
                expect(namespace.name).to.equal('solo-ns');
                return {spec: {clusterIP: name === 'block-node-1' ? '10.96.0.1' : '10.96.0.2'}};
              },
            };
          },
          manifests: (): BlockNodeManifestsStub => {
            return {
              patchObject: patchObjectStub,
            };
          },
        };
      },
    };
    blockNodeCommandInternal.remoteConfig = {
      getClusterRefs: (): Map<string, string> => {
        return new Map([['cluster-a', 'kind-cluster-a']]);
      },
      configuration: {
        clusters: [new ClusterSchema('cluster-a', 'solo-ns', 'deployment', 'cluster.local')],
        state: {
          tssEnabled: false,
          blockNodes: [
            new BlockNodeStateSchema({
              id: 1,
              namespace: 'solo-ns',
              cluster: 'cluster-a',
              phase: DeploymentPhase.DEPLOYED,
              portForwardConfigs: [],
            }),
            new BlockNodeStateSchema({
              id: 2,
              namespace: 'solo-ns',
              cluster: 'cluster-a',
              phase: DeploymentPhase.DEPLOYED,
              portForwardConfigs: [],
            }),
          ],
        },
      },
    };

    const patched: boolean = await blockNodeCommandInternal.patchBlockNodePeerHostAliases('cluster-a', true);

    expect(patched).to.equal(true);
    expect(patchObjectStub).to.have.callCount(2);
    expect(patchObjectStub.firstCall.firstArg).to.deep.equal({
      apiVersion: 'apps/v1',
      kind: 'StatefulSet',
      metadata: {
        namespace: 'solo-ns',
        name: 'block-node-1',
      },
      spec: {
        template: {
          spec: {
            hostAliases: [
              {
                ip: '10.96.0.2',
                hostnames: ['block-node-2.solo-ns.svc.cluster.local', 'block-node-2'],
              },
            ],
          },
        },
      },
    });
  });

  it('should skip host alias patching when upgrading a single block node without peers', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    const patchObjectStub: sinon.SinonStub = sinon.stub().resolves();

    blockNodeCommandInternal.k8Factory = {
      getK8: (): BlockNodeK8Stub => {
        return {
          services: (): BlockNodeServicesStub => {
            return {
              read: async (): Promise<{spec: {clusterIP: string}}> => {
                return {spec: {clusterIP: '10.96.0.1'}};
              },
            };
          },
          manifests: (): BlockNodeManifestsStub => {
            return {
              patchObject: patchObjectStub,
            };
          },
        };
      },
    };
    blockNodeCommandInternal.remoteConfig = {
      getClusterRefs: (): Map<string, string> => {
        return new Map([['cluster-a', 'kind-cluster-a']]);
      },
      configuration: {
        clusters: [new ClusterSchema('cluster-a', 'solo-ns', 'deployment', 'cluster.local')],
        state: {
          tssEnabled: false,
          blockNodes: [
            new BlockNodeStateSchema({
              id: 1,
              namespace: 'solo-ns',
              cluster: 'cluster-a',
              phase: DeploymentPhase.DEPLOYED,
              portForwardConfigs: [],
            }),
          ],
        },
      },
    };

    const patched: boolean = await blockNodeCommandInternal.patchBlockNodePeerHostAliases('cluster-a', false);

    expect(patched).to.equal(false);
    expect(patchObjectStub).to.have.callCount(0);
  });

  it('should ignore missing block node StatefulSets when patching peer host aliases', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;
    const patchObjectStub: sinon.SinonStub = sinon.stub();
    patchObjectStub.onFirstCall().resolves();
    patchObjectStub
      .onSecondCall()
      .rejects(
        new Error(
          'HTTP-Code: 404 Message: Unsuccessful HTTP Request Body: ' +
            String.raw`"{\"message\":\"statefulsets.apps \\\"block-node-2\\\" not found\"}"`,
        ),
      );

    blockNodeCommandInternal.k8Factory = {
      getK8: (): BlockNodeK8Stub => {
        return {
          services: (): BlockNodeServicesStub => {
            return {
              read: async (_namespace: NamespaceName, name: string): Promise<{spec: {clusterIP: string}}> => {
                return {spec: {clusterIP: name === 'block-node-1' ? '10.96.0.1' : '10.96.0.2'}};
              },
            };
          },
          manifests: (): BlockNodeManifestsStub => {
            return {
              patchObject: patchObjectStub,
            };
          },
        };
      },
    };
    blockNodeCommandInternal.remoteConfig = {
      getClusterRefs: (): Map<string, string> => {
        return new Map([['cluster-a', 'kind-cluster-a']]);
      },
      configuration: {
        clusters: [new ClusterSchema('cluster-a', 'solo-ns', 'deployment', 'cluster.local')],
        state: {
          tssEnabled: false,
          blockNodes: [
            new BlockNodeStateSchema({
              id: 1,
              namespace: 'solo-ns',
              cluster: 'cluster-a',
              phase: DeploymentPhase.DEPLOYED,
              portForwardConfigs: [],
            }),
            new BlockNodeStateSchema({
              id: 2,
              namespace: 'solo-ns',
              cluster: 'cluster-a',
              phase: DeploymentPhase.DEPLOYED,
              portForwardConfigs: [],
            }),
          ],
        },
      },
    };

    const patched: boolean = await blockNodeCommandInternal.patchBlockNodePeerHostAliases('cluster-a', true);

    expect(patched).to.equal(true);
    expect(patchObjectStub).to.have.callCount(2);
  });

  it('should prefer the current block node release when destroying id 1', async (): Promise<void> => {
    const blockNodeCommandInternal: BlockNodeCommandInternal = blockNodeCommand as unknown as BlockNodeCommandInternal;

    blockNodeCommandInternal.chartManager = {
      isChartInstalled: sinon
        .stub()
        .callsFake(async (_namespace: NamespaceName, releaseName: string): Promise<boolean> => {
          return releaseName === 'block-node-1' || releaseName === 'block-node-0';
        }),
    };
    blockNodeCommandInternal.remoteConfig = {
      configuration: {
        clusters: [new ClusterSchema('cluster-a', 'solo-ns', 'deployment', 'cluster.local')],
        state: {
          tssEnabled: false,
          blockNodes: [
            new BlockNodeStateSchema({
              id: 1,
              namespace: 'solo-ns',
              cluster: 'cluster-a',
              phase: DeploymentPhase.DEPLOYED,
              portForwardConfigs: [],
            }),
          ],
        },
      },
    };

    const inferredData: {
      id: number;
      releaseName: string;
      isChartInstalled: boolean;
      isLegacyChartInstalled: boolean;
    } = await blockNodeCommandInternal.inferDestroyData(1, NamespaceName.of('solo-ns'), 'kind-cluster-a');

    expect(inferredData).to.deep.equal({
      id: 1,
      releaseName: 'block-node-1',
      isChartInstalled: true,
      isLegacyChartInstalled: false,
    });
    expect(blockNodeCommandInternal.chartManager.isChartInstalled.firstCall.args[1]).to.equal('block-node-1');
  });

  describe('component version compatibility', (): void => {
    interface CompatibilityInternal {
      remoteConfig: {
        configuration: {versions: {consensusNode: string}; state: {tssEnabled?: boolean}};
        getComponentPhasesMap: () => Map<ComponentTypes, DeploymentPhase>;
        getComponentVersion: (type: ComponentTypes) => SemanticVersion<string>;
      };
      resolveConsensusNodeVersionForCompatibility: (argv: Record<string, unknown>) => string;
      assertBlockNodeCompatibility: (blockNodeVersion: string, consensusNodeVersion: string, force: boolean) => void;
    }

    const internal: (deployedConsensusNodeVersion: string, tssEnabled?: boolean) => CompatibilityInternal = (
      deployedConsensusNodeVersion: string,
      tssEnabled?: boolean,
    ): CompatibilityInternal => {
      const compatibilityInternal: CompatibilityInternal = blockNodeCommand as unknown as CompatibilityInternal;
      compatibilityInternal.remoteConfig = {
        configuration: {versions: {consensusNode: deployedConsensusNodeVersion}, state: {tssEnabled}},
        getComponentPhasesMap: (): Map<ComponentTypes, DeploymentPhase> =>
          new Map([[ComponentTypes.ConsensusNode, DeploymentPhase.STARTED]]),
        getComponentVersion: (): SemanticVersion<string> => new SemanticVersion<string>(deployedConsensusNodeVersion),
      };
      return compatibilityInternal;
    };

    // Regression: the version-upgrade example adds a v0.40.0 block node for a v0.74.0 consensus node
    // that is not deployed yet, so remote config still holds solo's default. Trusting remote config
    // there rejected a correctly matched pair.
    it('prefers an explicitly requested consensus node version over remote config', (): void => {
      const compatibilityInternal: CompatibilityInternal = internal('0.77.0-rc.11');

      expect(
        compatibilityInternal.resolveConsensusNodeVersionForCompatibility({'consensus-node-version': 'v0.74.0'}),
      ).to.equal('v0.74.0');
    });

    it('treats a deprecated release tag that differs from the default as explicit', (): void => {
      const compatibilityInternal: CompatibilityInternal = internal('0.77.0-rc.11');

      expect(compatibilityInternal.resolveConsensusNodeVersionForCompatibility({'release-tag': 'v0.74.0'})).to.equal(
        'v0.74.0',
      );
    });

    // Regression: the migration test adds a block node without any consensus node flag, so yargs fills
    // in solo's default. Remote config is the only source that knows the deployed version there.
    it('falls back to remote config when the release tag only carries solo default', (): void => {
      const compatibilityInternal: CompatibilityInternal = internal('0.74.0');

      expect(
        compatibilityInternal.resolveConsensusNodeVersionForCompatibility({
          'release-tag': versions.HEDERA_PLATFORM_VERSION,
        }),
      ).to.equal('0.74.0');
    });

    it('accepts a block node and consensus node on the same side of the boundary', (): void => {
      const compatibilityInternal: CompatibilityInternal = internal('0.74.0');

      expect((): void => compatibilityInternal.assertBlockNodeCompatibility('0.40.0', '0.74.0', false)).to.not.throw();
      expect((): void => compatibilityInternal.assertBlockNodeCompatibility('0.41.0', 'v0.77.2', false)).to.not.throw();
    });

    it('rejects a block node and consensus node on opposite sides of the boundary', (): void => {
      const compatibilityInternal: CompatibilityInternal = internal('0.75.1');

      expect((): void => compatibilityInternal.assertBlockNodeCompatibility('0.41.0', '0.75.1', false)).to.throw(
        /Unsupported component version combination/,
      );
    });

    it('rejects a block node below the floor of the consensus node it will serve', (): void => {
      const compatibilityInternal: CompatibilityInternal = internal('0.78.2');

      expect((): void => compatibilityInternal.assertBlockNodeCompatibility('0.44.2', 'v0.79.0', false)).to.throw(
        /block node 0\.45\.0 or newer/,
      );
    });

    it('checks the TSS verifier once the consensus network has recorded its TSS setting', (): void => {
      for (const tssEnabled of [undefined, false]) {
        expect((): void =>
          internal('0.79.0', tssEnabled).assertBlockNodeCompatibility('0.45.0-rc2', '0.79.0', false),
        ).to.not.throw();
      }
      expect((): void => internal('0.79.0', true).assertBlockNodeCompatibility('0.45.0-rc2', '0.79.0', false)).to.throw(
        /TSS block signatures/,
      );
    });

    it('allows a mismatched pair through when force is set', (): void => {
      const compatibilityInternal: CompatibilityInternal = internal('0.75.1');

      expect((): void => compatibilityInternal.assertBlockNodeCompatibility('0.41.0', '0.75.1', true)).to.not.throw();
    });
  });

  describe('TSS values', (): void => {
    interface TssValuesInternal {
      remoteConfig: {configuration: {state: {tssEnabled?: boolean}}};
      shouldApplyTssValues: (forceOverlay: boolean, consensusNodeVersion: string) => boolean;
    }

    const internal: (tssEnabled?: boolean) => TssValuesInternal = (tssEnabled?: boolean): TssValuesInternal => {
      const tssValuesInternal: TssValuesInternal = blockNodeCommand as unknown as TssValuesInternal;
      tssValuesInternal.remoteConfig = {configuration: {state: {tssEnabled}}};
      return tssValuesInternal;
    };

    it('follows tssEnabled once the consensus network recorded it', (): void => {
      expect(internal(true).shouldApplyTssValues(false, 'v0.78.1')).to.equal(true);
      expect(internal(false).shouldApplyTssValues(false, 'v0.80.0-alpha.4')).to.equal(false);
    });

    // Regression: a block node added before `consensus network deploy` got the 24 MB default heap and ran out of
    // memory on the genesis WRAPS proof of a TSS-Nova consensus node.
    it('applies before tssEnabled is recorded when the consensus node always generates WRAPS proofs', (): void => {
      expect(internal().shouldApplyTssValues(false, 'v0.80.0-alpha.4')).to.equal(true);
      expect(internal().shouldApplyTssValues(false, 'v0.79.0')).to.equal(true);
    });

    it('does not apply before tssEnabled is recorded for consensus nodes without embedded WRAPS', (): void => {
      expect(internal().shouldApplyTssValues(false, 'v0.79.0-rc.1')).to.equal(false);
      expect(internal().shouldApplyTssValues(false, 'v0.78.1')).to.equal(false);
    });

    it('applies whenever the overlay is forced', (): void => {
      expect(internal(false).shouldApplyTssValues(true, 'v0.78.1')).to.equal(true);
      expect(internal().shouldApplyTssValues(true, 'v0.75.1')).to.equal(true);
    });
  });
});
