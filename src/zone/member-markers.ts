// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Logger } from '../lib/logger.js';

/**
 * Markers that keep a member at its rating after a forwarded CSMS call (redesign plan 2026-12-20,
 * section 3.2, F15, F17, F23):
 * - `smartChargingOff`: the CSMS set SmartChargingCtrlr.Enabled to something other than true. Set
 *   before the forward, released only by a read that shows true. The controller never writes
 *   Enabled back while it stands (no fight with the CSMS).
 * - `networkChange`: the CSMS changed a network profile or the network priority, which may move
 *   the member off the controller. Set before the forward, released when the member reconnects to
 *   the controller and its takeover passes.
 * Stored, so a restart keeps them. An unreadable row marks every member with both until each one
 * is released (fail closed). `memberLimitView` is the only reader of `active`.
 */

export const MEMBER_MARKERS_KEY = 'lc:memberMarkers';

export type MarkerKind = 'smartChargingOff' | 'networkChange';

const KINDS: readonly MarkerKind[] = ['smartChargingOff', 'networkChange'];

export interface MarkerStore {
  getConfig(key: string): Promise<string | null>;
  setConfig(entries: Record<string, string>): Promise<void>;
}

type Marked = Record<string, MarkerKind[]>;

/**
 * The stored row. `lost` (security review M1): an earlier row did not read, so every member counts
 * marked with both kinds except the ones in `released`; it stays stored until every write, so a
 * restart after a write never turns the lost state into "no member marked" (fail open).
 */
interface Row {
  marked: Marked;
  lost?: { released: Record<MarkerKind, string[]> };
}

function parseRow(text: string): Row {
  const raw: unknown = JSON.parse(text);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a row');
  const r = raw as Record<string, unknown>;
  const markedRaw = r['marked'];
  if (markedRaw === null || typeof markedRaw !== 'object' || Array.isArray(markedRaw)) {
    throw new Error('no marked map');
  }
  const marked: Marked = {};
  for (const [stationId, kinds] of Object.entries(markedRaw as Record<string, unknown>)) {
    if (!Array.isArray(kinds) || !kinds.every((k) => KINDS.includes(k as MarkerKind))) {
      throw new Error('a marker does not parse');
    }
    marked[stationId] = kinds as MarkerKind[];
  }
  if (r['lost'] === undefined) return { marked };
  const lost = r['lost'] as Record<string, unknown> | null;
  const released = (lost?.['released'] ?? null) as Record<string, unknown> | null;
  const list = (kind: MarkerKind): string[] => {
    const ids = released?.[kind];
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      throw new Error('a released list does not parse');
    }
    return ids;
  };
  return {
    marked,
    lost: {
      released: {
        smartChargingOff: list('smartChargingOff'),
        networkChange: list('networkChange'),
      },
    },
  };
}

const LOST_EMPTY = (): NonNullable<Row['lost']> => ({
  released: { smartChargingOff: [], networkChange: [] },
});

export class MemberMarkers {
  readonly #o: { store: MarkerStore; logger: Logger };
  #row: Row = { marked: {} };
  /** Every mutation runs here, one after another, from the latest row (security review M2). */
  #chain: Promise<void> = Promise.resolve();

  constructor(o: { store: MarkerStore; logger: Logger }) {
    this.#o = o;
  }

  async load(): Promise<void> {
    try {
      const text = await this.#o.store.getConfig(MEMBER_MARKERS_KEY);
      if (text === null || text === '') return;
      this.#row = parseRow(text);
    } catch (err) {
      this.#row = { marked: {}, lost: LOST_EMPTY() };
      this.#o.logger.error({ err }, 'member markers unreadable; every member counts at its rating');
    }
  }

  /** The member's markers (read only by `memberLimitView`). */
  viewActive(stationId: string): Record<MarkerKind, boolean> {
    const row = this.#row;
    const has = (kind: MarkerKind): boolean =>
      (row.marked[stationId] ?? []).includes(kind) ||
      (row.lost !== undefined && !row.lost.released[kind].includes(stationId));
    return { smartChargingOff: has('smartChargingOff'), networkChange: has('networkChange') };
  }

  /** Sets a marker, stored before the caller forwards the call; a failed write throws (F24). */
  set(stationId: string, kind: MarkerKind): Promise<void> {
    return this.#mutate((row) => {
      const kinds = new Set(row.marked[stationId] ?? []);
      kinds.add(kind);
      return {
        marked: { ...row.marked, [stationId]: [...kinds] },
        ...(row.lost === undefined ? {} : { lost: row.lost }),
      };
    });
  }

  /**
   * Releases a marker after the read or the takeover that proves it gone. The takeover decides a
   * release inside the member's lane, only while no later operation superseded its read.
   */
  release(stationId: string, kind: MarkerKind): Promise<void> {
    return this.#mutate((row) => {
      const kinds = (row.marked[stationId] ?? []).filter((k) => k !== kind);
      const marked = Object.fromEntries(
        Object.entries(row.marked).filter(([id]) => id !== stationId),
      );
      if (kinds.length > 0) marked[stationId] = kinds;
      if (row.lost === undefined) return { marked };
      const released = { ...row.lost.released };
      released[kind] = [...new Set([...released[kind], stationId])];
      return { marked, lost: { released } };
    });
  }

  /**
   * Applies `next` to the latest row inside the queue, stores it, then takes it as the row. A
   * rejection goes to the caller; the queue goes on with the next mutation.
   */
  #mutate(next: (row: Row) => Row): Promise<void> {
    const run = this.#chain.then(async () => {
      const row = next(this.#row);
      await this.#o.store.setConfig({ [MEMBER_MARKERS_KEY]: JSON.stringify(row) });
      this.#row = row;
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }
}
