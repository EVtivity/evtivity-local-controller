// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { z } from 'zod';
import type { ImplementationStatement } from '../is/types.js';
import { KIND_QUOTES, REQUIREMENT_ROWS, type RowApplicability } from '../requirements/oca-v1.0.js';
import { partlyReason } from '../requirements/partly.js';
import type { CaseDefinition, Mode, RunResult, Status } from './types.js';

/** The suite id of the results files. */
export const SUITE_ID = 'evtivity-lc-oca-local-controllers-v1.0';

/** The edition of the note the suite tests; the SHA-256 lets a reader check the PDF. */
export const SPEC = {
  title: 'Local Controllers in OCPP 2.x',
  publisher: 'Open Charge Alliance',
  version: '1.0',
  date: '2026-12-01',
  license: 'CC BY-ND 4.0',
  pdfSha256: '40afebb69c3b04f4c6e5685f7b57045b566fba1fb6ec4ffa945b48d547637fd9',
} as const;

const status = z.enum(['Passed', 'NotApplicable', 'Pending', 'Failed']);
/** A requirement has one more status: every case passed, but the controller meets it in part. */
const requirementStatus = z.enum(['Passed', 'PartlyMet', 'NotApplicable', 'Pending', 'Failed']);
const count = z.int().min(0);
const counts = z.strictObject({
  Passed: count,
  NotApplicable: count,
  Pending: count,
  Failed: count,
});
const notApplicable = z.strictObject({ item: z.string(), reason: z.string(), quote: z.string() });

const run = z.strictObject({
  mode: z.enum(['evtivity', 'universal']),
  version: z.enum(['2.1', '2.0.1', '1.6']),
  profile: z.union([z.literal(2), z.literal(3)]),
  platform: z.string(),
  status,
  extension: z.boolean(),
  durationMs: z.int().min(0),
  steps: z.array(
    z.strictObject({
      n: z.int(),
      expected: z.string(),
      actual: z.string(),
      status: z.enum(['Passed', 'Failed', 'NotApplicable']),
    }),
  ),
  violations: z.array(
    z.strictObject({
      connection: z.string(),
      direction: z.enum(['toLc', 'fromLc']),
      frame: z.string(),
      problem: z.string(),
    }),
  ),
  message: z.string().optional(),
  notApplicable: notApplicable.optional(),
});

/** The results file of one mode, also published as results.schema.json. */
export const resultsSchema = z.strictObject({
  suite: z.literal(SUITE_ID),
  spec: z.strictObject({
    title: z.string(),
    publisher: z.string(),
    version: z.string(),
    date: z.string(),
    license: z.string(),
    pdfSha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  mode: z.enum(['evtivity', 'universal']),
  controller: z.strictObject({
    version: z.string(),
    commit: z.string(),
    tag: z.string().optional(),
    image: z.string(),
    imageDigests: z.record(z.string(), z.string()),
    indexDigest: z.string().optional(),
  }),
  runner: z.strictObject({ version: z.string(), contentHash: z.string() }),
  schemas: z.strictObject({ '@evtivity/ocpp-protocol': z.string() }),
  runDate: z.iso.datetime(),
  ci: z.strictObject({ runUrl: z.string().optional() }),
  implementationStatement: z.array(
    z.strictObject({
      id: z.string(),
      description: z.string(),
      supported: z.boolean(),
      reason: z.string().optional(),
      value: z.union([z.string(), z.number(), z.array(z.string())]).optional(),
    }),
  ),
  requirements: z.array(
    z.strictObject({
      id: z.string(),
      where: z.string(),
      kind: z.string(),
      cases: z.array(z.string()),
      status: requirementStatus,
      /** Why it is only partly met, with status PartlyMet. */
      partlyMet: z.string().optional(),
      notApplicable: notApplicable.optional(),
      note: z.string().optional(),
    }),
  ),
  results: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      module: z.string(),
      requirements: z.array(z.string()),
      /** The worst v1.0 run (Failed over Pending over Passed); NotApplicable when not run. */
      status,
      /** The worst extension run (OCPP 1.6 runs, TC_LC_F_05), when the case has one. */
      extensionStatus: status.optional(),
      runs: z.array(run),
    }),
  ),
  /** Cases of v1.0, extension runs, and the requirements with their own Partly met count. */
  summary: z.strictObject({
    v1: counts,
    extension: counts,
    requirements: counts.extend({ PartlyMet: count }),
  }),
});

export type ResultsFile = z.infer<typeof resultsSchema>;

