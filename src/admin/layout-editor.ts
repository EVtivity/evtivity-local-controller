// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type {
  LocalCircuit,
  LocalLayout,
  LocalPanel,
  LocalStation,
  LocalTransformer,
} from '../zone/local-layout.js';
import { esc, form } from './http.js';

/**
 * The panel layout editor of the admin page (Universal mode plan 5.2, owner decision
 * 2026-12-18): adds, edits and removes the nodes of the electrical tree (a service transformer or
 * a panel on top, sub-panels, circuits) and the stations on circuits. Every edit is stored as the
 * draft; a draft that compiles becomes the zone the cycle runs (the admin actions decide that),
 * so a half-built layout never replaces a working one.
 */
export type LayoutDraft = LocalLayout;
type Node = LocalTransformer | LocalPanel | LocalCircuit;

export class LayoutEditError extends Error {}

const text = (f: URLSearchParams, key: string): string => (f.get(key) ?? '').trim();

function num(f: URLSearchParams, key: string, fallback?: number): number {
  const raw = text(f, key);
  if (raw === '' && fallback !== undefined) return fallback;
  const value = Number(raw);
  if (raw === '' || !Number.isFinite(value)) throw new LayoutEditError(`${key} must be a number`);
  return value;
}

function optionalNum(f: URLSearchParams, key: string): number | undefined {
  return text(f, key) === '' ? undefined : num(f, key);
}

function optionalText(f: URLSearchParams, key: string): string | undefined {
  const value = text(f, key);
  return value === '' ? undefined : value;
}

function phasesOf(f: URLSearchParams, required: boolean): 1 | 3 | undefined {
  const value = required ? num(f, 'phases') : optionalNum(f, 'phases');
  if (value === undefined) return undefined;
  if (value !== 1 && value !== 3) throw new LayoutEditError('phases must be 1 or 3');
  return value;
}

/** EVSEs as `number:kind:rating` items, comma separated: `1:ac:32, 2:dc:200`. */
export function parseEvses(value: string): LocalStation['evses'] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => {
      const [n, kind, rating] = part.split(':').map((p) => p.trim().toLowerCase());
      const evseNumber = Number(n);
      const ratingA = Number(rating);
      if (!Number.isInteger(evseNumber) || (kind !== 'ac' && kind !== 'dc') || !(ratingA > 0)) {
        throw new LayoutEditError(`EVSE "${part}" must read number:ac or dc:rating A`);
      }
      return { evseNumber, kind, ratingA };
    });
}

export const formatEvses = (evses: readonly LocalStation['evses'][number][]): string =>
  evses.map((e) => `${String(e.evseNumber)}:${e.kind}:${String(e.ratingA)}`).join(', ');

/** The node fields of a form, by node type. */
function nodeFields(type: Node['type'], f: URLSearchParams, top: boolean): Record<string, unknown> {
  const common = {
    name: text(f, 'name'),
    safetyMarginKw: num(f, 'safetyMarginKw', 0),
    unmanagedLoadKw: num(f, 'unmanagedLoadKw', 0),
  };
  if (type === 'transformer') {
    return {
      ...common,
      ratedKva: num(f, 'ratedKva'),
      powerFactor: num(f, 'powerFactor', 0.95),
      loadingLimitPercent: num(f, 'loadingLimitPercent', 100),
      phases: phasesOf(f, true),
      voltageV: num(f, 'voltageV'),
      perPhaseCapacityKw: optionalNum(f, 'perPhaseCapacityKw'),
    };
  }
  const electrical = {
    ...common,
    breakerRatingAmps: num(f, 'breakerRatingAmps'),
    continuousLoadPercent: num(f, 'continuousLoadPercent', 80),
    phaseConnections: optionalText(f, 'phaseConnections'),
  };
  if (type === 'circuit') return electrical;
  return {
    ...electrical,
    phases: phasesOf(f, top),
    voltageV: top ? num(f, 'voltageV') : optionalNum(f, 'voltageV'),
    perPhaseCapacityKw: optionalNum(f, 'perPhaseCapacityKw'),
  };
}

function nodes(root: Node, out: Node[] = []): Node[] {
  out.push(root);
  if (root.type !== 'circuit') for (const child of root.children) nodes(child, out);
  return out;
}

