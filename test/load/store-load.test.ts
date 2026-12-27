// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Store load test (plan 7.9, Task 2.9): `npm run test:load`, in the image on Node 26
// (docker build --target loadtest). It drives the real store worker and a real controller at
// the design target (F13: 200 EVSEs at a 10 s meter interval) and fails when a budget is missed.
// The budgets are targets, not measured results; the measured values print as one JSON line
// (and go to LOAD_RESULT_FILE when set) for the LC docs.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStore, type Store } from '../../src/store/index.js';
import { CsmsStub, acceptingCsms, waitFor } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

/** Budgets of Task 2.9 (milliseconds). */
const BUDGET = { groupCommitP99: 100, eventLoopP99: 20, relayP99: 50, cycle: 1000 };
const EVSES = 200;
const METER_INTERVAL_S = 10;
const STEADY_S = Number(process.env['LOAD_STEADY_S'] ?? 20);
const OFFLINE_SIMULATED_S = 3600;
const RELAY_STATIONS = 20;

const results: Record<string, unknown> = {
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
};

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Bytes this process wrote to storage (Linux /proc/self/io), or null elsewhere. */
function writeBytes(): number | null {
  try {
    const line = readFileSync('/proc/self/io', 'utf8')
      .split('\n')
      .find((l) => l.startsWith('write_bytes:'));
    return line === undefined ? null : Number(line.split(':')[1]);
  } catch {
    return null;
  }
}

function transactionEvent(evse: number, seq: number): string {
  return JSON.stringify({
    eventType: 'Updated',
    timestamp: new Date(Date.UTC(2026, 11, 12, 10, 0, seq * METER_INTERVAL_S)).toISOString(),
    triggerReason: 'MeterValuePeriodic',
    seqNo: seq,
    transactionInfo: { transactionId: `tx-${String(evse)}`, chargingState: 'Charging' },
    evse: { id: 1, connectorId: 1 },
    meterValue: [
      {
        timestamp: new Date(Date.UTC(2026, 11, 12, 10, 0, seq * METER_INTERVAL_S)).toISOString(),
        sampledValue: [
          { value: 11040.5, measurand: 'Power.Active.Import', unitOfMeasure: { unit: 'W' } },
          { value: 16.02, measurand: 'Current.Import', phase: 'L1' },
          { value: 15.98, measurand: 'Current.Import', phase: 'L2' },
          { value: 16.01, measurand: 'Current.Import', phase: 'L3' },
          {
            value: 23456.7,
            measurand: 'Energy.Active.Import.Register',
            unitOfMeasure: { unit: 'Wh' },
          },
        ],
      },
    ],
  });
}

const timed = async <T>(samples: number[], op: () => Promise<T>): Promise<T> => {
  const started = performance.now();
  const value = await op();
  samples.push(performance.now() - started);
  return value;
};

