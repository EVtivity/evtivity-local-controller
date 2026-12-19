// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Source guards of the Universal mode state model (plan 6.2): the mode, the local zone and the
// CSMS set up on the admin page are each read through one function only.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** Every non-test TypeScript source file under src/, relative to the repository root. */
function sources(): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (rel.endsWith('.ts') && !rel.endsWith('.test.ts')) {
        out.set(rel, readFileSync(path.join(ROOT, rel), 'utf8'));
      }
    }
  };
  walk('src');
  return out;
}

/** The guarded reads: a pattern and the only files that may contain it. */
export const UNIVERSAL_GUARDS: { what: string; pattern: RegExp; owners: string[] }[] = [
  { what: 'the stored mode', pattern: /'lc:mode'/, owners: ['src/mode/index.ts'] },
  { what: 'the local zone', pattern: /'lc:localZone'/, owners: ['src/zone/effective.ts'] },
  {
    what: 'the CSMS zone',
    pattern: /'lc:zoneConfig'/,
    owners: ['src/zone/effective.ts', 'src/mode/index.ts', 'src/device-model/variables.ts'],
  },
  { what: 'the admission choice', pattern: /'lc:admission'/, owners: ['src/bridge/admission.ts'] },
  {
    what: 'the uploaded server certificate',
    pattern: /'lc:serverTlsEnc'/,
    owners: ['src/lib/server-certificate.ts'],
  },
  {
    what: "the bootstrap's mode",
    pattern: /bootstrap\.mode\b/,
    owners: ['src/controller.ts', 'src/main.ts'],
  },
];

export function guardFindings(files: Map<string, string>): string[] {
  const findings: string[] = [];
  for (const guard of UNIVERSAL_GUARDS) {
    for (const [file, text] of files) {
      if (guard.owners.includes(file) || file.startsWith('src/testing/')) continue;
      if (guard.pattern.test(text)) findings.push(`${file} reads ${guard.what}`);
    }
  }
  return findings;
}

describe('Universal mode state model guards (plan 6.2)', () => {
  it('only the owners read the mode', () => {
    expect(guardFindings(sources())).toEqual([]);
  });

  it('fails on a read outside the owners (mutation check)', () => {
    const files = sources();
    files.set(
      'src/bridge/peek.ts',
      "export const m = (s: Map<string, string>) => s.get('lc:mode');",
    );
    files.set(
      'src/zone/peek.ts',
      'export const m = (bootstrap: { mode?: string }) => bootstrap.mode;',
    );
    expect(guardFindings(files)).toEqual([
      'src/bridge/peek.ts reads the stored mode',
      "src/zone/peek.ts reads the bootstrap's mode",
    ]);
  });
});

/**
 * The one limit path (safety spec U9): a ClearChargingProfile the controller sends a member goes
 * out only inside `liftLimit`, and only the load balancer reaches the room primitives. The guard
 * and the own connection only name the action; they never send it to a member.
 */
export function limitPathFindings(files: Map<string, string>): string[] {
  const findings: string[] = [];
  const naming = ['src/zone/member-guard.ts', 'src/own-handlers/index.ts'];
  for (const [file, text] of files) {
    if (file.startsWith('src/testing/')) continue;
    if (file !== 'src/load-balancer/index.ts' && /\b(makeRoom|clearDone)\b/.test(text)) {
      findings.push(`${file} reaches the room primitives`);
    }
    if (naming.includes(file)) continue;
    for (const match of text.matchAll(/'ClearChargingProfile'/g)) {
      const before = text.slice(Math.max(0, match.index - 200), match.index);
      if (!/\.liftLimit\(/.test(before)) findings.push(`${file} sends a clear outside liftLimit`);
    }
  }
  return findings;
}

describe('the one limit path (safety spec U9)', () => {
  it('every clear the controller sends a member goes through liftLimit', () => {
    expect(limitPathFindings(sources())).toEqual([]);
  });

  it('fails on a clear or a room primitive outside it (mutation check)', () => {
    const files = sources();
    files.set(
      'src/zone/sneak.ts',
      "export const s = (call: (a: string) => void) => call('ClearChargingProfile');",
    );
    files.set(
      'src/bridge/sneak.ts',
      'export const s = (lb: { makeRoom(): void }) => lb.makeRoom();',
    );
    expect(limitPathFindings(files)).toEqual([
      'src/zone/sneak.ts sends a clear outside liftLimit',
      'src/bridge/sneak.ts reaches the room primitives',
    ]);
  });
});