const circuitsOf = (layout: LayoutDraft): LocalCircuit[] =>
  nodes(layout.root).filter((n): n is LocalCircuit => n.type === 'circuit');

function removeNode(parent: Node, id: string): boolean {
  if (parent.type === 'circuit') return false;
  const children = parent.children as Node[];
  const index = children.findIndex((c) => c.id === id);
  if (index >= 0) {
    children.splice(index, 1);
    return true;
  }
  return children.some((c) => removeNode(c, id));
}

function takeStation(layout: LayoutDraft, stationId: string): LocalStation | undefined {
  for (const c of circuitsOf(layout)) {
    const index = c.stations.findIndex((s) => s.stationId === stationId);
    if (index >= 0) return c.stations.splice(index, 1)[0];
  }
  return undefined;
}

/** Without undefined fields (the stored draft stays plain JSON). */
const plain = <T extends Record<string, unknown>>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Applies one editor form to a copy of the draft. */
export function applyLayoutEdit(
  current: LayoutDraft | null,
  edit: string,
  f: URLSearchParams,
): LayoutDraft {
  const layout = current === null ? null : structuredClone(current);
  if (edit === 'top') {
    const type = f.get('type') === 'transformer' ? 'transformer' : 'panel';
    const strategy = f.get('strategy') === 'priority_based' ? 'priority_based' : 'equal_share';
    const keep = layout?.root.children ?? [];
    const root = plain({
      type,
      id: text(f, 'id') || 'main',
      ...nodeFields(type, f, true),
      children: keep,
    }) as unknown as LayoutDraft['root'];
    return { strategy, root };
  }
  if (layout === null) throw new LayoutEditError('set up the top node first');
  const all = nodes(layout.root);
  switch (edit) {
    case 'node': {
      const node = all.find((n) => n.id === text(f, 'id'));
      if (node === undefined) throw new LayoutEditError('no such node');
      const fields = nodeFields(node.type, f, node === layout.root);
      // The optional fields the form left empty are dropped, the others replaced.
      const target = node as unknown as Record<string, unknown>;
      delete target['phases'];
      delete target['voltageV'];
      delete target['perPhaseCapacityKw'];
      delete target['phaseConnections'];
      Object.assign(node, plain(fields));
      return layout;
    }
    case 'node/add': {
      const parent = all.find((n) => n.id === text(f, 'parent'));
      if (parent === undefined || parent.type === 'circuit') {
        throw new LayoutEditError('a node goes under the transformer or a panel');
      }
      const type = f.get('type') === 'circuit' ? 'circuit' : 'panel';
      if (parent.type === 'transformer' && type === 'circuit') {
        throw new LayoutEditError('a transformer feeds panels; add a panel first');
      }
      const node = plain({
        type,
        id: text(f, 'id'),
        ...nodeFields(type, f, false),
        ...(type === 'circuit' ? { stations: [] } : { children: [] }),
      });
      (parent.children as Node[]).push(node as unknown as Node);
      return layout;
    }
    case 'node/remove': {
      if (!removeNode(layout.root, text(f, 'id'))) throw new LayoutEditError('no such node');
      return layout;
    }
    case 'station': {
      const stationId = text(f, 'stationId');
      const original = text(f, 'originalId');
      const circuit = circuitsOf(layout).find((c) => c.id === f.get('circuitId'));
      if (circuit === undefined) throw new LayoutEditError('choose the circuit the station is on');
      const station: LocalStation = {
        stationId,
        maxPowerKw: num(f, 'maxPowerKw'),
        minPowerKw: num(f, 'minPowerKw', 0),
        loadPriority: num(f, 'loadPriority', 5),
        rateUnit: f.get('rateUnit') === 'W' ? 'W' : 'A',
        evses: parseEvses(f.get('evses') ?? ''),
      };
      if (original !== '') takeStation(layout, original);
      else if (circuitsOf(layout).some((c) => c.stations.some((s) => s.stationId === stationId))) {
        throw new LayoutEditError(`${stationId} is already in the layout`);
      }
      circuit.stations.push(station);
      return layout;
    }
    case 'station/remove': {
      if (takeStation(layout, text(f, 'stationId')) === undefined) {
        throw new LayoutEditError('no such station');
      }
      return layout;
    }
    default:
      throw new LayoutEditError('unknown edit');
  }
}

