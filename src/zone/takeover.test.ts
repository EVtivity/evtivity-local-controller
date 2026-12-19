// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ActionRegistry } from '@evtivity/ocpp-protocol';
import { LOAD_MANAGEMENT_PROFILE_ID } from '@evtivity/load-rules/load-management-profiles';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger } from '../testing/fakes.js';
import { clearedBy, clearRequest, type StationProfile } from './clear-effect.js';
import {
  LOCAL_GENERATION_PROFILE_ID,
  MemberTakeover,
  TAKEOVER_RETRY_MS,
  TAKEOVER_WAIT_MS,
  leadsLocalGeneration,
  zeroLocalGeneration,
} from './takeover.js';

const OURS: StationProfile = {
  id: LOAD_MANAGEMENT_PROFILE_ID,
  purpose: 'ChargingStationMaxProfile',
  stackLevel: 1,
  evse: 0,
};
const FOREIGN_MAX: StationProfile = {
  id: 77,
  purpose: 'ChargingStationMaxProfile',
  stackLevel: 3,
  evse: 0,
};
const FOREIGN_GEN: StationProfile = { id: 8, purpose: 'LocalGeneration', stackLevel: 4, evse: 0 };

/**
 * A simulated station: its profiles answer reads and clears by OCPP K10 (`clearedBy`), a
 * SetChargingProfile replaces by id, and smart charging starts off. `room` says whether the one
 * limit path lets a clear out.
 */
