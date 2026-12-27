// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { WebSocket } from 'ws';

/** The declared top stack level of a plain test station (ProfileStackLevel, 1.6 ChargeProfileMaxStackLevel). */
export const PLAIN_TOP_LEVEL = 1;

type Payload = Record<string, unknown>;

const objOf = (v: unknown): Payload | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Payload) : undefined;

/**
 * The GetVariables result of a station, item by item: `values` maps `component.variable` to its
 * value; any other item is an unknown variable.
 */
export function variablesReply(payload: Payload | undefined, values: Map<string, string>): Payload {
  const items = Array.isArray(payload?.['getVariableData'])
    ? (payload['getVariableData'] as unknown[])
    : [];
  return {
    getVariableResult: items.map((raw) => {
      const item = objOf(raw);
      const component = objOf(item?.['component']);
      const variable = objOf(item?.['variable']);
      const value = values.get(`${String(component?.['name'])}.${String(variable?.['name'])}`);
      return {
        attributeStatus: value === undefined ? 'UnknownVariable' : 'Accepted',
        ...(value === undefined ? {} : { attributeValue: value }),
        component,
        variable,
      };
    }),
  };
}

/** The 1.6 GetConfiguration reply for the keys `values` knows. */
export function configurationReply(
  payload: Payload | undefined,
  values: Map<string, string>,
): Payload {
  const keys = Array.isArray(payload?.['key']) ? (payload['key'] as unknown[]) : [];
  return {
    configurationKey: keys
      .filter((k): k is string => typeof k === 'string' && values.has(k))
      .map((key) => ({ key, readonly: true, value: values.get(key) })),
    ...(keys.some((k) => typeof k !== 'string' || !values.has(k))
      ? { unknownKey: keys.filter((k) => typeof k !== 'string' || !values.has(k)) }
      : {}),
  };
}

/**
 * A plain station's answer to the controller's takeover (safety spec U11): no charging profiles,
 * smart charging on and its top stack level, item by item. Undefined for any other call.
 */
export function plainTakeoverAnswer(action: string, payload?: Payload): Payload | undefined {
  if (action === 'GetChargingProfiles') return { status: 'NoProfiles' };
  if (action === 'GetVariables') {
    return variablesReply(
      payload ?? {
        getVariableData: [
          { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'Enabled' } },
        ],
      },
      new Map([
        ['SmartChargingCtrlr.Enabled', 'true'],
        ['SmartChargingCtrlr.ProfileStackLevel', String(PLAIN_TOP_LEVEL)],
      ]),
    );
  }
  if (action === 'GetConfiguration') {
    return configurationReply(
      payload,
      new Map([['ChargeProfileMaxStackLevel', String(PLAIN_TOP_LEVEL)]]),
    );
  }
  return undefined;
}

/** How a 2.x station handles a second profile at the same stack level, purpose and EVSE (K01.FR.06). */
export type SameLevelBehavior = 'reject' | 'replace' | 'keepBoth';

export interface SimStationOptions {
  protocol: string;
  profiles?: SimProfile[];
  answer?: (action: string, payload: Record<string, unknown>) => unknown;
  /** The declared top stack level; null: the station reports none (unknown variable). Default 1. */
  topLevel?: number | null;
  /** A quirk: the station refuses a profile at its declared top level. */
  refuseTop?: boolean;
  /** K01.FR.06 behavior (2.x). Default reject. OCPP 1.6 always replaces (3.13.2). */
  sameLevel?: SameLevelBehavior;
  /** LocalGeneration support. Default: OCPP 2.1 only. */
  localGeneration?: boolean;
}

