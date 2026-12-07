// SPDX-License-Identifier: Apache-2.0

import {after, describe, it} from 'mocha';
import {expect} from 'chai';

import {Duration} from '../../../src/core/time/duration.js';
import {NamespaceName} from '../../../src/types/namespace/namespace-name.js';
import {Argv} from '../../helpers/argv-wrapper.js';
import {Flags as flags} from '../../../src/commands/flags.js';
import {
  accountCreationShouldSucceed,
  balanceQueryShouldSucceed,
  destroyEnabled,
  endToEndTestSuite,
  getNodeAliasesPrivateKeysHash,
  getTemporaryDirectory,
  getTestCluster,
} from '../test-utility.js';
import {TEST_UPGRADE_FROM_VERSION, TEST_UPGRADE_TO_VERSION} from '../../../version-test.js';
import {ConsensusNodeTest} from './tests/consensus-node-test.js';
import {ConsensusNodeAddTest} from './tests/consensus-node-add-test.js';
import {NodeUpdateTest} from './tests/node-update-test.js';
import {NodeDestroyTest} from './tests/node-destroy-test.js';
import {LedgerTest} from './tests/ledger-test.js';
import {BaseCommandTest} from './tests/base-command-test.js';
import {main} from '../../../src/index.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import {readFileSync, writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {PathEx} from '../../../src/business/utils/path-ex.js';
import * as constants from '../../../src/core/constants.js';
import {sleep} from '../../../src/core/helpers.js';
import {Zippy} from '../../../src/core/zippy.js';
import {ConsensusCommandDefinition} from '../../../src/commands/command-definitions/consensus-command-definition.js';
import {ContainerReference} from '../../../src/integration/kube/resources/container/container-reference.js';
import {type PodReference} from '../../../src/integration/kube/resources/pod/pod-reference.js';
import {type Pod} from '../../../src/integration/kube/resources/pod/pod.js';
import {type NodeAlias} from '../../../src/types/aliases.js';
import {
  type DeploymentName,
  type NodeKeyObject,
  type PrivateKeyAndCertificateObject,
} from '../../../src/types/index.js';
import {type NodeServiceMapping} from '../../../src/types/mappings/node-service-mapping.js';
import {
  AccountCreateTransaction,
  AccountId,
  type AccountInfo,
  AccountInfoQuery,
  Hbar,
  HbarUnit,
  PrivateKey,
  type TransactionReceipt,
  type TransactionResponse,
} from '@hiero-ledger/sdk';

