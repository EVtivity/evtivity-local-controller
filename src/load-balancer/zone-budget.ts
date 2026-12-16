// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** The store calls of the budget record (FULL, fenced, plan 10.2). */
export interface BudgetStore {
  readBudgetRecord(): Promise<{ version: number; value: string | null }>;
  writeBudgetRecord(expectedVersion: number, record: string): Promise<number>;
}

interface BudgetRecord {
  /** The budget the CSMS sent, kW; null after the CSMS cleared it. */
  kw: number | null;
  receivedAtMs: number;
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
    return { kw, receivedAtMs: parsed.receivedAtMs ?? 0 };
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

  /** Stores a new budget (null: cleared); resolves only after the commit. */
  async set(kw: number | null, nowMs: number): Promise<void> {
    const record: BudgetRecord = { kw, receivedAtMs: nowMs };
    this.#version = await this.#store.writeBudgetRecord(this.#version, JSON.stringify(record));
    this.#record = record;
  }

  /**
   * `zoneBudgetKw()` of the safety spec (I1): the lower of the last stored budget and the zone
   * root's capacity (`rootKw`); the root's capacity alone without a budget.
   */
  zoneBudgetKw(rootKw: number): number {
    const kw = this.#record?.kw;
    return kw == null ? rootKw : Math.min(kw, rootKw);
  }

  /** The stored budget, kW; null without one (for the zone status). */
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
