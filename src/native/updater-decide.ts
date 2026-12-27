// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { compareVersions } from '../firmware/native-location.js';
import type { Active, Refused, Release, Switch, UpdaterState } from './state-files.js';

/** A new version must run by itself within this watched time, else the previous one comes back (I3). */
export const INSTALL_WINDOW_MS = 10 * 60_000;
/** The same for the previous version after a rollback; it stays active either way. */
export const ROLLBACK_WINDOW_MS = 5 * 60_000;
export const MAX_RETRY_INTERVAL_S = 24 * 60 * 60;

/** The CSMS request in the spool, as far as the updater reads it (I6). */
export interface UpdateRequest {
  requestId: number;
  location: string;
  retries: number;
  retryIntervalS: number;
}

export interface UpdaterInputs {
  nowMs: number;
  request: UpdateRequest | null;
  /** The request id the controller allowed to install (no member charges, or forced). */
  installFor: number | null;
  /** A package release waiting for its turn. */
  stage: Release | null;
  active: Active | null;
  /** The version that runs by itself (`runsByItself`), or null. The CSMS plays no part. */
  runningVersion: string | null;
  /** The time since the last pass of this process that the updater really watched. */
  sinceLastLookMs: number;
  /** The folder of the new release is there and whole; true without a switch. */
  targetComplete: boolean;
  /**
   * The members charging now; `down` when nothing listens on the health port, so there is no
   * controller a restart could interrupt; `unknown` for every other failure (counts as charging).
   */
  charging: number | 'down' | 'unknown';
  /** The release the launcher said cannot run on this store. */
  refused: Refused | null;
}

export type UpdaterStep =
  | { do: 'nothing' }
  /** One download attempt of the request. */
  | { do: 'fetch'; request: UpdateRequest; attempt: number }
  | { do: 'install'; requestId: number | null; target: Release }
  /** The pointer does not name the target yet (a power loss between the two writes). */
  | { do: 'point'; target: Release; previous: Release }
  /** Not decided yet: only the watched time goes on. */
  | { do: 'watch'; watchedMs: number }
  | { do: 'confirm' }
  | { do: 'rollback'; reason?: 'StoreCopy' }
  | { do: 'endRollback'; runs: boolean }
  /** The staged package is not newer than what runs. */
  | { do: 'dropStage' };

/**
 * What a running switch needs now. A version that runs by itself is kept however long it took; only
 * then does the watched time count (I3).
 */
function decideSwitch(s: Switch, i: UpdaterInputs): UpdaterStep {
  const watchedMs = s.watchedMs + i.sinceLastLookMs;
  if (s.phase === 'rollingBack') {
    if (i.active?.dir !== s.previous.dir) return { do: 'rollback' };
    if (i.runningVersion === s.previous.version) return { do: 'endRollback', runs: true };
    return watchedMs >= ROLLBACK_WINDOW_MS
      ? { do: 'endRollback', runs: false }
      : { do: 'watch', watchedMs };
  }
  // Certain, unlike every other failure: waiting does not help.
  if (i.refused?.dir === s.target.dir) {
    return i.refused.why === 'copy' ? { do: 'rollback', reason: 'StoreCopy' } : { do: 'rollback' };
  }
  if (!i.targetComplete) return { do: 'rollback' };
  if (i.active?.dir !== s.target.dir) {
    return { do: 'point', target: s.target, previous: s.previous };
  }
  if (i.runningVersion === s.target.version) return { do: 'confirm' };
  return watchedMs >= INSTALL_WINDOW_MS ? { do: 'rollback' } : { do: 'watch', watchedMs };
}

/**
 * The one decision of the native updater (safety spec 9.2): what to do now, from its stored state
 * and what it can see. A running switch always comes first, so there is never a second one (I4).
 */
export function decideStep(state: UpdaterState, i: UpdaterInputs): UpdaterStep {
  if (state.switch !== null) return decideSwitch(state.switch, i);

  const { request } = i;
  if (request !== null) {
    const known = state.request?.requestId === request.requestId ? state.request : null;
    if (known === null) return { do: 'fetch', request, attempt: 1 };
    if (known.phase === 'fetching') {
      const waitMs = known.retryAtMs - i.nowMs;
      // A wait longer than any allowed one means the clock went back.
      if (waitMs <= 0 || waitMs > MAX_RETRY_INTERVAL_S * 1000) {
        return { do: 'fetch', request, attempt: known.attempts + 1 };
      }
    }
    if (
      known.phase === 'verified' &&
      known.release !== undefined &&
      i.installFor === request.requestId
    ) {
      return { do: 'install', requestId: request.requestId, target: known.release };
    }
  }

  if (i.stage !== null) {
    if (i.active !== null && compareVersions(i.stage.version, i.active.version) <= 0) {
      return { do: 'dropStage' };
    }
    // I2: a package upgrade has no controller that says when; it waits for a clear answer.
    if (i.charging === 0 || i.charging === 'down') {
      return { do: 'install', requestId: null, target: i.stage };
    }
  }
  return { do: 'nothing' };
}
