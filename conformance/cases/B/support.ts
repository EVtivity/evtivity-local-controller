// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { spawn } from 'node:child_process';
import { createHash, createPrivateKey, hkdfSync } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import type { Endpoint } from '../../actors/endpoint.js';
import { docker } from '../../controller/container.js';
import { LC_VENDOR, OWN_ID, type Lab } from '../../lab.js';
import { StepFailure, type CaseContext, type OcppVersion } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';

/**
 * Steps that keep going after a failure, for cases whose steps are independent rows or
 * sub-steps that must each be reported (TC_LC_B_01 rows, TC_LC_B_08 sub-steps): each failure is
 * recorded as a Failed step, the run continues, and `finish` fails the run naming every failed
 * step. A Pending signal or an internal error still ends the run at once.
 */
export class SoftSteps {
  readonly failures: string[] = [];

  constructor(private readonly ctx: CaseContext) {}

  async step(n: number, expected: string, fn: () => string | Promise<string>): Promise<boolean> {
    try {
      await this.ctx.step(n, expected, fn);
      return true;
    } catch (err) {
      if (err instanceof StepFailure) {
        this.failures.push(`step ${String(n)}: ${err.message}`);
        return false;
      }
      throw err;
    }
  }

  finish(): void {
    if (this.failures.length > 0) {
      throw new StepFailure(
        `${String(this.failures.length)} step(s) failed: ${this.failures.join(' | ').slice(0, 900)}`,
      );
    }
  }
}

/** What happened to one forwarded call: the reply type at the sender, or why it failed. */
export interface ForwardOutcome {
  ok: boolean;
  /** Why it failed (not forwarded, changed, no reply). */
  problem?: string;
  /** The reply the sender got: CALLRESULT, CALLERROR <code>, or none. */
  reply?: string;
}

/**
 * Sends one call from `from` and checks it reaches `to` with the same message id, action and a
 * deep-equal payload (LC.030), then waits for the reply at the sender (LC.040, so the next call
 * never overlaps an outstanding one, OCPP-J 4.1.1). Never throws for the checked conditions.
 */
export async function forwardOnce(
  from: Endpoint,
  to: Endpoint,
  action: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<ForwardOutcome> {
  const mark = to.mark();
  const id = from.send(action, payload);
  try {
    await waitUntil(
      () => to.calls(undefined, mark).some((c) => c.id === id) || from.replyTo(id) !== undefined,
      `${action} at ${to.label}`,
      timeoutMs,
    );
  } catch {
    return { ok: false, problem: `${action} not forwarded within ${String(timeoutMs)} ms` };
  }
  const got = to.calls(undefined, mark).find((c) => c.id === id);
  if (got === undefined) {
    const early = from.replyTo(id);
    return {
      ok: false,
      problem: `${action} answered by the LC without forwarding: ${JSON.stringify(early).slice(0, 160)}`,
    };
  }
  if (got.action !== action) return { ok: false, problem: `${action} arrived as ${got.action}` };
  if (JSON.stringify(sortKeys(got.payload)) !== JSON.stringify(sortKeys(payload))) {
    return {
      ok: false,
      problem: `${action} payload changed: ${JSON.stringify(got.payload).slice(0, 200)}`,
    };
  }
  let reply: unknown[] | undefined;
  try {
    reply = await from.waitReply(id, timeoutMs, action);
  } catch {
    return { ok: false, problem: `${action}: no reply reached ${from.label}` };
  }
  return { ok: true, reply: reply[0] === 3 ? 'CALLRESULT' : `CALLERROR ${String(reply[2])}` };
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, x]) => [k, sortKeys(x)]),
    );
  }
  return v;
}

/** A Universal mode panel layout with the given stations (the admin page guide). */
export function panelLayout(stations: string[]): Record<string, unknown> {
  return {
    strategy: 'equal_share',
    root: {
      type: 'panel',
      id: 'main',
      name: 'Main panel',
      phases: 3,
      voltageV: 230,
      breakerRatingAmps: 160,
      continuousLoadPercent: 100,
      children: [
        {
          type: 'circuit',
          id: 'c1',
          name: 'Circuit 1',
          breakerRatingAmps: 125,
          stations: stations.map((stationId) => ({
            stationId,
            maxPowerKw: 22,
            evses: [{ evseNumber: 1, kind: 'ac', ratingA: 31 }],
          })),
        },
      ],
    },
  };
}

