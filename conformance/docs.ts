// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The test case documents, the requirement matrix page and the results JSON schema, generated from
// the case definitions so the published documents and the runnable cases never drift:
//   npx tsx conformance/docs.ts [--out <dir>]
// writes docs/conformance/test-cases/*.md, docs/conformance/oca-v1.0.md, the implementation
// statement and conformance/results.schema.json under <dir> (default: the repository). The release
// publishes the documents with its results.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { format, resolveConfig } from 'prettier';
import { ALL_CASES } from './cases/index.js';
import { EVTIVITY_IS } from './is/evtivity.js';
import type { ImplementationStatement } from './is/types.js';
import { UNIVERSAL_IS } from './is/universal.js';
import { KIND_QUOTES, REQUIREMENT_ROWS, type RowApplicability } from './requirements/oca-v1.0.js';
import { PARTLY_MET, partlyReason } from './requirements/partly.js';
import { resultsJsonSchema, SPEC } from './runner/results.js';
import {
  MODES,
  MODULE_NAMES,
  type CaseDefinition,
  type Mode,
  type ModuleId,
} from './runner/types.js';

/** The file of each module's case documents. */
export const MODULE_FILES: Record<ModuleId, string> = {
  A: 'A-own-connection.md',
  B: 'B-online-relay.md',
  C: 'C-offline-admission.md',
  D: 'D-cached-credentials-profile-3.md',
  E: 'E-offline.md',
  F: 'F-restoring.md',
  G: 'G-load-balancing.md',
  H: 'H-local-authorization.md',
  I: 'I-proxy.md',
};

const IS: Record<Mode, ImplementationStatement> = {
  evtivity: EVTIVITY_IS,
  universal: UNIVERSAL_IS,
};

