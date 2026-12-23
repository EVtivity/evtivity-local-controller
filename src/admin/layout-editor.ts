// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type {
  LocalCircuit,
  LocalLayout,
  LocalPanel,
  LocalStation,
  LocalTransformer,
} from '../zone/local-layout.js';
import { CIRCUIT_PHASES } from '../zone/local-layout.js';
import {
  CONTINUOUS_LOAD_PERCENT_RANGE,
  SUB_PANEL_PHASE_CONNECTIONS,
  TRANSFORMER_LOADING_LIMIT_RANGE,
  TRANSFORMER_POWER_FACTOR_RANGE,
  TRANSFORMER_RATED_KVA_RANGE,
} from '@evtivity/load-rules/load-allocation';
import {
  Fields,
  REQUIRED_NOTE,
  badge,
  card,
  confirmForm,
  emptyState,
  esc,
  form,
  grid,
  type FieldOptions,
} from './http.js';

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
  if (raw === '' || !Number.isFinite(value)) {
    throw new LayoutEditError(`${FIELD[key]?.label ?? key} must be a number`);
  }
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
  if (value !== 1 && value !== 3) throw new LayoutEditError('Phases must be 1 or 3');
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

/** Each layout field once: its label, unit, hint and the limits the layout rules allow. */
const FIELD: Record<string, { label: string } & FieldOptions> = {
  id: {
    label: 'Id',
    pattern: '[a-z0-9\\-]{1,64}',
    hint: 'Lower-case letters, digits and hyphens, unique in the layout.',
  },
  name: { label: 'Name' },
  safetyMarginKw: { label: 'Safety margin', unit: 'kW', type: 'number', min: 0 },
  unmanagedLoadKw: {
    label: 'Unmanaged load',
    unit: 'kW',
    type: 'number',
    min: 0,
    hint: 'Other load on this node that the controller does not limit.',
  },
  ratedKva: {
    label: 'Rated power',
    unit: 'kVA',
    type: 'number',
    min: TRANSFORMER_RATED_KVA_RANGE.min,
    max: TRANSFORMER_RATED_KVA_RANGE.max,
  },
  powerFactor: {
    label: 'Power factor',
    type: 'number',
    min: TRANSFORMER_POWER_FACTOR_RANGE.min,
    max: TRANSFORMER_POWER_FACTOR_RANGE.max,
  },
  loadingLimitPercent: {
    label: 'Loading limit',
    unit: '%',
    type: 'number',
    min: TRANSFORMER_LOADING_LIMIT_RANGE.min,
    max: TRANSFORMER_LOADING_LIMIT_RANGE.max,
  },
  phases: { label: 'Phases' },
  voltageV: { label: 'Voltage', unit: 'V', type: 'number', min: 0 },
  perPhaseCapacityKw: {
    label: 'Per-phase capacity',
    unit: 'kW',
    type: 'number',
    min: 0,
    hint: 'Optional. A lower limit per phase than a third of the node capacity.',
  },
  breakerRatingAmps: { label: 'Breaker rating', unit: 'A', type: 'number', min: 0 },
  continuousLoadPercent: {
    label: 'Continuous load',
    unit: '%',
    type: 'number',
    step: 1,
    min: CONTINUOUS_LOAD_PERCENT_RANGE.min,
    max: CONTINUOUS_LOAD_PERCENT_RANGE.max,
  },
  phaseConnections: { label: 'Phase connections' },
  stationId: { label: 'Station identity' },
  circuitId: { label: 'Circuit' },
  maxPowerKw: { label: 'Maximum power', unit: 'kW', type: 'number', min: 0 },
  minPowerKw: { label: 'Minimum power', unit: 'kW', type: 'number', min: 0 },
  loadPriority: {
    label: 'Load priority',
    type: 'number',
    step: 1,
    min: 1,
    max: 10,
    hint: 'From 1 to 10. Used by the priority based strategy.',
  },
  rateUnit: { label: 'Rate unit' },
  evses: {
    label: 'EVSEs',
    hint: 'Number, ac or dc, and the rating in A, comma separated. Example: 1:ac:32, 2:dc:200.',
  },
};

const TYPE_LABEL: Record<Node['type'], string> = {
  transformer: 'Service transformer',
  panel: 'Panel',
  circuit: 'Circuit',
};

