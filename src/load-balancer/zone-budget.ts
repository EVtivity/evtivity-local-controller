// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { LOAD_MANAGEMENT_CYCLE_MS } from '@evtivity/load-rules/load-management-model';
import { budgetScheduleKw, parseBudgetSchedule, type BudgetRate } from './budget-schedule.js';

/** How far ahead a lower budget period counts: three zone cycles (safety spec B1). */
export const BUDGET_LOOKAHEAD_MS = 3 * LOAD_MANAGEMENT_CYCLE_MS;

/** The store calls of the budget record (FULL, fenced, plan 10.2). */
export interface BudgetStore {
  readBudgetRecord(): Promise<{ version: number; value: string | null }>;
  writeBudgetRecord(expectedVersion: number, record: string): Promise<number>;
}

interface BudgetRecord {
  /**
   * The lowest limit of the budget profile the CSMS sent, kW; null after the CSMS cleared it. The
   * value the zone counts when the stored profile cannot be evaluated (B2).
   */
  kw: number | null;
  receivedAtMs: number;
  /** The budget profile as received, evaluated at each cycle's time (B1). */
  profile?: Record<string, unknown>;
}

/** What an unreadable budget record counts as (L14, P9): a budget of 0, never no budget. */
const UNREADABLE: BudgetRecord = { kw: 0, receivedAtMs: 0 };

function parseBudget(value: string | null): BudgetRecord | null {
  if (value == null) return null;
  try {
    const parsed = JSON.parse(value) as Partial<BudgetRecord> | null;
    if (parsed == null || typeof parsed !== 'object') return UNREADABLE;
    const kw = parsed.kw;
    if (kw === undefined) return UNREADABLE;
    if (kw !== null && (typeof kw !== 'number' || !Number.isFinite(kw) || kw < 0)) {
      return UNREADABLE;
    }
    const profile: unknown = parsed.profile;
    return {
      kw,
      receivedAtMs: parsed.receivedAtMs ?? 0,
      ...(typeof profile === 'object' && profile !== null && !Array.isArray(profile)
        ? { profile: profile as Record<string, unknown> }
        : {}),
    };
  } catch {
    // fail-closed (I1, LCD-71): the zone holds its members at 0 until the CSMS sends a budget.
    return UNREADABLE;
  }
}

/**
 * The zone budget (plan 10.2, I1, I12): the last `ChargingStationMaxProfile` the CSMS sent on
 * the LC's own connection, stored before the LC answers Accepted. The only reader and writer of
 * the budget row.
 */
export class ZoneBudget {
  readonly #store: BudgetStore;
  #version = 0;
  #record: BudgetRecord | null = null;

  constructor(store: BudgetStore) {
    this.#store = store;
  }

  async load(): Promise<void> {
    const row = await this.#store.readBudgetRecord();
    this.#version = row.version;
    this.#record = parseBudget(row.value);
  }

  /**
   * Stores a new budget profile with its lowest limit (null, null: cleared); resolves only after
   * the commit.
   */
  async set(kw: number | null, nowMs: number, profile?: Record<string, unknown>): Promise<void> {
    const record: BudgetRecord = {
      kw,
      receivedAtMs: nowMs,
      ...(profile === undefined ? {} : { profile }),
    };
    this.#version = await this.#store.writeBudgetRecord(this.#version, JSON.stringify(record));
    this.#record = record;
  }

  /**
   * `zoneBudgetKw()` of the safety spec (I1): the lower of the last stored budget and the zone
   * root's capacity (`rootKw`); the root's capacity alone without a budget.
   */
  zoneBudgetKw(rootKw: number, nowMs: number, rate: BudgetRate, csmsAheadMs = 0): number {
    const kw = this.#budgetKw(nowMs + csmsAheadMs, csmsAheadMs, rate);
    return kw == null ? rootKw : Math.min(kw, rootKw);
  }

  /**
   * The CSMS budget at `nowMs` on the CSMS clock, kW (B1): the lowest value of its schedule over
   * the next BUDGET_LOOKAHEAD_MS; a stored profile that cannot be evaluated counts at its lowest
   * limit, 0 kW when none can be read (B2). Null without a budget. The receipt time is host time,
   * moved by `csmsAheadMs` for a Relative schedule.
   */
  #budgetKw(nowMs: number, csmsAheadMs: number, rate: BudgetRate): number | null {
    const record = this.#record;
    if (record == null || record.kw === null) return null;
    if (record.profile === undefined) return record.kw;
    const schedule = parseBudgetSchedule(record.profile, record.receivedAtMs + csmsAheadMs);
    // B2: the lowest limit stored with it (0 kW for an unreadable record).
    if (schedule === null) return record.kw;
    return budgetScheduleKw(schedule, rate, nowMs, nowMs + BUDGET_LOOKAHEAD_MS);
  }

  /** The stored budget's lowest limit, kW; null without one. */
  storedKw(): number | null {
    return this.#record?.kw ?? null;
  }

  /**
   * When the controller stored the last budget or clear, by its own clock; null without a record.
   * An unreadable record counts as received at 0 (before every session).
   */
  receivedAtMs(): number | null {
    return this.#record?.receivedAtMs ?? null;
  }
}
