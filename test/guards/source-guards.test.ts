// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Source guards of plan 10.4 beyond the load rules and the state model, on the type-checked AST
// (review L6, `credential-guard.ts`).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { credentialFindings, externalConstraintFindings, lcProgram } from './credential-guard.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const real = lcProgram(ROOT);
const source = (rel: string): string => readFileSync(path.join(ROOT, rel), 'utf8');

/** One program with every mutation of this file in place. */
const mutated = lcProgram(ROOT, {
  // Destructuring in a module that may not read the credentials.
  'src/bridge/leak.ts':
    "import type { StationCredentials } from '../station-server/index.js';\n" +
    'export function leak(c: StationCredentials): string {\n' +
    "  if (c.basic === undefined) return '';\n" +
    '  const { password } = c.basic;\n' +
    '  return password;\n' +
    '}\n',
  // The Basic header written to a store by a module that may read it.
  'src/bridge/members.ts': `${source('src/bridge/members.ts')}
export function storeHeader(
  s: { putConfig(v: string): void },
  c: AdmitRequest['credentials'],
): void {
  if (c.basic !== undefined) s.putConfig(c.basic['header']);
}
`,
  // The header in a log call, and the whole Basic object in JSON.
  'src/station-server/index.ts': `${source('src/station-server/index.ts')}
export function logHeader(l: Logger, c: StationCredentials): string {
  l.info({ h: c.basic?.header }, 'x');
  const b = parseBasic('Basic eA==');
  return JSON.stringify({ b });
}
`,
  // ChargingStationExternalConstraints built three ways.
  'src/load-balancer/purpose.ts':
    "export const a = 'ChargingStation' + 'External' + 'Constraints';\n" +
    "const part = 'External';\n" +
    "export const b = `ChargingStation${'External'}Constraints`;\n" +
    'export const c = { chargingProfilePurpose: `ChargingStation${part}Constraints` };\n',
});

describe('no path persists or logs a plaintext station password (I8, LC.053)', () => {
  it('only the listed modules read the station credentials, and none passes them to a log, JSON or store', () => {
    expect(credentialFindings(real, ROOT)).toEqual([]);
    expect(source('src/store/core.ts')).not.toMatch(/password/i);
  });

  it('fails on destructuring, a header stored and a header or the credentials logged (mutation checks)', () => {
    const findings = credentialFindings(mutated, ROOT);
    expect(findings).toContain('src/bridge/leak.ts reads basic of the station credentials');
    expect(findings).toContain('src/bridge/leak.ts reads password of the station credentials');
    expect(findings).toContain(
      'src/bridge/members.ts passes the station credentials to a store write',
    );
    expect(findings).toContain(
      'src/station-server/index.ts passes the station credentials to a log call',
    );
    expect(findings).toContain(
      'src/station-server/index.ts passes the station credentials to JSON.stringify',
    );
    expect(findings).toHaveLength(5);
  });
});

describe('no LC code path sends ChargingStationExternalConstraints (K03.FR.08, K14.FR.06)', () => {
  it('no source builds it', () => {
    expect(externalConstraintFindings(real, ROOT)).toEqual([]);
  });

  it('fails on a concatenated or templated purpose and on a computed one (mutation checks)', () => {
    expect(externalConstraintFindings(mutated, ROOT)).toEqual([
      'src/load-balancer/purpose.ts builds ChargingStationExternalConstraints',
      'src/load-balancer/purpose.ts builds ChargingStationExternalConstraints',
      'src/load-balancer/purpose.ts writes a chargingProfilePurpose that is not a string literal',
    ]);
  });
});
