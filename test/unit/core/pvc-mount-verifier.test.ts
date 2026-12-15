// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {afterEach, beforeEach, describe, it} from 'mocha';
import sinon, {type SinonStub} from 'sinon';
import {PvcMountVerifier} from '../../../src/core/pvc-mount-verifier.js';
import {PvcMountFindingKind} from '../../../src/core/pvc-mount-finding-kind.js';
import {type PvcMountFinding} from '../../../src/core/pvc-mount-finding.js';
import {NamespaceName} from '../../../src/types/namespace/namespace-name.js';
import {PodReference} from '../../../src/integration/kube/resources/pod/pod-reference.js';
import {PodName} from '../../../src/integration/kube/resources/pod/pod-name.js';
import {PvcReference} from '../../../src/integration/kube/resources/pvc/pvc-reference.js';
import {PvcName} from '../../../src/integration/kube/resources/pvc/pvc-name.js';
import {type Pod} from '../../../src/integration/kube/resources/pod/pod.js';
import {type ContainerStatus} from '../../../src/integration/kube/resources/pod/container-status.js';
import {type ContainerReference} from '../../../src/integration/kube/resources/container/container-reference.js';
import {type PvcDetail} from '../../../src/integration/kube/resources/pvc/pvc-detail.js';
import {resetForTest} from '../../test-container.js';

const NAMESPACE: NamespaceName = NamespaceName.of('solo');
const GIBIBYTE: number = 1024 ** 3;

/** A consensus node pod mounting one claim per stream directory, as the solo chart renders it. */
function buildPod(): Pod {
  return {
    podReference: PodReference.of(NAMESPACE, PodName.of('network-node1-0')),
    persistentVolumeClaimMounts: [
      {
        claimName: 'hgcapp-data-saved-network-node1-0',
        volumeName: 'hgcapp-data-saved',
        containerName: 'root-container',
        mountPath: '/opt/hgcapp/services-hedera/HapiApp2.0/data/saved',
      },
    ],
  } as Pod;
}

function buildClaim(requestedStorageBytes: number): PvcDetail {
  return {
    pvcReference: PvcReference.of(NAMESPACE, PvcName.of('hgcapp-data-saved-network-node1-0')),
    phase: 'Bound',
    requestedStorageBytes,
    storageClassName: 'local-path',
  };
}

/** A pod whose init container mounts the same claim as the running container. */
function buildPodWithInitContainer(initStatus: ContainerStatus): Pod {
  return {
    podReference: PodReference.of(NAMESPACE, PodName.of('network-node1-0')),
    persistentVolumeClaimMounts: [
      {
        claimName: 'hgcapp-data-saved-network-node1-0',
        volumeName: 'hgcapp-data-saved',
        containerName: 'init-copier',
        mountPath: '/opt/hgcapp/services-hedera/HapiApp2.0/data/saved',
      },
      {
        claimName: 'hgcapp-data-saved-network-node1-0',
        volumeName: 'hgcapp-data-saved',
        containerName: 'root-container',
        mountPath: '/opt/hgcapp/services-hedera/HapiApp2.0/data/saved',
      },
    ],
    allContainerStatuses: [initStatus, {name: 'root-container', ready: true}],
  } as Pod;
}

describe('PvcMountVerifier', (): void => {
  let listPodsStub: SinonStub;
  let readAllPvcsStub: SinonStub;
  let execContainerStub: SinonStub;
  let verifier: PvcMountVerifier;

  beforeEach((): void => {
    resetForTest();
    listPodsStub = sinon.stub().resolves([buildPod()]);
    readAllPvcsStub = sinon.stub().resolves([buildClaim(500 * GIBIBYTE)]);
    execContainerStub = sinon.stub();

    const k8Factory: object = {
      getK8: (): object => ({
        pods: (): object => ({list: listPodsStub}),
        pvcs: (): object => ({readAll: readAllPvcsStub}),
        containers: (): object => ({readByRef: (): object => ({execContainer: execContainerStub})}),
      }),
    };

    verifier = new PvcMountVerifier(undefined, k8Factory as never);
  });

  afterEach((): void => {
    sinon.restore();
  });

  it('reports a claim mounted on a filesystem far smaller than it requested', async (): Promise<void> => {
    // 440GiB system disk standing in for a data array that never mounted, against a 500Gi claim.
    execContainerStub.resolves(`/opt/hgcapp/services-hedera/HapiApp2.0/data/saved\t${440 * GIBIBYTE}\n`);

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', [
      'solo.hedera.com/type=network-node',
    ]);

    expect(findings).to.have.lengthOf(1);
    expect(findings[0].kind).to.equal(PvcMountFindingKind.UnderProvisioned);
    expect(findings[0].claimName).to.equal('hgcapp-data-saved-network-node1-0');
    expect(findings[0].description).to.include('requested 500GiB');
    expect(findings[0].description).to.include('backed by only 440GiB');
  });

  it('accepts a mount that provides the requested capacity', async (): Promise<void> => {
    execContainerStub.resolves(`/opt/hgcapp/services-hedera/HapiApp2.0/data/saved\t${500 * GIBIBYTE}\n`);

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);

    expect(findings).to.be.empty;
  });

  it('tolerates filesystem overhead just under the requested size', async (): Promise<void> => {
    // A correctly provisioned 500Gi volume reports slightly less once formatted.
    execContainerStub.resolves(`/opt/hgcapp/services-hedera/HapiApp2.0/data/saved\t${491 * GIBIBYTE}\n`);

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);

    expect(findings).to.be.empty;
  });

  it('reports a pod that has no claim-backed mounts at all', async (): Promise<void> => {
    listPodsStub.resolves([
      {podReference: PodReference.of(NAMESPACE, PodName.of('network-node1-0')), persistentVolumeClaimMounts: []} as Pod,
    ]);

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);

    expect(findings).to.have.lengthOf(1);
    expect(findings[0].kind).to.equal(PvcMountFindingKind.NoPersistentStorage);
    expect(execContainerStub).to.not.have.been.called;
  });

  it('does not report a mount it could not probe', async (): Promise<void> => {
    execContainerStub.rejects(new Error('OCI runtime exec failed: exec format error'));

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);

    expect(findings).to.be.empty;
  });

  it('gives up on a probe that never returns instead of stalling', async (): Promise<void> => {
    const clock: sinon.SinonFakeTimers = sinon.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    execContainerStub.returns(new Promise((): void => {}));

    const pending: Promise<PvcMountFinding[]> = verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);
    await clock.tickAsync(61_000);

    expect(await pending).to.be.empty;
    clock.restore();
  });

  it('does not report a mount whose probe output is unusable', async (): Promise<void> => {
    execContainerStub.resolves('df: /opt/hgcapp: No such file or directory\n');

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);

    expect(findings).to.be.empty;
  });

  it('does not report a claim whose requested size is unknown', async (): Promise<void> => {
    readAllPvcsStub.resolves([]);
    execContainerStub.resolves(`/opt/hgcapp/services-hedera/HapiApp2.0/data/saved\t${1 * GIBIBYTE}\n`);

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);

    expect(findings).to.be.empty;
  });

  it('makes no probe calls when no pods match the labels', async (): Promise<void> => {
    listPodsStub.resolves([]);

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);

    expect(findings).to.be.empty;
    expect(readAllPvcsStub).to.not.have.been.called;
    expect(execContainerStub).to.not.have.been.called;
  });
});