function input(name: string, value: unknown, label: string, extra = ''): string {
  return `<label>${esc(label)} <input name="${esc(name)}" value="${esc(value ?? '')}"${extra}></label> `;
}

function nodeInputs(type: Node['type'], n: Partial<Record<string, unknown>>, top: boolean): string {
  const common =
    input('name', n['name'], 'Name', ' required') +
    input('safetyMarginKw', n['safetyMarginKw'] ?? 0, 'Safety margin (kW)') +
    input('unmanagedLoadKw', n['unmanagedLoadKw'] ?? 0, 'Unmanaged load (kW)');
  if (type === 'transformer') {
    return (
      common +
      input('ratedKva', n['ratedKva'], 'Rated (kVA)', ' required') +
      input('powerFactor', n['powerFactor'] ?? 0.95, 'Power factor') +
      input('loadingLimitPercent', n['loadingLimitPercent'] ?? 100, 'Loading limit (%)') +
      input('phases', n['phases'] ?? 3, 'Phases (1 or 3)') +
      input('voltageV', n['voltageV'] ?? 230, 'Voltage (V, phase to neutral)') +
      input('perPhaseCapacityKw', n['perPhaseCapacityKw'], 'Per-phase capacity (kW, optional)')
    );
  }
  const electrical =
    common +
    input('breakerRatingAmps', n['breakerRatingAmps'], 'Breaker (A)', ' required') +
    input('continuousLoadPercent', n['continuousLoadPercent'] ?? 80, 'Continuous load (%)') +
    input(
      'phaseConnections',
      n['phaseConnections'],
      type === 'circuit'
        ? 'Phases used (L1, L1L2, ...; empty: all)'
        : 'Fed from phases (single-phase sub-panel: L1, L1L2, ...)',
    );
  if (type === 'circuit') return electrical;
  return (
    electrical +
    input('phases', n['phases'], top ? 'Phases (1 or 3)' : 'Phases (empty: the parent)') +
    input('voltageV', n['voltageV'], top ? 'Voltage (V)' : 'Voltage (V, empty: the parent)') +
    input('perPhaseCapacityKw', n['perPhaseCapacityKw'], 'Per-phase capacity (kW, optional)')
  );
}

function stationInputs(s: Partial<LocalStation>, circuits: LocalCircuit[], at?: string): string {
  const options = circuits
    .map(
      (c) =>
        `<option value="${esc(c.id)}"${c.id === at ? ' selected' : ''}>${esc(c.name)} (${esc(c.id)})</option>`,
    )
    .join('');
  return (
    input('stationId', s.stationId, 'Identity', ' required') +
    `<label>Circuit <select name="circuitId">${options}</select></label> ` +
    input('maxPowerKw', s.maxPowerKw, 'Max (kW)', ' required') +
    input('minPowerKw', s.minPowerKw ?? 0, 'Min (kW)') +
    input('loadPriority', s.loadPriority ?? 5, 'Load priority (1 to 10)') +
    `<label>Rate unit <select name="rateUnit"><option${s.rateUnit === 'W' ? '' : ' selected'}>A</option><option${s.rateUnit === 'W' ? ' selected' : ''}>W</option></select></label> ` +
    input(
      'evses',
      formatEvses(s.evses ?? []),
      'EVSEs (number:ac or dc:rating A, comma separated)',
      ' required',
    )
  );
}

