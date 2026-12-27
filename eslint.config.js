// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Type-aware lint runs on the TypeScript 6 API: the `typescript` dependency is an alias of
// @typescript/typescript6, because TypeScript 7.0 ships no compiler API. tsc 7.0.2 (the
// `@typescript/native` alias) does the type check. Plan section 7.10, decision F17.
import eslint from '@eslint/js';
import { defineConfig } from 'eslint/config';
import prettier from 'eslint-config-prettier';
import headers from 'eslint-plugin-headers';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: ['node_modules/', 'dist/', 'coverage/', 'packaging/out/'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  prettier,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            'eslint.config.js',
            'vitest.config.ts',
            'vitest.integration.config.ts',
            'vitest.load.config.ts',
            'packaging/*.mjs',
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.ts', '**/*.js', '**/*.mjs'],
    plugins: { headers },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'all' },
      ],
      'headers/header-format': [
        'error',
        {
          source: 'string',
          style: 'line',
          content:
            'Copyright (c) 2026-2027 EVtivity. All rights reserved.\nSPDX-License-Identifier: BUSL-1.1',
          trailingNewlines: 2,
        },
      ],
    },
  },
  // The content hash of conformance/ fixes the suite version, so its headers take the new year only
  // with the next suite version: both forms are accepted there until then.
  {
    files: ['conformance/**/*.ts'],
    rules: {
      'headers/header-format': [
        'error',
        {
          source: 'string',
          style: 'line',
          content:
            'Copyright (c) (years) EVtivity. All rights reserved.\nSPDX-License-Identifier: BUSL-1.1',
          patterns: { years: { pattern: '2026(-2027)?', defaultValue: '2026-2027' } },
          trailingNewlines: 2,
        },
      ],
    },
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    extends: [tseslint.configs.disableTypeChecked],
    // Node's own globals.
    rules: { 'no-undef': 'off' },
  },
);
