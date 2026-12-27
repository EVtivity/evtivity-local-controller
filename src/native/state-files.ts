// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { isReleaseVersion } from '../firmware/native-location.js';
import { errorCode, readJson, writeAtomic } from './fs-safe.js';
import type { NativePaths } from './paths.js';

/**
 * The files the updater and the launcher share, with their only readers and writers (safety spec
 * 9.2; a source guard fails on any other use of these names):
 *
 * - `active.json`: the release the launcher runs. Written by the updater, read by the launcher.
 * - `state.json`: the updater's own progress.
 * - `stage.json`: a package upgrade that waits for its turn. Written by `stage-package`.
 * - `store-refused.json` in the update folder: the release that cannot run on this store, and why.
 *   Written by the launcher, which may write only there; the most it can cause is a rollback.
 */
const ACTIVE = 'active.json';
const STATE = 'state.json';
const STAGE = 'stage.json';
const REFUSED = 'store-refused.json';
/** The marker of a release folder whose content was checked; its last file, so it is complete. */
const COMPLETE = '.complete';

const releaseSchema = z.strictObject({
  version: z.string().refine(isReleaseVersion),
  dir: z.string().min(1),
});
/** A checked release folder. */
export type Release = z.infer<typeof releaseSchema>;

const activeSchema = releaseSchema.extend({
  /** What ran before: the launcher starts it when it cannot copy the store. */
  previous: releaseSchema.optional(),
  /** Set by a rollback: only then may the launcher put the store copy back. */
  rollback: z.literal(true).optional(),
});
export type Active = z.infer<typeof activeSchema>;

const requestStateSchema = z.strictObject({
  requestId: z.int().nonnegative(),
  phase: z.enum(['fetching', 'verified', 'done']),
  /** Attempts made so far, and when the next one is due. */
  attempts: z.int().nonnegative(),
  retryAtMs: z.number(),
  release: releaseSchema.optional(),
});
export type RequestState = z.infer<typeof requestStateSchema>;

const switchSchema = z.strictObject({
  /** The CSMS request it serves; null for a package upgrade. */
  requestId: z.int().nonnegative().nullable(),
  phase: z.enum(['installing', 'rollingBack']),
  target: releaseSchema,
  previous: releaseSchema,
  /** How long the updater watched this phase without a good end. Never a time of day (I3). */
  watchedMs: z.number().nonnegative(),
  /** Why it goes back, when the launcher said so. */
  reason: z.literal('StoreCopy').optional(),
});
export type Switch = z.infer<typeof switchSchema>;

const stateSchema = z.strictObject({
  request: requestStateSchema.nullable(),
  switch: switchSchema.nullable(),
  /** How the last switch ended, for `evtivity-lc status`. */
  last: z.strictObject({ version: z.string(), result: z.string(), atMs: z.number() }).nullable(),
});
export type UpdaterState = z.infer<typeof stateSchema>;

export const EMPTY_STATE: UpdaterState = { request: null, switch: null, last: null };

/** True for a folder directly below one of the two release roots that carries the marker (I1). */
export async function isCompleteRelease(paths: NativePaths, release: Release): Promise<boolean> {
  if (![paths.packageReleases, paths.releases].includes(dirname(release.dir))) return false;
  // Temporary folders start with a dot.
  if (basename(release.dir).startsWith('.')) return false;
  try {
    return (
      (await lstat(release.dir)).isDirectory() &&
      (await lstat(join(release.dir, COMPLETE))).isFile()
    );
  } catch {
    return false;
  }
}

/** Marks a release folder complete: called once everything in it is checked and on the disk. */
export async function markComplete(dir: string, source: string): Promise<void> {
  await writeAtomic(join(dir, COMPLETE), `${source}\n`, 0o644);
}

/** The release to run, or null when the pointer is missing, unreadable or names no checked release. */
export async function readActive(paths: NativePaths): Promise<Active | null> {
  let value: unknown;
  try {
    value = await readJson(join(paths.updater, ACTIVE));
  } catch {
    return null;
  }
  const parsed = activeSchema.safeParse(value);
  if (!parsed.success || !(await isCompleteRelease(paths, parsed.data))) return null;
  return parsed.data;
}

/** Moves the pointer (I5): only to a complete release, only by an atomic rename. */
export async function writeActive(paths: NativePaths, active: Active): Promise<void> {
  if (!(await isCompleteRelease(paths, active))) {
    throw new Error(`${active.dir} is no complete release`);
  }
  await writeAtomic(join(paths.updater, ACTIVE), `${JSON.stringify(active)}\n`);
}

/** The updater's progress. Unreadable counts as empty: no switch is assumed (section 9.3). */
export async function readState(paths: NativePaths): Promise<UpdaterState> {
  const parsed = stateSchema.safeParse(await readJson(join(paths.updater, STATE)));
  return parsed.success ? parsed.data : EMPTY_STATE;
}

export async function writeState(paths: NativePaths, state: UpdaterState): Promise<void> {
  await writeAtomic(join(paths.updater, STATE), `${JSON.stringify(state)}\n`);
}

export async function readStage(paths: NativePaths): Promise<Release | null> {
  const parsed = releaseSchema.safeParse(await readJson(join(paths.updater, STAGE)));
  return parsed.success && (await isCompleteRelease(paths, parsed.data)) ? parsed.data : null;
}

export async function writeStage(paths: NativePaths, release: Release): Promise<void> {
  // Written by root, read by the updater.
  await writeAtomic(join(paths.updater, STAGE), `${JSON.stringify(release)}\n`, 0o644);
}

export async function clearStage(paths: NativePaths): Promise<void> {
  await rm(join(paths.updater, STAGE), { force: true });
}

const refusedSchema = z.object({
  dir: z.string(),
  /** The store is newer than the release knows, or it could not be copied before the first start. */
  why: z.enum(['schema', 'copy']),
});
export type Refused = z.infer<typeof refusedSchema>;

/** Says that waiting does not help: this release cannot run on this store. */
export async function writeRefused(
  paths: NativePaths,
  release: Release,
  why: Refused['why'],
): Promise<void> {
  await writeAtomic(join(paths.spool, REFUSED), `${JSON.stringify({ dir: release.dir, why })}\n`);
}

/** The same from a container, which has no launcher: its host updater reads the reason. */
export async function writeImageRefused(spoolDir: string, why: Refused['why']): Promise<void> {
  await writeAtomic(join(spoolDir, REFUSED), `${JSON.stringify({ dir: 'image', why })}\n`);
}

export async function readRefused(paths: NativePaths): Promise<Refused | null> {
  const parsed = refusedSchema.safeParse(
    await readJson(join(paths.spool, REFUSED)).catch(() => null),
  );
  return parsed.success ? parsed.data : null;
}

/** Before an install: an earlier try of the same release says nothing about this one. */
export async function clearRefused(paths: NativePaths): Promise<void> {
  await rm(join(paths.spool, REFUSED), { force: true });
}

/** Deletes the release folders below `root` that are not in `keep`, unfinished ones included. */
export async function pruneReleases(root: string, keep: (Release | undefined)[]): Promise<void> {
  const kept = new Set(keep.map((r) => r?.dir));
  const names = await readdir(root).catch((err: unknown) => {
    // Nothing was ever downloaded.
    if (errorCode(err) === 'ENOENT') return [];
    throw err;
  });
  for (const name of names) {
    const dir = join(root, name);
    if (!kept.has(dir)) await rm(dir, { recursive: true, force: true });
  }
}
