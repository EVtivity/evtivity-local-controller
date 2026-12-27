// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { createAdminActions, type AdminActionDeps } from './actions.js';

const NOW = Date.parse('2026-12-22T00:00:00Z');
const inDays = (n: number): string => new Date(NOW + n * 86_400_000).toISOString();

/** Only what the certificate lines read. */
function warnings(pairs: { type: string; validTo: string }[]): string[] {
  const deps = {
    renewalProblem: () => null,
    servedServerPairs: () => pairs.map((p) => ({ ...p, subject: 'CN=lc' })),
    now: () => NOW,
    csmsStatus: () => ({ state: 'online', problem: null }),
    admission: { list: () => [] },
    members: { stationIds: () => [] },
    balancer: { zoneBudgetKw: () => 0 },
    queueDepth: () => 0,
  };
  return createAdminActions(deps as unknown as AdminActionDeps).overview().certificateWarnings;
}

describe('station certificate warning', () => {
  it('warns from 30 days before the end, per certificate', () => {
    expect(warnings([{ type: 'ec', validTo: inDays(31) }])).toEqual([]);
    expect(
      warnings([
        { type: 'ec', validTo: inDays(30) },
        { type: 'rsa', validTo: inDays(90) },
      ]),
    ).toEqual([`EC station certificate expires ${inDays(30)}`]);
  });

  it('names an expired certificate as expired', () => {
    expect(warnings([{ type: 'rsa', validTo: inDays(0) }])).toEqual([
      `RSA station certificate expired ${inDays(0)}`,
    ]);
  });
});
