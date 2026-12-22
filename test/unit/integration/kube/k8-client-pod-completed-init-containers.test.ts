// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {beforeEach, describe, it} from 'mocha';
import {K8ClientPod} from '../../../../src/integration/kube/k8-client/resources/pod/k8-client-pod.js';
import {type Pod} from '../../../../src/integration/kube/resources/pod/pod.js';
import {resetForTest} from '../../../test-container.js';

/** Builds a pod from raw spec and status fixtures, exercising `fromV1Pod`. */
function buildPod(spec: object, status: object): Pod {
  const rawPod: object = {
    metadata: {name: 'network-node1-0', namespace: 'solo', labels: {}},
    spec: {containers: [{name: 'root-container'}], ...spec},
    status: {phase: 'Running', ...status},
  };
  return K8ClientPod.fromV1Pod(rawPod as never, undefined as never, undefined as never, undefined as never, '');
}

describe('K8ClientPod completed init containers', (): void => {
  beforeEach((): void => {
    resetForTest();
  });

  it('lists an init container that exited 0 even when Kubernetes reports no reason', (): void => {
    const pod: Pod = buildPod(
      {initContainers: [{name: 'init-copier'}]},
      {initContainerStatuses: [{name: 'init-copier', state: {terminated: {exitCode: 0}}}]},
    );

    expect(pod.completedInitContainerNames).to.deep.equal(['init-copier']);
  });

  it('does not list an init container that exited with a non-zero code', (): void => {
    const pod: Pod = buildPod(
      {initContainers: [{name: 'init-copier'}]},
      {initContainerStatuses: [{name: 'init-copier', state: {terminated: {exitCode: 1, reason: 'Error'}}}]},
    );

    expect(pod.completedInitContainerNames).to.be.empty;
  });

  it('does not list init containers that are waiting or running', (): void => {
    const pod: Pod = buildPod(
      {initContainers: [{name: 'init-waiting'}, {name: 'init-running'}]},
      {
        initContainerStatuses: [
          {name: 'init-waiting', state: {waiting: {reason: 'PodInitializing'}}},
          {name: 'init-running', state: {running: {startedAt: '2026-01-01T00:00:00Z'}}},
        ],
      },
    );

    expect(pod.completedInitContainerNames).to.be.empty;
  });

  it('does not list a native sidecar that exited 0', (): void => {
    const pod: Pod = buildPod(
      {initContainers: [{name: 'sidecar', restartPolicy: 'Always'}]},
      {initContainerStatuses: [{name: 'sidecar', state: {terminated: {exitCode: 0}}}]},
    );

    expect(pod.completedInitContainerNames).to.be.empty;
  });

  it('does not list a regular container that exited 0', (): void => {
    const pod: Pod = buildPod({}, {containerStatuses: [{name: 'root-container', state: {terminated: {exitCode: 0}}}]});

    expect(pod.completedInitContainerNames).to.be.empty;
  });

  it('is empty when the pod reports no statuses', (): void => {
    const pod: Pod = buildPod({initContainers: [{name: 'init-copier'}]}, {});

    expect(pod.completedInitContainerNames).to.be.empty;
  });
});
