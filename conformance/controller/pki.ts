// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestPki } from '../../src/testing/pki.js';

type Pair = { cert: string; key: string };
type Data = Omit<
  TestPki,
  | 'station'
  | 'rogueStation'
  | 'stationWith'
  | 'stationUnderNonCa'
  | 'intermediateStation'
  | 'encryptedKeyFile'
>;

/**
 * The case PKI (src/testing/pki.ts) served by a child process, so its blocking openssl calls
 * never stall the runner process that records and times the frames of every case. The data
 * fields are the same; the methods resolve asynchronously.
 */
export interface CasePki extends Data {
  station(id: string): Promise<Pair>;
  rogueStation(id: string): Promise<Pair>;
  stationWith(name: string, o: Parameters<TestPki['stationWith']>[1]): Promise<Pair>;
  stationUnderNonCa(id: string): Promise<Pair>;
  intermediateStation(id: string): Promise<Pair>;
  encryptedKeyFile(keyPem: string, passphrase: string, name: string): Promise<string>;
  /** Ends the child process (the PKI folder stays until the caller removes it). */
  close(): void;
}

/** Starts the PKI child and resolves once it generated the PKI. */
export async function createCasePki(identity: string): Promise<CasePki> {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', 'tsx', join(import.meta.dirname, 'pki-worker.ts'), identity],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const lines = createInterface({ input: child.stdout ?? process.stdin });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let next = 0;
  const data = await new Promise<Data>((resolve, reject) => {
    child.once('exit', (code) => {
      reject(new Error(`the PKI process exited with ${String(code)}`));
    });
    lines.once('line', (line) => {
      resolve(JSON.parse(line) as Data);
    });
  });
  lines.on('line', (line) => {
    const reply = JSON.parse(line) as { id: number; result?: unknown; error?: string };
    const entry = pending.get(reply.id);
    pending.delete(reply.id);
    if (reply.error !== undefined) entry?.reject(new Error(reply.error));
    else entry?.resolve(reply.result);
  });
  const call = <T>(method: string, ...args: unknown[]): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      child.stdin?.write(`${JSON.stringify({ id, method, args })}\n`);
    });
  return {
    ...data,
    station: (id) => call('station', id),
    rogueStation: (id) => call('rogueStation', id),
    stationWith: (name, o) => call('stationWith', name, o),
    stationUnderNonCa: (id) => call('stationUnderNonCa', id),
    intermediateStation: (id) => call('intermediateStation', id),
    encryptedKeyFile: (keyPem, passphrase, name) =>
      call('encryptedKeyFile', keyPem, passphrase, name),
    close: () => {
      child.stdin?.end();
      child.kill();
    },
  };
}
