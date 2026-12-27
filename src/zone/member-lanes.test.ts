// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// One serialized lane per member (redesign plan 2026-12-20, section 3.2, design change of the
// security review): every operation that changes what a station holds or what the controller
// believes about it runs here, one after another, and long operations stop when superseded.

import { describe, expect, it } from 'vitest';
import { LaneBusyError, MemberLanes } from './member-lanes.js';

const tick = () => new Promise((r) => setImmediate(r));

describe('member lanes', () => {
  it('runs the operations of one member one after another, in order, and others beside them', async () => {
    const lanes = new MemberLanes();
    const log: string[] = [];
    let openA: () => void = () => undefined;
    const a = lanes.run('CS1', async () => {
      log.push('a start');
      await new Promise<void>((r) => (openA = r));
      log.push('a end');
    });
    const b = lanes.run('CS1', () => {
      log.push('b');
      return Promise.resolve();
    });
    await tick();
    const other = lanes.run('CS2', () => {
      log.push('other');
      return Promise.resolve();
    });
    await other;
    await tick();
    expect(log).toEqual(['a start', 'other']);
    openA();
    await Promise.all([a, b]);
    expect(log).toEqual(['a start', 'other', 'a end', 'b']);
  });

  it('a failed operation rejects its caller and the lane goes on', async () => {
    const lanes = new MemberLanes();
    await expect(lanes.run('CS1', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(lanes.run('CS1', () => Promise.resolve(7))).resolves.toBe(7);
  });

  it('runIf skips an operation superseded by a bump since its generation was taken', async () => {
    const lanes = new MemberLanes();
    const g = lanes.generation('CS1');
    await lanes.run('CS1', (lane) => {
      lane.bump();
      return Promise.resolve();
    });
    expect(lanes.generation('CS1')).toBe(g + 1);
    let ran = false;
    const result = await lanes.runIf('CS1', g, () => {
      ran = true;
      return Promise.resolve('x');
    });
    expect(result).toEqual({ ran: false });
    expect(ran).toBe(false);
    await expect(lanes.runIf('CS1', g + 1, () => Promise.resolve('y'))).resolves.toEqual({
      ran: true,
      value: 'y',
    });
  });

  it('a bump queued behind a running operation is seen by the operations after it', async () => {
    const lanes = new MemberLanes();
    const g = lanes.generation('CS1');
    let open: () => void = () => undefined;
    const first = lanes.run('CS1', () => new Promise<void>((r) => (open = r)));
    const bump = lanes.run('CS1', (lane) => {
      lane.bump();
      return Promise.resolve();
    });
    const later = lanes.runIf('CS1', g, () => Promise.resolve('late'));
    await tick();
    open();
    await Promise.all([first, bump]);
    await expect(later).resolves.toEqual({ ran: false });
  });

  it('security: a high-priority operation overtakes queued normal ones, never the running one', async () => {
    const lanes = new MemberLanes();
    const log: string[] = [];
    let open: () => void = () => undefined;
    const running = lanes.run('CS1', async () => {
      log.push('csms forward running');
      await new Promise<void>((r) => (open = r));
    });
    await tick();
    const queuedForward = lanes.run('CS1', () => {
      log.push('csms forward queued');
      return Promise.resolve();
    });
    const lowering = lanes.run(
      'CS1',
      () => {
        log.push('lowered limit');
        return Promise.resolve();
      },
      'high',
    );
    expect(lanes.queued('CS1')).toBe(2);
    open();
    await Promise.all([running, queuedForward, lowering]);
    expect(log).toEqual(['csms forward running', 'lowered limit', 'csms forward queued']);
  });

  it('security: runOrSkip skips an operation whose lane did not free in time, and runs one that did', async () => {
    const lanes = new MemberLanes();
    let open: () => void = () => undefined;
    const slow = lanes.run('CS1', () => new Promise<void>((r) => (open = r)));
    await tick();
    let expire: () => void = () => undefined;
    let ran = false;
    const late = lanes.runOrSkip(
      'CS1',
      () => {
        ran = true;
        return Promise.resolve();
      },
      'high',
      new Promise<void>((r) => (expire = r)),
    );
    // The rejection is watched from the start: it comes before the lane frees.
    const skipped = expect(late).rejects.toBeInstanceOf(LaneBusyError);
    expire();
    await tick();
    open();
    await slow;
    await skipped;
    expect(ran).toBe(false);
    await expect(
      lanes.runOrSkip('CS1', () => Promise.resolve(3), 'high', new Promise<void>(() => undefined)),
    ).resolves.toBe(3);
  });
});
