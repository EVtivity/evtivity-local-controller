// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import {
  HEALTH_HOST,
  isHealthy,
  runsByItself,
  startHealthServer,
  type HealthState,
} from './health.js';

const version = '1.2.3';
const none = (): Promise<string[]> => Promise.resolve([]);

describe('health endpoint (plan Task 2.8, F6)', () => {
  it('EVtivity mode: healthy only with an accepted own boot and a listening station side', () => {
    const mode = 'evtivity';
    expect(
      isHealthy({ mode, ownBoot: 'accepted', stationServer: true, adminPage: true, version }),
    ).toBe(true);
    expect(
      isHealthy({ mode, ownBoot: 'pending', stationServer: true, adminPage: true, version }),
    ).toBe(false);
    expect(
      isHealthy({ mode, ownBoot: 'accepted', stationServer: false, adminPage: true, version }),
    ).toBe(false);
  });

  it('Universal mode: healthy while the station side listens, with no own connection', () => {
    const mode = 'universal';
    expect(
      isHealthy({ mode, ownBoot: 'idle', stationServer: true, adminPage: true, version }),
    ).toBe(true);
    expect(
      isHealthy({ mode, ownBoot: 'idle', stationServer: false, adminPage: true, version }),
    ).toBe(false);
  });

  it('I3 a version runs by itself without the CSMS, not without a port it serves', () => {
    const base = { mode: 'evtivity', ownBoot: 'connecting', version } as const;
    expect(runsByItself({ ...base, stationServer: true, adminPage: true })).toBe(true);
    expect(runsByItself({ ...base, stationServer: false, adminPage: true })).toBe(false);
    expect(runsByItself({ ...base, stationServer: true, adminPage: false })).toBe(false);
  });

  it('answers on loopback with 200 or 503 and 404 elsewhere', async () => {
    let state: HealthState = {
      mode: 'evtivity',
      ownBoot: 'booting',
      stationServer: true,
      adminPage: true,
      version,
    };
    const server = await startHealthServer(0, () => state, none);
    try {
      const url = `http://${HEALTH_HOST}:${String(server.port)}`;
      const first = await fetch(`${url}/healthz`);
      expect(first.status).toBe(503);
      expect(await first.json()).toEqual({
        healthy: false,
        running: true,
        mode: 'evtivity',
        ownBoot: 'booting',
        stationServer: true,
        adminPage: true,
        version: '1.2.3',
      });
      state = {
        mode: 'evtivity',
        ownBoot: 'accepted',
        stationServer: true,
        adminPage: true,
        version,
      };
      expect((await fetch(`${url}/healthz`)).status).toBe(200);
      expect((await fetch(`${url}/other`)).status).toBe(404);
      expect((await fetch(`${url}/healthz`, { method: 'POST' })).status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it('GET /charging answers the member count, and 503 when it cannot be read', async () => {
    let read: () => Promise<string[]> = () => Promise.resolve(['CS01', 'CS02']);
    const server = await startHealthServer(
      0,
      () => ({ mode: 'universal', ownBoot: 'idle', stationServer: true, adminPage: true, version }),
      () => read(),
    );
    try {
      const url = `http://${HEALTH_HOST}:${String(server.port)}/charging`;
      const two = await fetch(url);
      expect(two.status).toBe(200);
      expect(await two.json()).toEqual({ charging: 2 });
      read = () => Promise.reject(new Error('store closed'));
      expect((await fetch(url)).status).toBe(503);
      expect((await fetch(url, { method: 'POST' })).status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});