function station(protocol = 'ocpp2.1', profiles: StationProfile[] = [OURS, FOREIGN_MAX]) {
  const limited = { value: true };
  const state = {
    limited,
    profiles: [...profiles],
    enabled: 'false',
    room: true,
    refuseClear: false,
    /** The station answers a clear Accepted but keeps its profiles. */
    keepOnClear: false,
    refuseSet: false,
    timeout: false,
    calls: [] as string[],
    /** Clears that the one limit path let out, and those it held back. */
    lifted: [] as string[],
    heldBack: 0,
    gates: [] as Promise<void>[],
    pinned: new Set<string>(),
    /** When the station accepted the controller's own limit. */
    ownAcceptedAt: 0,
  };
  const scheduler = new ManualScheduler(0);
  const act = async (
    action: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    state.calls.push(`${action} ${JSON.stringify(payload)}`);
    const gate = state.gates.shift();
    if (gate !== undefined) await gate;
    if (state.timeout) throw new Error('timeout');
    switch (action) {
      case 'ClearChargingProfile': {
        if (state.refuseClear) return { status: 'Rejected' };
        if (state.keepOnClear) return { status: 'Accepted' };
        const gone = clearedBy(clearRequest(protocol === 'ocpp1.6', payload), state.profiles);
        state.profiles = state.profiles.filter((p) => !gone.includes(p));
        return { status: gone.length > 0 ? 'Accepted' : 'Unknown' };
      }
      case 'SetChargingProfile': {
        if (state.refuseSet) return { status: 'Rejected' };
        const p = payload['chargingProfile'] as Record<string, unknown>;
        const next: StationProfile = {
          id: p['id'] as number,
          purpose: p['chargingProfilePurpose'] as string,
          stackLevel: p['stackLevel'] as number,
          evse: payload['evseId'] as number,
        };
        state.profiles = [...state.profiles.filter((x) => x.id !== next.id), next];
        return { status: 'Accepted' };
      }
      case 'GetVariables':
        return {
          getVariableResult: [{ attributeStatus: 'Accepted', attributeValue: state.enabled }],
        };
      case 'SetVariables':
        state.enabled = 'true';
        return { setVariableResult: [{ attributeStatus: 'Accepted' }] };
      default:
        return {};
    }
  };
  const takeover = new MemberTakeover({
    limits: () => limited.value,
    connected: () => true,
    protocolOf: () => protocol,
    call: (_id, action, payload) => {
      if (action === 'ClearChargingProfile') throw new Error('a clear outside the one limit path');
      return act(action, payload);
    },
    clear: async (_id, payload) => {
      if (!state.room) {
        state.heldBack++;
        return null;
      }
      state.lifted.push(JSON.stringify(payload));
      return act('ClearChargingProfile', payload);
    },
    readProfiles: async (_id, purpose) => {
      await act('GetChargingProfiles', { purpose });
      return state.profiles.filter((p) => p.purpose === purpose);
    },
    ownsLimit: (_id, p, sinceMs) =>
      p.id === LOAD_MANAGEMENT_PROFILE_ID &&
      p.purpose === OURS.purpose &&
      p.stackLevel === OURS.stackLevel &&
      p.evse === 0 &&
      state.ownAcceptedAt >= sinceMs,
    limitAccepted: (_id, sinceMs) => state.ownAcceptedAt >= sinceMs,
    pin: (id) => {
      state.pinned.add(id);
      return `t-${id}`;
    },
    release: (id) => {
      state.pinned.delete(id);
    },
    now: () => scheduler.now(),
    scheduler,
    logger: memoryLogger().logger,
  });
  return { state, scheduler, takeover };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

describe('member takeover (review H1, safety spec U11)', () => {
  it('reads the station maximums, clears each foreign one by its id through the one limit path, and confirms by a second read', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    takeover.check('CS1');
    expect(state.pinned.has('CS1')).toBe(true);
    await settle();
    expect(state.lifted).toEqual(['{"chargingProfileId":77}']);
    // The controller's own limit stays: only the foreign profile went.
    expect(state.profiles).toEqual([OURS]);
    expect(state.enabled).toBe('true');
    expect(state.calls.filter((c) => c.startsWith('GetChargingProfiles'))).toHaveLength(2);
    expect(state.pinned.has('CS1')).toBe(false);
    expect(takeover.confirmed('CS1')).toBe(true);
  });

  it('review R2-H2: with no room the clear never goes out and the member stays at its rating', async () => {
    const { state, scheduler, takeover } = station('ocpp2.0.1');
    state.room = false;
    takeover.check('CS1');
    await settle();
    expect(state.heldBack).toBe(1);
    expect(state.lifted).toEqual([]);
    expect(state.profiles).toContainEqual(FOREIGN_MAX);
    expect(state.pinned.has('CS1')).toBe(true);
    state.room = true;
    scheduler.advance(TAKEOVER_RETRY_MS);
    await settle();
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('a change of what is limited starts a waiting retry at once (a hold ended)', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    state.room = false;
    takeover.check('CS1');
    await settle();
    expect(state.pinned.has('CS1')).toBe(true);
    state.room = true;
    takeover.sweep(['CS1']);
    await settle();
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('a foreign station maximum still there at the second read keeps the member at its rating', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    state.keepOnClear = true;
    takeover.check('CS1');
    await settle();
    expect(state.lifted).toEqual(['{"chargingProfileId":77}']);
    expect(state.pinned.has('CS1')).toBe(true);
    expect(takeover.confirmed('CS1')).toBe(false);
  });

  it('review R2-H3: a foreign LocalGeneration profile is outranked by the 0 kW one before the member counts below its rating', async () => {
    const { state, takeover } = station('ocpp2.1', [OURS, FOREIGN_GEN]);
    takeover.check('CS1');
    await settle();
    expect(state.profiles.find((p) => p.id === LOCAL_GENERATION_PROFILE_ID)).toEqual({
      id: LOCAL_GENERATION_PROFILE_ID,
      purpose: 'LocalGeneration',
      stackLevel: 5,
      evse: 0,
    });
    // No clear removes a LocalGeneration profile (K10.FR.04, FR.09): none was tried.
    expect(state.lifted).toEqual([]);
    expect(state.profiles).toContainEqual(FOREIGN_GEN);
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('a station that refuses the 0 kW LocalGeneration profile stays at its rating', async () => {
    const { state, takeover } = station('ocpp2.1', [OURS, FOREIGN_GEN]);
    state.refuseSet = true;
    takeover.check('CS1');
    await settle();
    expect(state.pinned.has('CS1')).toBe(true);
    expect(takeover.confirmed('CS1')).toBe(false);
  });

  it('third review M1: a station maximum that reuses the controller id at another level is cleared by its id', async () => {
    const spoof: StationProfile = { ...OURS, stackLevel: 9 };
    const { state, takeover } = station('ocpp2.0.1', [spoof]);
    takeover.check('CS1');
    await settle();
    expect(state.lifted).toEqual([`{"chargingProfileId":${String(LOAD_MANAGEMENT_PROFILE_ID)}}`]);
    expect(state.profiles).toEqual([]);
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('focused review L-B: before the first accepted limit of the period it waits, then owns its profile and clears nothing', async () => {
    const { state, scheduler, takeover } = station('ocpp2.0.1', [OURS]);
    state.ownAcceptedAt = -1;
    takeover.check('CS1');
    await settle();
    expect(state.calls.some((c) => c.startsWith('GetChargingProfiles'))).toBe(false);
    expect(state.pinned.has('CS1')).toBe(true);
    // The cycle has the limit accepted: the next try reads and finds only the controller's own.
    state.ownAcceptedAt = 1;
    scheduler.advance(TAKEOVER_WAIT_MS);
    await settle();
    expect(state.lifted).toEqual([]);
    expect(state.profiles).toEqual([OURS]);
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('third review M1: a LocalGeneration profile that reuses the controller id is replaced by the 0 kW one above it', async () => {
    const spoof: StationProfile = {
      id: LOCAL_GENERATION_PROFILE_ID,
      purpose: 'LocalGeneration',
      stackLevel: 9,
      evse: 0,
    };
    const { state, takeover } = station('ocpp2.1', [OURS, spoof]);
    takeover.check('CS1');
    await settle();
    expect(state.profiles.filter((p) => p.purpose === 'LocalGeneration')).toEqual([
      { ...spoof, stackLevel: 10 },
    ]);
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('OCPP 2.0.1 has no LocalGeneration: it is never read there', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    takeover.check('CS1');
    await settle();
    expect(state.calls.some((c) => c.includes('LocalGeneration'))).toBe(false);
  });

  it('OCPP 1.6: clears the charge point maximum by purpose through the one limit path', async () => {
    const { state, takeover } = station('ocpp1.6', [
      { ...OURS, purpose: 'ChargePointMaxProfile' },
      { ...FOREIGN_MAX, purpose: 'ChargePointMaxProfile' },
    ]);
    takeover.check('CS1');
    await settle();
    expect(state.lifted).toEqual(['{"chargingProfilePurpose":"ChargePointMaxProfile"}']);
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('a refusal or a timeout keeps the member at its rating and tries again', async () => {
    const { state, scheduler, takeover } = station('ocpp2.0.1');
    state.refuseClear = true;
    takeover.check('CS1');
    await settle();
    expect(state.pinned.has('CS1')).toBe(true);
    state.refuseClear = false;
    state.timeout = true;
    scheduler.advance(TAKEOVER_RETRY_MS);
    await settle();
    expect(state.pinned.has('CS1')).toBe(true);
    state.timeout = false;
    scheduler.advance(TAKEOVER_RETRY_MS);
    await settle();
    expect(state.pinned.has('CS1')).toBe(false);
    expect(state.enabled).toBe('true');
  });

  it('takes a member over again in each limited period (review High)', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    takeover.check('CS1');
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    state.limited.value = false;
    takeover.sweep(['CS1']);
    expect(takeover.confirmed('CS1')).toBe(false);
    state.profiles.push(FOREIGN_MAX);
    state.enabled = 'false';
    state.limited.value = true;
    takeover.sweep(['CS1']);
    expect(state.pinned.has('CS1')).toBe(true);
    await settle();
    expect(state.profiles).toEqual([OURS]);
    expect(state.enabled).toBe('true');
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('a run from an earlier limited period never marks the new one done (review race)', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    const gate = (): [Promise<void>, () => void] => {
      let open: () => void = () => undefined;
      const p = new Promise<void>((resolve) => {
        open = resolve;
      });
      return [p, open];
    };
    // Each run's first call (its read) takes the next gate.
    const [first, openFirst] = gate();
    const [second, openSecond] = gate();
    state.gates.push(first, second);
    takeover.check('CS1');
    state.limited.value = false;
    takeover.sweep(['CS1']);
    state.limited.value = true;
    takeover.sweep(['CS1']);
    // The old run finishes first: the new period has had no read confirmed yet.
    openFirst();
    await settle();
    expect(takeover.confirmed('CS1')).toBe(false);
    expect(state.pinned.has('CS1')).toBe(true);
    openSecond();
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    expect(state.pinned.has('CS1')).toBe(false);
  });
});

describe('the 0 kW LocalGeneration profile (U11)', () => {
  it('is a valid OCPP 2.1 SetChargingProfile', () => {
    expect(
      ActionRegistry.SetChargingProfile.validateRequest({
        evseId: 0,
        chargingProfile: zeroLocalGeneration(5, 0),
      }),
    ).toBe(true);
  });

  it('leads only above every foreign LocalGeneration profile', () => {
    const own = (stackLevel: number): StationProfile => ({
      id: LOCAL_GENERATION_PROFILE_ID,
      purpose: 'LocalGeneration',
      stackLevel,
      evse: 0,
    });
    expect(leadsLocalGeneration([])).toBe(true);
    expect(leadsLocalGeneration([FOREIGN_GEN])).toBe(false);
    expect(leadsLocalGeneration([FOREIGN_GEN, own(4)], 4)).toBe(false);
    expect(leadsLocalGeneration([FOREIGN_GEN, own(5)], 5)).toBe(true);
    // Third review M1: the controller's id at a level it did not set is another profile.
    expect(leadsLocalGeneration([own(9)], undefined)).toBe(false);
    expect(leadsLocalGeneration([FOREIGN_GEN, own(5)], 6)).toBe(false);
  });
});
