// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { parentPort, workerData } from 'node:worker_threads';
import { StoreCore, type StoreCoreOptions } from './core.js';
import {
  STORE_METHODS,
  type StoreMethod,
  type WorkerReply,
  type WorkerRequest,
} from './protocol.js';

/**
 * The store worker thread (plan 7.9): better-sqlite3 calls are synchronous and an fsync would
 * otherwise stall websocket handling on the main thread, so every store call runs here.
 */
function errorShape(error: unknown): { name: string; message: string } {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: 'StoreError', message: String(error) };
}

const port = parentPort;
if (port === null) throw new Error('the store worker must run in a worker thread');

const options = workerData as Omit<StoreCoreOptions, 'scheduler'>;
let core: StoreCore;
try {
  core = StoreCore.open(options);
  port.postMessage({ type: 'ready' } satisfies WorkerReply);
} catch (error) {
  port.postMessage({ type: 'failed', error: errorShape(error) } satisfies WorkerReply);
  process.exit(0);
}

const allowed = new Set<string>(STORE_METHODS);

port.on('message', (request: WorkerRequest) => {
  if (request.method === 'close') {
    core.close();
    port.postMessage({
      type: 'result',
      id: request.id,
      ok: true,
      value: undefined,
    } satisfies WorkerReply);
    port.close();
    return;
  }
  if (!allowed.has(request.method)) {
    port.postMessage({
      type: 'result',
      id: request.id,
      ok: false,
      error: { name: 'StoreError', message: `unknown store method ${request.method}` },
    } satisfies WorkerReply);
    return;
  }
  const method: StoreMethod = request.method;
  Promise.resolve()
    .then(() => (core[method] as (...args: unknown[]) => unknown).apply(core, request.args))
    .then(
      (value) => {
        port.postMessage({ type: 'result', id: request.id, ok: true, value } satisfies WorkerReply);
      },
      (error: unknown) => {
        port.postMessage({
          type: 'result',
          id: request.id,
          ok: false,
          error: errorShape(error),
        } satisfies WorkerReply);
      },
    );
});
