// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// One copy of the load management rules (plan 10.4, I2, owner requirement 2026-12-12): no LC
// code defines a rules name again, holds a renamed or reformatted copy of a package function or
// file, or computes allocation, capacity or limit counting in load-balancer/. The LC imports
// @evtivity/load-rules instead.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { codeFiles, duplicateFindings, rulesInventory } from './load-rules-guard.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DIST = path.dirname(
  fileURLToPath(import.meta.resolve('@evtivity/load-rules/load-limit-might')),
);
const inventory = rulesInventory(DIST);

function lcFiles(): string[] {
  return ['src', 'test', 'scripts', 'docker'].flatMap((dir) => codeFiles(path.join(ROOT, dir)));
}

const fixtures: string[] = [];
function fixture(rel: string, text: string): { dir: string; file: string } {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'lc-dup-')));
  fixtures.push(dir);
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return { dir, file };
}

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function packageFunction(module: string, name: string): string {
  const js = readFileSync(path.join(DIST, module), 'utf8');
  const start = js.indexOf(`export function ${name}(`);
  if (start < 0) throw new Error(`${name} not found in ${module}`);
  return js.slice(start, js.indexOf('\n}\n', start) + 3);
}

const scan = (dir: string, file: string): string[] =>
  duplicateFindings({ distDir: DIST, files: [file], root: dir, inventory });

