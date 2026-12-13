// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { HEALTH_HOST, isHealthy, startHealthServer, type HealthState } from './health.js';

describe('health endpoint (plan Task 2.8, F6)', () => {
  it('is healthy only with an accepted own boot and a listening station side', () => {
    expect(isHealthy({ ownBoot: 'accepted', stationServer: true })).toBe(true);
    expect(isHealthy({ ownBoot: 'pending', stationServer: true })).toBe(false);
    expect(isHealthy({ ownBoot: 'accepted', stationServer: false })).toBe(false);
  });

  it('answers on loopback with 200 or 503 and 404 elsewhere', async () => {
    let state: HealthState = { ownBoot: 'booting', stationServer: true };
    const server = await startHealthServer(0, () => state);
    try {
      const url = `http://${HEALTH_HOST}:${String(server.port)}`;
      const first = await fetch(`${url}/healthz`);
      expect(first.status).toBe(503);
      expect(await first.json()).toEqual({
        healthy: false,
        ownBoot: 'booting',
        stationServer: true,
      });
      state = { ownBoot: 'accepted', stationServer: true };
      expect((await fetch(`${url}/healthz`)).status).toBe(200);
      expect((await fetch(`${url}/other`)).status).toBe(404);
      expect((await fetch(`${url}/healthz`, { method: 'POST' })).status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});
