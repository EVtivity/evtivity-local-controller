// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOGO_SVG } from './logo.js';

const ROOT = join(import.meta.dirname, '../..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('admin page logo (review Low 1)', () => {
  it('is the real EVtivity mark, byte for byte the assets file', () => {
    expect(LOGO_SVG).toBe(readFileSync(join(ROOT, 'assets/evtivity-logo.svg'), 'utf8'));
  });

  it('needs no file beside the build: no controller source reads assets/ at run time', () => {
    const readers = sources(join(ROOT, 'src')).filter((f) =>
      readFileSync(f, 'utf8').includes('assets/'),
    );
    expect(readers.map((f) => f.slice(ROOT.length + 1))).toEqual(['src/admin/logo.ts']);
  });
});