function input(fields: Fields, name: string, value: unknown, o: FieldOptions = {}): string {
  const def = FIELD[name] ?? { label: name };
  const { label, ...base } = def;
  return fields.field(label, name, { ...base, ...o, value });
}

const PHASES_REQUIRED: readonly (readonly [string, string])[] = [
  ['', 'Choose'],
  ['3', '3 (three-phase)'],
  ['1', '1 (single-phase)'],
];
const PHASES_OPTIONAL: readonly (readonly [string, string])[] = [
  ['', 'Same as the parent'],
  ['3', '3 (three-phase)'],
  ['1', '1 (single-phase)'],
];

function nodeInputs(
  fields: Fields,
  type: Node['type'],
  n: Partial<Record<string, unknown>>,
  top: boolean,
): string {
  const common =
    input(fields, 'name', n['name'], { required: true }) +
    input(fields, 'safetyMarginKw', n['safetyMarginKw'] ?? 0) +
    input(fields, 'unmanagedLoadKw', n['unmanagedLoadKw'] ?? 0);
  if (type === 'transformer') {
    return (
      common +
      input(fields, 'ratedKva', n['ratedKva'], { required: true }) +
      input(fields, 'powerFactor', n['powerFactor'] ?? TRANSFORMER_POWER_FACTOR_RANGE.default) +
      input(
        fields,
        'loadingLimitPercent',
        n['loadingLimitPercent'] ?? TRANSFORMER_LOADING_LIMIT_RANGE.default,
      ) +
      input(fields, 'phases', n['phases'] ?? 3, { options: PHASES_REQUIRED, required: true }) +
      input(fields, 'voltageV', n['voltageV'] ?? 230, {
        required: true,
        hint: 'Phase to neutral.',
      }) +
      input(fields, 'perPhaseCapacityKw', n['perPhaseCapacityKw'])
    );
  }
  const electrical =
    common +
    input(fields, 'breakerRatingAmps', n['breakerRatingAmps'], { required: true }) +
    input(fields, 'continuousLoadPercent', n['continuousLoadPercent'] ?? 80) +
    (type === 'circuit'
      ? input(fields, 'phaseConnections', n['phaseConnections'], {
          options: [['', 'All phases of the panel'], ...CIRCUIT_PHASES.map((p) => [p, p] as const)],
          hint: 'The panel phases this circuit uses.',
        })
      : input(fields, 'phaseConnections', n['phaseConnections'], {
          options: [['', 'None'], ...SUB_PANEL_PHASE_CONNECTIONS.map((p) => [p, p] as const)],
          hint: 'Only for a single-phase sub-panel of a three-phase parent: the parent phases that feed it.',
        }));
  if (type === 'circuit') return electrical;
  return (
    electrical +
    input(fields, 'phases', n['phases'], {
      options: top ? PHASES_REQUIRED : PHASES_OPTIONAL,
      required: top,
    }) +
    input(fields, 'voltageV', n['voltageV'], {
      required: top,
      hint: top
        ? 'Phase to neutral (three-phase) or the panel voltage.'
        : "Empty: the parent's voltage.",
    }) +
    input(fields, 'perPhaseCapacityKw', n['perPhaseCapacityKw'])
  );
}

function stationInputs(
  fields: Fields,
  s: Partial<LocalStation>,
  circuits: LocalCircuit[],
  at?: string,
): string {
  return grid(
    input(fields, 'stationId', s.stationId, { required: true }) +
      input(fields, 'circuitId', at, {
        options: circuits.map((c) => [c.id, `${c.name} (${c.id})`] as const),
        required: true,
      }) +
      input(fields, 'maxPowerKw', s.maxPowerKw, { required: true }) +
      input(fields, 'minPowerKw', s.minPowerKw ?? 0) +
      input(fields, 'loadPriority', s.loadPriority ?? 5) +
      input(fields, 'rateUnit', s.rateUnit === 'W' ? 'W' : 'A', {
        options: [
          ['A', 'Amperes (A)'],
          ['W', 'Watts (W)'],
        ],
        hint: 'The unit of the charging limits sent to this station.',
      }) +
      input(fields, 'evses', formatEvses(s.evses ?? []), { required: true }),
  );
}

/** A collapsed section: no script, the browser opens and closes it. */
const more = (summary: string, inner: string): string =>
  `<details class="more"><summary>${esc(summary)}</summary>${inner}</details>`;

