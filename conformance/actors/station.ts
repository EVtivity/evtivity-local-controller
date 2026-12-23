// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import { minimalPayload, FIXED_TIME } from '../runner/payloads.js';
import { subprotocol, versionOf } from '../runner/schema-check.js';
import type { OcppVersion, SchemaViolation } from '../runner/types.js';
import { Endpoint, type Reply } from './endpoint.js';

/** A charging profile the station holds (installed by SetChargingProfile). */
export interface HeldProfile {
  evseId: number;
  profile: Record<string, unknown>;
  at: number;
}

export interface StationOptions {
  id: string;
  port: number;
  ca: string;
  version: OcppVersion;
  /** Offered subprotocols in order; default the station's version only. */
  offer?: string[];
  password?: string;
  /** Basic user override (default the station id). */
  username?: string;
  cert?: { cert: string; key: string };
  path?: string;
  violations: SchemaViolation[];
  /** EVSEs with one connector each; default 1. */
  evses?: number;
  /** The declared top stack level (ProfileStackLevel, 1.6 ChargeProfileMaxStackLevel). */
  topStackLevel?: number;
  /** Bound of the opening handshake (default 20 s); a case sets it above an LC wait it covers. */
  handshakeTimeoutMs?: number;
}

export type ConnectResult =
  { ok: true; station: Station } | { ok: false; status: number | undefined; error?: string };

/**
 * The runner's charging station: a wss client for OCPP 2.1, 2.0.1 or 1.6 with
 * security profile 2 or 3. It answers the controller's calls with schema-valid defaults and
 * plays the charging station behavior the note describes as "CS will": it answers a
 * TriggerMessage(BootNotification) Accepted unless its last boot was Accepted (OCPP F06.FR.17),
 * keeps the charging profiles it receives and reports them back, answers its stack level and
 * smart charging variables, and accepts resets.
 */
export class Station extends Endpoint {
  readonly id: string;
  readonly profiles: HeldProfile[] = [];
  /** Status of the last BootNotificationResponse it received. */
  lastBootStatus: string | undefined;
  readonly #o: StationOptions;

