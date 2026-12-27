// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import type { Active, Release, Switch, UpdaterState } from './state-files.js';
import { EMPTY_STATE } from './state-files.js';
import {
  INSTALL_WINDOW_MS,
  ROLLBACK_WINDOW_MS,
  decideStep,
  type UpdaterInputs,
  type UpdaterStep,
} from './updater-decide.js';

const NOW = 1_800_000_000_000;
const release = (version: string): Release => ({ version, dir: `/releases/${version}` });
const old = release('1.0.0');
const next = release('1.1.0');
const request = { requestId: 7, location: 'x', retries: 2, retryIntervalS: 60 };

const idle: UpdaterInputs = {
  nowMs: NOW,
  request: null,
  installFor: null,
  stage: null,
  active: old,
  runningVersion: null,
  sinceLastLookMs: 5_000,
  targetComplete: true,
  charging: 'unknown',
  refused: null,
};
const verified: UpdaterState = {
  ...EMPTY_STATE,
  request: { requestId: 7, phase: 'verified', attempts: 1, retryAtMs: 0, release: next },
};
const switching = (o: Partial<Switch> = {}): UpdaterState => ({
  ...verified,
  switch: {
    requestId: 7,
    phase: 'installing',
    target: next,
    previous: old,
    watchedMs: 1_000,
    ...o,
  },
});
const pointing = (r: Release): Active => ({ ...r });

