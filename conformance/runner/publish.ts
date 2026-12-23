// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Release steps of the results files:
//   npx tsx conformance/runner/publish.ts merge --out <file> [--index-digest <d>] [--tag <t>] <files...>
//     merges one mode's per-platform files into the published file of that mode;
//   npx tsx conformance/runner/publish.ts gate --stable <files...>
//   npx tsx conformance/runner/publish.ts gate --previous <dir> <files...>
//     the release gate: a stable release needs zero Failed and zero Pending v1.0
//     cases in every file; a prerelease needs no case that was Passed in the previous release's
//     file of the same mode and is not Passed now. A Partly met requirement never blocks.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  emptyCounts,
  requirementCounts,
  requirementResult,
  resultsSchema,
  worst,
  type ResultsFile,
} from './results.js';

/** Merges results files of one mode (one per platform) into one: runs joined, statuses again. */
export function mergeResults(
  files: readonly ResultsFile[],
  extra: { indexDigest?: string; tag?: string } = {},
): ResultsFile {
  const first = files[0];
  if (first === undefined) throw new Error('nothing to merge');
  for (const f of files) {
    if (f.mode !== first.mode) throw new Error(`mixed modes: ${first.mode} and ${f.mode}`);
    if (f.runner.contentHash !== first.runner.contentHash)
      throw new Error('different suite versions');
    if (f.controller.commit !== first.controller.commit)
      throw new Error('different controller commits');
  }
  const results = first.results.map((r) => {
    const runs = files.flatMap((f) => f.results.find((x) => x.id === r.id)?.runs ?? []);
    const v1 = runs.filter((x) => !x.extension).map((x) => x.status);
    const ext = runs.filter((x) => x.extension).map((x) => x.status);
    const { extensionStatus: _drop, ...rest } = r;
    return {
      ...rest,
      status: r.status === 'NotApplicable' && v1.length === 0 ? r.status : worst(v1),
      ...(ext.length > 0 ? { extensionStatus: worst(ext) } : {}),
      runs,
    };
  });
  const byId = new Map(results.map((r) => [r.id, r]));
  const requirements = first.requirements.map(({ partlyMet: _reason, ...row }) =>
    row.status === 'NotApplicable' && row.notApplicable !== undefined
      ? row
      : {
          ...row,
          ...requirementResult(
            row.id,
            first.mode,
            row.cases.map((c) => byId.get(c)?.status ?? 'Pending'),
          ),
        },
  );
  const v1 = emptyCounts();
  const extension = emptyCounts();
  for (const r of results) {
    // An extension case (TC_LC_F_05) has only extension runs and no v1.0 status.
    const extensionOnly =
      r.runs.length > 0 && r.runs.every((x) => x.extension) && r.status === 'NotApplicable';
    if (!extensionOnly) v1[r.status]++;
    if (r.extensionStatus !== undefined) extension[r.extensionStatus]++;
  }
  return resultsSchema.parse({
    ...first,
    controller: {
      ...first.controller,
      imageDigests: Object.assign({}, ...files.map((f) => f.controller.imageDigests)) as Record<
        string,
        string
      >,
      ...(extra.indexDigest === undefined ? {} : { indexDigest: extra.indexDigest }),
      ...(extra.tag === undefined ? {} : { tag: extra.tag }),
    },
    runDate:
      files
        .map((f) => f.runDate)
        .sort()
        .at(-1) ?? first.runDate,
    requirements,
    results,
    summary: { v1, extension, requirements: requirementCounts(requirements) },
  });
}

/** The release gate. Returns the problems; empty passes. */
export function gateProblems(
  files: readonly ResultsFile[],
  o: { stable: true } | { stable: false; previous: readonly ResultsFile[] },
): string[] {
  const problems: string[] = [];
  for (const f of files) {
    const platforms = Object.keys(f.controller.imageDigests).join(',');
    if (o.stable) {
      for (const r of f.results) {
        if (r.status === 'Failed' || r.status === 'Pending') {
          problems.push(`${f.mode} ${platforms}: ${r.id} is ${r.status}`);
        }
      }
      continue;
    }
    const before = o.previous.find((p) => p.mode === f.mode);
    if (before === undefined) continue;
    for (const r of f.results) {
      const was = before.results.find((x) => x.id === r.id)?.status;
      if (was === 'Passed' && r.status !== 'Passed') {
        problems.push(`${f.mode} ${platforms}: ${r.id} regressed from Passed to ${r.status}`);
      }
    }
  }
  return problems;
}

function load(file: string): ResultsFile {
  return resultsSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

if (import.meta.filename === process.argv[1]) {
  const [command, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      'index-digest': { type: 'string' },
      tag: { type: 'string' },
      stable: { type: 'boolean', default: false },
      previous: { type: 'string' },
    },
  });
  const files = positionals.map(load);
  if (command === 'merge') {
    if (values.out === undefined) throw new Error('merge needs --out');
    const merged = mergeResults(files, {
      ...(values['index-digest'] === undefined ? {} : { indexDigest: values['index-digest'] }),
      ...(values.tag === undefined ? {} : { tag: values.tag }),
    });
    writeFileSync(values.out, `${JSON.stringify(merged, null, 2)}\n`);
    const s = merged.summary.v1;
    const r = merged.summary.requirements;
    console.log(
      `${merged.mode}: Passed ${String(s.Passed)}, NA ${String(s.NotApplicable)}, Pending ${String(s.Pending)}, Failed ${String(s.Failed)}; requirements: Passed ${String(r.Passed)}, Partly met ${String(r.PartlyMet)}, NA ${String(r.NotApplicable)}, Pending ${String(r.Pending)}, Failed ${String(r.Failed)}`,
    );
  } else if (command === 'gate') {
    const previous =
      values.previous === undefined
        ? []
        : (['evtivity', 'universal'] as const).flatMap((m) => {
            try {
              return [load(join(values.previous ?? '', `conformance-${m}.json`))];
            } catch {
              return [];
            }
          });
    const problems = gateProblems(
      files,
      values.stable ? { stable: true } : { stable: false, previous },
    );
    for (const p of problems) console.log(`GATE ${p}`);
    console.log(problems.length === 0 ? 'gate passed' : `gate failed: ${String(problems.length)}`);
    process.exitCode = problems.length === 0 ? 0 : 1;
  } else {
    console.error('usage: publish.ts merge|gate ...');
    process.exitCode = 2;
  }
}