/** The anchors of the nodes and stations, in tree order (ids in a draft may not be valid HTML ids). */
function anchors(root: Node): Map<object, string> {
  const out = new Map<object, string>();
  const walk = (node: Node): void => {
    out.set(node, `node-${String(out.size + 1)}`);
    if (node.type === 'circuit') {
      for (const s of node.stations) out.set(s, `node-${String(out.size + 1)}`);
    } else for (const child of node.children) walk(child);
  };
  walk(root);
  return out;
}

/** What a node can carry, in words: the transformer rating or the breaker. */
function rating(node: Node): string {
  return node.type === 'transformer'
    ? `${String(node.ratedKva)} kVA`
    : `${String(node.breakerRatingAmps)} A`;
}

/** The tree outline beside the forms: every node and station, each a link to its form. */
function outline(node: Node, ids: Map<object, string>): string {
  const link = (target: object, kind: string, name: string, meta: string): string =>
    `<a href="#${ids.get(target) ?? ''}"><span class="badge plain info">${esc(kind)}</span> ${esc(name)} <span class="meta">${esc(meta)}</span></a>`;
  const children =
    node.type === 'circuit'
      ? node.stations.map(
          (s) => `<li>${link(s, 'Station', s.stationId, `${String(s.maxPowerKw)} kW`)}</li>`,
        )
      : node.children.map((c) => `<li>${outline(c, ids)}</li>`);
  return `${link(node, TYPE_LABEL[node.type], node.name, rating(node))}${children.length > 0 ? `<ul>${children.join('')}</ul>` : ''}`;
}

function heading(type: string, name: string, meta: string): string {
  return `<div class="node-head"><span class="badge plain info">${esc(type)}</span><h3>${esc(name)}</h3><span class="meta">${esc(meta)}</span></div>`;
}

function renderNode(
  fields: Fields,
  node: Node,
  top: boolean,
  csrf: string,
  circuits: LocalCircuit[],
  ids: Map<object, string>,
): string {
  const hidden = `<input type="hidden" name="id" value="${esc(node.id)}">`;
  const parts = [
    `<section class="card node-card" id="${ids.get(node) ?? ''}">${heading(TYPE_LABEL[node.type], node.name, `${node.id} - ${rating(node)}`)}`,
    form(
      '/layout/node',
      csrf,
      hidden + grid(nodeInputs(fields, node.type, node as unknown as Record<string, unknown>, top)),
      'Save',
    ),
  ];
  if (!top) {
    parts.push(
      `<div class="btn-row">${confirmForm(fields, '/layout/node/remove', csrf, hidden, {
        open: `Remove ${TYPE_LABEL[node.type]}`,
        warning: `This removes ${node.name} and everything under it from the layout. Stations on it are no longer admitted by the layout.`,
        check: `Remove ${node.name} and everything under it`,
        submit: 'Remove',
      })}</div>`,
    );
  }
  if (node.type === 'circuit') {
    for (const s of node.stations) {
      const station = `<input type="hidden" name="stationId" value="${esc(s.stationId)}">`;
      parts.push(
        `<section class="card node-card" id="${ids.get(s) ?? ''}">${heading('Station', s.stationId, `${String(s.maxPowerKw)} kW`)}` +
          form(
            '/layout/station',
            csrf,
            `<input type="hidden" name="originalId" value="${esc(s.stationId)}">${stationInputs(fields, s, circuits, node.id)}`,
            'Save Station',
          ) +
          `<div class="btn-row">${confirmForm(fields, '/layout/station/remove', csrf, station, {
            open: 'Remove Station',
            warning: `This removes ${s.stationId} from the layout. The layout then no longer admits it.`,
            check: `Remove ${s.stationId}`,
            submit: 'Remove',
          })}</div></section>`,
      );
    }
    if (node.stations.length === 0) {
      parts.push(emptyState('No stations on this circuit yet.', '<p>Add the first one below.</p>'));
    }
    parts.push(
      more(
        'Add a station',
        form('/layout/station', csrf, stationInputs(fields, {}, circuits, node.id), 'Add Station'),
      ),
    );
  } else {
    for (const child of node.children) {
      parts.push(renderNode(fields, child, false, csrf, circuits, ids));
    }
    const parent = `<input type="hidden" name="parent" value="${esc(node.id)}">`;
    const addForm = (type: 'panel' | 'circuit', submit: string): string =>
      form(
        '/layout/node/add',
        csrf,
        `${parent}<input type="hidden" name="type" value="${type}">${grid(
          input(fields, 'id', '', { required: true }) + nodeInputs(fields, type, {}, false),
        )}`,
        submit,
      );
    parts.push(more('Add a sub-panel', addForm('panel', 'Add Panel')));
    if (node.type === 'panel') parts.push(more('Add a circuit', addForm('circuit', 'Add Circuit')));
  }
  parts.push('</section>');
  return parts.join('');
}

