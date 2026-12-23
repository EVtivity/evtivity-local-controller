// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { REQUIREMENTS } from '../../test/requirements.js';
import { ALL_CASES } from '../cases/index.js';
import { EVTIVITY_IS } from '../is/evtivity.js';
import type { ImplementationStatement } from '../is/types.js';
import { UNIVERSAL_IS } from '../is/universal.js';
import { PARTLY_MET } from '../requirements/partly.js';
import { KIND_QUOTES, REQUIREMENT_ROWS } from '../requirements/oca-v1.0.js';
import { MODES, type Mode } from '../runner/types.js';

const IS: Record<Mode, ImplementationStatement> = {
  evtivity: EVTIVITY_IS,
  universal: UNIVERSAL_IS,
};
const ID = /^(?:LC\.\d{3}|LC0[1-3]\.FR\.\d{3})$/;
const caseIds = new Set(ALL_CASES.map((c) => c.id));

describe('requirement matrix', () => {
  it('lists exactly the v1.0 requirement ids of test/requirements.ts (one list, no drift)', () => {
    const matrix = REQUIREMENT_ROWS.map((r) => r.id).filter((id) => ID.test(id));
    expect([...matrix].sort()).toEqual(REQUIREMENTS.map((r) => r.id).sort());
  });

  it('has 80 rows: the requirement ids, the LocalController variables, the customization and the Functions values', () => {
    expect(REQUIREMENT_ROWS).toHaveLength(80);
    expect(new Set(REQUIREMENT_ROWS.map((r) => r.id)).size).toBe(80);
  });

  it('gives every row a covering case or a not-a-duty reason with its quote', () => {
    for (const row of REQUIREMENT_ROWS) {
      const kind = row.evtivity.status === 'na' && row.evtivity.item === 'kind';
      if (kind) expect(KIND_QUOTES[row.id], row.id).toBeDefined();
      else expect(row.cases.length, row.id).toBeGreaterThan(0);
    }
  });

  it('names only cases that exist, and every case is named by a row', () => {
    const named = new Set(REQUIREMENT_ROWS.flatMap((r) => r.cases));
    expect([...named].filter((c) => !caseIds.has(c))).toEqual([]);
    expect(ALL_CASES.map((c) => c.id).filter((c) => !named.has(c) && c !== 'TC_LC_F_05')).toEqual(
      [],
    );
  });

  it('lists the partly met requirements of test/requirements.ts, once each, with a reason', () => {
    const listed = PARTLY_MET.map(([id]) => id);
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual(
      REQUIREMENTS.filter((r) => r.status === 'partly')
        .map((r) => r.id)
        .sort(),
    );
    for (const [id, modes, reason] of PARTLY_MET) {
      expect(reason.length, id).toBeGreaterThan(0);
      expect(modes.length, id).toBeGreaterThan(0);
      const row = REQUIREMENT_ROWS.find((r) => r.id === id);
      for (const mode of modes) expect(['applies', 'mixed'], id).toContain(row?.[mode].status);
    }
  });

  it('every requirement a case names is a row of the matrix', () => {
    const rows = new Set(REQUIREMENT_ROWS.map((r) => r.id));
    const unknown = ALL_CASES.flatMap((c) => c.requirements.map((r) => r.id)).filter(
      (id) => ID.test(id) && !rows.has(id),
    );
    expect(unknown).toEqual([]);
  });

  it('has 64 cases with ids TC_LC_<module>_<nn> that never repeat', () => {
    expect(ALL_CASES).toHaveLength(64);
    expect(caseIds.size).toBe(64);
    for (const c of ALL_CASES) expect(c.id).toMatch(new RegExp(`^TC_LC_${c.module}_\\d{2}$`));
  });

  it.each(MODES)(
    'in %s mode a row that applies has its covering cases apply (an IS never hides a SHALL)',
    (mode) => {
      const wrong: string[] = [];
      for (const row of REQUIREMENT_ROWS) {
        if (row[mode].status !== 'applies') continue;
        for (const id of row.cases) {
          const def = ALL_CASES.find((c) => c.id === id);
          if (def !== undefined && !def.applicability(mode, IS[mode]).applies) {
            wrong.push(`${row.id}: ${id} is not applicable`);
          }
        }
      }
      expect(wrong).toEqual([]);
    },
  );

  it.each(MODES)(
    'in %s mode a row that does not apply has none of its cases apply for it',
    (mode) => {
      const wrong: string[] = [];
      for (const row of REQUIREMENT_ROWS) {
        const a = row[mode];
        if (a.status !== 'na' || a.item === 'kind') continue;
        for (const id of row.cases) {
          const def = ALL_CASES.find((c) => c.id === id);
          if (def !== undefined && def.applicability(mode, IS[mode]).applies) {
            wrong.push(`${row.id}: ${id} applies although the row is N/A (${a.item})`);
          }
        }
      }
      expect(wrong).toEqual([]);
    },
  );
});

describe('implementation statements', () => {
  it.each(MODES)('%s: unique ids, and every unsupported item has a reason', (mode) => {
    const items = IS[mode].items;
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    for (const i of items) if (!i.supported) expect(i.reason, i.id).toBeTruthy();
  });

  it('both modes declare the same items, IS-01 to IS-20', () => {
    const ids = (is: ImplementationStatement): string[] => is.items.map((i) => i.id).sort();
    expect(ids(EVTIVITY_IS)).toEqual(ids(UNIVERSAL_IS));
    expect(ids(EVTIVITY_IS)).toEqual(
      Array.from({ length: 20 }, (_, i) => `IS-${String(i + 1).padStart(2, '0')}`),
    );
  });

  it('every IS item the matrix names exists', () => {
    const ids = new Set(EVTIVITY_IS.items.map((i) => i.id));
    for (const row of REQUIREMENT_ROWS) {
      for (const a of [row.evtivity, row.universal]) {
        if ((a.status === 'na' && a.item !== 'kind') || a.status === 'per') {
          expect(ids.has(a.item), `${row.id} names ${a.item}`).toBe(true);
        }
      }
    }
  });

  it.each(MODES)('%s: every case applicability resolves (no case names a missing item)', (mode) => {
    for (const c of ALL_CASES) expect(() => c.applicability(mode, IS[mode])).not.toThrow();
  });

  it.each(MODES)(
    '%s: a Not applicable case quotes the note and names a real unsupported item',
    (mode) => {
      for (const c of ALL_CASES) {
        const a = c.applicability(mode, IS[mode]);
        if (a.applies) continue;
        expect(a.quote.length, c.id).toBeGreaterThan(0);
        const item = IS[mode].items.find((i) => i.id === a.item);
        expect(item?.supported, `${c.id} ${a.item}`).toBe(false);
      }
    },
  );
});
