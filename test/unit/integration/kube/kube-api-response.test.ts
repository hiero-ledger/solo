// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {KubeApiResponse} from '../../../../src/integration/kube/kube-api-response.js';

describe('KubeApiResponse.isTransientConnectionError', (): void => {
  it('treats a reset connection to the API server as transient', (): void => {
    const error: Error = new Error(
      'request to https://127.0.0.1:53026/api/v1/namespaces/one-shot/pods failed, reason: read ECONNRESET',
    );
    expect(KubeApiResponse.isTransientConnectionError(error)).to.equal(true);
  });

  it('reads the error code when the message does not name it', (): void => {
    const error: Error = Object.assign(new Error('request failed'), {code: 'ECONNREFUSED'});
    expect(KubeApiResponse.isTransientConnectionError(error)).to.equal(true);
  });

  it('treats a dropped TLS socket as transient', (): void => {
    expect(
      KubeApiResponse.isTransientConnectionError(
        new Error('Client network socket disconnected before secure TLS connection'),
      ),
    ).to.equal(true);
  });

  it('does not treat an API server response as a connection error', (): void => {
    expect(KubeApiResponse.isTransientConnectionError(new Error('HTTP-Code: 503 Message: Unavailable'))).to.equal(
      false,
    );
    expect(KubeApiResponse.isTransientConnectionError(new Error('pods "network-node1-0" not found'))).to.equal(false);
  });

  it('ignores values that are not errors', (): void => {
    expect(KubeApiResponse.isTransientConnectionError('read ECONNRESET')).to.equal(false);
    expect(KubeApiResponse.isTransientConnectionError({code: 'ECONNRESET'})).to.equal(false);
  });
});
