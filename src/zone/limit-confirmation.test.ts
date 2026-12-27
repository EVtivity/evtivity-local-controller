// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import {
  LimitConfirmations,
  REESTABLISH_BASE_MS,
  REESTABLISH_MAX_PER_HOUR,
  REESTABLISH_MAX_WAIT_MS,
} from './limit-confirmation.js';

const OK = { ownLeads: true, foreignTop: false, generationLeads: true, enabled: true };
const HOUR = 3_600_000;

describe('limit read-back confirmations (redesign Task 5, U13, F2, F4, F20)', () => {
  it('a member is unconfirmed until a read of its current period passes', () => {
    const c = new LimitConfirmations();
    c.begin('CS1');
    expect(c.viewState('CS1')).toEqual({ confirmed: false, foreignTop: false });
    const token = c.readStarted('CS1');
    expect(c.confirm(token, OK)).toBe(true);
    expect(c.viewState('CS1')).toEqual({ confirmed: true, foreignTop: false });
  });

  it('F2: a read that started before a lift never confirms it', () => {
    const c = new LimitConfirmations();
    c.begin('CS1');
    const early = c.readStarted('CS1');
    c.lifted('CS1', 0);
    expect(c.confirm(early, OK)).toBe(false);
    expect(c.viewState('CS1').confirmed).toBe(false);
    // A lift also ends a confirmation reached before it.
    const late = c.readStarted('CS1');
    expect(c.confirm(late, OK)).toBe(true);
    c.lifted('CS1', 1);
    expect(c.viewState('CS1').confirmed).toBe(false);
  });

  it('F4: a read from an earlier period (a reconnect) never confirms the new one', () => {
    const c = new LimitConfirmations();
    c.begin('CS1');
    const old = c.readStarted('CS1');
    c.end('CS1');
    c.begin('CS1');
    expect(c.confirm(old, OK)).toBe(false);
    expect(c.viewState('CS1').confirmed).toBe(false);
  });

  it('F20: a fresh instance (a controller restart) knows no member as confirmed', () => {
    expect(new LimitConfirmations().viewState('CS1')).toEqual({
      confirmed: false,
      foreignTop: false,
    });
  });

  it('a read that finds a foreign profile at the top level records foreign-top, not confirmed (D1)', () => {
    const c = new LimitConfirmations();
    c.begin('CS1');
    expect(c.confirm(c.readStarted('CS1'), { ...OK, foreignTop: true })).toBe(false);
    expect(c.viewState('CS1')).toEqual({ confirmed: false, foreignTop: true });
    // Any other failed finding leaves it unconfirmed.
    for (const bad of [{ ownLeads: false }, { generationLeads: false }, { enabled: false }]) {
      expect(c.confirm(c.readStarted('CS1'), { ...OK, ...bad })).toBe(false);
      expect(c.viewState('CS1')).toEqual({ confirmed: false, foreignTop: false });
    }
  });

  it('W1: no wait after the first lift of an hour, then 30 s doubling per lift up to 1 hour', () => {
    const c = new LimitConfirmations();
    c.begin('CS1');
    expect(c.viewWaitingUntil('CS1')).toBe(0);
    c.lifted('CS1', 0);
    expect(c.viewWaitingUntil('CS1')).toBe(0);
    c.lifted('CS1', 10_000);
    expect(c.viewWaitingUntil('CS1')).toBe(10_000 + REESTABLISH_BASE_MS);
    c.lifted('CS1', 20_000);
    expect(c.viewWaitingUntil('CS1')).toBe(20_000 + 2 * REESTABLISH_BASE_MS);
    for (let i = 0; i < 20; i++) c.lifted('CS1', 30_000 + i);
    expect(c.viewWaitingUntil('CS1')).toBe(30_019 + REESTABLISH_MAX_WAIT_MS);
    // An hour without a lift: no wait again.
    const d = new LimitConfirmations();
    d.begin('CS1');
    d.lifted('CS1', 0);
    d.lifted('CS1', HOUR + 1);
    expect(d.viewWaitingUntil('CS1')).toBe(0);
  });

  it('W1: at most 6 re-sends per rolling hour; the 7th waits for the oldest to age out', () => {
    const c = new LimitConfirmations();
    c.begin('CS1');
    for (let i = 0; i < REESTABLISH_MAX_PER_HOUR; i++) c.reestablished('CS1', i * 1000);
    expect(c.viewWaitingUntil('CS1')).toBe(HOUR);
    const d = new LimitConfirmations();
    d.begin('CS1');
    for (let i = 0; i < REESTABLISH_MAX_PER_HOUR - 1; i++) d.reestablished('CS1', i * 1000);
    expect(d.viewWaitingUntil('CS1')).toBe(0);
  });

  it('counts the lifting events of the last hour for the alarm', () => {
    const c = new LimitConfirmations();
    c.begin('CS1');
    c.lifted('CS1', 0);
    c.lifted('CS1', 1000);
    c.lifted('CS1', 2000);
    expect(c.liftsInLastHour('CS1', 2000)).toBe(3);
    expect(c.liftsInLastHour('CS1', HOUR + 1500)).toBe(1);
  });

  it('review M1: a lowered send is no re-establish, and an unconfirm voids reads without a lift', () => {
    const c = new LimitConfirmations();
    c.begin('CS1');
    // Six lifts an hour, each followed only by a lowered limit: no re-send counted, so no cap.
    for (let i = 0; i < REESTABLISH_MAX_PER_HOUR; i++) {
      c.lifted('CS1', i * 1000);
      c.limitSent('CS1', i * 1000 + 500, true);
    }
    expect(c.viewWaitingUntil('CS1')).toBeLessThan(HOUR);
    const d = new LimitConfirmations();
    d.begin('CS1');
    d.confirm(d.readStarted('CS1'), OK);
    d.unconfirm('CS1');
    expect(d.viewState('CS1').confirmed).toBe(false);
    expect(d.liftsInLastHour('CS1', 0)).toBe(0);
    expect(d.viewWaitingUntil('CS1')).toBe(0);
  });
});
