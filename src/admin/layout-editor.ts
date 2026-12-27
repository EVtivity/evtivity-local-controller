// Copyright (c) 2026-2027 EVtivity. All rights reserved.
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
  Forms,
  REQUIRED_NOTE,
  badge,
  banner,
  card,
  emptyState,
  grid,
  link,
  more,
  nodeCard,
  note,
  p,
  treeSplit,
  type Content,
  type FieldOptions,
  type Html,
  type TreeItem,
} from './ui.js';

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
      const evses = parseEvses(f.get('evses') ?? '');
      const station: LocalStation = {
        stationId,
        maxPowerKw: num(f, 'maxPowerKw'),
        // For DC charging only: the load rules read no minimum for a station with AC alone.
        minPowerKw: evses.some((e) => e.kind === 'dc') ? num(f, 'minPowerKw', 0) : 0,
        loadPriority: num(f, 'loadPriority', 5),
        rateUnit: f.get('rateUnit') === 'W' ? 'W' : 'A',
        evses,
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
  minPowerKw: {
    label: 'Minimum power',
    unit: 'kW',
    type: 'number',
    min: 0,
    hint: 'For DC charging only.',
  },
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

function input(f: Forms, name: string, value: unknown, o: FieldOptions = {}): Html {
  const { label, ...base } = FIELD[name] ?? { label: name };
  return f.field(label, name, { ...base, ...o, value });
}

const phaseOptions = (empty: string): readonly (readonly [string, string])[] => [
  ['', empty],
  ['3', '3 (three-phase)'],
  ['1', '1 (single-phase)'],
];

function nodeInputs(
  f: Forms,
  type: Node['type'],
  n: Partial<Record<string, unknown>>,
  top: boolean,
): Html[] {
  const common = [
    input(f, 'name', n['name'], { required: true }),
    input(f, 'safetyMarginKw', n['safetyMarginKw'] ?? 0),
    input(f, 'unmanagedLoadKw', n['unmanagedLoadKw'] ?? 0),
  ];
  if (type === 'transformer') {
    return [
      ...common,
      input(f, 'ratedKva', n['ratedKva'], { required: true }),
      input(f, 'powerFactor', n['powerFactor'] ?? TRANSFORMER_POWER_FACTOR_RANGE.default),
      input(
        f,
        'loadingLimitPercent',
        n['loadingLimitPercent'] ?? TRANSFORMER_LOADING_LIMIT_RANGE.default,
      ),
      input(f, 'phases', n['phases'] ?? 3, { options: phaseOptions('Choose'), required: true }),
      input(f, 'voltageV', n['voltageV'] ?? 230, { required: true, hint: 'Phase to neutral.' }),
      input(f, 'perPhaseCapacityKw', n['perPhaseCapacityKw']),
    ];
  }
  const circuit = type === 'circuit';
  const connections = circuit ? CIRCUIT_PHASES : SUB_PANEL_PHASE_CONNECTIONS;
  const electrical = [
    ...common,
    input(f, 'breakerRatingAmps', n['breakerRatingAmps'], { required: true }),
    input(f, 'continuousLoadPercent', n['continuousLoadPercent'] ?? 80),
    input(f, 'phaseConnections', n['phaseConnections'], {
      options: [
        ['', circuit ? 'All phases of the panel' : 'None'],
        ...connections.map((c) => [c, c] as const),
      ],
      hint: circuit
        ? 'The panel phases this circuit uses.'
        : 'Only for a single-phase sub-panel of a three-phase parent: the parent phases that feed it.',
    }),
  ];
  if (circuit) return electrical;
  return [
    ...electrical,
    input(f, 'phases', n['phases'], {
      options: phaseOptions(top ? 'Choose' : 'Same as the parent'),
      required: top,
    }),
    input(f, 'voltageV', n['voltageV'], {
      required: top,
      hint: top
        ? 'Phase to neutral (three-phase) or the panel voltage.'
        : "Empty: the parent's voltage.",
    }),
    input(f, 'perPhaseCapacityKw', n['perPhaseCapacityKw']),
  ];
}

const stationInputs = (
  f: Forms,
  s: Partial<LocalStation>,
  circuits: LocalCircuit[],
  at: string,
): Html =>
  grid(
    input(f, 'stationId', s.stationId, { required: true }),
    input(f, 'circuitId', at, {
      options: circuits.map((c) => [c.id, `${c.name} (${c.id})`] as const),
      required: true,
    }),
    input(f, 'maxPowerKw', s.maxPowerKw, { required: true }),
    input(f, 'minPowerKw', s.minPowerKw ?? 0),
    input(f, 'loadPriority', s.loadPriority ?? 5),
    input(f, 'rateUnit', s.rateUnit === 'W' ? 'W' : 'A', {
      options: [
        ['A', 'Amperes (A)'],
        ['W', 'Watts (W)'],
      ],
      hint: 'The unit of the charging limits sent to this station.',
    }),
    input(f, 'evses', formatEvses(s.evses ?? []), { required: true }),
  );

/** What a node can carry, in words: the transformer rating or the breaker. */
const rating = (node: Node): string =>
  node.type === 'transformer'
    ? `${String(node.ratedKva)} kVA`
    : `${String(node.breakerRatingAmps)} A`;

/** The tree and, beside it, the form card of every node and station: one walk makes both. */
function treeWithCards(f: Forms, draft: LayoutDraft): Html {
  const circuits = circuitsOf(draft);
  let count = 0;
  /** The ids number the tree in order: an id in a draft may not be a valid HTML id. */
  const nextId = (): string => `node-${String(++count)}`;

  const station = (s: LocalStation, at: string): { item: TreeItem; card: Html } => {
    const item = {
      id: nextId(),
      kind: 'Station',
      name: s.stationId,
      meta: `${String(s.maxPowerKw)} kW`,
      children: [],
    };
    const card = nodeCard(
      item,
      f.form('/layout/station', 'Save Station', stationInputs(f, s, circuits, at), {
        hidden: { originalId: s.stationId },
      }),
      f.confirm('/layout/station/remove', {
        open: 'Remove Station',
        warning: `This removes ${s.stationId} from the layout. The layout then no longer admits it.`,
        check: `Remove ${s.stationId}`,
        submit: 'Remove',
        hidden: { stationId: s.stationId },
      }),
    );
    return { item, card };
  };

  const addNode = (parent: string, type: 'panel' | 'circuit', open: string, submit: string): Html =>
    more(
      open,
      f.form(
        '/layout/node/add',
        submit,
        grid(input(f, 'id', '', { required: true }), nodeInputs(f, type, {}, false)),
        { hidden: { parent, type } },
      ),
    );

  const walk = (node: Node): { item: TreeItem; card: Html } => {
    const { id, name, type } = node;
    const top = node === draft.root;
    const entry = { id: nextId(), kind: TYPE_LABEL[type], name, meta: rating(node) };
    const own = [
      f.form(
        '/layout/node',
        'Save',
        grid(nodeInputs(f, type, node as unknown as Record<string, unknown>, top)),
        { hidden: { id } },
      ),
      !top &&
        f.confirm('/layout/node/remove', {
          open: `Remove ${entry.kind}`,
          warning: `This removes ${name} and everything under it from the layout. Stations on it are no longer admitted by the layout.`,
          check: `Remove ${name} and everything under it`,
          submit: 'Remove',
          hidden: { id },
        }),
    ];
    const below =
      node.type === 'circuit' ? node.stations.map((s) => station(s, id)) : node.children.map(walk);
    const add =
      type === 'circuit'
        ? [
            below.length === 0 &&
              emptyState('No stations on this circuit yet.', 'Add the first one below.'),
            more(
              'Add a station',
              f.form('/layout/station', 'Add Station', stationInputs(f, {}, circuits, id)),
            ),
          ]
        : [
            addNode(id, 'panel', 'Add a sub-panel', 'Add Panel'),
            type === 'panel' && addNode(id, 'circuit', 'Add a circuit', 'Add Circuit'),
          ];
    return {
      item: { ...entry, children: below.map((b) => b.item) },
      card: nodeCard(
        { ...entry, meta: `${id} - ${entry.meta}` },
        own,
        below.map((b) => b.card),
        add,
      ),
    };
  };
  const root = walk(draft.root);
  return treeSplit(root.item, root.card);
}

/** The editor page body (every form carries the CSRF token and the layout version). */
export function renderLayoutEditor(
  draft: LayoutDraft | null,
  csrf: string,
  status: { active: boolean; problems: string[] },
  version = 0,
): Content {
  // Every form carries the layout version it was opened at (review M3).
  const f = new Forms(csrf, { version: String(version) });
  const top = draft?.root;
  return [
    status.problems.length > 0 && banner('bad', 'The draft is not in use:', status.problems),
    card(
      null,
      p('Layout in use: ', status.active ? badge('Yes', 'ok') : badge('No', 'off')),
      note(
        "The budget is the top node's continuous capacity. An edit that does not form a valid layout is kept as a draft; the stations keep the last valid layout.",
      ),
    ),
    card(
      draft === null ? 'Set Up the Top Node' : 'Top Node',
      draft === null &&
        note(
          'No panel layout yet. Start with the top node: the service transformer or the main panel. Or import a layout as JSON below.',
        ),
      REQUIRED_NOTE,
      f.form(
        '/layout/top',
        'Save Top Node',
        grid(
          f.field('Type', 'type', {
            value: top?.type === 'transformer' ? 'transformer' : 'panel',
            options: [
              ['panel', 'Panel'],
              ['transformer', 'Service transformer'],
            ],
          }),
          input(f, 'id', top?.id ?? 'main'),
          f.field('Strategy', 'strategy', {
            value: draft?.strategy === 'priority_based' ? 'priority_based' : 'equal_share',
            options: [
              ['equal_share', 'Equal share'],
              ['priority_based', 'Priority based'],
            ],
          }),
          nodeInputs(f, top?.type ?? 'panel', (top ?? {}) as Record<string, unknown>, true),
        ),
      ),
    ),
    draft !== null && treeWithCards(f, draft),
    card(
      'Import and Export',
      draft !== null && p(link('/layout.json', 'Export the layout as JSON')),
      f.form(
        '/layout',
        'Import JSON',
        f.field('Layout JSON', 'layout', {
          value: draft === null ? '' : JSON.stringify(draft, null, 2),
          textarea: true,
        }),
      ),
    ),
    card(
      'Budget',
      f.form(
        '/budget',
        'Use Top Node Capacity',
        p('Use the top node capacity as the budget, dropping a budget kept from EVtivity mode.'),
        { kind: 'secondary' },
      ),
    ),
    card(
      'Remove the Layout',
      p(
        'Power sharing then reads off, and every station is held at 0 kW until you store a new layout or turn on open admission on the Members page. The controller never releases a station to its full rating by itself.',
      ),
      f.confirm('/layout/remove', {
        open: 'Remove Layout',
        warning: 'Every station is held at 0 kW until you store a new layout.',
        check: 'Hold every station at 0 kW and remove the layout',
        submit: 'Remove Layout',
      }),
    ),
  ];
}