describe('load management rules exist once, in the pinned @evtivity/load-rules', () => {
  it('reads a non-empty inventory of the pinned package', () => {
    expect(inventory.names.get('computeHierarchicalAllocation')).toBe('load-management-rules.js');
    expect(inventory.names.get('mightEnforceKw')).toBe('load-limit-might.js');
    expect(inventory.functions.size).toBeGreaterThan(150);
    expect(inventory.files.size).toBeGreaterThanOrEqual(24);
  });

  // This case transpiles and parses every code file of the LC (about 1 s on an idle machine),
  // so the 5 s unit test default trips while other work loads the CPU. The limit fits that work;
  // the scan itself is unchanged.
  it(
    'finds no copy, redefinition or local decision code anywhere in the LC',
    { timeout: 30_000 },
    () => {
      expect(duplicateFindings({ distDir: DIST, files: lcFiles(), root: ROOT, inventory })).toEqual(
        [],
      );
    },
  );

  describe('the guard fails on each kind of copy (mutation checks)', () => {
    it('a renamed package function pasted into load-balancer/', () => {
      const copy = packageFunction(
        'load-management-rules.js',
        'computeEqualShareAllocation',
      ).replace('computeEqualShareAllocation', 'balanceZone');
      const { dir, file } = fixture('src/load-balancer/zone.ts', copy);
      expect(scan(dir, file)).toContain(
        'src/load-balancer/zone.ts balanceZone copies load-management-rules.js#computeEqualShareAllocation',
      );
    });

    it('a typed, renamed and reformatted copy elsewhere in src/', () => {
      const copy = packageFunction('energy-supply.js', 'lowestRating')
        .replace('lowestRating', 'smallest')
        .replace('(...ratings)', '(...ratings: (number | null | undefined)[]): number | null')
        .replace(/\n {4}/g, '\n\t\t');
      const { dir, file } = fixture('src/lib/x.ts', copy);
      expect(scan(dir, file)).toEqual([
        'src/lib/x.ts smallest copies energy-supply.js#lowestRating',
      ]);
    });

    it('a copy with one literal changed, as a variant', () => {
      const original = packageFunction('energy-supply.js', 'lowestRating').replace(
        'lowestRating',
        'smallest',
      );
      const changed = original.replace('known.length === 0', 'known.length === 1');
      expect(changed).not.toBe(original);
      const { dir, file } = fixture('src/lib/v.ts', changed);
      expect(scan(dir, file)).toEqual([
        'src/lib/v.ts smallest is a variant of (other literals) energy-supply.js#lowestRating',
      ]);
    });

    it('a function or constant redefined under a rules name', () => {
      const { dir, file } = fixture(
        'src/a.ts',
        'export function mightEnforceKw(): number {\n  return 0;\n}\nexport const LOAD_MANAGEMENT_STACK_LEVEL = 3;\n',
      );
      expect(scan(dir, file)).toEqual([
        'src/a.ts mightEnforceKw redefines load-limit-might.js#mightEnforceKw',
        'src/a.ts LOAD_MANAGEMENT_STACK_LEVEL redefines load-management-profiles.js#LOAD_MANAGEMENT_STACK_LEVEL',
      ]);
    });

    it('a copied package file', () => {
      const text = readFileSync(path.join(DIST, 'load-limit-credit.js'), 'utf8');
      const { dir, file } = fixture('src/c.ts', text.replace(/\/\/[^\n]*\n/g, ''));
      expect(scan(dir, file)[0]).toBe('src/c.ts copy of the file load-limit-credit.js');
    });

    it('local allocation, capacity or limit-counting code in load-balancer/', () => {
      const { dir, file } = fixture(
        'src/load-balancer/cycle.ts',
        [
          'export function zoneCapacityKw(a: number, b: number): number { return Math.min(a, b); }',
          'export const splitEvenly = (kw: number, n: number): number => kw / n;',
          'export function recordCycle(): void {}',
        ].join('\n'),
      );
      expect(scan(dir, file)).toEqual([
        'src/load-balancer/cycle.ts zoneCapacityKw is local decision code in load-balancer/',
        'src/load-balancer/cycle.ts splitEvenly is local decision code in load-balancer/',
      ]);
    });

    it('an import in load-balancer/ other than @evtivity/load-rules', () => {
      const { dir, file } = fixture(
        'src/load-balancer/x.ts',
        "import { mightEnforceKw } from '@evtivity/load-rules/load-limit-might';\nimport _ from 'lodash';\nexport { mightEnforceKw, _ };\n",
      );
      expect(scan(dir, file)).toEqual([
        'src/load-balancer/x.ts imports lodash (load-balancer/ may only call @evtivity/load-rules)',
      ]);
    });

    describe('a verbatim computeEqualShareAllocation in load-balancer/ held in other shapes (M4)', () => {
      const original = packageFunction('load-management-rules.js', 'computeEqualShareAllocation');
      const rest = original.slice(
        original.indexOf('computeEqualShareAllocation') + 'computeEqualShareAllocation'.length,
      );
      const label = 'load-management-rules.js#computeEqualShareAllocation';
      for (const [shape, text, name] of [
        ['an object property', `export const rules = { balance: function ${rest} };\n`, 'balance'],
        ['a class field', `export class Z {\n  balance = function ${rest};\n}\n`, 'balance'],
        ['a default export', `export default function ${rest}\n`, 'default'],
        [
          'a default-exported arrow',
          `const x = 1;\nexport default ${'(' + rest.slice(1).replace(') {', ') => {')}\n`,
          'default',
        ],
        [
          'an assignment',
          `export const o: Record<string, unknown> = {};\no.balance = function ${rest};\n`,
          'balance',
        ],
        [
          'an anonymous callback',
          `export const run = (f: unknown) => f;\nrun(function ${rest});\n`,
          '<anonymous>',
        ],
      ] as const) {
        it(shape, () => {
          const { dir, file } = fixture('src/load-balancer/zone.ts', text);
          expect(scan(dir, file)).toContain(`src/load-balancer/zone.ts ${name} copies ${label}`);
        });
      }
    });

    it('a dynamic import or require of another module in load-balancer/', () => {
      const { dir, file } = fixture(
        'src/load-balancer/y.ts',
        "export const a = () => import('lodash');\nexport const b = (m: string) => import(m);\ndeclare const require: (m: string) => unknown;\nexport const c = require('left-pad');\n",
      );
      expect(scan(dir, file)).toEqual([
        'src/load-balancer/y.ts imports lodash (load-balancer/ may only call @evtivity/load-rules)',
        'src/load-balancer/y.ts loads a computed module (load-balancer/ may only call @evtivity/load-rules)',
        'src/load-balancer/y.ts imports left-pad (load-balancer/ may only call @evtivity/load-rules)',
      ]);
    });
  });
});
