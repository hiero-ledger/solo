// SPDX-License-Identifier: Apache-2.0

import {setTimeout as delay} from 'node:timers/promises';
import {Failure} from './contract.mjs';

// Solo's chain ID, 298, as the Relay reports it.
export const CHAIN_ID = '0x12a';

// JSON-RPC to the candidate Relay: HTTP calls to the HTTP relay and one `newHeads` subscription to the WebSocket
// server. Every answer that is wrong for this run names the candidate, because the Relay is the only thing that
// produced it (relay lane spec, Attribution).
export class RelayClient {
  static #id = 0;

  static async call(url, method, parameters = [], timeout = 10_000) {
    let response;
    let body;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({jsonrpc: '2.0', id: ++RelayClient.#id, method, params: parameters}),
        signal: AbortSignal.timeout(timeout),
      });
      body = await response.json();
    } catch (error) {
      throw new Failure('candidate', `Relay ${method} did not answer: ${error.message}`, {cause: error});
    }
    if (body?.error) {
      throw new Failure('candidate', `Relay ${method} returned error ${body.error.code}: ${body.error.message}`);
    }
    if (!response.ok || !Object.hasOwn(body ?? {}, 'result')) {
      throw new Failure('candidate', `Relay ${method} returned HTTP ${response.status} without a result`);
    }
    return body.result;
  }

  // Polls a method until `check` accepts its result, so a value the Relay has not caught up with yet is retried.
  static async until(url, method, parameters, check, description, timeout = 60_000) {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      last = await RelayClient.call(url, method, parameters, Math.min(10_000, Math.max(1, end - Date.now())));
      if (check(last)) {
        return last;
      }
      await delay(Math.min(1000, Math.max(0, end - Date.now())));
    }
    throw new Failure(
      'candidate',
      `Relay ${method} did not ${description} within ${timeout}ms (last ${JSON.stringify(last)?.slice(0, 200)})`,
    );
  }

  static quantity(value, method) {
    if (typeof value !== 'string' || !/^0x[\da-f]+$/i.test(value)) {
      throw new Failure('candidate', `Relay ${method} returned ${JSON.stringify(value)}, not a quantity`);
    }
    return BigInt(value);
  }

  // Whether a receipt is the successful receipt of the transaction the kit sent.
  static receiptMatches(receipt, sent) {
    return (
      receipt?.status === '0x1' &&
      receipt.transactionHash?.toLowerCase() === sent.hash.toLowerCase() &&
      receipt.from?.toLowerCase() === sent.from.toLowerCase() &&
      receipt.to?.toLowerCase() === sent.to.toLowerCase()
    );
  }

  // Opens a `newHeads` subscription. `heads` collects every notified block number; the returned object waits for one
  // at or past a block, and closes the subscription with `eth_unsubscribe`.
  static subscribe(url, timeout = 30_000) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const pending = new Map();
      const heads = [];
      const waiters = new Set();
      let id = 0;
      let closed;
      const send = (method, parameters) =>
        new Promise((done, failed) => {
          const request = ++id;
          pending.set(request, {done, failed, method});
          socket.send(JSON.stringify({jsonrpc: '2.0', id: request, method, params: parameters}));
        });
      const fail = error => {
        closed ||= error;
        for (const {failed} of pending.values()) {
          failed(error);
        }
        pending.clear();
        for (const waiter of waiters) {
          waiter.failed(error);
        }
        reject(error);
      };
      const timer = setTimeout(
        () => fail(new Failure('candidate', `Relay WebSocket did not accept eth_subscribe within ${timeout}ms`)),
        timeout,
      );
      socket.addEventListener('error', event =>
        fail(new Failure('candidate', `Relay WebSocket failed: ${event.message ?? event.error?.message ?? 'error'}`)),
      );
      socket.addEventListener('close', () =>
        fail(new Failure('candidate', 'Relay WebSocket closed before the subscription ended')),
      );
      socket.addEventListener('message', event => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          fail(new Failure('candidate', `Relay WebSocket sent a message that is not JSON: ${String(event.data)}`));
          return;
        }
        if (message.method === 'eth_subscription') {
          const number = message.params?.result?.number;
          if (typeof number === 'string' && /^0x[\da-f]+$/i.test(number)) {
            heads.push(BigInt(number));
            for (const waiter of waiters) {
              waiter.check();
            }
          }
          return;
        }
        const request = pending.get(message.id);
        if (request) {
          pending.delete(message.id);
          if (message.error) {
            request.failed(
              new Failure(
                'candidate',
                `Relay ${request.method} returned error ${message.error.code}: ${message.error.message}`,
              ),
            );
          } else {
            request.done(message.result);
          }
        }
      });
      socket.addEventListener('open', async () => {
        try {
          const subscription = await send('eth_subscribe', ['newHeads']);
          clearTimeout(timer);
          if (typeof subscription !== 'string' || !subscription) {
            throw new Failure('candidate', `Relay eth_subscribe returned ${JSON.stringify(subscription)}`);
          }
          resolve({
            subscription,
            heads,
            // Resolves with the first notified block number at or past `block`.
            reach: (block, wait = 60_000) =>
              new Promise((done, failed) => {
                const waiter = {
                  failed,
                  check: () => {
                    const head = heads.find(number => number >= block);
                    if (head !== undefined) {
                      clearTimeout(waiter.timer);
                      waiters.delete(waiter);
                      done(head);
                    }
                  },
                };
                waiter.timer = setTimeout(() => {
                  waiters.delete(waiter);
                  failed(
                    new Failure(
                      'candidate',
                      `Relay newHeads did not reach block ${block} within ${wait}ms (last ${heads.at(-1) ?? 'none'})`,
                    ),
                  );
                }, wait);
                if (closed) {
                  failed(closed);
                  return;
                }
                waiters.add(waiter);
                waiter.check();
              }),
            unsubscribe: async () => {
              const result = await send('eth_unsubscribe', [subscription]);
              if (result !== true) {
                throw new Failure('candidate', `Relay eth_unsubscribe returned ${JSON.stringify(result)}, not true`);
              }
            },
            close: () => {
              closed ||= new Failure('kit', 'Relay WebSocket closed by the kit');
              socket.close();
            },
          });
        } catch (error) {
          fail(error);
        }
      });
    });
  }
}
