// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The station checks against the station double (Keep every check: the script that runs them on
// a charger is tested here on the double, never in CI against a charger).

import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { SimStation, type SimStationOptions } from '../../src/testing/sim-station.js';
import {
  checkClearAnd,
  checkEnabled,
  checkLocalGeneration,
  checkParser,
  checkSameLevel,
  checkTopLevel,
  type StationLink,
} from './checks.js';

class FakeSocket extends EventEmitter {
  readonly sent: unknown[][] = [];
  send(text: string): void {
    this.sent.push(JSON.parse(text) as unknown[]);
  }
}

function linkTo(o: SimStationOptions): { link: StationLink; sim: SimStation } {
  const socket = new FakeSocket();
  const sim = new SimStation(socket as unknown as WebSocket, o);
  let n = 0;
  const raw = (frame: string): Promise<unknown[]> => {
    const id = String((JSON.parse(frame) as unknown[])[1]);
    socket.emit('message', Buffer.from(frame));
    return Promise.resolve(socket.sent.find((m) => m[1] === id) ?? []);
  };
  return {
    sim,
    link: {
      protocol: o.protocol as StationLink['protocol'],
      async call(action, payload) {
        const reply = await raw(JSON.stringify([2, `c-${String(++n)}`, action, payload]));
        return reply[2] as Record<string, unknown>;
      },
      raw,
      operator: () => Promise.resolve(false),
      measuredW: () => undefined,
    },
  };
}

describe('real-station checks on the station double (plan section 5)', () => {
  it('check 1: reads the top level and finds a charger that refuses its own top level', async () => {
    const plain = await checkTopLevel(linkTo({ protocol: 'ocpp2.1', topLevel: 4 }).link);
    expect(plain.top).toBe(4);
    expect(plain.result.finding).toBe(false);
    const quirk = await checkTopLevel(
      linkTo({ protocol: 'ocpp2.1', topLevel: 4, refuseTop: true }).link,
    );
    expect(quirk.result.finding).toBe(true);
    const none = await checkTopLevel(linkTo({ protocol: 'ocpp2.1', topLevel: null }).link);
    expect(none.top).toBeNull();
    const v16 = await checkTopLevel(linkTo({ protocol: 'ocpp1.6', topLevel: 3 }).link);
    expect(v16.top).toBe(3);
  });

  it('check 2: names the K01.FR.06 behavior', async () => {
    for (const sameLevel of ['reject', 'replace', 'keepBoth'] as const) {
      const { link, sim } = linkTo({ protocol: 'ocpp2.1', topLevel: 4, sameLevel });
      const result = await checkSameLevel(link, 4, () =>
        Promise.resolve(
          sim.profiles.map((p) => ({
            id: p.profile['id'] as number,
            stackLevel: p.profile['stackLevel'] as number,
          })),
        ),
      );
      expect(result.outcome).toContain(
        { reject: 'reject', replace: 'replace', keepBoth: 'keep both' }[sameLevel],
      );
    }
  });

  it('checks 5 to 8 run against a plain charger without a finding', async () => {
    const { link } = linkTo({ protocol: 'ocpp2.1', topLevel: 4 });
    for (const result of [
      await checkEnabled(link),
      await checkLocalGeneration(link, 4),
      await checkClearAnd(link, 4),
      await checkParser(link, 4),
    ]) {
      expect(result.finding, result.name).toBe(false);
    }
  });
});