/** The editor page body (server-rendered, every value escaped, every form CSRF-checked). */
export function renderLayoutEditor(
  draft: LayoutDraft | null,
  csrf: string,
  status: { active: boolean; problems: string[] },
  version = 0,
): string {
  const fields = new Fields();
  const top = draft?.root;
  const problems =
    status.problems.length > 0
      ? `<div class="banner bad" role="alert"><div><p>The draft is not in use:</p><ul>${status.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div></div>`
      : '';
  const topCard = card(
    draft === null ? 'Set Up the Top Node' : 'Top Node',
    (draft === null
      ? '<p class="note">No panel layout yet. Start with the top node: the service transformer or the main panel. Or import a layout as JSON below.</p>'
      : '') +
      REQUIRED_NOTE +
      form(
        '/layout/top',
        csrf,
        grid(
          fields.field('Type', 'type', {
            value: top?.type === 'transformer' ? 'transformer' : 'panel',
            options: [
              ['panel', 'Panel'],
              ['transformer', 'Service transformer'],
            ],
          }) +
            input(fields, 'id', top?.id ?? 'main') +
            fields.field('Strategy', 'strategy', {
              value: draft?.strategy === 'priority_based' ? 'priority_based' : 'equal_share',
              options: [
                ['equal_share', 'Equal share'],
                ['priority_based', 'Priority based'],
              ],
            }) +
            nodeInputs(fields, top?.type ?? 'panel', (top ?? {}) as Record<string, unknown>, true),
        ),
        'Save Top Node',
      ),
  );
  let tree = '';
  if (draft !== null) {
    const ids = anchors(draft.root);
    tree = `<div class="layout-split"><aside class="card tree-card" aria-label="Layout tree"><h2>Tree</h2><ul class="tree"><li>${outline(draft.root, ids)}</li></ul></aside><div>${renderNode(fields, draft.root, true, csrf, circuitsOf(draft), ids)}</div></div>`;
  }
  const parts: string[] = [
    problems,
    card(
      null,
      `<p>Layout in use: ${status.active ? badge('Yes', 'ok') : badge('No', 'off')}</p><p class="note">The budget is the top node's continuous capacity. An edit that does not form a valid layout is kept as a draft; the stations keep the last valid layout.</p>`,
    ),
    topCard,
    tree,
    card(
      'Import and Export',
      `${draft === null ? '' : '<p><a href="/layout.json">Export the layout as JSON</a></p>'}${form(
        '/layout',
        csrf,
        fields.field('Layout JSON', 'layout', {
          value: draft === null ? '' : JSON.stringify(draft, null, 2),
          textarea: true,
        }),
        'Import JSON',
      )}`,
    ),
    card(
      'Budget',
      form(
        '/budget',
        csrf,
        '<p>Use the top node capacity as the budget, dropping a budget kept from EVtivity mode.</p>',
        'Use Top Node Capacity',
        'secondary',
      ),
    ),
    card(
      'Remove the Layout',
      `<p>Power sharing then reads off, and every station is held at 0 kW until you store a new layout or turn on open admission on the Members page. The controller never releases a station to its full rating by itself.</p>${confirmForm(
        fields,
        '/layout/remove',
        csrf,
        '',
        {
          open: 'Remove Layout',
          warning: 'Every station is held at 0 kW until you store a new layout.',
          check: 'Hold every station at 0 kW and remove the layout',
          submit: 'Remove Layout',
        },
      )}`,
    ),
  ];
  // Every form carries the layout version it was opened at (review M3).
  const token = `name="csrf" value="${esc(csrf)}">`;
  return parts
    .join('')
    .replaceAll(token, `${token}<input type="hidden" name="version" value="${String(version)}">`);
}