describe('Node add with hedera local build', (): void => {
  const localBuildPath: string = [
    'node1=../hiero-consensus-node/hedera-node/data/',
    '../hiero-consensus-node/hedera-node/data',
    'node3=../hiero-consensus-node/hedera-node/data',
  ].join(',');

  const suffix: string = localBuildPath.slice(0, 5);
  const namespace: NamespaceName = NamespaceName.of(`node-add${suffix}`);
  const argv: Argv = Argv.getDefaultArgv(namespace);
  argv.setArg(flags.clusterRef, getTestCluster());
  argv.setArg(flags.nodeAliasesUnparsed, 'node1,node2');
  argv.setArg(flags.stakeAmounts, '1500,1');
  argv.setArg(flags.generateGossipKeys, true);
  argv.setArg(flags.generateTlsKeys, true);
  argv.setArg(flags.releaseTag, TEST_UPGRADE_FROM_VERSION);
  argv.setArg(flags.namespace, namespace.name);
  argv.setArg(flags.force, true);
  argv.setArg(flags.persistentVolumeClaims, true);
  argv.setArg(flags.localBuildPath, localBuildPath);
  argv.setArg(flags.forcePortForward, true);

  const deployment: DeploymentName = argv.getArg<DeploymentName>(flags.deployment);
  const cacheDirectory: string = argv.getArg<string>(flags.cacheDir);
  const nodeAliasesAfterAdd: string = 'node1,node2,node3';
  const keyHashTimeout: number = Duration.ofMinutes(2).toMillis();

  endToEndTestSuite(namespace.name, argv, {}, (bootstrapResp): void => {
    const {
      opts: {k8Factory, accountManager, remoteConfig, logger, keyManager},
    } = bootstrapResp;

    after(async (): Promise<void> => {
      await accountManager.close();

      if (destroyEnabled()) {
        await main(ConsensusNodeTest.soloConsensusNetworkDestroyArgv(deployment));

        await k8Factory.default().namespaces().delete(namespace);
      }
    }).timeout(Duration.ofMinutes(10).toMillis());

    it('Should create and update a file', async (): Promise<void> => {
      const testCacheDirectory: string = `./test-cache/${namespace.name}`;

      try {
        // Create a test file
        const testContent: string = 'Hello, Hiero! ' + randomBytes(8).toString('hex');
        const testFilePath: string = PathEx.join(testCacheDirectory, 'test-file.txt');
        await fs.mkdir(path.dirname(testFilePath), {recursive: true});
        await fs.writeFile(testFilePath, testContent, 'utf8');

        // Create file on Hiero
        await main(LedgerTest.soloLedgerFileCreateArgv(deployment, testFilePath));

        // Update the file with new content
        const updatedContent: string = 'Updated content ' + randomBytes(8).toString('hex');
        const updatedFilePath: string = PathEx.join(testCacheDirectory, 'test-file-updated.txt');
        await fs.writeFile(updatedFilePath, updatedContent, 'utf8');

        await main(LedgerTest.soloLedgerFileUpdateArgv(deployment, '0.0.1001', updatedFilePath));

        // Clean up test files
        try {
          await Promise.all([
            fs.unlink(testFilePath).catch((): void => {}),
            fs.unlink(updatedFilePath).catch((): void => {}),
          ]);
        } catch {
          // Ignore cleanup errors
        }
      } catch (error) {
        console.error('File operation test failed', error);
        throw error;
      }
    }).timeout(Duration.ofMinutes(5).toMillis());

    describe('consensus node add', (): void => {
      let existingServiceMap: NodeServiceMapping;
      let existingNodeIdsPrivateKeysHash: Map<NodeAlias, Map<string, string>>;

      it('cache current version of private keys', async (): Promise<void> => {
        existingServiceMap = await accountManager.getNodeServiceMap(
          namespace,
          remoteConfig.getClusterRefs(),
          deployment,
        );
        existingNodeIdsPrivateKeysHash = await getNodeAliasesPrivateKeysHash(
          existingServiceMap,
          k8Factory,
          getTemporaryDirectory(),
        );
      }).timeout(keyHashTimeout);

      it('should succeed with init command', async (): Promise<void> => {
        await main(
          LedgerTest.soloLedgerSystemInitArgv(
            deployment,
            argv.getArg<string>(flags.nodeAliasesUnparsed),
            argv.getArg<string>(flags.clusterRef),
          ),
        );
      }).timeout(Duration.ofMinutes(8).toMillis());

      it('should add a new node to the network successfully', async (): Promise<void> => {
        await main(
          ConsensusNodeAddTest.soloConsensusNodeAddArgv(deployment, cacheDirectory, {
            persistentVolumeClaims: true,
            generateGossipKeys: true,
            generateTlsKeys: true,
          }),
        );

        await accountManager.close();
      }).timeout(Duration.ofMinutes(20).toMillis());

      it('should be able to create account after a consensus node add', async (): Promise<void> => {
        await main(LedgerTest.soloLedgerAccountCreateArgv(deployment));
      });

      balanceQueryShouldSucceed(accountManager, namespace, remoteConfig, logger);

      accountCreationShouldSucceed(accountManager, namespace, remoteConfig, logger);

      it('existing nodes private keys should not have changed', async (): Promise<void> => {
        const currentNodeIdsPrivateKeysHash: Map<NodeAlias, Map<string, string>> = await getNodeAliasesPrivateKeysHash(
          existingServiceMap,
          k8Factory,
          getTemporaryDirectory(),
        );

        for (const [nodeAlias, existingKeyHashMap] of existingNodeIdsPrivateKeysHash.entries()) {
          const currentNodeKeyHashMap: Map<string, string> = currentNodeIdsPrivateKeysHash.get(nodeAlias);

          for (const [keyFileName, existingKeyHash] of existingKeyHashMap.entries()) {
            expect(`${nodeAlias}:${keyFileName}:${currentNodeKeyHashMap.get(keyFileName)}`).to.equal(
              `${nodeAlias}:${keyFileName}:${existingKeyHash}`,
            );
          }
        }
      }).timeout(keyHashTimeout);

      it('should save the state, restart node, and preserve account balances', async (): Promise<void> => {
        // create account before stopping
        await accountManager.loadNodeClient(
          namespace,
          remoteConfig.getClusterRefs(),
          deployment,
          argv.getArg<boolean>(flags.forcePortForward),
        );

        const privateKey: PrivateKey = PrivateKey.generate();
        // get random integer between 100 and 1000
        const amount: number = Math.floor(Math.random() * (1000 - 100) + 100);

        const newAccount: TransactionResponse = await new AccountCreateTransaction()
          .setKeyWithoutAlias(privateKey.publicKey)
          .setInitialBalance(Hbar.from(amount, HbarUnit.Hbar))
          .execute(accountManager._nodeClient);

        // Get the new account ID
        const getReceipt: TransactionReceipt = await newAccount.getReceipt(accountManager._nodeClient);
        const accountInfo: {accountId: string; balance: number} = {
          accountId: getReceipt.accountId.toString(),
          balance: amount,
        };

        // create more transactions to save more round of states
        await main(LedgerTest.soloLedgerAccountCreateArgv(deployment));

        await sleep(Duration.ofSeconds(1));

        await main(LedgerTest.soloLedgerAccountCreateArgv(deployment));

        await main(ConsensusNodeTest.soloConsensusNetworkFreezeArgv(deployment));

        await main(ConsensusNodeTest.soloConsensusStateDownloadArgv(deployment, nodeAliasesAfterAdd));

        await main(ConsensusNodeTest.soloConsensusNodeRestartArgv(deployment));

        // check balance of accountInfo.accountId
        await accountManager.loadNodeClient(
          namespace,
          remoteConfig.getClusterRefs(),
          deployment,
          argv.getArg<boolean>(flags.forcePortForward),
        );

        const accountInfoAfterRestart: AccountInfo = await new AccountInfoQuery()
          .setAccountId(accountInfo.accountId)
          .execute(accountManager._nodeClient);

        expect(accountInfoAfterRestart.balance).to.be.eql(Hbar.from(accountInfo.balance, HbarUnit.Hbar));
      }).timeout(Duration.ofMinutes(10).toMillis());
    });

    describe('consensus node update', (): void => {
      const updateNodeId: NodeAlias = 'node2';
      const newAdminKey: string =
        '302e020100300506032b6570042204200cde8d512569610f184b8b399e91e46899805c6171f7c2b8666d2a417bcc66c2';
      let newAccountId: string = '';
      let existingServiceMap: NodeServiceMapping;
      let existingNodeIdsPrivateKeysHash: Map<NodeAlias, Map<string, string>>;

      it('should create a new account for the updated node', async (): Promise<void> => {
        await accountManager.loadNodeClient(
          namespace,
          remoteConfig.getClusterRefs(),
          deployment,
          argv.getArg<boolean>(flags.forcePortForward),
        );
        const privateKey: PrivateKey = PrivateKey.generateED25519();
        const amount: number = 100;

        const newAccount: TransactionResponse = await new AccountCreateTransaction()
          .setKeyWithoutAlias(privateKey)
          .setInitialBalance(Hbar.from(amount, HbarUnit.Hbar))
          .execute(accountManager._nodeClient);

        const getReceipt: TransactionReceipt = await newAccount.getReceipt(accountManager._nodeClient);
        newAccountId = getReceipt.accountId.toString();
        logger.info(`New account created for updated node: ${newAccountId}`);

        // save to k8 secret for later use
        await accountManager.createOrReplaceAccountKeySecret(
          privateKey,
          AccountId.fromString(newAccountId),
          false,
          namespace,
        );
      }).timeout(Duration.ofMinutes(2).toMillis());

      it('cache current version of private keys', async (): Promise<void> => {
        existingServiceMap = await accountManager.getNodeServiceMap(
          namespace,
          remoteConfig.getClusterRefs(),
          deployment,
        );
        existingNodeIdsPrivateKeysHash = await getNodeAliasesPrivateKeysHash(
          existingServiceMap,
          k8Factory,
          getTemporaryDirectory(),
        );
      }).timeout(Duration.ofMinutes(8).toMillis());

      it('should update a new node property successfully', async (): Promise<void> => {
        // generate gossip and tls keys for the updated node
        const temporaryDirectory: string = getTemporaryDirectory();

        const signingKey: NodeKeyObject = await keyManager.generateSigningKey(updateNodeId);
        const signingKeyFiles: PrivateKeyAndCertificateObject = await keyManager.storeSigningKey(
          updateNodeId,
          signingKey,
          temporaryDirectory,
        );
        logger.debug(
          `generated test gossip signing keys for node ${updateNodeId} : ${signingKeyFiles.certificateFile}`,
        );

        const tlsKey: NodeKeyObject = await keyManager.generateGrpcTlsKey(updateNodeId);
        const tlsKeyFiles: PrivateKeyAndCertificateObject = await keyManager.storeTLSKey(
          updateNodeId,
          tlsKey,
          temporaryDirectory,
        );
        logger.debug(`generated test TLS keys for node ${updateNodeId} : ${tlsKeyFiles.certificateFile}`);

        await main(
          NodeUpdateTest.soloNodeUpdateArgv(deployment, cacheDirectory, {
            nodeAlias: updateNodeId,
            newAdminKey,
            newAccountNumber: newAccountId,
            tlsPublicKey: tlsKeyFiles.certificateFile,
            tlsPrivateKey: tlsKeyFiles.privateKeyFile,
            gossipPublicKey: signingKeyFiles.certificateFile,
            gossipPrivateKey: signingKeyFiles.privateKeyFile,
          }),
        );

        await accountManager.close();
      }).timeout(Duration.ofMinutes(30).toMillis());

      balanceQueryShouldSucceed(accountManager, namespace, remoteConfig, logger, updateNodeId);

      accountCreationShouldSucceed(accountManager, namespace, remoteConfig, logger, updateNodeId);

      it('signing key and tls key should not match previous one', async (): Promise<void> => {
        const currentNodeIdsPrivateKeysHash: Map<NodeAlias, Map<string, string>> = await getNodeAliasesPrivateKeysHash(
          existingServiceMap,
          k8Factory,
          getTemporaryDirectory(),
        );

        for (const [nodeAlias, existingKeyHashMap] of existingNodeIdsPrivateKeysHash.entries()) {
          const currentNodeKeyHashMap: Map<string, string> = currentNodeIdsPrivateKeysHash.get(nodeAlias);

          for (const [keyFileName, existingKeyHash] of existingKeyHashMap.entries()) {
            if (
              nodeAlias === updateNodeId &&
              (keyFileName.startsWith(constants.SIGNING_KEY_PREFIX) || keyFileName.startsWith('hedera'))
            ) {
              expect(`${nodeAlias}:${keyFileName}:${currentNodeKeyHashMap.get(keyFileName)}`).not.to.equal(
                `${nodeAlias}:${keyFileName}:${existingKeyHash}`,
              );
            } else {
              expect(`${nodeAlias}:${keyFileName}:${currentNodeKeyHashMap.get(keyFileName)}`).to.equal(
                `${nodeAlias}:${keyFileName}:${existingKeyHash}`,
              );
            }
          }
        }
      }).timeout(keyHashTimeout);

      it('the consensus nodes accountId should be the newAccountId', async (): Promise<void> => {
        // the account-id label on the updated node's pod should reflect the newAccountId
        const pods: Pod[] = await k8Factory
          .default()
          .pods()
          .list(namespace, [`solo.hedera.com/node-name=${updateNodeId}`]);
        const accountId: string = pods[0].labels['solo.hedera.com/account-id'];
        expect(accountId).to.equal(newAccountId);
      }).timeout(Duration.ofMinutes(10).toMillis());
    });

    describe('consensus network upgrade', (): void => {
      const zipFile: string = 'upgrade.zip';

      it('should succeed with the network upgrade command', async (): Promise<void> => {
        // Create file version.txt at tmp directory
        const temporaryDirectory: string = getTemporaryDirectory();
        writeFileSync(`${temporaryDirectory}/version.txt`, TEST_UPGRADE_TO_VERSION);

        // Create upgrade.zip file from tmp directory using zippy.ts
        const zipper: Zippy = new Zippy(logger);
        await zipper.zip(temporaryDirectory, zipFile);

        const {newArgv, optionFromFlag} = BaseCommandTest;
        const upgradeArguments: string[] = newArgv();
        upgradeArguments.push(
          ConsensusCommandDefinition.COMMAND_NAME,
          ConsensusCommandDefinition.NETWORK_SUBCOMMAND_NAME,
          ConsensusCommandDefinition.NETWORK_UPGRADE,
          optionFromFlag(flags.deployment),
          deployment,
          optionFromFlag(flags.upgradeZipFile),
          zipFile,
        );
        await main(upgradeArguments);
      }).timeout(Duration.ofMinutes(5).toMillis());

      it('network nodes version file was upgraded', async (): Promise<void> => {
        // Copy the version.txt file from the pod data/upgrade/current directory
        const temporaryDirectory: string = getTemporaryDirectory();
        const pods: Pod[] = await k8Factory.default().pods().list(namespace, ['solo.hedera.com/type=network-node']);
        const podReference: PodReference = pods[0].podReference;
        const containerReference: ContainerReference = ContainerReference.of(podReference, constants.ROOT_CONTAINER);
        await k8Factory
          .default()
          .containers()
          .readByRef(containerReference)
          .copyFrom(`${constants.HEDERA_HAPI_PATH}/data/upgrade/current/version.txt`, temporaryDirectory);

        // Compare the version.txt
        const version: string = readFileSync(`${temporaryDirectory}/version.txt`, 'utf8');
        expect(version).to.equal(TEST_UPGRADE_TO_VERSION);
      }).timeout(Duration.ofMinutes(5).toMillis());
    });

    describe('consensus node destroy', (): void => {
      const nodeAlias: NodeAlias = 'node1';

      it('should delete a node from the network successfully', async (): Promise<void> => {
        await main(NodeDestroyTest.soloNodeDestroyArgv(deployment, nodeAlias, cacheDirectory));

        await accountManager.close();
      }).timeout(Duration.ofMinutes(10).toMillis());

      balanceQueryShouldSucceed(accountManager, namespace, remoteConfig, logger, nodeAlias);

      accountCreationShouldSucceed(accountManager, namespace, remoteConfig, logger, nodeAlias);

      it('deleted consensus node should not be running', async (): Promise<void> => {
        const pods: Pod[] = await k8Factory.default().pods().list(namespace, ['solo.hedera.com/type=network-node']);
        expect(pods.length).to.equal(2);
      }).timeout(Duration.ofMinutes(10).toMillis());
    });
  });
}).timeout(Duration.ofMinutes(30).toMillis());