/** Purposes a station keeps across a reboot (K01.FR.27). */
const PERSISTENT = new Set([
  'ChargingStationMaxProfile',
  'ChargePointMaxProfile',
  'TxDefaultProfile',
  'PriorityCharging',
]);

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

  /** SmartChargingCtrlr.Enabled. */
  enabled = true;
  readonly #o: SimStationOptions;

  constructor(socket: WebSocket, o: SimStationOptions) {
    this.#socket = socket;
    this.#o = o;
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
      case 'SetChargingProfile':
        return this.#set(payload);
      case 'GetVariables':
        return variablesReply(payload, this.#variables());
      case 'SetVariables':
        return this.#setVariables(payload);
      case 'GetConfiguration':
        return configurationReply(payload, this.#configuration());
      default:
        return plainTakeoverAnswer(action, payload) ?? { status: 'Accepted' };
    }
  }

  #topLevel(): number | null {
    return this.#o.topLevel === undefined ? PLAIN_TOP_LEVEL : this.#o.topLevel;
  }

  #variables(): Map<string, string> {
    const values = new Map([['SmartChargingCtrlr.Enabled', String(this.enabled)]]);
    const top = this.#topLevel();
    if (top !== null) values.set('SmartChargingCtrlr.ProfileStackLevel', String(top));
    return values;
  }

  #configuration(): Map<string, string> {
    const top = this.#topLevel();
    return new Map(top === null ? [] : [['ChargeProfileMaxStackLevel', String(top)]]);
  }

  #setVariables(payload: Payload): Payload {
    const items = Array.isArray(payload['setVariableData'])
      ? (payload['setVariableData'] as unknown[])
      : [];
    return {
      setVariableResult: items.map((raw) => {
        const item = objOf(raw);
        const component = objOf(item?.['component']);
        const variable = objOf(item?.['variable']);
        const enabled =
          component?.['name'] === 'SmartChargingCtrlr' && variable?.['name'] === 'Enabled';
        const value = item?.['attributeValue'];
        if (enabled && (value === 'true' || value === 'false')) this.enabled = value === 'true';
        return {
          attributeType: item?.['attributeType'] ?? 'Actual',
          attributeStatus: 'Accepted',
          component,
          variable,
        };
      }),
    };
  }

  #set(payload: Payload): Payload {
    const profile = (payload['chargingProfile'] ?? payload['csChargingProfiles']) as Payload;
    const evse = Number(payload['evseId'] ?? payload['connectorId']);
    const purpose = profile['chargingProfilePurpose'];
    const level = profile['stackLevel'] as number;
    const top = this.#topLevel() ?? Number.POSITIVE_INFINITY;
    if (level > top || (this.#o.refuseTop === true && level === top)) {
      return { status: 'Rejected' };
    }
    const generation = this.#o.localGeneration ?? this.#o.protocol === 'ocpp2.1';
    if (purpose === 'LocalGeneration' && !generation) return { status: 'Rejected' };
    const others = this.profiles.filter((p) => idOf(p.profile) !== idOf(profile));
    const same = others.filter(
      (p) =>
        p.evse === evse &&
        p.profile['chargingProfilePurpose'] === purpose &&
        p.profile['stackLevel'] === level &&
        purpose !== 'TxProfile',
    );
    const behavior: SameLevelBehavior = this.#v16 ? 'replace' : (this.#o.sameLevel ?? 'reject');
    if (same.length > 0 && behavior === 'reject') return { status: 'Rejected' };
    const kept = behavior === 'replace' ? others.filter((p) => !same.includes(p)) : others;
    this.profiles = [...kept, { evse, profile }];
    return { status: 'Accepted' };
  }

  /** The leading profile of a purpose on an EVSE: the highest stack level, the newest on a tie. */
  #leading(purpose: string, evse: number): Payload | undefined {
    let best: { level: number; index: number; profile: Payload } | undefined;
    this.profiles.forEach((p, index) => {
      if (p.evse !== evse || p.profile['chargingProfilePurpose'] !== purpose) return;
      const level = p.profile['stackLevel'] as number;
      if (
        best === undefined ||
        level > best.level ||
        (level === best.level && index > best.index)
      ) {
        best = { level, index, profile: p.profile };
      }
    });
    return best?.profile;
  }

  /** The first period's limit of a profile (2.x array or 1.6 object schedule). */
  static limitOf(profile: Payload | undefined): number | undefined {
    if (profile === undefined) return undefined;
    const raw = profile['chargingSchedule'];
    const schedule = objOf(Array.isArray(raw) ? raw[0] : raw);
    const periods = schedule?.['chargingSchedulePeriod'];
    const first = Array.isArray(periods) ? objOf(periods[0]) : undefined;
    return typeof first?.['limit'] === 'number' ? first['limit'] : undefined;
  }

  /** The LocalGeneration capacity added on top for an EVSE (Part 2 3.6). */
  #generation(evse: number): number {
    const lead = this.#leading('LocalGeneration', evse) ?? this.#leading('LocalGeneration', 0);
    return SimStation.limitOf(lead) ?? 0;
  }

  /** The whole station's limit by its leading station maximum (Infinity: none or disabled). */
  stationLimit(): number {
    if (!this.enabled) return Number.POSITIVE_INFINITY;
    const purpose = this.#v16 ? 'ChargePointMaxProfile' : 'ChargingStationMaxProfile';
    const limit = SimStation.limitOf(this.#leading(purpose, 0));
    return limit === undefined ? Number.POSITIVE_INFINITY : limit + this.#generation(0);
  }

  /**
   * The composite limit of one EVSE (Part 2 3.5, 3.6): the lowest of the leading profiles of
   * each purpose, PriorityCharging overruling the Tx purposes, plus LocalGeneration on top.
   */
  evseLimit(evse: number): number {
    if (!this.enabled) return Number.POSITIVE_INFINITY;
    const purpose = this.#v16 ? 'ChargePointMaxProfile' : 'ChargingStationMaxProfile';
    const maxLimit = SimStation.limitOf(this.#leading(purpose, 0)) ?? Number.POSITIVE_INFINITY;
    const priority = SimStation.limitOf(this.#leading('PriorityCharging', evse));
    const tx =
      SimStation.limitOf(this.#leading('TxProfile', evse)) ??
      SimStation.limitOf(
        this.#leading('TxDefaultProfile', evse) ?? this.#leading('TxDefaultProfile', 0),
      );
    const txLimit = priority ?? tx ?? Number.POSITIVE_INFINITY;
    return Math.min(maxLimit, txLimit) + this.#generation(evse);
  }

  /** A reboot: only the persistent purposes stay (K01.FR.27); smart charging keeps its setting. */
  reboot(): void {
    this.profiles = this.profiles.filter((p) =>
      PERSISTENT.has(String(p.profile['chargingProfilePurpose'])),
    );
  }

  #report(payload: Record<string, unknown>): unknown {
    const criteria = (payload['chargingProfile'] ?? {}) as Record<string, unknown>;
    const purpose = criteria['chargingProfilePurpose'];
    const ids = criteria['chargingProfileId'] as unknown[] | undefined;
    const found = this.profiles.filter(
      (p) =>
        (purpose === undefined || p.profile['chargingProfilePurpose'] === purpose) &&
        (ids === undefined || ids.includes(p.profile['id'])),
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
