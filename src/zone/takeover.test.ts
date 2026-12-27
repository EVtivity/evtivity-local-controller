// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ActionRegistry } from '@evtivity/ocpp-protocol';
import { LOAD_MANAGEMENT_PROFILE_ID } from '@evtivity/load-rules/load-management-profiles';
import { ManualScheduler } from '../lib/scheduler.js';
import { LimitConfirmations } from './limit-confirmation.js';
import { MemberLanes } from './member-lanes.js';
import { memoryLogger } from '../testing/fakes.js';
import { clearedBy, clearRequest, type StationProfile } from './clear-effect.js';
import {
  LOCAL_GENERATION_PROFILE_ID,
  MemberTakeover,
  TAKEOVER_RETRY_MS,
  TAKEOVER_WAIT_MS,
  zeroLocalGeneration,
} from './takeover.js';

/** The station's top stack level in these tests: the controller's profiles sit there. */
const TOP = 5;
const OURS: StationProfile = {
  id: LOAD_MANAGEMENT_PROFILE_ID,
  purpose: 'ChargingStationMaxProfile',
  stackLevel: TOP,
  evse: 0,
};
/** A controller station maximum left from an earlier id generation (F21). */
const LEFTOVER: StationProfile = {
  id: 1_500_000_123,
  purpose: 'ChargingStationMaxProfile',
  stackLevel: 3,
  evse: 0,
};
/** A CSMS station maximum below the top level: it stays and becomes a cap (U14). */
const FOREIGN_MAX: StationProfile = {
  id: 77,
  purpose: 'ChargingStationMaxProfile',
  stackLevel: 3,
  evse: 0,
  raw: { id: 77 },
};
const FOREIGN_GEN: StationProfile = { id: 8, purpose: 'LocalGeneration', stackLevel: 4, evse: 0 };

/**
 * A simulated station: its profiles answer reads and clears by OCPP K10 (`clearedBy`), a
 * SetChargingProfile replaces by id, and smart charging starts off. `room` says whether the one
 * limit path lets a clear out.
 */
