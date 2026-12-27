// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The decision function (redesign plan 2026-12-20, section 3.2, Task 7, U13, U14).

import { describe, expect, it } from 'vitest';
import { LOAD_MANAGEMENT_STACK_LEVEL } from '@evtivity/load-rules/load-management-profiles';
import { memoryLogger } from '../testing/fakes.js';
import { LimitConfirmations } from './limit-confirmation.js';
import { LimitProfileIds } from './limit-profile-ids.js';
import { guardViewOf, memberLimitView, type LimitViewSources } from './limit-view.js';
import { MemberMarkers } from './member-markers.js';
import { OWN_TX_DEFAULT_PROFILE_ID, ownTxProfileId } from './own-tx-limits.js';
import { StackLevels } from './stack-levels.js';
import { LOCAL_GENERATION_PROFILE_ID } from './takeover.js';
import type { MemberCircuit } from './csms-tx-profiles.js';

const CIRCUIT: MemberCircuit = { voltageV: 230, phases: 3, evses: [{ evseNumber: 1, kind: 'ac' }] };
const BASE = 1_000_000_000;
const OK = { ownLeads: true, foreignTop: false, generationLeads: true, enabled: true };

function memoryStore() {
  const data = new Map<string, string>();
  return {
    getConfig: (key: string) => Promise.resolve(data.get(key) ?? null),
    setConfig: (entries: Record<string, string>) => {
      for (const [k, v] of Object.entries(entries)) data.set(k, v);
      return Promise.resolve();
    },
  };
}

async function sources(level: number | null = 4) {
  const stackLevels = new StackLevels();
  await stackLevels.read('CS1', 'ocpp2.1', () =>
    Promise.resolve({
      getVariableResult: [
        {
          attributeStatus: level === null ? 'UnknownVariable' : 'Accepted',
          ...(level === null ? {} : { attributeValue: String(level) }),
          component: { name: 'SmartChargingCtrlr' },
          variable: { name: 'ProfileStackLevel' },
        },
      ],
    }),
  );
  const confirmations = new LimitConfirmations();
  confirmations.begin('CS1');
  const ids = new LimitProfileIds({ store: memoryStore(), logger: memoryLogger().logger });
  await ids.load();
  const markers = new MemberMarkers({ store: memoryStore(), logger: memoryLogger().logger });
  await markers.load();
  const state = { cap: null as number | null, lifting: false, refusedTop: false };
  const src: LimitViewSources = {
    stackLevels,
    confirmations,
    ids,
    markers,
    stationCapKw: () => state.cap,
    lifting: () => state.lifting,
    refusedTop: () => state.refusedTop,
  };
  return { src, state, confirmations, ids, markers };
}

const view = (src: LimitViewSources, nowMs = 0) =>
  memberLimitView(src, 'CS1', { circuit: CIRCUIT, stationMaxDefaultId: BASE }, nowMs);

