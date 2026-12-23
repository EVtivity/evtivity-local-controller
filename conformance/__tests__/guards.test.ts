// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generatedDocs } from '../docs.js';
import { CONTENT_HASH, contentHash, RUNNER_VERSION, VERSION_HISTORY } from '../runner/version.js';

const ROOT = resolve(import.meta.dirname, '..', '..');
const SUITE = join(ROOT, 'conformance');
const PKI = 'src/testing/pki.ts';

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => join(e.parentPath, e.name));
}

/** Module specifiers of static and dynamic imports and re-exports. */
export function specifiers(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/g))
    out.push(m[1] ?? '');
  for (const m of source.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1] ?? '');
  for (const m of source.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm)) out.push(m[1] ?? '');
  return out;
}

/** The files under src/ a suite file imports, relative to the repository root. */
export function srcImports(file: string, source: string): string[] {
  return specifiers(source)
    .filter((s) => s.startsWith('.'))
    .map((s) =>
      relative(ROOT, resolve(dirname(file), s))
        .split(sep)
        .join('/')
        .replace(/\.js$/, '.ts'),
    )
    .filter((p) => p.startsWith('src/'));
}

describe('black-box guard', () => {
  it('no suite file imports from src/ except the test PKI', () => {
    // This file's own examples name src/ paths on purpose; it imports none.
    const found = tsFiles(SUITE)
      .filter((f) => f !== import.meta.filename)
      .flatMap((f) =>
        srcImports(f, readFileSync(f, 'utf8'))
          .filter((p) => p !== PKI)
          .map((p) => `${relative(ROOT, f)} imports ${p}`),
      );
    expect(found).toEqual([]);
  });

  it('catches an import of controller code (mutation check of the guard)', () => {
    const file = join(SUITE, 'cases', 'X.ts');
    expect(srcImports(file, "import { x } from '../../src/bridge/session.js';")).toEqual([
      'src/bridge/session.ts',
    ]);
    expect(srcImports(file, "const m = await import('../../src/lib/keys.js');")).toEqual([
      'src/lib/keys.ts',
    ]);
    expect(srcImports(file, "export { y } from '../../src/testing/pki.js';")).toEqual([PKI]);
  });

  it('the test PKI imports only Node built-ins', () => {
    const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
    const imports = specifiers(readFileSync(join(ROOT, PKI), 'utf8'));
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((s) => !builtins.has(s))).toEqual([]);
  });
});

describe('results schema', () => {
  it('matches its source', async () => {
    const file = join('conformance', 'results.schema.json');
    const docs = await generatedDocs(ROOT);
    expect(readFileSync(join(ROOT, file), 'utf8'), 'run npx tsx conformance/docs.ts').toBe(
      docs[file],
    );
  });
});

describe('runner version', () => {
  it('each published version is a unique semver', () => {
    const versions = VERSION_HISTORY.map((e) => e.version);
    expect(new Set(versions).size).toBe(versions.length);
    for (const v of versions) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    expect(RUNNER_VERSION).toBe(versions.at(-1));
  });

  it('the suite content matches the hash of the current version (a change needs a version bump)', () => {
    expect(contentHash(ROOT), 'run npx tsx conformance/runner/stamp.ts <next version>').toBe(
      CONTENT_HASH,
    );
  });
});
