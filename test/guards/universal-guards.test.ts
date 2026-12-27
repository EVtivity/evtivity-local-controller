// Copyright (c) 2026-2027 EVtivity. All rights reserved.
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
    what: 'the profile 3 trust (station client CA, certificate rules, member profiles)',
    pattern:
      /'lc:(stationClientCa|memberCertRules|profile3Members)'|\b(STATION_CLIENT_CA_KEY|MEMBER_CERT_RULES_KEY|PROFILE3_MEMBERS_KEY)\b/,
    owners: ['src/lib/station-trust.ts'],
  },
  {
    what: 'the uploaded controller client certificate',
    pattern: /'lc:lcClientEnc'|\bLC_CLIENT_KEY\b/,
    owners: ['src/lib/client-certificate.ts'],
  },
  {
    what: 'the member certificate admission decision',
    pattern: /\bmemberCredential\(|\bgetPeerX509Certificate\(/,
    owners: ['src/station-server/member-credential.ts', 'src/station-server/index.ts'],
  },
  {
    what: 'the state of the redesign decision function (top level, confirmations, ids, markers)',
    pattern:
      /\.view(Level|State|WaitingUntil|Id|Retired|IsController|Leftover|Active)\(|'lc:(limitProfileIds|memberMarkers)'/,
    owners: [
      'src/zone/limit-view.ts',
      'src/zone/stack-levels.ts',
      'src/zone/limit-confirmation.ts',
      'src/zone/limit-profile-ids.ts',
      'src/zone/member-markers.ts',
    ],
  },
  {
    what: 'the decision function memberLimitView',
    pattern: /\bmemberLimitView\(/,
    owners: ['src/zone/limit-view.ts', 'src/controller.ts'],
  },
  {
    what: 'a guard view not built by guardViewOf',
    pattern: /:\s*GuardView\s*=|as GuardView\b|isControllerId:\s*\(\)\s*=>\s*true/,
    owners: ['src/zone/limit-view.ts', 'src/zone/member-guard.ts'],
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

/**
 * Security H1: every call of the member guard takes its view from `guardViewOf` (the ids and the
 * top level of `memberLimitView`), never a set or a level from elsewhere.
 */
export function guardCallFindings(files: Map<string, string>): string[] {
  const findings: string[] = [];
  for (const [file, text] of files) {
    if (file === 'src/zone/member-guard.ts' || file.startsWith('src/testing/')) continue;
    for (const match of text.matchAll(/\bmemberGuard\(([^;]*?)\)\s*[,;)]/gs)) {
      const args = match[1] ?? '';
      const view = /\bview\b/.test(args) && /guardViewOf\(/.test(text);
      if (!view) findings.push(`${file} calls the member guard without guardViewOf`);
    }
  }
  return findings;
}

/**
 * Per-member lane: every call to a member's session runs in its lane, and every guarded CSMS
 * call the bridge sends a member runs in its lane too.
 */
export function laneFindings(files: Map<string, string>): string[] {
  const findings: string[] = [];
  for (const [file, text] of files) {
    if (file.startsWith('src/testing/')) continue;
    for (const match of text.matchAll(/\.callStation\(/g)) {
      // A status trigger after a reconnect changes nothing the station holds (LC.150).
      if (text.slice(match.index, match.index + 40).includes("'TriggerMessage'")) continue;
      // Only the controller's one `stationCall` reaches a session, and only lane code calls it.
      if (file !== 'src/controller.ts')
        findings.push(`${file} calls a member session outside the lane`);
      else if (!/const stationCall = \([\s\S]{0,300}$/.test(text.slice(0, match.index))) {
        findings.push(`${file} calls a member session outside stationCall`);
      }
    }
    if (file === 'src/controller.ts') {
      for (const match of text.matchAll(/\bstationCall\(/g)) {
        const before = text.slice(Math.max(0, match.index - 250), match.index);
        if (/const stationCall = $/.test(before)) continue;
        if (!/lanes\.run(If|OrSkip)?\([^;]*$/.test(before)) {
          findings.push(`${file} calls stationCall outside a lane`);
        }
      }
    }
    if (file === 'src/bridge/session.ts') {
      // Review Info: the Reset of LC.098 changes what the station holds: in the lane.
      for (const match of text.matchAll(/callStation\('Reset'/g)) {
        const before = text.slice(Math.max(0, match.index - 40), match.index);
        if (!/inLane\(\(\) => $/.test(before)) {
          findings.push(`${file} resets a member outside the lane`);
        }
      }
      for (const match of text.matchAll(
        /toStation\(JSON\.stringify\(\[2, id, action, payload\]\)\)/g,
      )) {
        const before = text.slice(Math.max(0, match.index - 1500), match.index);
        // Inside a lane operation: `inLane(async (lane) => ...)` or `const op = async (lane: Lane)`.
        if (!/inLane\(async \(lane\)|async \(lane: Lane\)/.test(before)) {
          findings.push(`${file} sends a guarded call outside the lane`);
        }
      }
    }
  }
  return findings;
}

describe('per-member lane (redesign state model)', () => {
  it('every station-changing call runs in its member lane', () => {
    expect(laneFindings(sources())).toEqual([]);
  });

  it('fails on a call outside the lane (mutation check)', () => {
    const files = new Map([
      ['src/zone/peek.ts', 'const r = await session.callStation(a, p);'],
      [
        'src/controller.ts',
        'const stationCall = (id) => session.callStation(a, p);\nconst x = stationCall(id, a, p);',
      ],
    ]);
    expect(laneFindings(files)).toEqual([
      'src/zone/peek.ts calls a member session outside the lane',
      'src/controller.ts calls stationCall outside a lane',
    ]);
  });
});

describe('the member guard reads only memberLimitView (security H1)', () => {
  it('every call passes the view guardViewOf built', () => {
    expect(guardCallFindings(sources())).toEqual([]);
  });

  it('fails on a call with ids or a level from elsewhere (mutation check)', () => {
    const files = new Map([
      [
        'src/bridge/peek.ts',
        'const d = memberGuard(protocol, action, payload, { stackLevel: 1, isControllerId: f });',
      ],
      ['src/bridge/peek2.ts', 'const d = memberGuard(protocol, action, payload, ids);'],
    ]);
    expect(guardCallFindings(files)).toEqual([
      'src/bridge/peek.ts calls the member guard without guardViewOf',
      'src/bridge/peek2.ts calls the member guard without guardViewOf',
    ]);
  });
});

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
    files.set(
      'src/admin/peek.ts',
      "export const c = (s: Map<string, string>) => s.get('lc:stationClientCa');",
    );
    files.set('src/bridge/peek2.ts', 'export const k = LC_CLIENT_KEY;');
    files.set('src/bridge/peek3.ts', 'export const v = (t: T) => t.getPeerX509Certificate();');
    files.set('src/load-balancer/peek4.ts', "export const l = (s: S) => s.viewLevel('CS1');");
    files.set('src/bridge/peek5.ts', "export const v = (m: M) => m.viewActive('CS1');");
    files.set('src/bridge/peek6.ts', 'export const v = () => memberLimitView(a, b, c, d);');
    files.set(
      'src/bridge/peek7.ts',
      'export const v: GuardView = { stackLevel: 1, isControllerId: f };',
    );
    expect(guardFindings(files).sort()).toEqual(
      [
        'src/load-balancer/peek4.ts reads the state of the redesign decision function (top level, confirmations, ids, markers)',
        'src/bridge/peek5.ts reads the state of the redesign decision function (top level, confirmations, ids, markers)',
        'src/bridge/peek6.ts reads the decision function memberLimitView',
        'src/bridge/peek7.ts reads a guard view not built by guardViewOf',
        'src/bridge/peek.ts reads the stored mode',
        "src/zone/peek.ts reads the bootstrap's mode",
        'src/admin/peek.ts reads the profile 3 trust (station client CA, certificate rules, member profiles)',
        'src/bridge/peek2.ts reads the uploaded controller client certificate',
        'src/bridge/peek3.ts reads the member certificate admission decision',
      ].sort(),
    );
  });
});

/**
 * The one limit path (safety spec U9): a ClearChargingProfile the controller sends a member goes
 * out only inside `liftLimit`, and only the load balancer reaches the room primitives. The guard,
 * the held transaction limits (`tx-guard.ts`) and the own connection only name the action; they
 * never send it to a member.
 */
export function limitPathFindings(files: Map<string, string>): string[] {
  const findings: string[] = [];
  const naming = ['src/zone/member-guard.ts', 'src/zone/tx-guard.ts', 'src/own-handlers/index.ts'];
  for (const [file, text] of files) {
    if (file.startsWith('src/testing/')) continue;
    if (file !== 'src/load-balancer/index.ts' && /\b(makeRoom|clearDone)\b/.test(text)) {
      findings.push(`${file} reaches the room primitives`);
    }
    if (naming.includes(file)) continue;
    for (const match of text.matchAll(/'ClearChargingProfile'/g)) {
      const before = text.slice(Math.max(0, match.index - 700), match.index);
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
