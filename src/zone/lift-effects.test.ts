// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// What a guarded forward does around the station (redesign Task 10, U14, F12, F13, F15, F17, F24).

import { describe, expect, it } from 'vitest';
import type { GuardDecision } from './member-guard.js';
import { withLiftEffects, type LiftContext } from './lift-effects.js';

function context() {
  const log: string[] = [];
  const ctx: LiftContext & { failCap: boolean } = {
    failCap: false,
    caps: {
      stationMaxSent: () => {
        if (ctx.failCap) return Promise.reject(new Error('disk full'));
        log.push('cap stored');
        return Promise.resolve();
      },
      stationMaxReply: (_s, id, status) => log.push(`cap ${String(id)} ${status}`),
    },
    setMarker: (_s, kind) => {
      log.push(`marker ${kind}`);
      return Promise.resolve();
    },
    retire: (_s, id) => {
      log.push(`retire ${String(id)}`);
      return Promise.resolve();
    },
    lifted: () => log.push('lifted'),
    unconfirm: () => log.push('unconfirmed'),
  };
  return { ctx, log };
}

const max = { evseId: 0, chargingProfile: { id: 77, stackLevel: 9 } };

describe('lift effects (redesign Task 10)', () => {
  it('a lifting forward stores its cap, markers and the retired id before it goes out, then records the lift', async () => {
    const { ctx, log } = context();
    const d = withLiftEffects(ctx, 'CS1', 'ocpp2.1', max, {
      kind: 'forwardAfterRoom',
      lift: { stationCap: true, markers: ['networkChange'], retireId: 1_000_000_000 },
    });
    if (d.kind !== 'forwardAfterRoom') throw new Error('kind');
    await d.before?.();
    expect(log).toEqual(['cap stored', 'marker networkChange', 'retire 1000000000']);
    d.lifting?.();
    expect(log.at(-1)).toBe('lifted');
    d.onReply?.({ status: 'Rejected' });
    expect(log.at(-1)).toBe('cap 77 Rejected');
    d.onNoReply?.('timeout');
    expect(log.at(-1)).toBe('cap 77 timeout');
  });

  it('F24: a failed cap write rejects the before step (the call is answered InternalError)', async () => {
    const { ctx } = context();
    ctx.failCap = true;
    const d = withLiftEffects(ctx, 'CS1', 'ocpp2.1', max, {
      kind: 'forwardCanonical',
      lift: { stationCap: true },
    });
    if (d.kind !== 'forwardCanonical') throw new Error('kind');
    await expect(d.before?.()).rejects.toThrow('disk full');
  });

  it('a forward at once records no lift and needs no before step without a cap', () => {
    const { ctx, log } = context();
    const d = withLiftEffects(ctx, 'CS1', 'ocpp2.1', {}, { kind: 'forwardCanonical' });
    if (d.kind !== 'forwardCanonical') throw new Error('kind');
    expect(d.before).toBeUndefined();
    d.onReply?.({ status: 'Accepted' });
    expect(log).toEqual([]);
  });

  it('leaves every other decision unchanged', () => {
    const { ctx } = context();
    const held: GuardDecision = { kind: 'holdTxProfile' };
    expect(withLiftEffects(ctx, 'CS1', 'ocpp2.1', {}, held)).toBe(held);
  });

  it('security H2, review M1: a LocalGeneration forwarded at once voids the reads, without counting as a lift', () => {
    const { ctx, log } = context();
    const d = withLiftEffects(
      ctx,
      'CS1',
      'ocpp2.1',
      {},
      {
        kind: 'forwardCanonical',
        lift: { voidsConfirmation: true },
      },
    );
    if (d.kind !== 'forwardCanonical') throw new Error('kind');
    expect(log).toEqual([]);
    d.lifting?.();
    expect(log).toEqual(['unconfirmed']);
  });
});
