// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * The station's top stack level (redesign plan 2026-12-20, section 3.2, U13): the controller's
 * station maximum and 0 kW LocalGeneration sit at it, so no CSMS profile of the same purpose at a
 * lower level leads (OCPP 2.1 Part 2 3.5). OCPP 2.x: `SmartChargingCtrlr.ProfileStackLevel`
 * (appendix 2.10.4, required, read only, "Maximum acceptable value for stackLevel"; also in the
 * 2.0.1 Edition 4 appendix). OCPP 1.6: `ChargeProfileMaxStackLevel` (section 9.4.1). The level is
 * read per connection; `memberLimitView` is its only reader.
 */

const INT32_MAX = 2_147_483_647;

/** A level as plain decimal digits from 0 to the int32 maximum; anything else is null. */
export function parseStackLevel(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[0-9]{1,10}$/.test(value)) return null;
  const n = Number(value);
  return n <= INT32_MAX ? n : null;
}

/** The read of the level in the member's OCPP version. */
export function stackLevelRequest(protocol: string): {
  action: string;
  payload: Record<string, unknown>;
} {
  return protocol === 'ocpp1.6'
    ? { action: 'GetConfiguration', payload: { key: ['ChargeProfileMaxStackLevel'] } }
    : {
        action: 'GetVariables',
        payload: {
          getVariableData: [
            { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'ProfileStackLevel' } },
          ],
        },
      };
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** The level from the station's reply; null unless an Accepted item names the variable. */
export function stackLevelFromReply(
  protocol: string,
  reply: Record<string, unknown>,
): number | null {
  if (protocol === 'ocpp1.6') {
    const keys = Array.isArray(reply['configurationKey']) ? reply['configurationKey'] : [];
    const entry = keys.map(obj).find((k) => k?.['key'] === 'ChargeProfileMaxStackLevel');
    return parseStackLevel(entry?.['value']);
  }
  const items = Array.isArray(reply['getVariableResult']) ? reply['getVariableResult'] : [];
  const item = items
    .map(obj)
    .find(
      (i) =>
        obj(i?.['component'])?.['name'] === 'SmartChargingCtrlr' &&
        obj(i?.['variable'])?.['name'] === 'ProfileStackLevel',
    );
  return item?.['attributeStatus'] === 'Accepted' ? parseStackLevel(item['attributeValue']) : null;
}

/** The top level of each connected member: undefined before a read, null when unreadable. */
export class StackLevels {
  readonly #levels = new Map<string, number | null>();
  /** Raised by `forget`: a read that started on an earlier connection records nothing. */
  readonly #epochs = new Map<string, number>();

  /** Reads the member's level and records it; an error or a timeout records null (F8). */
  async read(
    stationId: string,
    protocol: string,
    call: (action: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ): Promise<number | null> {
    const epoch = this.#epochs.get(stationId) ?? 0;
    const { action, payload } = stackLevelRequest(protocol);
    let level: number | null;
    try {
      level = stackLevelFromReply(protocol, await call(action, payload));
    } catch {
      // fail closed: an unreadable level counts the member at its rating (F8).
      level = null;
    }
    if ((this.#epochs.get(stationId) ?? 0) !== epoch) return null;
    this.#levels.set(stationId, level);
    return level;
  }

  /** The member's recorded level (read only by `memberLimitView`). */
  viewLevel(stationId: string): number | null | undefined {
    return this.#levels.get(stationId);
  }

  /** The connection ended (a disconnect, a reboot): the next connection reads again. */
  forget(stationId: string): void {
    this.#levels.delete(stationId);
    this.#epochs.set(stationId, (this.#epochs.get(stationId) ?? 0) + 1);
  }
}
