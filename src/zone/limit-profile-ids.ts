// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomInt } from 'node:crypto';
import type { Logger } from '../lib/logger.js';

/**
 * The ledger of the controller's profile ids per member (redesign plan 2026-12-20, section 3.2,
 * F13, F21). A CSMS profile with one of the controller's ids replaces the controller's profile
 * (K01.FR.05), so after such a reuse the controller retires the id and sends again under a fresh
 * one. Retired ids belong to the CSMS from then on (never cleared as leftovers). A controller-block
 * id that is neither current nor retired is a leftover of an earlier generation, a lost ledger or
 * a restart: the takeover takes its limit as a cap and clears it by id through the one limit path.
 * `memberLimitView` is the only reader of the current ids.
 */

export const LIMIT_PROFILE_IDS_KEY = 'lc:limitProfileIds';

/** Fresh ids after a reuse come from this int32 block, never used by anything else. */
export const ROTATION_BLOCK_START = 1_500_000_000;
export const ROTATION_BLOCK_END = 1_600_000_000;

/** Retired ids kept per member (the newest ones). */
export const RETIRED_KEPT = 32;

/** A role of a controller profile: `max`, `gen` (LocalGeneration), `txdefault`, `tx:<evse>`. */
export type ProfileRole = string;

export interface LedgerStore {
  getConfig(key: string): Promise<string | null>;
  setConfig(entries: Record<string, string>): Promise<void>;
}

interface MemberIds {
  /** Roles moved off their default id. */
  ids: Record<ProfileRole, number>;
  retired: number[];
}

interface Ledger {
  next: number;
  members: Record<string, MemberIds>;
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

function parseLedger(text: string): Ledger {
  const raw = obj(JSON.parse(text));
  if (raw === undefined || !Number.isInteger(raw['next'])) throw new Error('not a ledger');
  const members: Record<string, MemberIds> = {};
  for (const [stationId, value] of Object.entries(obj(raw['members']) ?? {})) {
    const m = obj(value);
    const ids = obj(m?.['ids']) ?? {};
    const retired = m?.['retired'];
    if (!Array.isArray(retired) || !retired.every((r) => Number.isInteger(r))) {
      throw new Error('a retired list does not parse');
    }
    if (!Object.values(ids).every((v) => Number.isInteger(v)))
      throw new Error('an id does not parse');
    members[stationId] = { ids: ids as Record<string, number>, retired: retired as number[] };
  }
  return { next: raw['next'] as number, members };
}

export interface LedgerOptions {
  store: LedgerStore;
  logger: Logger;
  /** An offset in the rotation block (tests fix it). */
  random?: () => number;
}

export class LimitProfileIds {
  readonly #o: LedgerOptions;
  #ledger: Ledger = { next: ROTATION_BLOCK_START, members: {} };
  #unreadable = false;
  /** Every retire runs here, one after another, from the latest ledger (security review M2). */
  #chain: Promise<void> = Promise.resolve();

  constructor(o: LedgerOptions) {
    this.#o = o;
  }

  async load(): Promise<void> {
    let text: string | null;
    try {
      text = await this.#o.store.getConfig(LIMIT_PROFILE_IDS_KEY);
      if (text === null || text === '') return;
      this.#ledger = parseLedger(text);
    } catch (err) {
      // F21: every non-current controller id counts as a leftover until the ledger is written.
      this.#unreadable = true;
      // The ids handed out before are unknown: fresh ones start at a new point of the block, so
      // they are unlikely to meet an id the CSMS reused before (still on the station).
      const offset = (
        this.#o.random ?? (() => randomInt(ROTATION_BLOCK_END - ROTATION_BLOCK_START))
      )();
      this.#ledger = { next: ROTATION_BLOCK_START + offset, members: {} };
      this.#o.logger.error(
        { err },
        'controller profile id ledger unreadable; old ids are leftovers',
      );
    }
  }

  /** True while the stored ledger could not be read (F21, admin page store error). */
  unreadable(): boolean {
    return this.#unreadable;
  }

  /** The member's current id for a role, or `fallback` (its default id) when never moved. */
  viewId(stationId: string, role: ProfileRole, fallback: number): number {
    return this.#ledger.members[stationId]?.ids[role] ?? fallback;
  }

  /** The ids the CSMS reused on this member. */
  viewRetired(stationId: string): Set<number> {
    return new Set(this.#ledger.members[stationId]?.retired ?? []);
  }

  /** True for an id of the controller on this member: a controller block, current or retired. */
  viewIsController(
    stationId: string,
    id: number,
    controllerBlock: (id: number) => boolean,
  ): boolean {
    return (
      controllerBlock(id) ||
      inRotation(id) ||
      Object.values(this.#ledger.members[stationId]?.ids ?? {}).includes(id) ||
      this.viewRetired(stationId).has(id)
    );
  }

  /**
   * True for a controller station maximum left from earlier (F21): an id in a controller block
   * that is not the member's current station maximum id and was not retired as CSMS-reused.
   */
  viewLeftover(
    stationId: string,
    id: number,
    maxDefault: number,
    controllerBlock: (id: number) => boolean,
  ): boolean {
    if (!controllerBlock(id) && !inRotation(id)) return false;
    if (this.viewRetired(stationId).has(id)) return false;
    const current = Object.values(this.#ledger.members[stationId]?.ids ?? {});
    return id !== this.viewId(stationId, 'max', maxDefault) && !current.includes(id);
  }

  /**
   * The CSMS reused `id` on this member (F13): the id is retired and the role that held it moves
   * to a fresh id, stored before the caller forwards the call. `defaults` gives each role's
   * default id (undefined: a role the member does not use). A failed write throws (F24) and
   * changes nothing.
   */
  retire(
    stationId: string,
    id: number,
    defaults: (role: ProfileRole) => number | undefined,
  ): Promise<void> {
    const run = this.#chain.then(async () => {
      const latest = this.#ledger;
      const member = latest.members[stationId] ?? { ids: {}, retired: [] };
      const roles = new Set([...Object.keys(member.ids), 'max', 'gen', 'txdefault']);
      for (let evse = 0; evse <= 64; evse++) roles.add(`tx:${String(evse)}`);
      const moved: Record<string, number> = { ...member.ids };
      let next = latest.next;
      for (const role of roles) {
        const current = member.ids[role] ?? defaults(role);
        if (current !== id) continue;
        moved[role] = next;
        next = next + 1 >= ROTATION_BLOCK_END ? ROTATION_BLOCK_START : next + 1;
      }
      const retired = [...member.retired.filter((r) => r !== id), id].slice(-RETIRED_KEPT);
      const ledger: Ledger = {
        next,
        members: { ...latest.members, [stationId]: { ids: moved, retired } },
      };
      await this.#o.store.setConfig({ [LIMIT_PROFILE_IDS_KEY]: JSON.stringify(ledger) });
      this.#ledger = ledger;
      this.#unreadable = false;
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }
}

function inRotation(id: number): boolean {
  return id >= ROTATION_BLOCK_START && id < ROTATION_BLOCK_END;
}
