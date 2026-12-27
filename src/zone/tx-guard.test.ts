// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { beforeEach, describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { CsmsTxProfiles, type MemberCircuit } from './csms-tx-profiles.js';
import { memberGuard, type GuardDecision, type GuardView } from './member-guard.js';
import { withHeldTxProfiles, type TxGuardContext } from './tx-guard.js';

class Store {
  readonly values = new Map<string, string>();
  getConfig(key: string): Promise<string | null> {
    return Promise.resolve(this.values.get(key) ?? null);
  }
  setConfig(entries: Record<string, string>): Promise<void> {
    for (const [k, v] of Object.entries(entries)) this.values.set(k, v);
    return Promise.resolve();
  }
}

const CIRCUIT: MemberCircuit = { voltageV: 230, phases: 3, evses: [{ evseNumber: 1, kind: 'ac' }] };
const IDS = new Set([1_000_000_000]);
const OWN = new Set([2_000_000_001]);
const VIEW: GuardView = {
  stackLevel: 1,
  // Every controller block id, as the view gives it (the rotation block included).
  isControllerId: (id) => IDS.has(id) || OWN.has(id) || (id >= 1_500_000_000 && id < 1_600_000_000),
  ownGenerationConfirmed: true,
};

const txDefault = {
  evseId: 0,
  chargingProfile: {
    id: 42,
    stackLevel: 0,
    chargingProfilePurpose: 'TxDefaultProfile',
    chargingProfileKind: 'Relative',
    chargingSchedule: [
      { id: 1, chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: 10 }] },
    ],
  },
};

let held: CsmsTxProfiles;
let resent: string[];
let ctx: TxGuardContext;

const decide = (
  action: string,
  payload: Record<string, unknown>,
  protocol = 'ocpp2.1',
): GuardDecision =>
  withHeldTxProfiles(
    ctx,
    'CS1',
    protocol,
    action,
    payload,
    memberGuard(protocol, action, payload, VIEW),
  );

beforeEach(async () => {
  held = new CsmsTxProfiles({
    store: new Store(),
    logger: memoryLogger().logger,
    onChange: () => undefined,
  });
  await held.load();
  resent = [];
  ctx = {
    profiles: held,
    circuit: () => CIRCUIT,
    sessions: () => [],
    resend: (id) => resent.push(id),
    view: () => VIEW,
  };
});

describe('held CSMS transaction profiles on the guard path (LC01.FR.030, U12)', () => {
  it('LC01.FR.030 answers a TxDefaultProfile from the store and never forwards it', async () => {
    const d = decide('SetChargingProfile', txDefault);
    if (d.kind !== 'answerAfter') throw new Error(`not answered: ${d.kind}`);
    await expect(d.reply).resolves.toEqual({ status: 'Accepted' });
    expect(held.of('CS1').map((p) => p.id)).toEqual([42]);
  });

  it('LC.030 forwards every GetChargingProfiles, with the matching held profiles to report after', async () => {
    const read = (purpose?: string): GuardDecision =>
      decide('GetChargingProfiles', {
        requestId: 4,
        chargingProfile: purpose === undefined ? {} : { chargingProfilePurpose: purpose },
      });
    // Nothing held: the frame goes on byte for byte.
    expect(read('TxDefaultProfile')).toEqual({ kind: 'forward' });
    const set = decide('SetChargingProfile', txDefault);
    if (set.kind === 'answerAfter') await set.reply;
    for (const purpose of [undefined, 'TxDefaultProfile']) {
      expect(read(purpose)).toMatchObject({
        kind: 'forwardCanonical',
        reports: {
          requestId: 4,
          payloads: [{ evseId: 0, chargingProfile: [txDefault.chargingProfile] }],
        },
      });
    }
    expect(read('ChargingStationMaxProfile')).toEqual({ kind: 'forward' });
  });

  it('forwards a clear (LC.030), applies it to the store and merges the answer; a controller id goes after room', async () => {
    const set = decide('SetChargingProfile', txDefault);
    if (set.kind === 'answerAfter') await set.reply;
    expect(decide('ClearChargingProfile', { chargingProfileId: 2_000_000_001 })).toMatchObject({
      kind: 'forwardAfterRoom',
    });
    // LC01.FR.030: the station never got the held 42; the store clears it and answers.
    expect(decide('ClearChargingProfile', { chargingProfileId: 42 })).toEqual({
      kind: 'answer',
      payload: { status: 'Accepted' },
    });
    expect(held.of('CS1')).toEqual([]);
    // A clear that goes to the station makes the controller send its own TxProfiles again.
    const d = decide('ClearChargingProfile', { chargingProfileCriteria: { stackLevel: 5 } });
    expect(d.kind).toBe('forwardCanonical');
    if (d.kind === 'forwardCanonical') d.onReply?.({ status: 'Unknown' });
    expect(resent).toEqual(['CS1']);
  });

  it('security H1: a forwarded profile reusing the controller own TxProfile id goes after room and retires it', () => {
    expect(
      decide('SetChargingProfile', {
        evseId: 1,
        chargingProfile: {
          ...txDefault.chargingProfile,
          id: 2_000_000_001,
          chargingProfilePurpose: 'PriorityCharging',
        },
      }),
    ).toMatchObject({ kind: 'forwardAfterRoom', lift: { retireId: 2_000_000_001 } });
  });
});