describe('PvcMountVerifier container selection', (): void => {
  let listPodsStub: SinonStub;
  let readAllPvcsStub: SinonStub;
  let execContainerStub: SinonStub;
  let probedContainerNames: string[];
  let verifier: PvcMountVerifier;

  beforeEach((): void => {
    resetForTest();
    probedContainerNames = [];
    listPodsStub = sinon.stub();
    readAllPvcsStub = sinon.stub().resolves([buildClaim(500 * GIBIBYTE)]);
    // 440GiB system disk standing in for a data array that never mounted, against a 500Gi claim.
    execContainerStub = sinon.stub().resolves(`/opt/hgcapp/services-hedera/HapiApp2.0/data/saved\t${440 * GIBIBYTE}\n`);

    const k8Factory: object = {
      getK8: (): object => ({
        pods: (): object => ({list: listPodsStub}),
        pvcs: (): object => ({readAll: readAllPvcsStub}),
        containers: (): object => ({
          readByRef: (reference: ContainerReference): object => {
            probedContainerNames.push(reference.name.toString());
            return {execContainer: execContainerStub};
          },
        }),
      }),
    };

    verifier = new PvcMountVerifier(undefined, k8Factory as never);
  });

  afterEach((): void => {
    sinon.restore();
  });

  it('does not probe a completed init container, and still verifies the running one', async (): Promise<void> => {
    // A completed init container reports exit code 0, which is falsy: the skip must test for
    // undefined, not truthiness, or the terminated status would be missed.
    listPodsStub.resolves([
      buildPodWithInitContainer({name: 'init-copier', terminatedReason: 'Completed', terminatedExitCode: 0}),
    ]);

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);

    expect(probedContainerNames).to.deep.equal(['root-container']);
    expect(findings).to.have.lengthOf(1);
    expect(findings[0].kind).to.equal(PvcMountFindingKind.UnderProvisioned);
    expect(findings[0].claimName).to.equal('hgcapp-data-saved-network-node1-0');
  });

  it('does not probe a container that has not started yet', async (): Promise<void> => {
    listPodsStub.resolves([buildPodWithInitContainer({name: 'init-copier', waitingReason: 'ContainerCreating'})]);

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);

    expect(probedContainerNames).to.deep.equal(['root-container']);
    expect(findings).to.have.lengthOf(1);
  });

  it('probes every container with mounts when the pod reports no statuses', async (): Promise<void> => {
    listPodsStub.resolves([
      {
        podReference: PodReference.of(NAMESPACE, PodName.of('network-node1-0')),
        persistentVolumeClaimMounts: [
          {
            claimName: 'hgcapp-data-saved-network-node1-0',
            volumeName: 'hgcapp-data-saved',
            containerName: 'init-copier',
            mountPath: '/opt/hgcapp/services-hedera/HapiApp2.0/data/saved',
          },
          {
            claimName: 'hgcapp-data-saved-network-node1-0',
            volumeName: 'hgcapp-data-saved',
            containerName: 'root-container',
            mountPath: '/opt/hgcapp/services-hedera/HapiApp2.0/data/saved',
          },
        ],
      } as Pod,
    ]);

    const findings: PvcMountFinding[] = await verifier.verify(NAMESPACE, 'context-1', ['app=network-node']);

    // Both containers get probed, so the under-provisioned claim is reported once per container.
    expect(probedContainerNames).to.deep.equal(['init-copier', 'root-container']);
    expect(findings).to.have.lengthOf(2);
  });
});
