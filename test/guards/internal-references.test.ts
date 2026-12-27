// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Texts a user reads (log messages, errors, the admin page, the README files and the example unit)
// name no internal plan section, decision or review finding. OCA and OCPP requirement ids
// (LC.015, A00.FR.421) are public and stay. Code comments may name internal ones.

import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../..');
const INTERNAL =
  /\bLCD-\d+|\b[DFMU]\d{1,2}\b|\bplan (?:\d|[A-Z]\d|[Tt]ask)|safety spec|owner decision/;
const FILES = [
  'README.md',
  'SECURITY.md',
  'CONTRIBUTING.md',
  ...globSync('docker/updater/*.{md,service,path,timer,rules,example}', { cwd: ROOT }),
];

/** The string and template texts of a source file that hold an internal reference. */
function internalTexts(file: string, source: string): string[] {
  const findings: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddleOrTemplateTail(node)) &&
      INTERNAL.test(node.text)
    ) {
      findings.push(`${file}: ${node.text.slice(0, 80)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  return findings;
}

describe('internal references', () => {
  it('no text of the controller holds one', () => {
    // The logo is SVG path data, not text.
    const sources = globSync('src/**/*.ts', { cwd: ROOT }).filter(
      (f) => !/\.test\.ts$|^src\/testing\/|logo\.ts$/.test(f),
    );
    expect(sources.length).toBeGreaterThan(50);
    expect(
      sources.flatMap((f) => internalTexts(f, readFileSync(path.join(ROOT, f), 'utf8'))),
    ).toEqual([]);
  });

  it('no README or gateway file holds one', () => {
    expect(FILES.length).toBeGreaterThan(8);
    expect(FILES.filter((f) => INTERNAL.test(readFileSync(path.join(ROOT, f), 'utf8')))).toEqual(
      [],
    );
  });

  it('finds one in a text, not in a comment', () => {
    const source = '// plan 7.1, D9\nthrow new Error(`the ${what} is not encrypted (D9)`);';
    expect(internalTexts('x.ts', source)).toEqual(['x.ts:  is not encrypted (D9)']);
  });
});
