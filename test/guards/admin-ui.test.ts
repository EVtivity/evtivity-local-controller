// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The admin page builds every UI element from the components of `src/admin/ui.ts`: no other admin
// file holds an HTML tag, and the stylesheet has exactly the classes those components emit.

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ADMIN_CSS } from '../../src/admin/style.js';
import * as ui from '../../src/admin/ui.js';

const ADMIN = path.resolve(import.meta.dirname, '../../src/admin');
/** The components, and the logo file the server sends as it is. */
const MARKUP_FILES = new Set(['ui.ts', 'logo.ts']);

/** The string and template literals of a source file that hold an HTML tag. */
function rawTags(file: string, source: string): string[] {
  const findings: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddleOrTemplateTail(node)) &&
      /<\/?[a-z!]/i.test(node.text)
    ) {
      findings.push(`${file}: ${node.text.slice(0, 60)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  return findings;
}

/** Every class the components emit, from one rendering of each component in each variant. */
function emittedClasses(): Set<string> {
  const f = new ui.Forms('csrf');
  const item = { id: 'n', kind: 'Panel', name: 'Main', meta: '100 A' };
  const kinds = ['primary', 'secondary', 'danger'] as const;
  const tones = ['ok', 'off', 'bad', 'warn', 'info', 'plain'] as const;
  const body: ui.Content = [
    [ui.p('x'), ui.note('x'), ui.hint('x'), ui.mono('x'), ui.link('/', 'x'), ui.REQUIRED_NOTE],
    tones.map((tone) => ui.badge('x', tone)),
    (['ok', 'bad', 'warn'] as const).map((tone) => ui.banner(tone, 'x', ['y'])),
    ui.emptyState('x', 'y'),
    ui.card('x', ui.more('x'), ui.table(['x'], []), ui.table(null, [['x', 'y']])),
    ui.tiles([{ label: 'x', badge: ui.badge('x', 'ok'), value: 'x', mono: true, hint: 'x' }]),
    ui.treeSplit({ ...item, children: [{ ...item, children: [] }] }, ui.nodeCard(item)),
    kinds.map((kind) => f.form('/x', 'x', null, { kind })),
    f.confirm('/x', { open: 'x', warning: 'x', check: 'x', submit: 'x' }),
    ui.grid(f.field('x', 'x', { required: true, unit: 'A', hint: 'x', error: 'x' })),
    f.field('x', 'x', { textarea: true, file: '.pem' }),
    [ui.nextStep('/', 'x'), ui.unlessPublic('x'), ui.copyable('x'), ui.waiting('/', 'x')],
    [ui.picks('x', [{ href: '/', text: 'x' }]), ui.technical('x'), ui.withoutCode('x')],
    ui.choices([{ href: '/', title: 'x', text: 'x', tag: 'x' }]),
  ];
  const setup = { steps: ['a', 'b', 'c'], at: 1, csrf: 'x' };
  const frame = { path: '/', identity: 'x', mode: 'x', universal: true, csrf: 'x' };
  const html = `${String(ui.page('x', body, frame, 'x'))}${String(ui.page('x', null, null))}${String(ui.page('x', null, setup, 'x'))}`;
  return new Set([...html.matchAll(/ class="([^"]+)"/g)].flatMap((m) => (m[1] ?? '').split(' ')));
}

/** The class names in the selectors of a stylesheet. */
const styledClasses = (css: string): Set<string> =>
  new Set(
    [...css.replace(/\/\*.*?\*\//gs, '').matchAll(/([^{}]+)\{/g)].flatMap((m) =>
      [...(m[1] ?? '').matchAll(/\.([a-z][\w-]*)/g)].map((c) => c[1] ?? ''),
    ),
  );

/** The selectors with more than one rule outside the media queries, and the properties set twice. */
function duplicates(css: string): string[] {
  const seen = new Set<string>();
  const findings: string[] = [];
  const rules = css
    .replace(/\/\*.*?\*\//gs, '')
    .replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, '');
  for (const [, selector = '', declarations = ''] of rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const name = selector.trim();
    if (seen.has(name)) findings.push(name);
    seen.add(name);
    const properties = declarations.split(';').map((d) => d.split(':')[0]?.trim() ?? '');
    findings.push(
      ...properties
        .filter((prop, i) => prop !== '' && properties.indexOf(prop) !== i)
        .map((prop) => `${name} ${prop}`),
    );
  }
  return findings;
}

describe('the admin page uses only the shared components', () => {
  it('no admin file beside the components holds an HTML tag', () => {
    const files = readdirSync(ADMIN).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !MARKUP_FILES.has(f),
    );
    expect(files).toEqual(expect.arrayContaining(['server.ts', 'layout-editor.ts', 'http.ts']));
    expect(files.flatMap((f) => rawTags(f, readFileSync(path.join(ADMIN, f), 'utf8')))).toEqual([]);
  });

  it('finds a tag in a string and in every part of a template, and no type argument', () => {
    const source =
      "const a = '<p>x</p>';\nconst b = `<b>${a}<i>${a}</i>`;\n" +
      "const c: Promise<string> = f('a < b');\n";
    expect(rawTags('x.ts', source)).toHaveLength(4);
  });

  it('the stylesheet has a rule for every class a component emits and for no other', () => {
    const emitted = emittedClasses();
    const styled = styledClasses(ADMIN_CSS);
    expect([...styled].filter((c) => !emitted.has(c))).toEqual([]);
    expect([...emitted].filter((c) => !styled.has(c))).toEqual([]);
    expect(styledClasses('.a > .b-c:hover,p.d{x:.5s}')).toEqual(new Set(['a', 'b-c', 'd']));
  });

  it('the stylesheet styles each selector once and sets no property twice in a rule', () => {
    expect(duplicates(ADMIN_CSS)).toEqual([]);
    expect(duplicates('.a{x:1;y:2;x:3}@media (z){.a{x:4}}.a{y:1}')).toEqual(['.a x', '.a']);
  });
});
