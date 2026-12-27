// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What the health endpoint reports. */
export interface HealthState {
  /** The controller mode: Universal mode has no own connection to wait for. */
  mode: 'universal' | 'evtivity';
  /** The own BootNotification state (`accepted` once the CSMS accepted the LC). */
  ownBoot: string;
  /** True while the station TLS port accepts connections. */
  stationServer: boolean;
  /** True while the admin page accepts connections, or the bootstrap turns it off. */
  adminPage: boolean;
  /** The running version: the native updater checks that the version it installed answers. */
  version: string;
}

/** The address of the health endpoint inside the container: loopback only (plan Task 2.8). */
export const HEALTH_HOST = '127.0.0.1';
export const DEFAULT_HEALTH_PORT = 8081;

/**
 * Healthy (F6 rollback check): the station side listens and, in EVtivity mode, the CSMS accepted
 * the LC's boot. Universal mode has no own connection (plan 4.3), so the station side decides.
 */
export function isHealthy(state: HealthState): boolean {
  return state.stationServer && (state.mode === 'universal' || state.ownBoot === 'accepted');
}

/**
 * True when this version works by itself: the store is open (nothing answers before), the station
 * port and the admin page listen. The native updater keeps or takes back a version on this alone
 * (safety spec I3): a CSMS that is away says nothing about the version. Updaters of older packages
 * read the field, so its name and meaning stay.
 */
export function runsByItself(state: HealthState): boolean {
  return state.stationServer && state.adminPage;
}

/**
 * `GET /healthz` on loopback: 200 when healthy, else 503, with the state as JSON and nothing
 * else (no identity, no address, no secret). The container HEALTHCHECK reads it, and the host
 * updater reads the container's health status for its rollback window (D7, F6).
 *
 * `GET /charging` on the same port: how many members charge now, for a package upgrade that waits
 * for none (I2). A path of its own, so the health check never waits for the store; 503 when the
 * count cannot be read, which the updater takes as charging.
 */
export async function startHealthServer(
  port: number,
  state: () => HealthState,
  charging: () => Promise<string[]>,
): Promise<{ port: number; stop(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/charging') {
      charging().then(
        (members) => {
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ charging: members.length }));
        },
        () => {
          res.writeHead(503).end();
        },
      );
      return;
    }
    if (req.method !== 'GET' || req.url !== '/healthz') {
      res.writeHead(404).end();
      return;
    }
    const current = state();
    res
      .writeHead(isHealthy(current) ? 200 : 503, { 'content-type': 'application/json' })
      .end(
        JSON.stringify({ healthy: isHealthy(current), running: runsByItself(current), ...current }),
      );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HEALTH_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}
