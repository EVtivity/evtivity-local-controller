// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { compileLocalLayout } from '../zone/local-layout.js';
import {
  LayoutEditError,
  applyLayoutEdit,
  parseEvses,
  renderLayoutEditor,
  type LayoutDraft,
} from './layout-editor.js';
import { page } from './ui.js';

const f = (o: Record<string, string>) => new URLSearchParams(o);

/** The editor on its page, as markup. */
const rendered = (...args: Parameters<typeof renderLayoutEditor>): string =>
  page('Panel Layout', renderLayoutEditor(...args), null).toString();

function build(): LayoutDraft {
  let d = applyLayoutEdit(
    null,
    'top',
    f({
      type: 'transformer',
      id: 'tx',
      name: 'Service',
      ratedKva: '150',
      phases: '3',
      voltageV: '230',
    }),
  );
  d = applyLayoutEdit(
    d,
    'node/add',
    f({
      parent: 'tx',
      type: 'panel',
      id: 'p1',
      name: 'Garage',
      breakerRatingAmps: '125',
      perPhaseCapacityKw: '20',
    }),
  );
  d = applyLayoutEdit(
    d,
    'node/add',
    f({
      parent: 'tx',
      type: 'panel',
      id: 'p2',
      name: 'Office',
      breakerRatingAmps: '40',
      phases: '1',
      phaseConnections: 'L2',
    }),
  );
  d = applyLayoutEdit(
    d,
    'node/add',
    f({ parent: 'p1', type: 'circuit', id: 'c1', name: 'Row A', breakerRatingAmps: '63' }),
  );
  d = applyLayoutEdit(
    d,
    'node/add',
    f({ parent: 'p2', type: 'circuit', id: 'c3', name: 'Office', breakerRatingAmps: '32' }),
  );
  d = applyLayoutEdit(
    d,
    'station',
    f({ stationId: 'A1', circuitId: 'c1', maxPowerKw: '22', evses: '1:ac:31' }),
  );
  d = applyLayoutEdit(
    d,
    'station',
    f({ stationId: 'O1', circuitId: 'c3', maxPowerKw: '7.5', evses: '1:ac:31, 2:dc:10' }),
  );
  return d;
}

describe('panel layout editor (plan 5.2, Task 5)', () => {
  it('builds the full tree node by node, and it compiles', () => {
    const result = compileLocalLayout(build());
    if (!result.ok) throw new Error(result.problems.join('; '));
    expect(result.zone.root.type).toBe('transformer');
    expect(result.zone.root.children.map((c) => c.id)).toEqual(['p1', 'p2']);
    expect(result.zone.root.children[1]?.phaseConnections).toBe('L2');
  });

  it('edits a node in place, moves a station and removes nodes with what hangs from them', () => {
    let d = build();
    d = applyLayoutEdit(
      d,
      'node',
      f({ id: 'c1', name: 'Row A2', breakerRatingAmps: '50', phaseConnections: 'L1' }),
    );
    d = applyLayoutEdit(
      d,
      'station',
      f({ originalId: 'A1', stationId: 'A1', circuitId: 'c3', maxPowerKw: '11', evses: '1:ac:16' }),
    );
    const moved = compileLocalLayout(d);
    if (!moved.ok) throw new Error(moved.problems.join('; '));
    const p2 = moved.zone.root.children[1];
    expect(p2?.children[0]?.stations.map((s) => s.stationId)).toEqual(['O1', 'A1']);
    expect(moved.zone.root.children[0]?.children[0]?.phaseConnections).toBe('L1');
    d = applyLayoutEdit(d, 'station/remove', f({ stationId: 'A1' }));
    d = applyLayoutEdit(d, 'node/remove', f({ id: 'p2' }));
    expect(JSON.stringify(d)).not.toContain('O1');
    expect(JSON.stringify(d)).not.toContain('"A1"');
  });

  it('keeps a minimum power only for a station with a DC EVSE', () => {
    const save = (evses: string): string => {
      const d = applyLayoutEdit(
        build(),
        'station',
        f({
          stationId: 'M1',
          circuitId: 'c1',
          maxPowerKw: '50',
          minPowerKw: '5',
          evses,
        }),
      );
      return JSON.stringify(d);
    };
    expect(save('1:ac:32, 2:dc:80')).toContain('"stationId":"M1","maxPowerKw":50,"minPowerKw":5');
    expect(save('1:ac:32')).toContain('"stationId":"M1","maxPowerKw":50,"minPowerKw":0');
  });

  it('refuses bad edits with a message', () => {
    const d = build();
    expect(() => applyLayoutEdit(null, 'node/add', f({}))).toThrow(LayoutEditError);
    expect(() =>
      applyLayoutEdit(
        d,
        'node/add',
        f({ parent: 'tx', type: 'circuit', id: 'x', name: 'x', breakerRatingAmps: '10' }),
      ),
    ).toThrow(/transformer feeds panels/);
    expect(() =>
      applyLayoutEdit(
        d,
        'station',
        f({ stationId: 'A1', circuitId: 'c1', maxPowerKw: '22', evses: '1:ac:31' }),
      ),
    ).toThrow(/already/);
    expect(() =>
      applyLayoutEdit(d, 'node', f({ id: 'c1', name: 'x', breakerRatingAmps: 'many' })),
    ).toThrow(/number/);
    expect(() => parseEvses('1:xx:32')).toThrow(LayoutEditError);
    expect(() => applyLayoutEdit(d, 'node/remove', f({ id: 'nope' }))).toThrow(/no such node/);
  });

  it('escapes every value it shows', () => {
    const d = applyLayoutEdit(
      build(),
      'node',
      f({ id: 'c1', name: '<script>x</script>', breakerRatingAmps: '63' }),
    );
    const html = rendered(d, 'tok"en', { active: true, problems: ['<b>p</b>'] });
    expect(html).not.toContain('<script>x');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('&lt;b&gt;p&lt;/b&gt;');
    expect(html).toContain('value="tok&quot;en"');
  });

  it('ties every field to its own label, with units and required marks (owner decision 2026-12-19)', () => {
    const html = rendered(build(), 'tok', { active: true, problems: [] }, 3);
    const controls = [...html.matchAll(/<(input|select|textarea)\b([^>]*)>/g)]
      .map((m) => m[2] ?? '')
      .filter((attrs) => !/type="hidden"/.test(attrs));
    expect(controls.length).toBeGreaterThan(40);
    const ids = controls.map((attrs) => /\bid="([^"]+)"/.exec(attrs)?.[1]);
    // Every visible control has an id, each id once on the page.
    expect(ids.every((id) => id !== undefined)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    const labelled = new Set([...html.matchAll(/<label for="([^"]+)"/g)].map((m) => m[1]));
    expect(ids.filter((id) => !labelled.has(id))).toEqual([]);
    // Labels name their unit and mark required fields; the breaker sits by its own input.
    expect(html).toMatch(
      /<label for="(f\d+)">Breaker rating <span class="unit">\(A\)<\/span> <span class="req" aria-hidden="true">\*<\/span><\/label><input id="\1" name="breakerRatingAmps" required/,
    );
    expect(html).toContain('Safety margin <span class="unit">(kW)</span>');
    expect(html).toContain('Voltage <span class="unit">(V)</span>');
    // A parse error names the field in plain words.
    expect(() =>
      applyLayoutEdit(build(), 'node', f({ id: 'c1', name: 'x', breakerRatingAmps: 'many' })),
    ).toThrow('Breaker rating must be a number');
  });
});
