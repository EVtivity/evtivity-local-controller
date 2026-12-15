// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Mutation check of the Phase 4 safety tests (offline answers, queue delivery, offline
// authorization, offline admission, the 1.6 cut-off): each mutation breaks one rule in the
// source, runs the tests that guard it, expects them to fail, and restores the file.
// Prints KILLED or SURVIVED per mutation; exit 1 when one survives or no longer applies.
// Usage: npx tsx test/mutation/offline.ts [M1 M2 ...]

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const MUTATIONS = [
  {
    name: 'M1 reply before commit',
    file: 'src/bridge/session.ts',
    from: "          const refusal = await local(async () => {\n            await offline.queue.enqueue(stationId, 'TransactionEvent', raw);",
    to: "          replyResult(id, {});\n          const refusal = await local(async () => {\n            await offline.queue.enqueue(stationId, 'TransactionEvent', raw);",
    tests: ['src/bridge/session-offline.test.ts'],
  },
  {
    name: 'M2 no refusal',
    file: 'src/auth/index.ts',
    from: 'return decision.refused ? decision.idTokenInfo : null;',
    to: 'return null;',
    tests: ['src/bridge/session-offline.test.ts', 'src/auth'],
  },
  {
    name: 'M3 unknown accepted',
    file: 'src/auth/index.ts',
    from: "this.#settings.unknownAllowed() ? 'Accepted' : 'Unknown'",
    to: "'Accepted'",
    tests: ['src/auth'],
  },
  {
    name: 'M4 no wait behind drain',
    file: 'src/bridge/session.ts',
    from: '  const waitsBehindDrain = (action: string, payload: Record<string, unknown>): boolean =>\n',
    to: '  const waitsBehindDrain = (action: string, payload: Record<string, unknown>): boolean =>\n    false &&\n',
    tests: ['src/bridge/session-offline.test.ts'],
  },
  {
    name: 'M5 count lost link',
    file: 'src/bridge/session.ts',
    from: "      if (!alive()) return 'lost'; // The link went",
    to: "      if (!alive() && delivered) return 'lost'; // The link went",
    tests: ['src/bridge/session-offline.test.ts'],
  },
  {
    name: 'M6 E13 off by one',
    file: 'src/bridge/session.ts',
    from: 'if (failures >= offline.messageAttempts())',
    to: 'if (failures > offline.messageAttempts())',
    tests: ['src/bridge/session-offline.test.ts'],
  },
  {
    name: 'M7 close while pending',
    file: 'src/ocpp16/index.ts',
    from: "      if (state === 'pending') {",
    to: "      if (state === 'pending' && false) {",
    tests: ['src/ocpp16', 'src/bridge/members-offline.test.ts'],
  },
  {
    name: 'M8 no cache check',
    file: 'src/bridge/members.ts',
    from: 'if (!verified && !offline.acceptWithoutAuth()) return null; // LC.060',
    to: 'if (false) return null; // LC.060',
    tests: ['src/bridge/members-offline.test.ts'],
  },
  {
    name: 'M9 drop any Updated',
    file: 'src/offline-queue/index.ts',
    from: "return typeof reason === 'string' && !KEPT_TRIGGER_REASONS.includes(reason);",
    to: "return typeof reason === 'string';",
    tests: ['src/offline-queue', 'src/bridge/session-offline.test.ts'],
  },
  {
    name: 'M10 evse restriction',
    file: 'src/auth/index.ts',
    from: 'if (nowMs < validUntil && !restricted)',
    to: 'if (nowMs < validUntil)',
    tests: ['src/auth'],
  },
  {
    name: 'M11 unbounded cache',
    file: 'src/auth/index.ts',
    from: 'row.expiresAt ?? row.updatedAt + this.#settings.cacheLifetimeS() * 1000',
    to: 'row.expiresAt ?? Infinity',
    tests: ['src/auth'],
  },
  {
    name: 'M12 1.6 offline',
    file: 'src/bridge/members.ts',
    from: "protocol === undefined || protocol === 'ocpp1.6') return null;",
    to: 'protocol === undefined) return null;',
    tests: ['src/bridge/members-offline.test.ts'],
  },
  {
    name: 'M13 list after cache',
    file: 'src/auth/index.ts',
    from: '    if (withList && this.#settings.listActive()) {',
    to: '    if (withList && this.#settings.listActive() && false) {',
    tests: ['src/auth'],
  },
  {
    name: 'M14 status not first',
    file: 'src/bridge/session.ts',
    from: '      const rows = await offline.statuses.listStatus(stationId, !everyStatus);',
    to: '      const rows = await offline.statuses.listStatus(stationId, true);',
    tests: ['src/bridge/session-offline.test.ts'],
  },
  {
    name: 'M15 reopen 401 keeps cache',
    file: 'src/bridge/members.ts',
    from: '        await this.#o.credentials?.rejected(stationId, attempt).catch((err: unknown) => {',
    to: '        if (false) await this.#o.credentials?.rejected(stationId, attempt).catch((err: unknown) => {',
    tests: ['src/bridge/members-offline.test.ts'],
  },
  {
    name: 'M16 LC.098 no drop',
    file: 'src/bridge/session.ts',
    from: '    deps.onBootRefused?.(stationId);',
    to: '',
    tests: ['src/bridge/session-offline.test.ts'],
  },
  {
    name: 'R1 mismatch as 503',
    file: 'src/bridge/members.ts',
    from: "      if (cached === 'mismatch') {",
    to: "      if (cached === 'mismatch' && false) {",
    tests: ['src/bridge/members-offline.test.ts'],
  },
  {
    name: 'R2 remember unverified',
    file: 'src/station-server/index.ts',
    from: 'if (decision.accept && decision.verified) this.#trust',
    to: 'if (decision.accept) this.#trust',
    tests: ['src/station-server'],
  },
  {
    name: 'M17 E13 discard instead of hold',
    file: 'src/bridge/session.ts',
    from: '        await offline.queue.hold(stationId, head.seq);',
    to: '        await offline.queue.ack(stationId, head.seq);',
    tests: ['src/bridge/session-offline.test.ts'],
  },
  {
    name: 'M18 held row not skipped',
    file: 'src/store/core.ts',
    from: 'WHERE station_id = ? AND held = 0 ORDER BY seq LIMIT ?',
    to: 'WHERE station_id = ? ORDER BY seq LIMIT ?',
    tests: ['src/store/core.test.ts'],
  },
];

const only = process.argv.slice(2);
let failed = 0;
for (const m of MUTATIONS) {
  if (only.length > 0 && !only.includes(m.name.split(' ')[0] ?? '')) continue;
  const original = readFileSync(m.file, 'utf8');
  if (original.split(m.from).length !== 2) {
    console.log(`${m.name} NOT APPLICABLE (source changed)`);
    failed++;
    continue;
  }
  writeFileSync(m.file, original.replace(m.from, m.to));
  let killed = false;
  try {
    execFileSync('npx', ['vitest', 'run', ...m.tests], {
      stdio: 'ignore',
      env: { ...process.env, NO_COLOR: '1' },
    });
  } catch {
    // fail-open: a failing test run is the expected outcome of a mutation
    killed = true;
  } finally {
    writeFileSync(m.file, original);
  }
  console.log(`${m.name} ${killed ? 'KILLED' : 'SURVIVED'}`);
  if (!killed) failed++;
}
process.exit(failed === 0 ? 0 : 1);