function station(
  protocol = 'ocpp2.1',
  profiles: StationProfile[] = [OURS, LEFTOVER],
  withConfirmations = true,
) {
  const limited = { value: true };
  const confirmations = new LimitConfirmations();
  const lanes = new MemberLanes();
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
    /** The top stack level the station reports; null: unreadable. */
    topLevel: TOP as number | null,
    levelReads: 0,
    /** Station maximums the takeover took as caps (U14). */
    capped: [] as number[],
    csmsOff: false,
    network: false,
    released: [] as string[],
    waitUntil: 0,
    /** The member's marker generation; a release from an older one is ignored (M4). */
    generation: 0,
    /** The leftover ids by the ledger (one may be retired after the reads). */
    leftovers: new Set([LEFTOVER.id]),
    /** A later lane operation superseded the reads (the fence's generation). */
    laneMoved: false,
    fenced: 0,
    /** Runs when the clear reaches the lane (a change between the reads and the clear). */
    beforeClear: (): void => undefined,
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
    clear: async (_id, payload, fence) => {
      if (!state.room) {
        state.heldBack++;
        return null;
      }
      // As the controller wires it: the clear runs only while its fence holds, in the lane.
      state.beforeClear();
      if (fence !== undefined && (state.laneMoved || !fence.stillLeftover())) {
        state.fenced++;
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
    ...(withConfirmations ? { confirmations } : {}),
    lanes,
    plan: () => ({
      stackLevel: state.topLevel ?? 1,
      generationId: LOCAL_GENERATION_PROFILE_ID,
      isLeftover: (id) => state.leftovers.has(id),
      smartChargingOffByCsms: state.csmsOff,
      networkChange: state.network,
      waitUntilMs: state.waitUntil,
    }),
    foundStationMax: (_id, p) => {
      state.capped.push(p.id);
      return Promise.resolve();
    },
    releaseMarker: (_id, kind) => {
      state.released.push(kind);
      if (kind === 'smartChargingOff') state.csmsOff = false;
      if (kind === 'networkChange') state.network = false;
      return Promise.resolve();
    },
    readStackLevel: () => {
      state.levelReads++;
      return Promise.resolve(state.topLevel);
    },
    now: () => scheduler.now(),
    scheduler,
    logger: memoryLogger().logger,
  });
  /** A CSMS marker set as the session sets it: in the member's lane, which it supersedes. */
  const setMarker = (kind: 'smartChargingOff' | 'networkChange') =>
    lanes.run('CS1', (lane) => {
      lane.bump();
      if (kind === 'smartChargingOff') state.csmsOff = true;
      else {
        state.network = true;
        takeover.networkMarkerSet('CS1', lanes.generation('CS1'));
      }
      return Promise.resolve();
    });
  return { state, scheduler, takeover, confirmations, setMarker };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

describe('member takeover (review H1, safety spec U11)', () => {
  for (const protocol of ['ocpp2.1', 'ocpp1.6']) {
    it(`redesign F8 (${protocol}): an unreadable top stack level keeps the member at its rating and reads again`, async () => {
      const { state, scheduler, takeover } = station(protocol);
      state.topLevel = null;
      takeover.check('CS1');
      await settle();
      expect(state.levelReads).toBe(1);
      // Nothing is cleared before the level is known.
      expect(state.lifted).toEqual([]);
      expect(state.pinned.has('CS1')).toBe(true);
      expect(takeover.confirmed('CS1')).toBe(false);
      state.topLevel = TOP;
      scheduler.advance(TAKEOVER_RETRY_MS);
      await settle();
      expect(state.levelReads).toBe(2);
      expect(takeover.confirmed('CS1')).toBe(true);
    });
  }

  it('redesign U13: a passed takeover confirms the limit for its period; a disconnect ends it', async () => {
    const { takeover, confirmations } = station('ocpp2.0.1');
    takeover.check('CS1');
    expect(confirmations.viewState('CS1').confirmed).toBe(false);
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    expect(confirmations.viewState('CS1').confirmed).toBe(true);
    takeover.disconnected('CS1');
    expect(confirmations.viewState('CS1').confirmed).toBe(false);
  });

  it('redesign F2: a lift during the takeover reads voids them; the member stays at its rating', async () => {
    const { state, scheduler, takeover, confirmations } = station('ocpp2.0.1');
    let release: () => void = () => undefined;
    // The first profile read waits until the test lets it go.
    state.gates.push(Promise.resolve(), new Promise<void>((r) => (release = r)));
    takeover.check('CS1');
    await settle();
    confirmations.lifted('CS1', scheduler.now());
    release();
    await settle();
    expect(takeover.confirmed('CS1')).toBe(false);
    expect(state.pinned.has('CS1')).toBe(true);
    scheduler.advance(TAKEOVER_RETRY_MS);
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    expect(confirmations.viewState('CS1').confirmed).toBe(true);
  });

  it('redesign F8: the level is read once per limited period, not on every retry', async () => {
    const { state, scheduler, takeover } = station('ocpp2.0.1');
    state.room = false;
    takeover.check('CS1');
    await settle();
    scheduler.advance(TAKEOVER_RETRY_MS);
    await settle();
    expect(state.levelReads).toBe(1);
    takeover.disconnected('CS1');
    state.room = true;
    takeover.check('CS1');
    await settle();
    expect(state.levelReads).toBe(2);
  });

  it('reads the station maximums, clears each controller leftover by its id through the one limit path, and confirms by a second read', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    takeover.check('CS1');
    expect(state.pinned.has('CS1')).toBe(true);
    await settle();
    expect(state.lifted).toEqual([`{"chargingProfileId":${String(LEFTOVER.id)}}`]);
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
    expect(state.profiles).toContainEqual(LEFTOVER);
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

  it('a leftover still there at the second read keeps the member at its rating', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    state.keepOnClear = true;
    takeover.check('CS1');
    await settle();
    expect(state.lifted).toEqual([`{"chargingProfileId":${String(LEFTOVER.id)}}`]);
    expect(state.pinned.has('CS1')).toBe(true);
    expect(takeover.confirmed('CS1')).toBe(false);
  });

  it('review R2-H3: a foreign LocalGeneration profile below the top level is outranked by the 0 kW one at the top level', async () => {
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

  it('D1: a station maximum with the controller id at another level counts as foreign at the top and stays', async () => {
    const spoof: StationProfile = { ...OURS, stackLevel: 9 };
    const { state, takeover, confirmations } = station('ocpp2.0.1', [spoof]);
    takeover.check('CS1');
    await settle();
    expect(state.lifted).toEqual([]);
    expect(state.profiles).toEqual([spoof]);
    expect(state.pinned.has('CS1')).toBe(true);
    expect(confirmations.viewState('CS1')).toEqual({ confirmed: false, foreignTop: true });
  });

  it('U14: a CSMS station maximum below the top level stays on the station and becomes a cap', async () => {
    const { state, takeover } = station('ocpp2.0.1', [OURS, FOREIGN_MAX]);
    takeover.check('CS1');
    await settle();
    expect(state.capped).toEqual([77]);
    expect(state.lifted).toEqual([]);
    expect(state.profiles).toContainEqual(FOREIGN_MAX);
    expect(takeover.confirmed('CS1')).toBe(true);
  });

  it('D1: a CSMS station maximum at the top level or on another EVSE stays and keeps the member at its rating until it is gone', async () => {
    for (const foreign of [
      { ...FOREIGN_MAX, stackLevel: TOP },
      { ...FOREIGN_MAX, evse: 1 },
    ]) {
      const { state, scheduler, takeover, confirmations } = station('ocpp2.0.1', [OURS, foreign]);
      takeover.check('CS1');
      await settle();
      expect(state.lifted).toEqual([]);
      expect(state.pinned.has('CS1')).toBe(true);
      expect(confirmations.viewState('CS1').foreignTop).toBe(true);
      state.profiles = [OURS];
      scheduler.advance(TAKEOVER_RETRY_MS);
      await settle();
      expect(takeover.confirmed('CS1')).toBe(true);
      expect(confirmations.viewState('CS1')).toEqual({ confirmed: true, foreignTop: false });
    }
  });

  it('D1: a foreign LocalGeneration at the top level keeps the member at its rating', async () => {
    const { state, takeover, confirmations } = station('ocpp2.1', [
      OURS,
      { ...FOREIGN_GEN, stackLevel: TOP },
    ]);
    takeover.check('CS1');
    await settle();
    expect(state.pinned.has('CS1')).toBe(true);
    expect(confirmations.viewState('CS1').foreignTop).toBe(true);
  });

  it('redesign decision 1: always places the 0 kW LocalGeneration at the top level on OCPP 2.1', async () => {
    const { state, takeover } = station('ocpp2.1', [OURS]);
    takeover.check('CS1');
    await settle();
    expect(state.profiles).toContainEqual({
      id: LOCAL_GENERATION_PROFILE_ID,
      purpose: 'LocalGeneration',
      stackLevel: TOP,
      evse: 0,
    });
    expect(takeover.confirmed('CS1')).toBe(true);
  });

  it('F6: a station that refuses LocalGeneration and holds none passes', async () => {
    const { state, takeover } = station('ocpp2.1', [OURS]);
    state.refuseSet = true;
    takeover.check('CS1');
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
  });

  it('F15: smart charging the CSMS turned off is never written back; a read of true releases the marker', async () => {
    const { state, scheduler, takeover } = station('ocpp2.0.1', [OURS]);
    state.csmsOff = true;
    takeover.check('CS1');
    await settle();
    expect(state.calls.some((c) => c.startsWith('SetVariables'))).toBe(false);
    expect(state.pinned.has('CS1')).toBe(true);
    state.enabled = 'true';
    scheduler.advance(TAKEOVER_RETRY_MS);
    await settle();
    expect(state.released).toEqual(['smartChargingOff']);
    expect(takeover.confirmed('CS1')).toBe(true);
  });

  it('F17: a network marker ends only on a passed takeover after the member connected again', async () => {
    const { state, takeover } = station('ocpp2.0.1', [OURS]);
    state.network = true;
    takeover.check('CS1');
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    expect(state.released).toEqual([]);
    takeover.disconnected('CS1');
    takeover.connected('CS1');
    takeover.check('CS1');
    await settle();
    expect(state.released).toEqual(['networkChange']);
  });

  it('security M3: a network marker set after the member connected is not ended by that connection', async () => {
    const { state, scheduler, takeover, confirmations, setMarker } = station('ocpp2.0.1', [OURS]);
    takeover.connected('CS1');
    takeover.check('CS1');
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    // The CSMS moves the member's network later in the same connection.
    await setMarker('networkChange');
    confirmations.lifted('CS1', scheduler.now());
    takeover.reestablish('CS1');
    scheduler.advance(0);
    await settle();
    expect(state.released).toEqual([]);
    takeover.disconnected('CS1');
    takeover.connected('CS1');
    takeover.check('CS1');
    await settle();
    expect(state.released).toEqual(['networkChange']);
  });

  it('security H2: the read records whether the controller 0 kW LocalGeneration leads', async () => {
    const { takeover, confirmations } = station('ocpp2.1', [OURS]);
    takeover.check('CS1');
    await settle();
    expect(confirmations.viewOwnGeneration('CS1')).toBe(true);
    const refused = station('ocpp2.1', [OURS]);
    refused.state.refuseSet = true;
    refused.takeover.check('CS1');
    await settle();
    expect(refused.takeover.confirmed('CS1')).toBe(true);
    expect(refused.confirmations.viewOwnGeneration('CS1')).toBe(false);
  });

  it('per-member lane: a marker set while a read runs supersedes that read; nothing is released or confirmed', async () => {
    const { state, takeover, confirmations, setMarker } = station('ocpp2.0.1', [OURS]);
    let release: () => void = () => undefined;
    // The read of the station maximums waits; meanwhile the CSMS turns smart charging off.
    state.gates.push(new Promise<void>((r) => (release = r)));
    state.enabled = 'true';
    state.csmsOff = true;
    takeover.check('CS1');
    await settle();
    await setMarker('smartChargingOff');
    release();
    await settle();
    expect(state.released).toEqual([]);
    expect(confirmations.viewState('CS1').confirmed).toBe(false);
    expect(state.pinned.has('CS1')).toBe(true);
  });

  it('per-member lane: a network marker set while a read runs is not ended by that read', async () => {
    const { state, takeover, setMarker } = station('ocpp2.0.1', [OURS]);
    let release: () => void = () => undefined;
    state.gates.push(new Promise<void>((r) => (release = r)));
    takeover.connected('CS1');
    takeover.check('CS1');
    await settle();
    await setMarker('networkChange');
    release();
    await settle();
    expect(state.released).toEqual([]);
  });

  it('review Info: the leftover clear is fenced by the ledger: an id the CSMS reused after the reads is never cleared', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    // Between the reads and the clear the CSMS sends a profile under that id (the ledger retires it).
    state.beforeClear = () => state.leftovers.delete(LEFTOVER.id);
    takeover.check('CS1');
    await settle();
    expect(state.fenced).toBe(1);
    expect(state.lifted).toEqual([]);
    expect(takeover.confirmed('CS1')).toBe(false);
  });

  it('review Info: the leftover clear is fenced by the lane generation: a lift after the reads stops it', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    state.beforeClear = () => {
      state.laneMoved = true;
    };
    takeover.check('CS1');
    await settle();
    expect(state.fenced).toBe(1);
    expect(state.lifted).toEqual([]);
  });

  it('W1: the re-read waits for the wait the view plans', async () => {
    const { state, scheduler, takeover, confirmations } = station('ocpp2.0.1', [OURS]);
    takeover.check('CS1');
    await settle();
    const reads = state.calls.length;
    confirmations.lifted('CS1', scheduler.now());
    state.waitUntil = scheduler.now() + 30_000;
    takeover.reestablish('CS1');
    scheduler.advance(29_999);
    await settle();
    expect(state.calls.length).toBe(reads);
    expect(takeover.confirmed('CS1')).toBe(false);
    scheduler.advance(1);
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
  });

  it('W1: after a lift the re-read waits for the controller limit accepted after it', async () => {
    const { state, scheduler, takeover, confirmations } = station('ocpp2.0.1', [OURS]);
    takeover.check('CS1');
    await settle();
    scheduler.advance(1000);
    confirmations.lifted('CS1', scheduler.now());
    takeover.reestablish('CS1');
    const reads = state.calls.filter((c) => c.startsWith('GetChargingProfiles')).length;
    scheduler.advance(0);
    await settle();
    // The limit from before the lift does not count: no read yet.
    expect(state.calls.filter((c) => c.startsWith('GetChargingProfiles')).length).toBe(reads);
    state.ownAcceptedAt = scheduler.now();
    scheduler.advance(TAKEOVER_WAIT_MS);
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
  });

  it('W1: a lift re-reads the member after the wait and confirms again', async () => {
    const { state, scheduler, takeover, confirmations } = station('ocpp2.0.1', [OURS]);
    takeover.check('CS1');
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    confirmations.lifted('CS1', scheduler.now());
    takeover.reestablish('CS1');
    expect(takeover.confirmed('CS1')).toBe(false);
    expect(state.pinned.has('CS1')).toBe(true);
    scheduler.advance(0);
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    expect(confirmations.viewState('CS1').confirmed).toBe(true);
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

  it('third review M1: a LocalGeneration profile that reuses the controller id is replaced by the 0 kW one at the top level', async () => {
    const spoof: StationProfile = {
      id: LOCAL_GENERATION_PROFILE_ID,
      purpose: 'LocalGeneration',
      stackLevel: 2,
      evse: 0,
    };
    const { state, takeover } = station('ocpp2.1', [OURS, spoof]);
    takeover.check('CS1');
    await settle();
    expect(state.profiles.filter((p) => p.purpose === 'LocalGeneration')).toEqual([
      { ...spoof, stackLevel: TOP },
    ]);
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('OCPP 2.0.1 has no LocalGeneration: it is never read there', async () => {
    const { state, takeover } = station('ocpp2.0.1');
    takeover.check('CS1');
    await settle();
    expect(state.calls.some((c) => c.includes('LocalGeneration'))).toBe(false);
  });

  it('OCPP 1.6 (S1, S2): confirms on the maximum accepted at the top level since the reads, with no clear', async () => {
    const { state, scheduler, takeover } = station('ocpp1.6', [
      { ...OURS, purpose: 'ChargePointMaxProfile' },
      { ...FOREIGN_MAX, purpose: 'ChargePointMaxProfile' },
    ]);
    state.room = false;
    state.ownAcceptedAt = -1;
    takeover.check('CS1');
    await settle();
    // Nothing removes the controller's maximum, and no room is asked for.
    expect(state.lifted).toEqual([]);
    expect(state.heldBack).toBe(0);
    expect(state.calls.some((c) => c.startsWith('ClearChargingProfile'))).toBe(false);
    expect(state.pinned.has('CS1')).toBe(true);
    expect(takeover.confirmed('CS1')).toBe(false);
    // The station accepts the controller's maximum at its top level: confirmed.
    state.ownAcceptedAt = scheduler.now();
    scheduler.advance(TAKEOVER_WAIT_MS);
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    expect(state.pinned.has('CS1')).toBe(false);
    expect(state.lifted).toEqual([]);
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
    state.profiles.push(LEFTOVER);
    state.enabled = 'false';
    state.limited.value = true;
    takeover.sweep(['CS1']);
    expect(state.pinned.has('CS1')).toBe(true);
    await settle();
    expect(state.profiles).toEqual([OURS]);
    expect(state.enabled).toBe('true');
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('a run from an earlier limited period never marks the new one done (review race, its own epoch)', async () => {
    // Without the read-back record the takeover's own period epoch alone holds the race.
    const { state, takeover } = station('ocpp2.0.1', [OURS, LEFTOVER], false);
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
    // The old run reaches its read (the first gate) before the period ends.
    await settle();
    state.limited.value = false;
    takeover.sweep(['CS1']);
    state.limited.value = true;
    takeover.sweep(['CS1']);
    // The new run reaches its read (the second gate) too.
    await settle();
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
});
