// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Worker } from 'node:worker_threads';
import type { StoreCore } from './core.js';
import { StoreError, reviveStoreError } from './errors.js';
import {
  STORE_METHODS,
  type StoreMethod,
  type WorkerReply,
  type WorkerRequest,
} from './protocol.js';

export {
  StoreCore,
  STORE_KEY_BYTES,
  FULL_COMMIT_WINDOW_MS,
  NORMAL_COMMIT_WINDOW_MS,
} from './core.js';
export type {
  AuthCacheRow,
  ConnectionStateName,
  CredentialRow,
  FencedText,
  HeldSummary,
  QueuedMessage,
  ReadingRow,
  StatusRow,
} from './core.js';
export * from './errors.js';
export { SCHEMA_VERSION } from './schema.js';

/**
 * SQLite store (plan 7.9, 10.2): schema and migrations by `user_version`, WAL mode, a NORMAL
 * connection for readings and status and a FULL connection with group commit for limit records,
 * the offline queue and the credentials cache, run in a worker thread, encrypted at rest (D9).
 */
export interface StoreOptions {
  /** Path of the SQLite file on the persistent volume. */
  path: string;
  /** The store key from the key store (Task 2.7). */
  key: Uint8Array;
  fullWindowMs?: number;
  normalWindowMs?: number;
  copyBeforeMigration?: boolean;
  /** Called once when the worker dies; the LC stops (fail loud, P9). */
  onFatal?: (error: Error) => void;
}

type Async<F> = F extends (...args: infer A) => infer R
  ? (...args: A) => Promise<Awaited<R>>
  : never;

/** The store as the main thread sees it: every StoreCore method, asynchronous. */
export type Store = { [K in StoreMethod]: Async<StoreCore[K]> } & {
  close(): Promise<void>;
};

export const MODULE = 'store';

function workerUrl(): { url: URL; execArgv: string[] } {
  const fromSource = import.meta.url.endsWith('.ts');
  return {
    url: new URL(fromSource ? './worker.ts' : './worker.js', import.meta.url),
    // Running from source (tests, `npm run dev`): the worker loads its TypeScript through tsx.
    execArgv: fromSource ? ['--import', 'tsx'] : [],
  };
}

/** Starts the store worker, opens the store in it and resolves once it is ready. */
export function openStore(options: StoreOptions): Promise<Store> {
  const { url, execArgv } = workerUrl();
  const worker = new Worker(url, {
    execArgv,
    workerData: {
      path: options.path,
      key: options.key,
      fullWindowMs: options.fullWindowMs,
      normalWindowMs: options.normalWindowMs,
      copyBeforeMigration: options.copyBeforeMigration,
    },
  });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  let dead: Error | undefined;
  let closing = false;

  return new Promise<Store>((resolveOpen, rejectOpen) => {
    let ready = false;
    const fail = (error: Error): void => {
      if (dead !== undefined) return;
      dead = error;
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      if (!ready) rejectOpen(error);
      else if (!closing) options.onFatal?.(error);
    };
    const call = (method: StoreMethod | 'close', args: unknown[]): Promise<unknown> => {
      if (dead !== undefined) return Promise.reject(dead);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, method, args } satisfies WorkerRequest);
      });
    };
    const methods = Object.fromEntries(
      STORE_METHODS.map((method) => [method, (...args: unknown[]) => call(method, args)]),
    );
    const store = {
      ...methods,
      async close() {
        if (dead !== undefined) return;
        closing = true;
        const exited = new Promise<void>((resolve) => {
          worker.once('exit', () => {
            resolve();
          });
        });
        await call('close', []);
        await exited;
      },
    } as Store;

    worker.on('error', (error: unknown) => {
      fail(error instanceof Error ? error : new StoreError(String(error)));
    });
    worker.on('exit', (code) => {
      fail(new StoreError(`the store worker stopped (exit code ${String(code)})`));
    });
    worker.on('message', (reply: WorkerReply) => {
      if (reply.type === 'ready') {
        ready = true;
        resolveOpen(store);
        return;
      }
      if (reply.type === 'failed') {
        fail(reviveStoreError(reply.error.name, reply.error.message));
        return;
      }
      const waiter = pending.get(reply.id);
      if (waiter === undefined) return;
      pending.delete(reply.id);
      if (reply.ok) waiter.resolve(reply.value);
      else waiter.reject(reviveStoreError(reply.error.name, reply.error.message));
    });
  });
}