/** Stores a panel layout on the admin page (Universal mode); returns the page's problems. */
export async function storeLayout(lab: Lab, stations: string[]): Promise<string[]> {
  return lab.admin.post('/layout', {
    layout: JSON.stringify(panelLayout(stations)),
    version: String(await lab.admin.layoutVersion()),
  });
}

const ZONE_NODE = {
  safetyMarginKw: 0,
  unmanagedLoadKw: 0,
  supplyLoadKw: 0,
  supplySinglePhaseLoadKw: 0,
  localGenerationKw: 0,
  phases: 3,
  voltageV: 230,
  oversubscriptionRatio: 1,
  phaseConnections: null,
  perPhaseCapacityKw: null,
};

/** The EVtivity ZoneConfig data of a zone with the given members (test/integration/zone.test.ts). */
export function zoneConfig(stations: { id: string; version: OcppVersion }[]): unknown {
  return {
    schemaVersion: 1,
    hash: 'c'.repeat(64),
    strategy: 'equal_share',
    root: {
      ...ZONE_NODE,
      type: 'panel',
      id: 'pnl',
      name: 'Zone',
      maxContinuousKw: 110,
      breakerRatingAmps: 160,
      stations: [],
      children: [
        {
          ...ZONE_NODE,
          type: 'circuit',
          id: 'c1',
          name: 'C1',
          maxContinuousKw: 88,
          breakerRatingAmps: 125,
          stations: stations.map((s, i) => ({
            id: `sta_${String(i + 1)}`,
            stationId: s.id,
            circuitId: 'c1',
            maxPowerKw: 22,
            loadPriority: 1,
            minPowerKw: 0,
            rateUnit: 'A',
            supportedRateUnits: ['A', 'W'],
            profileId: 100 + i,
            ocppProtocol: `ocpp${s.version}`,
            ocpp2x: s.version !== '1.6',
            limitMethod: 'station_max',
            balancingMode: 'station',
            circuitVoltageV: 230,
            circuitPhases: 3,
            circuitCapacityKw: 88,
            hasAcEvse: true,
            stationEvses: [
              {
                evseNumber: 1,
                unitId: null,
                kind: 'ac',
                typedKind: 'ac',
                ratingA: 32,
                ratingKw: 22,
              },
            ],
          })),
          children: [],
        },
      ],
    },
  };
}

/**
 * RS-LB. EVtivity: Functions LocalLoadBalancing, the ZoneConfig DataTransfer
 * and a ChargingStationMaxProfile budget on EVSE 0 of the own connection. Universal: a panel
 * layout on the admin page (it adds LocalLoadBalancing in place of Proxy).
 */
export async function enableLoadBalancing(
  lab: Lab,
  stations: { id: string; version: OcppVersion }[],
): Promise<string> {
  if (lab.mode === 'universal') {
    const problems = await storeLayout(
      lab,
      stations.map((s) => s.id),
    );
    if (problems.length > 0) throw new StepFailure(`layout refused: ${problems.join('; ')}`);
    return 'panel layout stored on the admin page';
  }
  await lab.setVariablesOk([['LocalController', 'Functions', undefined, 'LocalLoadBalancing']]);
  const zone = await lab.own().call('DataTransfer', {
    vendorId: LC_VENDOR,
    messageId: 'ZoneConfig',
    data: zoneConfig(stations),
  });
  if (zone['status'] !== 'Accepted')
    throw new StepFailure(`ZoneConfig answered ${String(zone['status'])}`);
  const budget = await lab.own().call('SetChargingProfile', {
    evseId: 0,
    chargingProfile: {
      id: 1_000_000_000,
      stackLevel: 1,
      chargingProfilePurpose: 'ChargingStationMaxProfile',
      chargingProfileKind: 'Absolute',
      chargingSchedule: [
        {
          id: 1,
          chargingRateUnit: 'A',
          startSchedule: new Date().toISOString(),
          chargingSchedulePeriod: [{ startPeriod: 0, limit: 150 }],
        },
      ],
    },
  });
  if (budget['status'] !== 'Accepted')
    throw new StepFailure(`budget answered ${String(budget['status'])}`);
  return 'Functions LocalLoadBalancing, ZoneConfig and a 150 A budget on the own connection';
}