const CASES: [string, UpdaterState, Partial<UpdaterInputs>, UpdaterStep][] = [
  ['nothing to do', EMPTY_STATE, {}, { do: 'nothing' }],
  ['a new request is fetched', EMPTY_STATE, { request }, { do: 'fetch', request, attempt: 1 }],
  [
    'a newer request replaces a fetched one (I4)',
    verified,
    { request: { ...request, requestId: 8 }, installFor: 7 },
    { do: 'fetch', request: { ...request, requestId: 8 }, attempt: 1 },
  ],
  [
    'a failed attempt waits for its retry',
    {
      ...EMPTY_STATE,
      request: { requestId: 7, phase: 'fetching', attempts: 1, retryAtMs: NOW + 1 },
    },
    { request },
    { do: 'nothing' },
  ],
  [
    'then runs the next attempt',
    { ...EMPTY_STATE, request: { requestId: 7, phase: 'fetching', attempts: 1, retryAtMs: NOW } },
    { request },
    { do: 'fetch', request, attempt: 2 },
  ],
  [
    'a retry far in the future is a clock that went back',
    {
      ...EMPTY_STATE,
      request: { requestId: 7, phase: 'fetching', attempts: 1, retryAtMs: NOW + 90_000_000 },
    },
    { request },
    { do: 'fetch', request, attempt: 2 },
  ],
  [
    'a finished request is not run again',
    { ...EMPTY_STATE, request: { requestId: 7, phase: 'done', attempts: 1, retryAtMs: 0 } },
    { request, installFor: 7 },
    { do: 'nothing' },
  ],
  ['I2 a verified request waits for the permission', verified, { request }, { do: 'nothing' }],
  [
    'I2 the permission of another request does not count',
    verified,
    { request, installFor: 6 },
    { do: 'nothing' },
  ],
  [
    'the permission installs the verified release',
    verified,
    { request, installFor: 7 },
    { do: 'install', requestId: 7, target: next },
  ],
  [
    'I2 a package waits while members charge',
    EMPTY_STATE,
    { stage: next, charging: 1 },
    { do: 'nothing' },
  ],
  [
    'I2 a package waits while the charging state is unknown',
    EMPTY_STATE,
    { stage: next, charging: 'unknown' },
    { do: 'nothing' },
  ],
  [
    'a package installs when none charges',
    EMPTY_STATE,
    { stage: next, charging: 0 },
    { do: 'install', requestId: null, target: next },
  ],
  [
    'a package installs when no controller runs',
    EMPTY_STATE,
    { stage: next, charging: 'down' },
    { do: 'install', requestId: null, target: next },
  ],
  [
    'a package older than the active version is dropped',
    EMPTY_STATE,
    { stage: release('0.9.0'), charging: 0 },
    { do: 'dropStage' },
  ],
  [
    'I4 a running switch comes before a new request and a package',
    switching(),
    {
      request: { ...request, requestId: 8 },
      stage: release('1.2.0'),
      charging: 0,
      active: pointing(next),
    },
    { do: 'watch', watchedMs: 6_000 },
  ],
  [
    'I3 the new version runs by itself',
    switching(),
    { active: pointing(next), runningVersion: '1.1.0' },
    { do: 'confirm' },
  ],
  [
    'I3 the old version still answering is no success',
    switching(),
    { active: pointing(next), runningVersion: '1.0.0' },
    { do: 'watch', watchedMs: 6_000 },
  ],
  [
    'I3 a version that runs is kept although the time is over',
    switching({ watchedMs: INSTALL_WINDOW_MS + 1_000 }),
    { active: pointing(next), runningVersion: '1.1.0' },
    { do: 'confirm' },
  ],
  [
    'I3 one pass before the end of the watched time',
    switching({ watchedMs: INSTALL_WINDOW_MS - 5_001 }),
    { active: pointing(next) },
    { do: 'watch', watchedMs: INSTALL_WINDOW_MS - 1 },
  ],
  [
    'I3 a host that was off counts only what was watched, whatever the time of day says',
    switching(),
    { active: pointing(next), nowMs: NOW + 90 * 86_400_000, sinceLastLookMs: 0 },
    { do: 'watch', watchedMs: 1_000 },
  ],
  [
    'I3 the copy of the store failed: back at once, with the reason',
    switching(),
    { active: pointing(next), refused: { dir: next.dir, why: 'copy' }, runningVersion: '1.0.0' },
    { do: 'rollback', reason: 'StoreCopy' },
  ],
  [
    'I3 the folder of the new version is gone',
    switching(),
    { active: null, targetComplete: false },
    { do: 'rollback' },
  ],
  [
    'I3 the watched time is over',
    switching({ watchedMs: INSTALL_WINDOW_MS - 5_000 }),
    { active: pointing(next), runningVersion: '1.0.0' },
    { do: 'rollback' },
  ],
  [
    'I3 a version that cannot read the store goes back at once',
    switching(),
    { active: pointing(next), refused: { dir: next.dir, why: 'schema' } },
    { do: 'rollback' },
  ],
  [
    'I3 what another version said about the store does not count',
    switching(),
    { active: pointing(next), refused: { dir: old.dir, why: 'schema' } },
    { do: 'watch', watchedMs: 6_000 },
  ],
  [
    'a power loss before the pointer moved writes it again',
    switching(),
    { active: pointing(old) },
    { do: 'point', target: next, previous: old },
  ],
  [
    'a power loss in a rollback moves the pointer back again',
    switching({ phase: 'rollingBack' }),
    { active: pointing(next) },
    { do: 'rollback' },
  ],
  [
    'the previous version is back',
    switching({ phase: 'rollingBack' }),
    { active: pointing(old), runningVersion: '1.0.0' },
    { do: 'endRollback', runs: true },
  ],
  [
    'the previous version does not run yet: waits',
    switching({ phase: 'rollingBack' }),
    { active: pointing(old) },
    { do: 'watch', watchedMs: 6_000 },
  ],
  [
    'the previous version did not run in time: says so',
    switching({ phase: 'rollingBack', watchedMs: ROLLBACK_WINDOW_MS - 5_000 }),
    { active: pointing(old) },
    { do: 'endRollback', runs: false },
  ],
];

describe('the decision of the native updater (safety spec 9.3)', () => {
  it.each(CASES)('%s', (_name, state, inputs, step) => {
    expect(decideStep(state, { ...idle, ...inputs })).toEqual(step);
  });
});