  private constructor(socket: WebSocket, version: OcppVersion, o: StationOptions) {
    super(socket, version, `station ${o.id}`, o.violations, (action, payload) =>
      this.defaultReply(action, payload),
    );
    this.id = o.id;
    this.#o = o;
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        const m: unknown = JSON.parse((data as Buffer).toString('utf8'));
        if (Array.isArray(m) && m[0] === 3)
          this.#onResult(String(m[1]), m[2] as Record<string, unknown>);
      } catch {
        // not JSON: recorded as a violation by the endpoint
      }
    });
  }

  /** Remembers BootNotificationResponse statuses for F06.FR.17. */
  #onResult(id: string, payload: Record<string, unknown>): void {
    const call = this.frames.find(
      (f) => f.dir === 'out' && f.message?.[0] === 2 && f.message[1] === id,
    );
    if (call?.message?.[2] === 'BootNotification' && typeof payload['status'] === 'string') {
      this.lastBootStatus = payload['status'];
    }
  }

  /** Connects to the controller's station port. */
  static connect(o: StationOptions): Promise<ConnectResult> {
    return new Promise((resolve) => {
      const headers: Record<string, string> = {};
      if (o.password !== undefined) {
        headers['Authorization'] =
          `Basic ${Buffer.from(`${o.username ?? o.id}:${o.password}`).toString('base64')}`;
      }
      const socket = new WebSocket(
        `wss://localhost:${String(o.port)}${o.path ?? '/ocpp'}/${encodeURIComponent(o.id)}`,
        o.offer ?? [subprotocol(o.version)],
        { ca: o.ca, headers, ...(o.cert ?? {}), handshakeTimeout: o.handshakeTimeoutMs ?? 20_000 },
      );
      let settled = false;
      const done = (r: ConnectResult): void => {
        if (settled) return;
        settled = true;
        resolve(r);
      };
      socket.once('unexpected-response', (_req, res: IncomingMessage) => {
        res.resume();
        socket.terminate();
        done({ ok: false, status: res.statusCode });
      });
      socket.once('error', (error) => {
        done({ ok: false, status: undefined, error: error.message });
      });
      socket.once('close', () => {
        done({ ok: false, status: undefined, error: 'closed' });
      });
      socket.once('open', () => {
        const version = versionOf(socket.protocol) ?? o.version;
        done({ ok: true, station: new Station(socket, version, o) });
      });
    });
  }

  /** The station's BootNotificationRequest payload. */
  bootPayload(reason = 'PowerUp'): Record<string, unknown> {
    if (this.version === '1.6') {
      return {
        chargePointVendor: 'EVtivity Test',
        chargePointModel: 'Conformance Station',
        chargePointSerialNumber: `SN-${this.id}`,
        chargeBoxSerialNumber: `CB-${this.id}`,
        firmwareVersion: '1.0.0',
        iccid: '8931000000000000001',
        imsi: '204040000000001',
        meterType: 'AC',
        meterSerialNumber: `M-${this.id}`,
      };
    }
    return {
      reason,
      chargingStation: {
        model: 'Conformance Station',
        vendorName: 'EVtivity Test',
        serialNumber: `SN-${this.id}`,
        firmwareVersion: '1.0.0',
        modem: { iccid: '8931000000000000001', imsi: '204040000000001' },
      },
    };
  }

  /** Sends a BootNotificationRequest and returns its message id. */
  boot(reason = 'PowerUp'): string {
    return this.send('BootNotification', this.bootPayload(reason));
  }

  heartbeat(): string {
    return this.send('Heartbeat', {});
  }

  /** A StatusNotificationRequest for an EVSE and connector. */
  statusPayload(evseId: number, connectorId: number, status: string): Record<string, unknown> {
    if (this.version === '1.6') {
      const s16: Record<string, string> = {
        Occupied: 'Charging',
        Available: 'Available',
        Faulted: 'Faulted',
        Unavailable: 'Unavailable',
        Reserved: 'Reserved',
      };
      return {
        connectorId: evseId,
        errorCode: 'NoError',
        status: s16[status] ?? status,
        timestamp: new Date().toISOString(),
      };
    }
    return { timestamp: new Date().toISOString(), connectorStatus: status, evseId, connectorId };
  }

  /** The station's default reply to a controller call. */
  defaultReply(action: string, payload: Record<string, unknown>): Reply {
    const v = this.version;
    switch (action) {
      case 'TriggerMessage': {
        const requested = payload['requestedMessage'];
        // F06.FR.17: a station whose last boot was Accepted rejects a BootNotification trigger.
        if (requested === 'BootNotification' && this.lastBootStatus === 'Accepted') {
          return { result: { status: 'Rejected' } };
        }
        return { result: { status: 'Accepted' } };
      }
      case 'SetChargingProfile': {
        const profile = (
          v === '1.6' ? payload['csChargingProfiles'] : payload['chargingProfile']
        ) as Record<string, unknown>;
        const evseId = Number(v === '1.6' ? payload['connectorId'] : payload['evseId']);
        const id = profile['id'] ?? profile['chargingProfileId'];
        const i = this.profiles.findIndex(
          (p) => (p.profile['id'] ?? p.profile['chargingProfileId']) === id,
        );
        if (i >= 0) this.profiles.splice(i, 1);
        this.profiles.push({ evseId, profile, at: Date.now() });
        return { result: { status: 'Accepted' } };
      }
      case 'ClearChargingProfile': {
        const before = this.profiles.length;
        const id = payload['chargingProfileId'] ?? payload['id'];
        const criteria = (payload['chargingProfileCriteria'] ?? {}) as Record<string, unknown>;
        const purpose =
          v === '1.6' ? payload['chargingProfilePurpose'] : criteria['chargingProfilePurpose'];
        const level = v === '1.6' ? payload['stackLevel'] : criteria['stackLevel'];
        const evse = v === '1.6' ? payload['connectorId'] : criteria['evseId'];
        for (let i = this.profiles.length - 1; i >= 0; i--) {
          const p = this.profiles[i];
          if (p === undefined) continue;
          const pid = p.profile['id'] ?? p.profile['chargingProfileId'];
          const match =
            id !== undefined
              ? pid === id
              : (purpose === undefined || p.profile['chargingProfilePurpose'] === purpose) &&
                (level === undefined || p.profile['stackLevel'] === level) &&
                (evse === undefined || p.evseId === evse);
          if (match) this.profiles.splice(i, 1);
        }
        return { result: { status: this.profiles.length < before ? 'Accepted' : 'Unknown' } };
      }
      case 'GetChargingProfiles': {
        const criteria = (payload['chargingProfile'] ?? {}) as Record<string, unknown>;
        const ids = criteria['chargingProfileId'] as number[] | undefined;
        const purpose = criteria['chargingProfilePurpose'];
        const level = criteria['stackLevel'];
        const evse = payload['evseId'];
        const found = this.profiles.filter(
          (p) =>
            (ids === undefined || ids.includes(Number(p.profile['id']))) &&
            (purpose === undefined || p.profile['chargingProfilePurpose'] === purpose) &&
            (level === undefined || p.profile['stackLevel'] === level) &&
            (evse === undefined || p.evseId === evse),
        );
        if (found.length === 0) return { result: { status: 'NoProfiles' } };
        const requestId = payload['requestId'];
        const byEvse = new Map<number, Record<string, unknown>[]>();
        for (const p of found) byEvse.set(p.evseId, [...(byEvse.get(p.evseId) ?? []), p.profile]);
        setImmediate(() => {
          const entries = [...byEvse.entries()];
          entries.forEach(([evseId, list], i) => {
            this.send('ReportChargingProfiles', {
              requestId,
              chargingLimitSource: v === '2.1' ? 'CSO' : 'CSO',
              chargingProfile: list,
              evseId,
              tbc: i < entries.length - 1,
            });
          });
        });
        return { result: { status: 'Accepted' } };
      }
      case 'GetVariables': {
        const items = (payload['getVariableData'] ?? []) as {
          component: { name: string };
          variable: { name: string };
        }[];
        const values = new Map([
          ['SmartChargingCtrlr.Enabled', 'true'],
          ['SmartChargingCtrlr.ProfileStackLevel', String(this.#o.topStackLevel ?? 1)],
        ]);
        return {
          result: {
            getVariableResult: items.map((item) => {
              const value = values.get(`${item.component.name}.${item.variable.name}`);
              return {
                attributeStatus: value === undefined ? 'UnknownVariable' : 'Accepted',
                ...(value === undefined ? {} : { attributeValue: value }),
                component: item.component,
                variable: item.variable,
              };
            }),
          },
        };
      }
      case 'SetVariables': {
        const items = (payload['setVariableData'] ?? []) as {
          component: unknown;
          variable: unknown;
        }[];
        return {
          result: {
            setVariableResult: items.map((i) => ({
              attributeStatus: 'Accepted',
              component: i.component,
              variable: i.variable,
            })),
          },
        };
      }
      case 'GetConfiguration': {
        const keys = (payload['key'] ?? []) as string[];
        const known = new Map([['ChargeProfileMaxStackLevel', String(this.#o.topStackLevel ?? 1)]]);
        const list = keys.length === 0 ? [...known.keys()] : keys;
        return {
          result: {
            configurationKey: list
              .filter((k) => known.has(k))
              .map((key) => ({ key, readonly: true, value: known.get(key) })),
            ...(list.some((k) => !known.has(k))
              ? { unknownKey: list.filter((k) => !known.has(k)) }
              : {}),
          },
        };
      }
      case 'GetCompositeSchedule':
        return v === '1.6'
          ? { result: { status: 'Rejected' } }
          : { result: { status: 'Rejected' } };
      default:
        return { result: minimalPayload(v, action, 'response') };
    }
  }

  /** The newest profile of a purpose on an EVSE, if any. */
  profileOf(purpose: string, evseId?: number): HeldProfile | undefined {
    return this.profiles
      .filter(
        (p) =>
          p.profile['chargingProfilePurpose'] === purpose &&
          (evseId === undefined || p.evseId === evseId),
      )
      .at(-1);
  }
}

export { FIXED_TIME };
