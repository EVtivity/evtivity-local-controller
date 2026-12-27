// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import type { AppliedAllocation, AppliedPause } from '@evtivity/load-rules/load-limit-records';
import { UNKNOWN_LIMIT } from '@evtivity/load-rules/load-limit-state';
import type { ZoneSession } from '../zone/state.js';
import { PauseProtection, type MemberSessionIn } from './pause-protection.js';

// U15 alone, with the rules replaced by a function that pauses what the test names. The whole
// cycle with the real rules: `zone-session-start-pause.test.ts`.

const NOW = 1_800_000_000_000;

/** A running session of member `m<n>`, by default one that had its share long ago. */
function running(n: number, over: Partial<ZoneSession> = {}): MemberSessionIn {
  const transactionId = `t${String(n)}`;
  const session = { transactionId, evseNumber: 1, startedAtMs: NOW - 3_600_000, ...over };
  return {
    id: `s${String(n)}`,
    stationId: `CS${String(n)}`,
    stationDbId: `m${String(n)}`,
    session,
  };
}

/** One that started `agoMs` ago before the controller's eyes. */
const started = (n: number, agoMs: number): MemberSessionIn =>
  running(n, { startedAtMs: NOW - agoMs, startSeenAtMs: NOW - agoMs });

const record = (n: number, over: Partial<AppliedAllocation> = {}): AppliedAllocation => ({
  stationId: `CS${String(n)}`,
  stationDbId: `m${String(n)}`,
  allocatedKw: 0,
  limit: UNKNOWN_LIMIT,
  ...over,
});

const stored = (sessionId: string, over: Partial<AppliedPause> = {}): AppliedPause => ({
  sessionId,
  pausedAtMs: NOW - 60_000,
  rootSessionIds: [],
  held: true,
  ...over,
});

/** The rules: they pause the named sessions unless they are left out, and note each question. */
function rules(pauses: Record<string, AppliedPause[]> = {}) {
  const asked: { leftOut: string[]; records: AppliedAllocation[] }[] = [];
  return {
    asked,
    ask: (records: AppliedAllocation[], leftOut: ReadonlySet<string>) => {
      asked.push({ leftOut: [...leftOut], records });
      const decided = Object.entries(pauses).map(
        ([member, list]) => [member, list.filter((p) => !leftOut.has(p.sessionId))] as const,
      );
      return Promise.resolve({ allocation: { pauses: new Map(decided) } });
    },
  };
}

const at = { budgetAtMs: NOW - 5_000, linkUp: true, nowMs: NOW };

describe('whom a pause protects (U15)', () => {
  it('leaves out a car the budget in force cannot know, at most 30 s and only with the link up', async () => {
    const cases: [string, MemberSessionIn, Partial<typeof at>, string[]][] = [
      ['started after the budget came', started(1, 2_000), {}, ['s1']],
      ['started before it', started(1, 8_000), {}, []],
      ['30 s are over', started(1, 30_000), { budgetAtMs: NOW - 60_000 }, []],
      ['the link is down', started(1, 2_000), { linkUp: false }, []],
      ['it did not see the start', running(1), {}, []],
      [
        'it had a share',
        { ...started(1, 2_000), session: { ...started(1, 2_000).session, hadShare: true } },
        {},
        [],
      ],
    ];
    for (const [what, session, over, leftOut] of cases) {
      const r = rules();
      await new PauseProtection().decide({
        previous: [],
        sessions: [session],
        ...at,
        ...over,
        ask: r.ask,
      });
      expect(
        r.asked.map((a) => a.leftOut),
        what,
      ).toEqual([leftOut]);
    }
  });

  it('asks again without the just started cars when the rules would pause anyone anew', async () => {
    const sessions = [running(1), started(2, 8_000)];
    const r = rules({ m1: [stored('s1')] });
    const answer = await new PauseProtection().decide({
      previous: [],
      sessions,
      ...at,
      ask: r.ask,
    });
    expect(r.asked.map((a) => a.leftOut)).toEqual([[], ['s2']]);
    expect(answer.recordsOf('m2')).toEqual({ waiting: ['s2'] });
    // A pause that stands already is no new one: asked once.
    const again = rules({ m1: [stored('s1')] });
    const previous = [record(1, { pauses: [stored('s1')] })];
    await new PauseProtection().decide({ previous, sessions, ...at, ask: again.ask });
    expect(again.asked).toHaveLength(1);
  });

  it('holds the pause of a car that had a share, not of one that never had', async () => {
    const sessions = [running(1), started(2, 40_000)];
    const r = rules({ m1: [stored('s1')], m2: [stored('s2')] });
    const { recordsOf } = await new PauseProtection().decide({
      previous: [],
      sessions,
      ...at,
      ask: r.ask,
    });
    expect(recordsOf('m1').pauses?.map((p) => p.held)).toEqual([true]);
    expect(recordsOf('m2').pauses?.map((p) => p.held)).toEqual([false]);
  });

  it('names who has a share: sent more than 0, neither paused nor left out', async () => {
    const sessions = [running(1), running(2), started(3, 2_000), running(4)];
    const r = rules({ m2: [stored('s2')] });
    const { served } = await new PauseProtection().decide({
      previous: [],
      sessions,
      ...at,
      ask: r.ask,
    });
    expect(served(new Set(['m1', 'm2', 'm3'])).map((s) => s.id)).toEqual(['s1']);
  });

  describe('after a restart', () => {
    const previous = [
      record(1, { pauses: [stored('s1', { rootSessionIds: ['s2'] })] }),
      record(3, { waiting: ['s3'] }),
    ];

    it('keeps every record until its session is seen again', async () => {
      const protection = new PauseProtection();
      const first = rules();
      const answer = await protection.decide({ previous, sessions: [], ...at, ask: first.ask });
      // The rules do not hear of a session nobody reported yet: it did not end.
      expect(first.asked[0]?.records[0]?.pauses?.[0]?.rootSessionIds).toEqual([]);
      expect(answer.recordsOf('m1').pauses).toEqual(previous[0]?.pauses);
      expect(answer.recordsOf('m3')).toEqual({ waiting: ['s3'] });
      // The other car reports: from now on its end ends the pause.
      const second = rules({ m1: [stored('s1')] });
      const sessions = [running(1), running(2), running(3)];
      const seen = await protection.decide({ previous, sessions, ...at, ask: second.ask });
      expect(second.asked[0]?.records[0]?.pauses?.[0]?.rootSessionIds).toEqual(['s2']);
      expect(seen.recordsOf('m1').pauses).toEqual([stored('s1', { rootSessionIds: ['s2'] })]);
      expect(seen.recordsOf('m3')).toEqual({});
    });

    it('still knows that a waiting car never had a share', async () => {
      const r = rules({ m3: [stored('s3')] });
      const sessions = [running(3)];
      const { recordsOf } = await new PauseProtection().decide({
        previous,
        sessions,
        ...at,
        ask: r.ask,
      });
      expect(recordsOf('m3').pauses?.[0]?.held).toBe(false);
    });

    it('forgets a session nobody reported for 24 hours', async () => {
      const protection = new PauseProtection();
      await protection.decide({ previous, sessions: [], ...at, ask: rules().ask });
      const nowMs = NOW + 24 * 60 * 60_000;
      const late = await protection.decide({
        previous,
        sessions: [],
        ...at,
        nowMs,
        ask: rules().ask,
      });
      expect([late.recordsOf('m1'), late.recordsOf('m3')]).toEqual([{}, {}]);
    });
  });
});