/**
 * The store key of the controller (TC_LC_B_04): HKDF-SHA256 over the DER of the
 * decrypted store key file, salt `evtivity-lc-store-key-v1`, info the controller identity, 32
 * bytes. SECURITY.md documents the SQLCipher store and the encrypted PKCS#8 key files; the
 * derivation is the controller's `deriveStoreKey` (src/lib/keys.ts). The runner uses
 * only its own key material: the `store.p8` it wrote to /config and the passphrase it chose.
 */
export function storeKey(lab: Lab): Buffer {
  const pem = readFileSync(join(lab.container.configDir, 'store.p8'), 'utf8');
  const key = createPrivateKey({ key: pem, format: 'pem', passphrase: lab.passphrase });
  const der = key.export({ type: 'pkcs8', format: 'der' });
  return Buffer.from(hkdfSync('sha256', der, 'evtivity-lc-store-key-v1', OWN_ID, 32));
}

/** One decrypted store: every table with every row. */
export type StoreDump = Record<string, Record<string, unknown>[]>;

/**
 * Opens a copy of the encrypted store (SQLCipher 4 scheme of SQLite3 Multiple Ciphers, raw key)
 * with its WAL beside it and reads every table. Throws when the copy does not open.
 */
export function dumpStore(db: Buffer, wal: Buffer | undefined, key: Buffer): StoreDump {
  const dir = mkdtempSync(join(tmpdir(), 'lc-conf-store-'));
  try {
    writeFileSync(join(dir, 'lc.db'), db);
    if (wal !== undefined) writeFileSync(join(dir, 'lc.db-wal'), wal);
    const conn = new Database(join(dir, 'lc.db'));
    try {
      conn.pragma(`cipher='sqlcipher'`);
      conn.pragma('legacy=4');
      conn.pragma(`key="x'${key.toString('hex')}'"`);
      const tables = conn
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
        .all() as { name: string }[];
      const out: StoreDump = {};
      for (const { name } of tables) {
        const rows = conn.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() as Record<
          string,
          unknown
        >[];
        out[name] = rows.map((r) =>
          Object.fromEntries(
            Object.entries(r).map(([k, v]) => [
              k,
              Buffer.isBuffer(v) ? `blob:${v.toString('hex')}` : v,
            ]),
          ),
        );
      }
      return out;
    } finally {
      conn.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Copies the store and its WAL out of the container (running or stopped) and decrypts it. */
export async function readStore(lab: Lab, key: Buffer): Promise<StoreDump> {
  const db = await lab.container.copyOut('/data/lc.db');
  if (db === undefined) throw new StepFailure('no /data/lc.db in the container');
  const wal = await lab.container.copyOut('/data/lc.db-wal');
  return dumpStore(db, wal, key);
}

/** The rows of a dump that hold a column equal to a station id. */
export function rowsOf(dump: StoreDump, stationId: string): { table: string; row: string[] }[] {
  const out: { table: string; row: string[] }[] = [];
  for (const [table, rows] of Object.entries(dump)) {
    for (const r of rows) {
      const values = Object.values(r).map((v) => String(v));
      if (values.includes(stationId)) out.push({ table, row: values });
    }
  }
  return out;
}

/** The rows with a cached password hash of a station (argon2id, SECURITY.md). */
export function credentialRows(dump: StoreDump, stationId: string): number {
  return rowsOf(dump, stationId).filter((r) => r.row.some((v) => v.startsWith('$argon2'))).length;
}

/** Waits until the decrypted store holds, or no longer holds, cached credentials of the station. */
export async function waitCredentials(
  lab: Lab,
  stationId: string,
  held: boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const key = storeKey(lab);
  await waitUntil(
    async () => {
      try {
        return credentialRows(await readStore(lab, key), stationId) > 0 === held;
      } catch {
        return false; // a copy taken during a write does not open; read again
      }
    },
    `the store to ${held ? 'hold' : 'no longer hold'} credentials of ${stationId}`,
    timeoutMs,
  );
}

/** The rows of `after` that `before` does not hold (the bytes an admission added). */
export function addedRows(before: StoreDump, after: StoreDump): StoreDump {
  const out: StoreDump = {};
  for (const [table, rows] of Object.entries(after)) {
    const seen = new Set((before[table] ?? []).map((r) => JSON.stringify(r)));
    const added = rows.filter((r) => !seen.has(JSON.stringify(r)));
    if (added.length > 0) out[table] = added;
  }
  return out;
}

/** A shared byte sequence of `len` bytes between two strings, or undefined. */
export function sharedSequence(a: string, b: string, len: number): string | undefined {
  if (a.length < len || b.length < len) return undefined;
  const seen = new Set<string>();
  for (let i = 0; i + len <= a.length; i++) seen.add(a.slice(i, i + len));
  for (let i = 0; i + len <= b.length; i++) {
    const s = b.slice(i, i + len);
    if (seen.has(s)) return s;
  }
  return undefined;
}

/** Removes the prefix and suffix two values share (a hash format header, a common tail). */
export function differingParts(a: string, b: string): [string, string] {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  return [a.slice(p, a.length - q), b.slice(p, b.length - q)];
}

/**
 * The forms of a secret TC_LC_B_04 searches for: the text itself, and the hex (both cases) and
 * base64 (standard and URL alphabets, with and without padding) of its MD5, SHA-1, SHA-256 and
 * SHA-512 digests. `basicOf` adds the base64 of the Basic credentials text itself.
 */
export function secretForms(
  texts: string[],
  basicOf: string[],
): { label: string; value: string }[] {
  const out: { label: string; value: string }[] = [];
  for (const t of texts) {
    out.push({ label: `"${t}"`, value: t });
    for (const alg of ['md5', 'sha1', 'sha256', 'sha512']) {
      const d = createHash(alg).update(t).digest();
      out.push({ label: `hex ${alg}(${t})`, value: d.toString('hex') });
      out.push({ label: `HEX ${alg}(${t})`, value: d.toString('hex').toUpperCase() });
      out.push({ label: `base64 ${alg}(${t})`, value: d.toString('base64').replace(/=+$/, '') });
      out.push({ label: `base64url ${alg}(${t})`, value: d.toString('base64url') });
    }
  }
  for (const t of basicOf) {
    out.push({
      label: `base64("${t}")`,
      value: Buffer.from(t).toString('base64').replace(/=+$/, ''),
    });
  }
  return out;
}

/** The labels of the forms found in a buffer. */
export function findSecrets(buf: Buffer, forms: { label: string; value: string }[]): string[] {
  return forms.filter((f) => buf.includes(Buffer.from(f.value))).map((f) => f.label);
}

/** Every regular file under a host folder, with its path relative to it. */
export function filesUnder(dir: string, rel = ''): { path: string; bytes: Buffer }[] {
  const out: { path: string; bytes: Buffer }[] = [];
  for (const name of readdirSync(join(dir, rel))) {
    const p = join(rel, name);
    const st = statSync(join(dir, p));
    if (st.isDirectory()) out.push(...filesUnder(dir, p));
    else if (st.isFile()) out.push({ path: p, bytes: readFileSync(join(dir, p)) });
  }
  return out;
}

/** Copies a folder out of the container (`docker cp`), returning a host folder to remove later. */
export async function copyDirOut(lab: Lab, path: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'lc-conf-dir-'));
  await docker(['cp', `${lab.container.name}:${path}`, dir]);
  return dir;
}

/**
 * Streams `docker export` of the container (its whole filesystem as a tar) and returns the
 * labels of the secret forms found. Chunks overlap by the longest form, so no match is split.
 */
export function exportSecrets(
  lab: Lab,
  forms: { label: string; value: string }[],
): Promise<{ found: string[]; bytes: number }> {
  const needles = forms.map((f) => ({ label: f.label, b: Buffer.from(f.value) }));
  const overlap = Math.max(...needles.map((n) => n.b.length));
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['export', lab.container.name], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const found = new Set<string>();
    let tail = Buffer.alloc(0);
    let bytes = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      const window = Buffer.concat([tail, chunk]);
      for (const n of needles) if (!found.has(n.label) && window.includes(n.b)) found.add(n.label);
      tail = window.subarray(Math.max(0, window.length - overlap));
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new StepFailure(`docker export exited ${String(code)}`));
      else resolve({ found: [...found], bytes });
    });
  });
}

/** The calls the LC sent on its own connection (EVtivity mode), by action. */
export function ownCallsFromLc(lab: Lab): { action: string; payload: Record<string, unknown> }[] {
  return lab.csms.connections
    .filter((c) => c.identity === OWN_ID)
    .flatMap((c) => c.calls())
    .map((c) => ({ action: c.action, payload: c.payload }));
}
