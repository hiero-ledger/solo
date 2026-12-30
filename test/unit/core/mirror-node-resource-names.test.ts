// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {describe, it} from 'mocha';
import sinon from 'sinon';

import {MirrorNodeResourceNames} from '../../../src/core/mirror-node-resource-names.js';
import {NamespaceName} from '../../../src/types/namespace/namespace-name.js';
import {type K8} from '../../../src/integration/kube/k8.js';

describe('MirrorNodeResourceNames', (): void => {
  const namespace: NamespaceName = NamespaceName.of('solo');

  // Two namespaces from https://github.com/hiero-ledger/solo/issues/6562 that the legacy names truncated to the same value
  const longNamespace: NamespaceName = NamespaceName.of('chewie-sample-release-automation-r93901');
  const otherLongNamespace: NamespaceName = NamespaceName.of('chewie-sample-release-automation-r93907');
  const legacyPrimaryName: string = 'mirror-ingress-controller-chewie-sample-release-automation-r939';
  const legacySecondName: string = 'mirror-ingress-controller-chewie-sample-release-automation-r9-2';

  function k8WithSecrets(existingSecrets: string[], existingServices: string[] = []): K8 {
    const exists: sinon.SinonStub = sinon
      .stub()
      .callsFake(async (_namespace: NamespaceName, name: string): Promise<boolean> => existingSecrets.includes(name));
    const list: sinon.SinonStub = sinon
      .stub()
      .resolves(existingServices.map((name: string): {metadata: {name: string}} => ({metadata: {name}})));
    return {
      secrets: (): {exists: sinon.SinonStub} => ({exists}),
      services: (): {list: sinon.SinonStub} => ({list}),
    } as unknown as K8;
  }

  describe('primary', (): void => {
    const names: MirrorNodeResourceNames = MirrorNodeResourceNames.primary();

    it('uses the historical names', (): void => {
      expect(names.isPrimary).to.be.true;
      expect(names.passwordsSecretName).to.equal('mirror-passwords');
      expect(names.databaseName).to.equal('mirror_node');
      expect(names.databaseUsername('owner')).to.equal('mirror_node');
      expect(names.databaseUsername('rest')).to.equal('mirror_rest');
      expect(names.databaseUsername('restjava')).to.equal('mirror_rest_java');
      expect(names.ingressClassName).to.equal('mirror-ingress-class');
      expect(names.ingressControllerClass).to.equal('mirror-ingress-controller');
      expect(names.ingressControllerName('solo')).to.equal('mirror-ingress-controller-solo');
      expect(names.ingressLeaderConfigMapName).to.equal('ingress-controller-leader-mirror-ingress-class');
      expect(names.tlsSecretName).to.equal('ca-secret-mirror-node');
    });
  });

  describe('forId', (): void => {
    const names: MirrorNodeResourceNames = MirrorNodeResourceNames.forId(2);

    it('suffixes every name with the component id', (): void => {
      expect(names.isPrimary).to.be.false;
      expect(names.passwordsSecretName).to.equal('mirror-passwords-2');
      expect(names.databaseName).to.equal('mirror_node_2');
      expect(names.databaseUsername('owner')).to.equal('mirror_node_2');
      expect(names.databaseUsername('importer')).to.equal('mirror_importer_2');
      expect(names.ingressClassName).to.equal('mirror-ingress-class-2');
      expect(names.ingressControllerClass).to.equal('mirror-ingress-controller-2');
      expect(names.ingressControllerName('solo')).to.equal('mirror-ingress-controller-solo-2');
      expect(names.ingressLeaderConfigMapName).to.equal('ingress-controller-leader-mirror-ingress-class-2');
      expect(names.tlsSecretName).to.equal('ca-secret-mirror-node-2');
    });

    it('keeps the ingress controller names of two mirror nodes in a long namespace apart and within 63 characters', (): void => {
      const namespace: string = 'multiple-mirror-nodes-example-namespace';
      const primary: string = MirrorNodeResourceNames.primary().ingressControllerName(namespace);
      const second: string = names.ingressControllerName(namespace);
      const third: string = MirrorNodeResourceNames.forId(10).ingressControllerName(namespace);

      expect(primary).to.have.length.of.at.most(63);
      expect(second).to.have.length.of.at.most(63);
      expect(second.endsWith('-2')).to.be.true;
      expect(third.endsWith('-10')).to.be.true;
      expect(new Set([primary, second, third]).size).to.equal(3);
    });

    it('never ends the shortened ingress controller name with a dash before the hash', (): void => {
      // The 26 character prefix plus 28 namespace characters (primary) or 26 (id 2) fill the base before the hash
      const cases: [MirrorNodeResourceNames, string][] = [
        [MirrorNodeResourceNames.primary(), `${'a'.repeat(27)}-${'b'.repeat(20)}`],
        [names, `${'a'.repeat(25)}-${'b'.repeat(20)}`],
      ];
      for (const [resourceNames, namespace] of cases) {
        const name: string = resourceNames.ingressControllerName(namespace);

        expect(name).to.not.include('--');
        expect(name).to.have.length.below(63);
      }
    });

    it('keeps the unshortened ingress controller name up to 63 characters and hashes it beyond', (): void => {
      const prefix: string = 'mirror-ingress-controller-';
      const primary: MirrorNodeResourceNames = MirrorNodeResourceNames.primary();

      expect(primary.ingressControllerName('a'.repeat(37))).to.equal(`${prefix}${'a'.repeat(37)}`);
      expect(names.ingressControllerName('a'.repeat(35))).to.equal(`${prefix}${'a'.repeat(35)}-2`);

      const hashedPrimary: string = primary.ingressControllerName('a'.repeat(38));
      const hashedSecond: string = names.ingressControllerName('a'.repeat(36));
      expect(hashedPrimary).to.have.length(63);
      expect(hashedPrimary).to.not.equal(`${prefix}${'a'.repeat(37)}`);
      expect(hashedSecond).to.have.length(63);
      expect(hashedSecond).to.not.equal(`${prefix}${'a'.repeat(35)}-2`);
    });

    it('keeps the ingress controller names of two long namespaces that share a prefix apart', (): void => {
      for (const resourceNames of [MirrorNodeResourceNames.primary(), names]) {
        const name: string = resourceNames.ingressControllerName(longNamespace.name);
        const otherName: string = resourceNames.ingressControllerName(otherLongNamespace.name);

        expect(name).to.not.equal(otherName);
        expect(name).to.have.length.of.at.most(63);
        expect(otherName).to.have.length.of.at.most(63);
        expect(name).to.not.include('--');
      }
    });

    it('derives the shortened ingress controller name deterministically from the namespace', (): void => {
      expect(MirrorNodeResourceNames.primary().ingressControllerName(longNamespace.name)).to.equal(
        'mirror-ingress-controller-chewie-sample-release-automa-bd02487e',
      );
      expect(names.ingressControllerName(longNamespace.name)).to.equal(
        'mirror-ingress-controller-chewie-sample-release-auto-bd02487e-2',
      );
    });

    it('never shares a database user with the primary mirror node', (): void => {
      const primaryUsers: string[] = Object.values(MirrorNodeResourceNames.primary().databaseUsernames);
      const users: string[] = Object.values(names.databaseUsernames);

      expect(users).to.have.length(8);
      expect(users.filter((user: string): boolean => primaryUsers.includes(user))).to.deep.equal([]);
    });
  });

  describe('resolveExisting', (): void => {
    it('uses the suffixed names when the suffixed passwords secret exists', async (): Promise<void> => {
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveExisting(
        k8WithSecrets(['mirror-passwords', 'mirror-passwords-2']),
        namespace,
        2,
      );

      expect(names.passwordsSecretName).to.equal('mirror-passwords-2');
    });

    it('keeps the legacy names of a mirror node deployed before multiple mirror nodes were supported', async (): Promise<void> => {
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveExisting(
        k8WithSecrets(['mirror-passwords']),
        namespace,
        2,
      );

      expect(names.isPrimary).to.be.true;
    });

    it('keeps the truncated ingress controller name of a mirror node deployed before names were hashed', async (): Promise<void> => {
      const k8: K8 = k8WithSecrets(['mirror-passwords'], [legacyPrimaryName]);
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveExisting(k8, longNamespace, 1);

      expect(names.ingressControllerName(longNamespace.name)).to.equal(legacyPrimaryName);
      expect((k8.services().list as sinon.SinonStub).calledOnceWithExactly(longNamespace)).to.be.true;
    });

    it('matches a truncated ingress controller name whose cut fell on a dash', async (): Promise<void> => {
      // The legacy primary name keeps 37 namespace characters, so the cut falls on the dash and drops it
      const dashedNamespace: NamespaceName = NamespaceName.of(`${'a'.repeat(36)}-${'b'.repeat(5)}`);
      const legacyName: string = `mirror-ingress-controller-${'a'.repeat(36)}`;
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveExisting(
        k8WithSecrets(['mirror-passwords'], [legacyName]),
        dashedNamespace,
        1,
      );

      expect(names.ingressControllerName(dashedNamespace.name)).to.equal(legacyName);
    });

    it('uses the hashed ingress controller name when no service has the truncated name', async (): Promise<void> => {
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveExisting(
        k8WithSecrets(['mirror-passwords']),
        longNamespace,
        1,
      );

      expect(names.ingressControllerName(longNamespace.name)).to.equal(
        MirrorNodeResourceNames.primary().ingressControllerName(longNamespace.name),
      );
    });

    it('does not look up services when the ingress controller name was never shortened', async (): Promise<void> => {
      const k8: K8 = k8WithSecrets(['mirror-passwords']);
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveExisting(k8, namespace, 1);

      expect(names.ingressControllerName(namespace.name)).to.equal('mirror-ingress-controller-solo');
      expect((k8.services().list as sinon.SinonStub).called).to.be.false;
    });
  });

  describe('resolveForDeploy', (): void => {
    it('gives the first mirror node in the namespace the legacy names', async (): Promise<void> => {
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveForDeploy(
        k8WithSecrets([]),
        namespace,
        1,
        false,
        false,
      );

      expect(names.isPrimary).to.be.true;
    });

    it('suffixes the names when another mirror node is registered in the namespace', async (): Promise<void> => {
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveForDeploy(
        k8WithSecrets(['mirror-passwords']),
        namespace,
        2,
        false,
        true,
      );

      expect(names.passwordsSecretName).to.equal('mirror-passwords-2');
    });

    it('keeps the legacy names when re-running the deploy of the primary mirror node', async (): Promise<void> => {
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveForDeploy(
        k8WithSecrets(['mirror-passwords']),
        namespace,
        1,
        true,
        true,
      );

      expect(names.isPrimary).to.be.true;
    });

    it('keeps the suffixed names when re-running the deploy of an additional mirror node', async (): Promise<void> => {
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveForDeploy(
        k8WithSecrets(['mirror-passwords', 'mirror-passwords-2']),
        namespace,
        2,
        true,
        true,
      );

      expect(names.passwordsSecretName).to.equal('mirror-passwords-2');
    });

    it('keeps the truncated ingress controller name when upgrading an additional mirror node', async (): Promise<void> => {
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveForDeploy(
        k8WithSecrets(['mirror-passwords', 'mirror-passwords-2'], [legacyPrimaryName, legacySecondName]),
        longNamespace,
        2,
        true,
        true,
      );

      expect(names.ingressControllerName(longNamespace.name)).to.equal(legacySecondName);
    });

    it('gives a new mirror node in a long namespace the hashed ingress controller name', async (): Promise<void> => {
      const names: MirrorNodeResourceNames = await MirrorNodeResourceNames.resolveForDeploy(
        k8WithSecrets(['mirror-passwords'], [legacyPrimaryName]),
        longNamespace,
        2,
        false,
        true,
      );

      expect(names.ingressControllerName(longNamespace.name)).to.equal(
        'mirror-ingress-controller-chewie-sample-release-auto-bd02487e-2',
      );
    });
  });
});
