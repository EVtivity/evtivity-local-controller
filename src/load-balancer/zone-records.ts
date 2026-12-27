// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  parseAppliedAllocations,
  type AppliedAllocation,
} from '@evtivity/load-rules/load-limit-records';

/** The store calls of the records (the FULL connection, fenced by version, plan 10.2). */
export interface ZoneRecordStore {
  readZoneRecords(): Promise<{ version: number; value: string | null }>;
  writeZoneRecords(expectedVersion: number, records: string): Promise<number>;
}

/**
 * The member limit records (plan 10.2): the CSMS's `AppliedAllocation` shape, moved only by the
 * package's transitions, in one fenced row. The only reader and writer of that row. A row that
 * does not parse reads as no records: every member then counts at its rating (unknown, R7).
 */
export class ZoneRecords {
  readonly #store: ZoneRecordStore;

  constructor(store: ZoneRecordStore) {
    this.#store = store;
  }

  async read(): Promise<{ version: number; entries: AppliedAllocation[] }> {
    const row = await this.#store.readZoneRecords();
    let value: unknown;
    try {
      value = row.value == null ? null : JSON.parse(row.value);
    } catch {
      // fail-open: an unreadable row counts every member at its rating (unknown, R7).
      value = null;
    }
    return { version: row.version, entries: parseAppliedAllocations(value) ?? [] };
  }

  /** Stores the records over `version`; throws on a stale version or a store failure (I3). */
  write(version: number, entries: readonly AppliedAllocation[]): Promise<number> {
    return this.#store.writeZoneRecords(version, JSON.stringify(entries));
  }
}