/** Escapes a table cell. */
function cell(text: string | undefined): string {
  return (text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function applicabilityText(def: CaseDefinition, mode: Mode): string {
  const a = def.applicability(mode, IS[mode]);
  return a.applies ? 'Applies' : `Not applicable (${a.item}): ${a.reason} Note: "${a.quote}"`;
}

function caseSection(def: CaseDefinition): string {
  const d = def.doc;
  const lines: string[] = [];
  lines.push(`## ${def.id} ${def.name}`, '');
  lines.push('| Field | Value |', '| --- | --- |');
  lines.push(`| Test case id | ${def.id} |`);
  lines.push(`| Name | ${cell(def.name)} |`);
  lines.push(`| Module | ${def.module} ${MODULE_NAMES[def.module]} |`);
  lines.push(
    `| Requirements | ${def.requirements.map((r) => `${r.id} (${r.section}, p. ${r.page})`).join('; ')} |`,
  );
  lines.push(`| Purpose | ${cell(d.purpose)} |`);
  lines.push(
    `| Station versions | ${def.versions.map((v) => (v === '1.6' ? '1.6 (extension)' : v)).join(', ')} |`,
  );
  lines.push(`| Security profiles | ${(def.profiles ?? [2]).map((p) => String(p)).join(', ')} |`);
  if (def.extension === true) lines.push('| Scope | Extension: outside v1.0, informative |');
  lines.push(`| EVtivity mode | ${cell(applicabilityText(def, 'evtivity'))} |`);
  lines.push(`| Universal mode | ${cell(applicabilityText(def, 'universal'))} |`);
  lines.push('');
  lines.push('### Before', '');
  const config =
    d.configuration === undefined
      ? 'None beyond the reusable state.'
      : typeof d.configuration === 'string'
        ? d.configuration
        : Object.entries(d.configuration)
            .map(([m, text]) => `${m === 'evtivity' ? 'EVtivity mode' : 'Universal mode'}: ${text}`)
            .join(' ');
  lines.push(`- Configuration: ${config}`);
  lines.push(`- Memory: ${d.prerequisites.length === 0 ? 'None.' : d.prerequisites.join(' ')}`);
  lines.push(
    `- Reusable state: ${d.reusableStates === undefined || d.reusableStates.length === 0 ? 'None.' : d.reusableStates.join(', ')}`,
  );
  lines.push('', '### Scenario', '');
  lines.push('| Step | CSMS | Local Controller | Charging Station | Expected result |');
  lines.push('| --- | --- | --- | --- | --- |');
  d.steps.forEach((s, i) => {
    lines.push(
      `| ${String(i + 1)} | ${cell(s.csms)} | ${cell(s.lc)} | ${cell(s.station)} | ${cell(s.expected)} |`,
    );
  });
  lines.push('', '### Validations', '');
  lines.push(
    '- Every frame on every connection of the case passes the strict OCPP schema of its version (no extra property, no type coercion).',
  );
  lines.push('- A forwarded request or response keeps its action and payload.');
  for (const v of d.validations ?? []) lines.push(`- ${v}`);
  lines.push('', '### Post scenario validations', '');
  lines.push(
    `- The run ends within its time budget (${String(Math.round(def.budgetMs({ mode: 'evtivity', version: def.versions[0] ?? '2.1', profile: 2 }) / 1000))} s in EVtivity mode, ${String(Math.round(def.budgetMs({ mode: 'universal', version: def.versions[0] ?? '2.1', profile: 2 }) / 1000))} s in Universal mode) plus 50 percent.`,
  );
  if (d.notes !== undefined && d.notes.length > 0) {
    lines.push('', '### Notes', '');
    for (const n of d.notes) lines.push(`- ${n}`);
  }
  lines.push('');
  return lines.join('\n');
}

/** The Markdown of one module's case documents. */
export function moduleDoc(module: ModuleId, cases: readonly CaseDefinition[]): string {
  const list = cases.filter((c) => c.module === module);
  const head = [
    `# Module ${module}: ${MODULE_NAMES[module]}`,
    '',
    `Test cases of the EVtivity Local Controller conformance suite for the OCA Application Note "${SPEC.title}" v${SPEC.version} (${SPEC.date}). Generated from \`conformance/cases/${module}/\` by \`npx tsx conformance/docs.ts\`; do not edit by hand. Statuses, reusable states and the implementation statement: [README](../README.md).`,
    '',
    list.length === 0 ? 'No case of this module is implemented yet.' : '',
  ];
  return `${[...head, ...list.map(caseSection)]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
}

function rowText(a: RowApplicability, is: ImplementationStatement): string {
  switch (a.status) {
    case 'applies':
      return 'applies';
    case 'na':
      return a.item === 'kind'
        ? 'N/A: not a controller duty'
        : `N/A (${a.item}: ${is.items.find((i) => i.id === a.item)?.reason ?? ''})`;
    case 'per':
      return `per ${a.item}`;
    case 'mixed':
      return a.note;
  }
}

const MODE_LABEL: Record<Mode, string> = {
  evtivity: 'EVtivity mode',
  universal: 'Universal mode',
};

/** One line per reason: the requirements only partly met in the same modes for it. */
function partlyLines(): string[] {
  const groups = new Map<string, string[]>();
  for (const [id, modes, reason] of PARTLY_MET) {
    const key = `(${modes.map((m) => MODE_LABEL[m]).join(', ')}): ${reason}`;
    groups.set(key, [...(groups.get(key) ?? []), id]);
  }
  return [...groups].map(([key, ids]) => `- ${ids.join(', ')} ${key}`);
}

/** The implementation statement of both modes, one table. */
export function statementDoc(): string {
  const text = (is: ImplementationStatement, id: string): string => {
    const i = is.items.find((x) => x.id === id);
    if (i === undefined) return '';
    const value = i.value === undefined ? '' : ` Value: ${[i.value].flat().join(', ')}.`;
    return `${i.supported ? 'Supported.' : 'Not supported.'}${value}${i.reason === undefined ? '' : ` ${i.reason}`}`;
  };
  const ids = EVTIVITY_IS.items.map((i) => i.id).sort();
  return [
    '# Implementation statement',
    '',
    'What the Local Controller supports in each mode. EVtivity mode works only with the EVtivity CSMS. A test case is Not applicable only through an item that is not supported. Generated from `conformance/is/` by `npx tsx conformance/docs.ts`; do not edit by hand.',
    '',
    '| Id | Item | EVtivity mode | Universal mode |',
    '| --- | --- | --- | --- |',
    ...ids.map(
      (id) =>
        `| ${id} | ${cell(EVTIVITY_IS.items.find((i) => i.id === id)?.description)} | ${MODES.map((m) => cell(text(IS[m], id))).join(' | ')} |`,
    ),
    '',
  ].join('\n');
}

/** The requirement matrix page. */
export function matrixDoc(): string {
  const lines = [
    `# OCA ${SPEC.title} v${SPEC.version}: requirement matrix`,
    '',
    `Every numbered requirement and LocalController variable of the note (${SPEC.publisher}, ${SPEC.date}, ${SPEC.license}, PDF SHA-256 \`${SPEC.pdfSha256}\`) and the test cases that cover it. Page numbers are the printed footer numbers. The IS items: [implementation statement](implementation-statement.md). Generated from \`conformance/requirements/oca-v1.0.ts\` by \`npx tsx conformance/docs.ts\`.`,
    '',
    '| Id | Section, page | Kind | Cases | EVtivity mode | Universal mode |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const row of REQUIREMENT_ROWS) {
    lines.push(
      `| ${cell(row.id)} | ${cell(row.where)} | ${cell(row.kind)} | ${cell(row.casesNote)} | ${MODES.map((m) => cell(`${rowText(row[m], IS[m])}${partlyReason(row.id, m) === undefined ? '' : '; partly met'}`)).join(' | ')} |`,
    );
  }
  if (PARTLY_MET.length > 0) {
    lines.push('', '## Partly met', '');
    lines.push(
      'When every case of these requirements passes, their status is Partly met, never Passed.',
      '',
      ...partlyLines(),
    );
  }
  lines.push('', '## Rows that are no controller duty', '');
  for (const [id, quote] of Object.entries(KIND_QUOTES)) lines.push(`- ${id}: "${quote}"`);
  lines.push('');
  return lines.join('\n');
}

/** Every generated document, Prettier-formatted: path relative to the repository root, and content. */
export async function generatedDocs(root: string): Promise<Record<string, string>> {
  const raw: Record<string, string> = {};
  for (const [m, file] of Object.entries(MODULE_FILES)) {
    raw[join('docs', 'conformance', 'test-cases', file)] = moduleDoc(m as ModuleId, ALL_CASES);
  }
  raw[join('docs', 'conformance', 'oca-v1.0.md')] = matrixDoc();
  raw[join('docs', 'conformance', 'implementation-statement.md')] = statementDoc();
  raw[join('conformance', 'results.schema.json')] = JSON.stringify(resultsJsonSchema());
  const out: Record<string, string> = {};
  for (const [file, content] of Object.entries(raw)) {
    const options = (await resolveConfig(join(root, file))) ?? {};
    out[file] = await format(content, {
      ...options,
      parser: file.endsWith('.json') ? 'json' : 'markdown',
    });
  }
  return out;
}

if (import.meta.filename === process.argv[1]) {
  const root = join(import.meta.dirname, '..');
  const { values } = parseArgs({ options: { out: { type: 'string', default: root } } });
  const docs = await generatedDocs(root);
  for (const [file, content] of Object.entries(docs)) {
    const target = join(values.out, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  console.log(`wrote ${String(Object.keys(docs).length)} documents`);
}
