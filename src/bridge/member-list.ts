// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { STATION_ID } from '../station-server/index.js';

/** Store key of the member list. */
export const MEMBER_LIST_KEY = 'lc:memberList';

/** Most members one LC takes (plan F13: 200 EVSEs per LC, at least one EVSE per station). */
export const MAX_MEMBERS = 200;

/** Where the member list persists (the device model's internal values, FULL connection). */
export interface MemberListStore {
  internal(key: `lc:${string}`): string | undefined;
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void>;
}

/**
 * Reads the body of a `com.evtivity.lc` `MemberList` DataTransfer: `{ schemaVersion: 1,
 * members: string[] }`, each an OCPP identifierString, no repeats, at most MAX_MEMBERS. Null
 * when it does not have that shape (the LC then keeps its list, plan 10.3).
 */
export function parseMemberList(data: unknown): string[] | null {
  let value = data;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null) return null;
  const { schemaVersion, members } = value as { schemaVersion?: unknown; members?: unknown };
  if (schemaVersion !== 1 || !Array.isArray(members) || members.length > MAX_MEMBERS) return null;
  if (!members.every((m): m is string => typeof m === 'string' && STATION_ID.test(m))) return null;
  if (new Set(members).size !== members.length) return null;
  return [...members].sort();
}

/**
 * The member list (F15): the station ids the CSMS joined to this LC. Only they may connect;
 * an empty or missing list admits no station. The CSMS sends it on the LC's own connection; the
 * zone configuration of Phase 5 carries it too (docs/decisions.md LCD-12).
 */
export class MemberList {
  readonly #store: MemberListStore;
  #members: Set<string>;

  constructor(store: MemberListStore) {
    this.#store = store;
    const stored = store.internal(MEMBER_LIST_KEY);
    this.#members = new Set(
      stored === undefined
        ? []
        : (parseMemberList({ schemaVersion: 1, members: JSON.parse(stored) as unknown }) ?? []),
    );
  }

  has(stationId: string): boolean {
    return this.#members.has(stationId);
  }

  list(): string[] {
    return [...this.#members].sort();
  }

  /** Stores a new list (before it takes effect, P4) and returns the ids that left it. */
  async replace(members: string[]): Promise<string[]> {
    await this.#store.setInternal({ [MEMBER_LIST_KEY]: JSON.stringify(members) });
    const removed = [...this.#members].filter((id) => !members.includes(id));
    this.#members = new Set(members);
    return removed;
  }
}