// The relay runs first, before the store phases load the machine.
describe('relay latency added by the LC (plan 7.9)', () => {
  let pki: TestPki;
  let stub: CsmsStub;
  let lc: TestController;

  beforeAll(async () => {
    pki = createTestPki();
    stub = new CsmsStub({ pki, answer: acceptingCsms('LC01') });
    await stub.start();
    lc = await startTestController({
      pki,
      csmsUrl: stub.url,
      members: Array.from({ length: RELAY_STATIONS }, (_, i) => `CS${String(i)}`),
    });
    await stub.waitForConnection('LC01');
  });

  afterAll(async () => {
    await lc.stop();
    await stub.stop();
    rmSync(pki.dir, { recursive: true, force: true });
  });

  it('forwards station frames to the CSMS adding no more than the budget at the target message rate', async () => {
    // Via the LC: station -> LC -> CSMS stub. Direct: the same kind of station socket straight to
    // the stub, interleaved with the first, so the harness's own TLS, compression and timer costs
    // (all in this one process) cancel out. Added latency = p99 via the LC - p99 direct.
    // One after another, each from its own loopback address, as stations on a site have: the LC
    // limits upgrades per address and unknown passwords checked at once (rate-limit.ts).
    const via: Awaited<ReturnType<typeof connectStation>>[] = [];
    for (let i = 0; i < RELAY_STATIONS; i++) {
      via.push(
        await connectStation({
          port: lc.controller.stationPort,
          id: `CS${String(i)}`,
          ca: pki.caCert,
          password: 'x',
          tls: { family: 4, localAddress: `127.0.0.${String(i + 2)}` },
        }),
      );
    }
    const direct = await Promise.all(
      Array.from({ length: RELAY_STATIONS }, (_, i) =>
        connectStation({ port: stub.port, id: `D${String(i)}`, ca: pki.caCert, password: 'x' }),
      ),
    );
    for (const s of [...via, ...direct]) if (!s.ok) throw new Error('a station did not connect');
    await waitFor(
      () =>
        stub.connections.filter((c) => /^(CS|D)\d+$/.test(c.identity)).length ===
        2 * RELAY_STATIONS,
      'every socket at the stub',
    );
    const sent = new Map<string, number>();
    const latency = { via: [] as number[], direct: [] as number[] };
    for (const conn of stub.connections.filter((c) => /^(CS|D)\d+$/.test(c.identity))) {
      const bucket = conn.identity.startsWith('CS') ? latency.via : latency.direct;
      conn.socket.on('message', (data) => {
        const id = (JSON.parse((data as Buffer).toString()) as [number, string])[1];
        const at = sent.get(id);
        if (at !== undefined) bucket.push(performance.now() - at);
      });
    }
    // 20 messages a second through the LC (the reading rate of 200 EVSEs at 10 s), each paired
    // with one direct message.
    const total = 20 * Math.min(STEADY_S, 10);
    const frame = (id: string): string =>
      JSON.stringify([
        2,
        id,
        'MeterValues',
        {
          evseId: 1,
          meterValue: [{ timestamp: '2026-12-12T10:00:00.000Z', sampledValue: [{ value: 7400 }] }],
        },
      ]);
    for (let n = 0; n < total; n++) {
      const a = via[n % RELAY_STATIONS];
      const b = direct[n % RELAY_STATIONS];
      if (a?.ok !== true || b?.ok !== true) continue;
      sent.set(`v-${String(n)}`, performance.now());
      a.socket.send(frame(`v-${String(n)}`));
      sent.set(`d-${String(n)}`, performance.now());
      b.socket.send(frame(`d-${String(n)}`));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await waitFor(
      () => latency.via.length === total && latency.direct.length === total,
      'every frame',
      10_000,
    );
    const added = percentile(latency.via, 99) - percentile(latency.direct, 99);
    results['relay'] = {
      frames: total,
      viaP50Ms: round(percentile(latency.via, 50)),
      viaP99Ms: round(percentile(latency.via, 99)),
      directP50Ms: round(percentile(latency.direct, 50)),
      directP99Ms: round(percentile(latency.direct, 99)),
      addedP99Ms: round(added),
    };
    for (const s of [...via, ...direct]) if (s.ok) s.socket.close();
    expect(added).toBeLessThanOrEqual(BUDGET.relayP99);
  }, 120_000);
});

describe('store load at the design target (plan 7.9, F13)', () => {
  let dir: string;
  let store: Store;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lc-load-'));
    store = await openStore({ path: join(dir, 'lc.db'), key: randomBytes(32) });
  });

  afterAll(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
    const file = process.env['LOAD_RESULT_FILE'];
    const line = JSON.stringify({ storeLoad: results, budgetsMs: BUDGET });
    process.stdout.write(`${line}\n`);
    if (file !== undefined) writeFileSync(file, `${line}\n`);
  });

  it('online: readings, status, cycles and limit records within the budgets', async () => {
    const commit: number[] = [];
    const cycles: number[] = [];
    const loop = monitorEventLoopDelay({ resolution: 5 });
    loop.enable();
    const bytesBefore = writeBytes();
    const started = performance.now();
    const pending: Promise<unknown>[] = [];
    let readings = 0;
    // One tick every 50 ms: 1 reading per EVSE per meter interval, a status change now and
    // then, a cycle every 10 s (records read and written, one allocation log row).
    const ticks = (STEADY_S * 1000) / 50;
    const perTick = (EVSES / METER_INTERVAL_S) * 0.05;
    let carry = 0;
    for (let tick = 0; tick < ticks; tick++) {
      carry += perTick;
      for (; carry >= 1; carry--) {
        const evse = readings++ % EVSES;
        pending.push(
          store.putReading({
            stationId: `CS${String(evse)}`,
            evseId: 1,
            payload: `{"w":${String(readings)}}`,
          }),
        );
      }
      if (tick % 20 === 0) {
        pending.push(
          store.putStatus({
            stationId: `CS${String(tick % EVSES)}`,
            evseId: 1,
            connectorId: 1,
            action: 'StatusNotification',
            payload: '{"connectorStatus":"Occupied"}',
            sent: false,
          }),
        );
      }
      if (tick % 200 === 0) {
        const cycleStart = performance.now();
        const records = await store.readZoneRecords();
        await timed(commit, () =>
          store.writeZoneRecords(
            records.version,
            JSON.stringify(
              Array.from({ length: EVSES }, (_, i) => ({
                station: `CS${String(i)}`,
                limit: { state: 'accepted', kw: 7.4 },
              })),
            ),
          ),
        );
        pending.push(store.appendAllocationLog(JSON.stringify({ stations: EVSES, at: tick })));
        cycles.push(performance.now() - cycleStart);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await Promise.all(pending);
    loop.disable();
    const elapsedS = (performance.now() - started) / 1000;
    const bytesAfter = writeBytes();
    results['online'] = {
      seconds: round(elapsedS),
      readingsPerSecond: round(readings / elapsedS),
      groupCommitP99Ms: round(percentile(commit, 99)),
      cycleMaxMs: round(Math.max(...cycles)),
      eventLoopP99Ms: round(loop.percentile(99) / 1e6),
      bytesWrittenPerHour:
        bytesBefore === null || bytesAfter === null
          ? null
          : Math.round(((bytesAfter - bytesBefore) / elapsedS) * 3600),
    };
    expect(percentile(commit, 99)).toBeLessThanOrEqual(BUDGET.groupCommitP99);
    expect(Math.max(...cycles)).toBeLessThan(BUDGET.cycle);
    expect(loop.percentile(99) / 1e6).toBeLessThanOrEqual(BUDGET.eventLoopP99);
  }, 120_000);

  it('offline: an hour of every member queued, the queue at the target rate, then the drain', async () => {
    // The target rate first: one TransactionEvent per EVSE per meter interval, real time.
    const commit: number[] = [];
    const loop = monitorEventLoopDelay({ resolution: 5 });
    loop.enable();
    const seqs = new Map<number, number>();
    const pending: Promise<unknown>[] = [];
    const ticks = (Math.min(STEADY_S, 10) * 1000) / 50;
    let carry = 0;
    let event = 0;
    for (let tick = 0; tick < ticks; tick++) {
      carry += (EVSES / METER_INTERVAL_S) * 0.05;
      for (; carry >= 1; carry--) {
        const evse = event++ % EVSES;
        const seq = (seqs.get(evse) ?? 0) + 1;
        seqs.set(evse, seq);
        pending.push(
          timed(commit, () =>
            store.enqueue(`CS${String(evse)}`, 'TransactionEvent', transactionEvent(evse, seq)),
          ),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await Promise.all(pending);
    loop.disable();

    // The rest of the simulated hour as fast as the group commit takes it.
    const sizeBefore = statSync(join(dir, 'lc.db')).size;
    const bulkStarted = performance.now();
    const total = (OFFLINE_SIMULATED_S / METER_INTERVAL_S) * EVSES;
    const bulk: Promise<unknown>[] = [];
    for (; event < total; event++) {
      const evse = event % EVSES;
      const seq = (seqs.get(evse) ?? 0) + 1;
      seqs.set(evse, seq);
      bulk.push(
        store.enqueue(`CS${String(evse)}`, 'TransactionEvent', transactionEvent(evse, seq)),
      );
      if (bulk.length >= 2000) await Promise.all(bulk.splice(0));
    }
    await Promise.all(bulk);
    const bulkS = (performance.now() - bulkStarted) / 1000;
    const depth = await store.queueDepth();
    await store.flush();
    // Commit the WAL into the main file so its size reflects the rows (wal autocheckpoint).
    const sizeAfter = statSync(join(dir, 'lc.db')).size + statSync(join(dir, 'lc.db-wal')).size;

    // Drain per station in seq order, as LC.200 replays it.
    const drainStarted = performance.now();
    let drained = 0;
    for (let evse = 0; evse < EVSES; evse++) {
      const station = `CS${String(evse)}`;
      for (;;) {
        const batch = await store.peekQueue(station, 100);
        if (batch.length === 0) break;
        let previous = 0;
        for (const message of batch) {
          expect(message.seq).toBeGreaterThan(previous);
          previous = message.seq;
        }
        await Promise.all(batch.map((m) => store.deleteQueued(station, m.seq)));
        drained += batch.length;
      }
    }
    const drainS = (performance.now() - drainStarted) / 1000;
    results['offline'] = {
      targetRateGroupCommitP99Ms: round(percentile(commit, 99)),
      targetRateEventLoopP99Ms: round(loop.percentile(99) / 1e6),
      queuedRows: depth,
      bulkRowsPerSecond: Math.round((total - commit.length) / bulkS),
      averageQueuedRowBytes: Math.round((sizeAfter - sizeBefore) / depth),
      drainRowsPerSecond: Math.round(drained / drainS),
    };
    expect(depth).toBe(total);
    expect(drained).toBe(total);
    expect(percentile(commit, 99)).toBeLessThanOrEqual(BUDGET.groupCommitP99);
    expect(loop.percentile(99) / 1e6).toBeLessThanOrEqual(BUDGET.eventLoopP99);
  }, 300_000);
});
