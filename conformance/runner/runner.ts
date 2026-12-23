// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { ImplementationStatement } from '../is/types.js';
import { runVariant } from './executor.js';
import type {
  CaseDefinition,
  Mode,
  ModuleId,
  OcppVersion,
  RunResult,
  RunVariant,
  SecurityProfile,
} from './types.js';

export interface RunFilters {
  versions?: readonly OcppVersion[];
  modules?: readonly ModuleId[];
  /** Case id pattern. */
  filter?: RegExp;
  /** Leave out extension runs (OCPP 1.6, TC_LC_F_05). */
  noExtension?: boolean;
}

/** Every variant of a case in a mode: per station version and security profile. */
export function variantsOf(def: CaseDefinition, mode: Mode, f: RunFilters = {}): RunVariant[] {
  const out: RunVariant[] = [];
  for (const version of def.versions) {
    if (f.versions !== undefined && !f.versions.includes(version)) continue;
    if (f.noExtension === true && (version === '1.6' || def.extension === true)) continue;
    for (const profile of def.profiles ?? ([2] as SecurityProfile[])) {
      out.push({ mode, version, profile });
    }
  }
  return out;
}

/** The cases the filters select. */
export function selectCases(cases: readonly CaseDefinition[], f: RunFilters): CaseDefinition[] {
  return cases.filter(
    (c) =>
      (f.modules === undefined || f.modules.includes(c.module)) &&
      (f.filter === undefined || f.filter.test(c.id)),
  );
}

/** The CLI line of a run, like OCTT's `[PASS] id (version)`, with the mode. */
export function runLine(def: CaseDefinition, r: RunResult): string {
  const tag = { Passed: 'PASS', Failed: 'FAIL', Pending: 'PEND', NotApplicable: 'N/A ' }[r.status];
  const ext = r.extension ? ' ext' : '';
  const why = r.message === undefined ? '' : ` - ${r.message.split('\n')[0] ?? ''}`;
  return `[${tag}] ${def.id} ${r.mode} ${r.version} p${String(r.profile)}${ext} (${(r.durationMs / 1000).toFixed(1)} s)${why}`;
}

/**
 * Runs the selected cases of a mode with bounded concurrency (8 at once, each
 * with its own container, CSMS and stations on ephemeral ports). Not applicable variants resolve
 * at once. Returns the runs per case id.
 */
export async function runSuite(o: {
  mode: Mode;
  is: ImplementationStatement;
  cases: readonly CaseDefinition[];
  filters?: RunFilters;
  concurrency?: number;
  platform: string;
  onResult?: (def: CaseDefinition, r: RunResult) => void;
  log?: (caseId: string, line: string) => void;
}): Promise<Map<string, RunResult[]>> {
  const filters = o.filters ?? {};
  const jobs: { def: CaseDefinition; variant: RunVariant }[] = [];
  for (const def of selectCases(o.cases, filters)) {
    for (const variant of variantsOf(def, o.mode, filters)) jobs.push({ def, variant });
  }
  // Longest first: the run ends when its longest case ends.
  jobs.sort((a, b) => b.def.budgetMs(b.variant) - a.def.budgetMs(a.variant));
  const runs = new Map<string, RunResult[]>();
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const job = jobs[next++];
      if (job === undefined) return;
      const result = await runVariant(job.def, job.variant, o.is, o.platform, (line) =>
        o.log?.(job.def.id, line),
      );
      runs.set(job.def.id, [...(runs.get(job.def.id) ?? []), result]);
      o.onResult?.(job.def, result);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.concurrency ?? 8) }, () => worker()));
  return runs;
}