function renderNode(node: Node, top: boolean, csrf: string, circuits: LocalCircuit[]): string {
  const hidden = `<input type="hidden" name="id" value="${esc(node.id)}">`;
  const parts = [
    `<fieldset><legend>${esc(node.type)}: ${esc(node.name)} (${esc(node.id)})</legend>`,
    form(
      '/layout/node',
      csrf,
      hidden + nodeInputs(node.type, node as unknown as Record<string, unknown>, top),
      'Save',
    ),
  ];
  if (!top)
    parts.push(form('/layout/node/remove', csrf, hidden, 'Remove With Everything Under It'));
  if (node.type === 'circuit') {
    for (const s of node.stations) {
      parts.push(
        `<h4>${esc(s.stationId)}</h4>` +
          form(
            '/layout/station',
            csrf,
            `<input type="hidden" name="originalId" value="${esc(s.stationId)}">${stationInputs(s, circuits, node.id)}`,
            'Save Station',
          ) +
          form(
            '/layout/station/remove',
            csrf,
            `<input type="hidden" name="stationId" value="${esc(s.stationId)}">`,
            'Remove Station',
          ),
      );
    }
    parts.push(
      '<h4>Add a station</h4>' +
        form('/layout/station', csrf, stationInputs({}, circuits, node.id), 'Add Station'),
    );
  } else {
    for (const child of node.children) parts.push(renderNode(child, false, csrf, circuits));
    const parent = `<input type="hidden" name="parent" value="${esc(node.id)}">`;
    const idInput = input('id', '', 'Id (lower-case letters, digits, hyphens)', ' required');
    parts.push(
      '<h4>Add a sub-panel</h4>' +
        form(
          '/layout/node/add',
          csrf,
          `${parent}<input type="hidden" name="type" value="panel">${idInput}${nodeInputs('panel', {}, false)}`,
          'Add Panel',
        ),
    );
    if (node.type === 'panel') {
      parts.push(
        '<h4>Add a circuit</h4>' +
          form(
            '/layout/node/add',
            csrf,
            `${parent}<input type="hidden" name="type" value="circuit">${idInput}${nodeInputs('circuit', {}, false)}`,
            'Add Circuit',
          ),
      );
    }
  }
  parts.push('</fieldset>');
  return parts.join('');
}

/** The editor page body (server-rendered, every value escaped, every form CSRF-checked). */
export function renderLayoutEditor(
  draft: LayoutDraft | null,
  csrf: string,
  status: { active: boolean; problems: string[] },
  version = 0,
): string {
  const parts: string[] = [
    '<p class="note">The budget is the top node\'s continuous capacity. An edit that does not form a valid layout is kept as a draft; the stations keep the last valid layout.</p>',
    `<p>Layout in use: ${status.active ? 'yes' : 'no'}.</p>`,
  ];
  if (status.problems.length > 0) {
    parts.push(
      `<p>The draft is not in use:</p><ul class="error">${status.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>`,
    );
  }
  const top = draft?.root;
  parts.push(
    '<h2>Top node</h2>' +
      form(
        '/layout/top',
        csrf,
        `<label>Type <select name="type"><option value="panel"${top?.type === 'transformer' ? '' : ' selected'}>Panel</option><option value="transformer"${top?.type === 'transformer' ? ' selected' : ''}>Service transformer</option></select></label> ` +
          input('id', top?.id ?? 'main', 'Id') +
          `<label>Strategy <select name="strategy"><option value="equal_share"${draft?.strategy === 'priority_based' ? '' : ' selected'}>Equal share</option><option value="priority_based"${draft?.strategy === 'priority_based' ? ' selected' : ''}>Priority based</option></select></label> ` +
          nodeInputs(top?.type ?? 'panel', (top ?? {}) as Record<string, unknown>, true),
        'Save Top Node',
      ),
  );
  if (draft !== null) {
    parts.push('<h2>Tree</h2>' + renderNode(draft.root, true, csrf, circuitsOf(draft)));
  }
  parts.push(
    '<h2>Import and export</h2><p><a href="/layout.json">Export the layout as JSON</a></p>' +
      form(
        '/layout',
        csrf,
        `<p><textarea name="layout">${esc(draft === null ? '' : JSON.stringify(draft, null, 2))}</textarea></p>`,
        'Import JSON',
      ),
    '<h2>Remove the layout</h2><p>Power sharing then reads off, and every station is held at 0 kW until you store a new layout or turn on open admission on the Members page. The controller never releases a station to its full rating by itself.</p>' +
      form('/layout/remove', csrf, '', 'Remove Layout'),
    form(
      '/budget',
      csrf,
      '<p>Use the top node capacity as the budget, dropping a budget kept from EVtivity mode.</p>',
      'Use Top Node Capacity',
    ),
  );
  // Every form carries the layout version it was opened at (review M3).
  const token = `name="csrf" value="${esc(csrf)}">`;
  return parts
    .join('')
    .replaceAll(token, `${token}<input type="hidden" name="version" value="${String(version)}">`);
}
