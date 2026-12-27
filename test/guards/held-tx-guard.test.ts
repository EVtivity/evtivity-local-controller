// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The state model of the held CSMS transaction limits (safety spec U12, review L6): only
// `CsmsTxProfiles` reads or writes their store keys, and the zone cycle reads them only through
// `evseCaps`, handed to the load balancer as `heldTxCaps` by the controller wiring.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../..');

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

const OWNER = 'src/zone/csms-tx-profiles.ts';
const CAP_READERS = new Set(['src/controller.ts']);
const CAP_USERS = new Set(['src/controller.ts', 'src/load-balancer/index.ts']);

export function heldTxFindings(files: Map<string, string>): string[] {
  const findings: string[] = [];
  for (const [file, text] of files) {
    if (file.startsWith('src/testing/')) continue;
    if (file !== OWNER && /['"`]lc:csmsTx/.test(text))
      findings.push(`${file} names a held profile store key`);
    if (file !== OWNER && /\bCSMS_TX_(PROFILES|STARTS|MEMBERS)_KEY\b/.test(text)) {
      findings.push(`${file} uses a held profile store key`);
    }
    if (!CAP_READERS.has(file) && file !== OWNER && /\.evseCaps\(/.test(text)) {
      findings.push(`${file} reads the held limits outside the wiring`);
    }
    if (!CAP_USERS.has(file) && /\bheldTxCaps\b/.test(text)) {
      findings.push(`${file} reaches heldTxCaps`);
    }
  }
  return findings;
}

describe('held CSMS transaction limits are read only through their state function (U12)', () => {
  it('only CsmsTxProfiles reaches the store keys, only the wiring reads evseCaps', () => {
    expect(heldTxFindings(sources())).toEqual([]);
  });

  it('fails on a module that reads them itself (mutation check)', () => {
    const files = new Map([
      ['src/load-balancer/peek.ts', "export const k = 'lc:csmsTxProfiles';"],
      ['src/bridge/peek.ts', 'export const c = (h: { evseCaps(): unknown }) => h.evseCaps();'],
      ['src/zone/peek.ts', 'export const o = { heldTxCaps: () => new Map() };'],
    ]);
    expect(heldTxFindings(files)).toEqual([
      'src/load-balancer/peek.ts names a held profile store key',
      'src/bridge/peek.ts reads the held limits outside the wiring',
      'src/zone/peek.ts reaches heldTxCaps',
    ]);
  });
});