const RANK: Record<Status, number> = { Failed: 3, Pending: 2, Passed: 1, NotApplicable: 0 };

/** The published status of a set of runs: the worst; NotApplicable when none ran. */
export function worst(statuses: readonly Status[]): Status {
  let out: Status = 'NotApplicable';
  for (const s of statuses) if (RANK[s] > RANK[out]) out = s;
  return out;
}

type RequirementResult = ResultsFile['requirements'][number];

/** The status of a requirement from its cases: Partly met only when they pass and it is listed. */
export function requirementResult(
  id: string,
  mode: Mode,
  cases: readonly Status[],
): Pick<RequirementResult, 'status' | 'partlyMet'> {
  const status = worst(cases);
  const reason = status === 'Passed' ? partlyReason(id, mode) : undefined;
  return reason === undefined ? { status } : { status: 'PartlyMet', partlyMet: reason };
}

export function requirementCounts(
  rows: readonly Pick<RequirementResult, 'status'>[],
): ResultsFile['summary']['requirements'] {
  const out = { ...emptyCounts(), PartlyMet: 0 };
  for (const r of rows) out[r.status]++;
  return out;
}

export function emptyCounts(): Record<Status, number> {
  return { Passed: 0, NotApplicable: 0, Pending: 0, Failed: 0 };
}

export interface ResultsMeta {
  mode: Mode;
  controller: ResultsFile['controller'];
  runner: ResultsFile['runner'];
  schemasVersion: string;
  runDate: string;
  runUrl?: string;
}

/** Builds the results file of a mode from the runs of every case. */
export function buildResults(
  meta: ResultsMeta,
  is: ImplementationStatement,
  cases: readonly CaseDefinition[],
  runs: ReadonlyMap<string, RunResult[]>,
): ResultsFile {
  const results = cases.map((def) => {
    const list = runs.get(def.id) ?? [];
    const v1 = list.filter((r) => !r.extension).map((r) => r.status);
    const ext = list.filter((r) => r.extension).map((r) => r.status);
    return {
      id: def.id,
      name: def.name,
      module: def.module,
      requirements: def.requirements.map((r) => r.id),
      status: def.extension === true ? 'NotApplicable' : worst(v1),
      ...(ext.length > 0 ? { extensionStatus: worst(ext) } : {}),
      runs: list,
    };
  });
  const byId = new Map(results.map((r) => [r.id, r]));
  const requirements = REQUIREMENT_ROWS.map((row) => {
    const applicability: RowApplicability = row[meta.mode];
    const covered = row.cases.map((c) => byId.get(c)?.status ?? 'Pending');
    const base = { id: row.id, where: row.where, kind: row.kind, cases: [...row.cases] };
    if (applicability.status === 'na') {
      const item = applicability.item;
      const isEntry = is.items.find((i) => i.id === item);
      return {
        ...base,
        status: 'NotApplicable' as const,
        notApplicable: {
          item,
          reason:
            item === 'kind'
              ? `${row.kind}: not a duty of the Local Controller.`
              : (isEntry?.reason ?? item),
          quote: KIND_QUOTES[row.id] ?? '',
        },
      };
    }
    if (applicability.status === 'mixed') {
      return {
        ...base,
        ...requirementResult(row.id, meta.mode, covered),
        note: applicability.note,
      };
    }
    return { ...base, ...requirementResult(row.id, meta.mode, covered) };
  });
  const v1 = emptyCounts();
  const extension = emptyCounts();
  cases.forEach((def, i) => {
    const r = results[i];
    if (r === undefined) return;
    if (def.extension !== true) v1[r.status]++;
    if (r.extensionStatus !== undefined) extension[r.extensionStatus]++;
  });
  return resultsSchema.parse({
    suite: SUITE_ID,
    spec: SPEC,
    mode: meta.mode,
    controller: meta.controller,
    runner: meta.runner,
    schemas: { '@evtivity/ocpp-protocol': meta.schemasVersion },
    runDate: meta.runDate,
    ci: meta.runUrl === undefined ? {} : { runUrl: meta.runUrl },
    implementationStatement: is.items.map((i) => ({
      ...i,
      ...(Array.isArray(i.value) ? { value: [...(i.value as string[])] } : {}),
    })),
    requirements,
    results,
    summary: { v1, extension, requirements: requirementCounts(requirements) },
  });
}

/** The JSON schema of the results file (`conformance/results.schema.json`). */
export function resultsJsonSchema(): unknown {
  return z.toJSONSchema(resultsSchema, { target: 'draft-2020-12' });
}