describe('forwarded start profiles (review M1)', () => {
  it('passes the start on and holds its profile once the station accepted it', () => {
    const payload = {
      remoteStartId: 3,
      evseId: 1,
      idToken: { idToken: 'A', type: 'ISO14443' },
      chargingProfile: { ...txDefault.chargingProfile, chargingProfilePurpose: 'TxProfile' },
    };
    const d = decide('RequestStartTransaction', payload);
    expect(d.kind).toBe('forwardCanonical');
    if (d.kind === 'forwardCanonical') d.onReply?.({ status: 'Accepted' });
    held.observeCall('CS1', 'TransactionEvent', {
      eventType: 'Started',
      transactionInfo: { transactionId: 'T7', remoteStartId: 3 },
      evse: { id: 1 },
    });
    expect(held.of('CS1').map((p) => p.transactionId)).toEqual(['T7']);
  });
});

describe('UsePriorityCharging from the CSMS (review L4)', () => {
  it('lifts the held limits of the transaction once the station accepted it', async () => {
    ctx.sessions = () => [{ evseNumber: 1, transactionId: 'T1', startedAtMs: 0 }];
    const set = decide('SetChargingProfile', txDefault);
    if (set.kind === 'answerAfter') await set.reply;
    const sessions = ctx.sessions('CS1');
    expect(held.evseCaps('CS1', CIRCUIT, sessions, 1000).has(1)).toBe(true);
    const d = decide('UsePriorityCharging', { transactionId: 'T1', activate: true });
    expect(d.kind).toBe('forwardCanonical');
    if (d.kind === 'forwardCanonical') d.onReply?.({ status: 'Accepted' });
    expect(held.evseCaps('CS1', CIRCUIT, sessions, 1000).has(1)).toBe(false);
  });
});

describe('a held profile reusing a station profile id (review L3)', () => {
  it('clears the station copy of a forwarded PriorityCharging profile with that id (K01.FR.05)', async () => {
    const cleared: [string, number][] = [];
    held = new CsmsTxProfiles({
      store: new Store(),
      logger: memoryLogger().logger,
      onChange: () => undefined,
      clearStationCopy: (stationId, id) => cleared.push([stationId, id]),
    });
    ctx.profiles = held;
    const priority = decide('SetChargingProfile', {
      evseId: 1,
      chargingProfile: { ...txDefault.chargingProfile, chargingProfilePurpose: 'PriorityCharging' },
    });
    if (priority.kind === 'forwardCanonical') priority.onReply?.({ status: 'Accepted' });
    const set = decide('SetChargingProfile', txDefault);
    if (set.kind === 'answerAfter') await set.reply;
    expect(cleared).toEqual([['CS1', 42]]);
  });
});

describe('a CSMS clear that matches the controller own TxProfiles (redesign, was review L1)', () => {
  it('goes to the station at once (the backstop is untouched) and the own TxProfiles go out again', () => {
    for (const payload of [
      { chargingProfileCriteria: { evseId: 1 } },
      { chargingProfileCriteria: { chargingProfilePurpose: 'TxProfile' } },
    ]) {
      const d = decide('ClearChargingProfile', payload);
      expect(d.kind).toBe('forwardCanonical');
      if (d.kind === 'forwardCanonical') d.onReply?.({ status: 'Accepted' });
    }
    expect(resent).toEqual(['CS1', 'CS1']);
    expect(decide('ClearChargingProfile', { connectorId: 1 }, 'ocpp1.6')).toMatchObject({
      kind: 'forwardCanonical',
    });
  });
});
