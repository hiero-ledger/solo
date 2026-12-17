// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {describe, it} from 'mocha';
import net from 'node:net';
import {PortUtilities} from '../../../../src/business/utils/port-utilities.js';
import {type SoloLogger} from '../../../../src/core/logging/solo-logger.js';
import {SoloPinoLogger} from '../../../../src/core/logging/solo-pino-logger.js';
import sinon from 'sinon';

// Mock logger for testing
const mockLogger: SoloLogger = sinon.createStubInstance(SoloPinoLogger) as unknown as SoloLogger;

/** Ports near the top of the range leave no headroom for the upward "next port" scan. */
const PORT_SCAN_HEADROOM_LIMIT: number = 65_000;
const MAX_BIND_ATTEMPTS: number = 10;

/**
 * Occupy an OS-assigned ephemeral port and return it together with the server holding it.
 * An OS-assigned port is free at bind time, so the test cannot collide with host services.
 */
async function occupyRandomPort(): Promise<{server: net.Server; port: number}> {
  for (let attempt: number = 0; attempt < MAX_BIND_ATTEMPTS; attempt++) {
    const server: net.Server = net.createServer();
    await new Promise<void>((resolve, reject): void => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', (): void => resolve());
    });

    const address: string | net.AddressInfo | null = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('server did not report a bound address');
    }
    if (address.port <= PORT_SCAN_HEADROOM_LIMIT) {
      return {server, port: address.port};
    }

    await closeServer(server);
  }
  throw new Error(
    `could not bind an ephemeral port at or below ${PORT_SCAN_HEADROOM_LIMIT} in ${MAX_BIND_ATTEMPTS} attempts`,
  );
}

async function closeServer(server: net.Server): Promise<void> {
  await new Promise<void>((resolve, reject): void => {
    server.close((error?: Error): void => (error ? reject(error) : resolve()));
  });
}

describe('Port Utils', (): void => {
  describe('findAvailablePort', (): void => {
    it('should find the next available port when the initial port is in use', async (): Promise<void> => {
      // An OS-assigned port keeps the test independent of whatever the host is running
      const {server, port: basePort} = await occupyRandomPort();

      try {
        // Verify the port is actually in use
        const isBasePortAvailable: boolean = await PortUtilities.isPortAvailable(basePort);
        expect(isBasePortAvailable).to.be.false;

        // Call findAvailablePort with the occupied port
        const availablePort: number = await PortUtilities.findAvailablePort(basePort, 5000, mockLogger);

        // The occupied port must be skipped. The result is not asserted to be exactly
        // basePort + 1: an external process could legitimately hold that one too.
        expect(availablePort).to.be.greaterThan(basePort);
        expect(await PortUtilities.isPortAvailable(availablePort)).to.be.true;
      } finally {
        await closeServer(server);
      }
    });

    it('should return the initial port if it is available', async (): Promise<void> => {
      // Grab an OS-assigned port and release it, so the request starts from a known-free port
      const {server, port: freePort} = await occupyRandomPort();
      await closeServer(server);

      // Verify the port is available first
      const isPortAvailable: boolean = await PortUtilities.isPortAvailable(freePort);
      expect(isPortAvailable).to.be.true;

      // Call findAvailablePort with an available port
      const availablePort: number = await PortUtilities.findAvailablePort(freePort, 5000, mockLogger);

      // Verify that the returned port is the same as the input port
      expect(availablePort).to.equal(freePort);
    });
  });
});
