// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * The state model (plan 10.2): the budget and the limit records are read only through
 * `zoneBudgetKw()` and the record state functions, and written only by the store's writers.
 * Identifiers and table names that reach the raw fields, and the only files that may hold them.
 */
export const STATE_FIELDS = [
  'readZoneRecords',
  'writeZoneRecords',
  'readBudgetRecord',
  'writeBudgetRecord',
  'zone_records',
  'budget_record',
] as const;

/** Files (relative to the repository root) allowed to reach the raw fields. */
export const STATE_FIELD_OWNERS = [
  // The store's writers and the worker protocol that carries their calls.
  'src/store/schema.ts',
  'src/store/core.ts',
  'src/store/protocol.ts',
  // The two state functions of plan 10.2, added with Tasks 5.2 and 5.3.
  'src/load-balancer/zone-budget.ts',
  'src/load-balancer/zone-records.ts',
] as const;

/**
 * The credentials cache (conformance fixes, safety spec K2): only `CredentialsCache` reads or
 * writes the credentials table, so a drop fences every write and every read (K1).
 */
export const CREDENTIAL_FIELDS = [
  'getCredential',
  'putCredential',
  'deleteCredential',
  'deleteCredentialsAcceptedBefore',
  'maxCredentialAttempt',
] as const;

export const CREDENTIAL_FIELD_OWNERS = [
  'src/store/schema.ts',
  'src/store/core.ts',
  'src/store/protocol.ts',
  'src/credentials-cache/index.ts',
] as const;

/** `<file> reads <field>` for every identifier, property or string naming a raw field. */
export function stateFieldFindings(files: string[], root: string): string[] {
  return fieldFindings(files, root, STATE_FIELDS, STATE_FIELD_OWNERS);
}

/** `<file> reads <field>` for the credential table's store calls outside their owners. */
export function credentialFieldFindings(files: string[], root: string): string[] {
  return fieldFindings(files, root, CREDENTIAL_FIELDS, CREDENTIAL_FIELD_OWNERS);
}

function fieldFindings(
  files: string[],
  root: string,
  fieldList: readonly string[],
  ownerList: readonly string[],
): string[] {
  const owners = new Set<string>(ownerList);
  const fields = new Set<string>(fieldList);
  const findings: string[] = [];
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (owners.has(rel) || rel.endsWith('.test.ts')) continue;
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node): void => {
      let text: string | undefined;
      if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) text = node.text;
      else if (ts.isStringLiteralLike(node)) {
        text = [...fields].find((f) => node.text.includes(f));
      }
      if (text !== undefined && fields.has(text)) findings.push(`${rel} reads ${text}`);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...new Set(findings)];
}
