// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { WebSocket } from 'ws';

/**
 * A plain station's answer to the controller's takeover (safety spec U11): no charging profiles
 * and smart charging on. Undefined for any other call.
 */
export function plainTakeoverAnswer(action: string): Record<string, unknown> | undefined {
  if (action === 'GetChargingProfiles') return { status: 'NoProfiles' };
  if (action === 'GetVariables') {
    return {
      getVariableResult: [
        {
          attributeStatus: 'Accepted',
          attributeValue: 'true',
          component: { name: 'SmartChargingCtrlr' },
          variable: { name: 'Enabled' },
        },
      ],
    };
  }
  return undefined;
}

/** A profile the simulated station holds, with the EVSE (2.x) or connector (1.6) it is set on. */
export interface SimProfile {
  evse: number;
  profile: Record<string, unknown>;
}

export interface SimCall {
  action: string;
  payload: Record<string, unknown>;
}

const idOf = (p: Record<string, unknown>): unknown => p['id'] ?? p['chargingProfileId'];

/**
 * A charging station for the integration tests that keeps its charging profiles: it answers
 * GetChargingProfiles with ReportChargingProfiles calls (2.x), clears by id or by criteria as
 * OCPP 2.1 K10 says (an independent reading: a known id clears that profile, else the criteria
 * as a logical AND; LocalGeneration is never cleared), and replaces a profile set with the same
 * id. Every CALL it got is in `calls`, in order; `answer` overrides a reply.
 */
export class SimStation {
  readonly calls: SimCall[] = [];
  profiles: SimProfile[];
  readonly #socket: WebSocket;
  readonly #v16: boolean;
  #reportCounter = 0;

  constructor(
    socket: WebSocket,
    o: {
      protocol: string;
      profiles?: SimProfile[];
      answer?: (action: string, payload: Record<string, unknown>) => unknown;
    },
  ) {
    this.#socket = socket;
    this.#v16 = o.protocol === 'ocpp1.6';
    this.profiles = [...(o.profiles ?? [])];
    socket.on('message', (raw: Buffer) => {
      const msg = JSON.parse(raw.toString()) as unknown[];
      if (msg[0] !== 2) return;
      const action = String(msg[2]);
      const payload = msg[3] as Record<string, unknown>;
      this.calls.push({ action, payload });
      const reply = o.answer?.(action, payload) ?? this.#reply(action, payload);
      socket.send(JSON.stringify([3, msg[1], reply]));
    });
  }

  /** The station maximum limits (A) the controller sent, in order. */
  limitsA(): number[] {
    return this.calls
      .filter((c) => c.action === 'SetChargingProfile')
      .map((c) => {
        const p = (c.payload['chargingProfile'] ?? c.payload['csChargingProfiles']) as Record<
          string,
          unknown
        >;
        const raw = p['chargingSchedule'];
        const schedule = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown>;
        return (schedule['chargingSchedulePeriod'] as { limit: number }[])[0]?.limit ?? Number.NaN;
      });
  }

  #reply(action: string, payload: Record<string, unknown>): unknown {
    switch (action) {
      case 'GetChargingProfiles':
        return this.#report(payload);
      case 'ClearChargingProfile':
        return this.#clear(payload);
      case 'SetChargingProfile': {
        const profile = (payload['chargingProfile'] ?? payload['csChargingProfiles']) as Record<
          string,
          unknown
        >;
        const evse = Number(payload['evseId'] ?? payload['connectorId']);
        this.profiles = [
          ...this.profiles.filter((p) => idOf(p.profile) !== idOf(profile)),
          { evse, profile },
        ];
        return { status: 'Accepted' };
      }
      default:
        return plainTakeoverAnswer(action) ?? { status: 'Accepted' };
    }
  }

  #report(payload: Record<string, unknown>): unknown {
    const criteria = (payload['chargingProfile'] ?? {}) as Record<string, unknown>;
    const purpose = criteria['chargingProfilePurpose'];
    const found = this.profiles.filter(
      (p) => purpose === undefined || p.profile['chargingProfilePurpose'] === purpose,
    );
    if (found.length === 0) return { status: 'NoProfiles' };
    // The reports follow the reply, one per EVSE, the last without tbc.
    const evses = [...new Set(found.map((p) => p.evse))];
    setImmediate(() => {
      evses.forEach((evse, i) => {
        this.#socket.send(
          JSON.stringify([
            2,
            `rep-${String(++this.#reportCounter)}`,
            'ReportChargingProfiles',
            {
              requestId: payload['requestId'],
              chargingLimitSource: 'CSO',
              evseId: evse,
              chargingProfile: found.filter((p) => p.evse === evse).map((p) => p.profile),
              ...(i < evses.length - 1 ? { tbc: true } : {}),
            },
          ]),
        );
      });
    });
    return { status: 'Accepted' };
  }

  #clear(payload: Record<string, unknown>): unknown {
    const id = this.#v16 ? payload['id'] : payload['chargingProfileId'];
    const c = this.#v16
      ? {
          purpose: payload['chargingProfilePurpose'],
          stackLevel: payload['stackLevel'],
          evse: payload['connectorId'],
        }
      : (() => {
          const k = (payload['chargingProfileCriteria'] ?? {}) as Record<string, unknown>;
          return {
            purpose: k['chargingProfilePurpose'],
            stackLevel: k['stackLevel'],
            evse: k['evseId'],
          };
        })();
    const clearable = (p: SimProfile): boolean =>
      p.profile['chargingProfilePurpose'] !== 'LocalGeneration';
    const byId = this.profiles.filter((p) => id !== undefined && idOf(p.profile) === id);
    const gone =
      byId.length > 0
        ? byId.filter(clearable)
        : this.profiles.filter(
            (p) =>
              clearable(p) &&
              (c.purpose === undefined || p.profile['chargingProfilePurpose'] === c.purpose) &&
              (c.stackLevel === undefined || p.profile['stackLevel'] === c.stackLevel) &&
              (c.evse === undefined || p.evse === c.evse),
          );
    this.profiles = this.profiles.filter((p) => !gone.includes(p));
    return { status: gone.length > 0 ? 'Accepted' : 'Unknown' };
  }
}