describe('memberLimitView (redesign Task 7, U13, U14)', () => {
  it('U13 (b): a member counts at its rating until a read confirms its limit', async () => {
    const { src, confirmations } = await sources();
    expect(view(src).count).toEqual({ at: 'rating', reasons: ['unconfirmed'] });
    confirmations.confirm(confirmations.readStarted('CS1'), OK);
    expect(view(src).count).toEqual({ at: 'limit' });
  });

  it('U13 (a) needs the top level: an unknown level counts at the rating (F8)', async () => {
    const { src, confirmations } = await sources(null);
    confirmations.confirm(confirmations.readStarted('CS1'), OK);
    expect(view(src).count).toEqual({ at: 'rating', reasons: ['level-unknown'] });
    // The best-effort station maximum still goes out at stack level 1.
    expect(view(src).plan.stackLevel).toBe(LOAD_MANAGEMENT_STACK_LEVEL);
  });

  it('a level not read yet counts at the rating too', async () => {
    const { src, confirmations } = await sources();
    src.stackLevels.forget('CS1');
    confirmations.confirm(confirmations.readStarted('CS1'), OK);
    expect(view(src).count).toEqual({ at: 'rating', reasons: ['unconfirmed'] });
  });

  it('D1: a foreign profile at the top level counts the member at its rating', async () => {
    const { src, confirmations } = await sources();
    confirmations.confirm(confirmations.readStarted('CS1'), { ...OK, foreignTop: true });
    expect(view(src).count).toEqual({ at: 'rating', reasons: ['foreign-top'] });
  });

  it('a lift, the W1 wait, a refused top level and each marker count at the rating', async () => {
    const { src, state, confirmations, markers } = await sources();
    confirmations.confirm(confirmations.readStarted('CS1'), OK);
    state.lifting = true;
    expect(view(src).count).toEqual({ at: 'rating', reasons: ['lifting'] });
    state.lifting = false;
    state.refusedTop = true;
    expect(view(src).count).toEqual({ at: 'rating', reasons: ['refused-top'] });
    state.refusedTop = false;
    await markers.set('CS1', 'smartChargingOff');
    await markers.set('CS1', 'networkChange');
    expect(view(src).count).toEqual({
      at: 'rating',
      reasons: ['smart-charging-off', 'network-change'],
    });
    await markers.release('CS1', 'smartChargingOff');
    await markers.release('CS1', 'networkChange');
    confirmations.lifted('CS1', 1000);
    confirmations.lifted('CS1', 1500);
    confirmations.confirm(confirmations.readStarted('CS1'), OK);
    expect(view(src, 2000).count).toEqual({ at: 'rating', reasons: ['waiting'] });
    expect(view(src, 1500 + 30_000).count).toEqual({ at: 'limit' });
  });

  it('U14: the cap comes from the forwarded CSMS station maximums', async () => {
    const { src, state } = await sources();
    expect(view(src).capKw).toBeNull();
    state.cap = 6.5;
    expect(view(src).capKw).toBe(6.5);
  });

  it('plans every controller profile at the read top level under the ledger ids', async () => {
    const { src, ids } = await sources(4);
    const plan = view(src).plan;
    expect(plan).toMatchObject({
      topLevel: 4,
      stackLevel: 4,
      stationMaxId: BASE,
      generationId: LOCAL_GENERATION_PROFILE_ID,
      txDefaultId: OWN_TX_DEFAULT_PROFILE_ID,
    });
    expect(plan.txId(2)).toBe(ownTxProfileId(2));
    await ids.retire('CS1', BASE, (role) => (role === 'max' ? BASE : undefined));
    expect(view(src).plan.stationMaxId).not.toBe(BASE);
    expect(view(src).plan.controllerIds.has(BASE)).toBe(true);
  });

  it('security H1: a member with no plan counts every id and every level as the controller own', () => {
    const view = guardViewOf(null);
    expect(view.stackLevel).toBeNull();
    for (const id of [1, 42, 1_000_000_000, 2_147_483_647])
      expect(view.isControllerId(id)).toBe(true);
    expect(view.ownGenerationConfirmed).toBe(false);
  });

  it('guardViewOf takes the top level and ids from the view', async () => {
    const { src } = await sources(4);
    const view = guardViewOf(
      memberLimitView(src, 'CS1', { circuit: CIRCUIT, stationMaxDefaultId: BASE }, 0),
    );
    expect(view.stackLevel).toBe(4);
    expect(view.isControllerId(BASE)).toBe(true);
    expect(view.isControllerId(77)).toBe(false);
  });

  it('review M2: a lasting reason counts the member through the foreign-profile flag, a re-read reason like a pinned one', async () => {
    const { src, state, confirmations, markers } = await sources();
    expect(view(src).counting).toBe('reread');
    confirmations.confirm(confirmations.readStarted('CS1'), OK);
    expect(view(src).counting).toBe('none');
    await markers.set('CS1', 'smartChargingOff');
    expect(view(src).counting).toBe('lasting');
    confirmations.confirm(confirmations.readStarted('CS1'), { ...OK, foreignTop: true });
    expect(view(src).counting).toBe('lasting');
    state.lifting = true;
    expect(view(src).counting).toBe('reread');
    // A refused top level is counted by the refused record itself.
    const other = await sources();
    other.confirmations.confirm(other.confirmations.readStarted('CS1'), OK);
    other.state.refusedTop = true;
    expect(view(other.src).counting).toBe('none');
  });
});
