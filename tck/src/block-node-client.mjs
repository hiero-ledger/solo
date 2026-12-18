// SPDX-License-Identifier: Apache-2.0

import {createHash} from 'node:crypto';
import http2 from 'node:http2';

// gRPC methods of the Block Node API (hiero-block-node `protobuf-sources/src/main/proto/block-node/api`).
const SERVER_STATUS = 'org.hiero.block.api.BlockNodeService/serverStatus';
const GET_BLOCK = 'org.hiero.block.api.BlockAccessService/getBlock';
// BlockResponse.Code SUCCESS.
const BLOCK_SUCCESS = 1n;
// How deep a block is walked for the run's transaction; the block stream nests it a few messages down.
const MAX_DEPTH = 16;

// A unary gRPC client for the two Block Node calls the block-node lane makes, with just enough protobuf to build their
// requests and read their responses. The kit has no dependencies, and these messages are a handful of scalar fields.
export class BlockNodeClient {
  static varint(value) {
    const bytes = [];
    let remaining = BigInt(value);
    while (remaining >= 128n) {
      bytes.push(Number((remaining % 128n) + 128n));
      remaining >>= 7n;
    }
    bytes.push(Number(remaining));
    return Buffer.from(bytes);
  }

  // The fields of one protobuf message, or undefined when the bytes are not a well-formed message.
  static fields(buffer) {
    const fields = [];
    let offset = 0;
    const read = () => {
      let result = 0n;
      for (let shift = 0n; shift < 70n; shift += 7n) {
        if (offset >= buffer.length) {
          return;
        }
        const byte = buffer[offset++];
        result |= BigInt(byte % 128) << shift;
        if (byte < 128) {
          return result;
        }
      }
    };
    while (offset < buffer.length) {
      const key = read();
      const number = key === undefined ? 0 : Number(key >> 3n);
      if (number === 0) {
        return;
      }
      const type = Number(key & 7n);
      switch (type) {
        case 0: {
          const value = read();
          if (value === undefined) {
            return;
          }
          fields.push({number, type, value});
          break;
        }
        case 2: {
          const length = read();
          if (length === undefined || offset + Number(length) > buffer.length) {
            return;
          }
          fields.push({number, type, value: buffer.subarray(offset, offset + Number(length))});
          offset += Number(length);
          break;
        }
        // Fixed 64- and 32-bit fields: skipped, as no field the lane reads has either type.
        case 1: {
          offset += 8;
          break;
        }
        case 5: {
          offset += 4;
          break;
        }
        default: {
          return;
        }
      }
    }
    return offset === buffer.length ? fields : undefined;
  }

  // Every length-delimited payload of a message at any depth. A payload that parses as a message is walked as well
  // as kept, so a field is found without knowing the schema it sits in.
  static payloads(buffer, depth = 0, found = []) {
    for (const field of BlockNodeClient.fields(buffer) ?? []) {
      if (field.type === 2) {
        found.push(field.value);
        if (depth < MAX_DEPTH) {
          BlockNodeClient.payloads(field.value, depth + 1, found);
        }
      }
    }
    return found;
  }

  // Whether a block holds a transaction: Mirror Node's transaction hash is the SHA-384 of the signed transaction
  // bytes, which the block stream carries as one length-delimited field.
  static holds(block, transactionHash) {
    return BlockNodeClient.payloads(block).some(payload =>
      createHash('sha384').update(payload).digest().equals(transactionHash),
    );
  }

  static #scalar(fields, number) {
    return fields.find(field => field.number === number && field.type === 0)?.value ?? 0n;
  }

  static unary(port, method, message, timeout = 10_000) {
    return new Promise((resolve, reject) => {
      const session = http2.connect(`http://127.0.0.1:${port}`);
      let settled = false;
      const finish = (error, value) => {
        if (!settled) {
          settled = true;
          session.close();
          if (error) {
            reject(error);
          } else {
            resolve(value);
          }
        }
      };
      session.on('error', error => finish(new Error(`${method}: ${error.message}`)));
      const request = session.request({
        ':method': 'POST',
        ':path': `/${method}`,
        'content-type': 'application/grpc',
        te: 'trailers',
      });
      request.setTimeout(timeout, () => {
        request.close(http2.constants.NGHTTP2_CANCEL);
        finish(new Error(`${method}: no response within ${timeout}ms`));
      });
      // A gRPC error may arrive in the response headers alone (trailers-only) or in the trailers.
      const headers = {};
      const chunks = [];
      request.on('response', value => Object.assign(headers, value));
      request.on('trailers', value => Object.assign(headers, value));
      request.on('data', chunk => chunks.push(chunk));
      request.on('error', error => finish(new Error(`${method}: ${error.message}`)));
      request.on('end', () => {
        const status = headers['grpc-status'];
        if (status !== undefined && String(status) !== '0') {
          finish(new Error(`${method}: grpc-status ${status} ${headers['grpc-message'] ?? ''}`.trim()));
          return;
        }
        const body = Buffer.concat(chunks);
        if (body.length < 5 || body[0] !== 0 || body.length < 5 + body.readUInt32BE(1)) {
          finish(new Error(`${method}: not one uncompressed gRPC message (${body.length} bytes)`));
          return;
        }
        finish(undefined, body.subarray(5, 5 + body.readUInt32BE(1)));
      });
      const header = Buffer.alloc(5);
      header.writeUInt32BE(message.length, 1);
      request.end(Buffer.concat([header, message]));
    });
  }

  static async serverStatus(port) {
    const fields = BlockNodeClient.fields(await BlockNodeClient.unary(port, SERVER_STATUS, Buffer.alloc(0)));
    if (!fields) {
      throw new Error(`${SERVER_STATUS}: the response is not a ServerStatusResponse`);
    }
    return {
      firstAvailableBlock: BlockNodeClient.#scalar(fields, 1),
      lastAvailableBlock: BlockNodeClient.#scalar(fields, 2),
    };
  }

  // The block's bytes, or undefined with the response code when the Block Node does not return it.
  static async getBlock(port, number) {
    const request = Buffer.concat([Buffer.from([0x08]), BlockNodeClient.varint(number)]);
    const fields = BlockNodeClient.fields(await BlockNodeClient.unary(port, GET_BLOCK, request));
    if (!fields) {
      throw new Error(`${GET_BLOCK}: the response is not a BlockResponse`);
    }
    const status = BlockNodeClient.#scalar(fields, 1);
    const block = fields.find(field => field.number === 2 && field.type === 2)?.value;
    return status === BLOCK_SUCCESS && block ? {status, block} : {status};
  }
}
