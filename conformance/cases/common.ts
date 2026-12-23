// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isItem, type ImplementationStatement } from '../is/types.js';
import type { Applicability, Mode, OcppVersion } from '../runner/types.js';

/** Applies in both modes. */
export const always = (): Applicability => ({ applies: true });

/**
 * Applies when every named IS item is supported in the mode; otherwise Not applicable through
 * the first unsupported item, with its reason and the quote of the note it rests on.
 */
export function requiresItems(items: readonly string[], quote: string) {
  return (_mode: Mode, is: ImplementationStatement): Applicability => {
    for (const id of items) {
      const item = isItem(is, id);
      if (!item.supported) {
        return { applies: false, item: id, reason: item.reason ?? item.description, quote };
      }
    }
    return { applies: true };
  };
}

/** All station versions: 2.1, 2.0.1 and the 1.6 extension. */
export const ALL_VERSIONS: readonly OcppVersion[] = ['2.1', '2.0.1', '1.6'];
/** OCPP 2.x stations only. */
export const V2X: readonly OcppVersion[] = ['2.1', '2.0.1'];
/** One run: the behavior does not depend on the station version. */
export const ONE_VERSION: readonly OcppVersion[] = ['2.1'];

/** A unique station password per case run. */
export const PW_A = 'station-password-A1';
export const PW_B = 'station-password-B2';
export const PW_X = 'station-password-X9';

/** The station version's heartbeat-like call that every version has. */
export function isV16(v: OcppVersion): boolean {
  return v === '1.6';
}

/** Seconds to milliseconds. */
export const s = (seconds: number): number => seconds * 1000;

/**
 * The function the offline cases set, so both modes run them with the same one. The offline
 * behavior is the same with every function except the answer to an AuthorizeRequest; TC_LC_E_02
 * runs it with `Proxy`.
 */
export const OFFLINE_FUNCTION = 'AuthorizationCache';

/**
 * The reason an OCPP 1.6 run stops before an offline step (applied to every offline
 * step): v1.0 covers 2.0.1 and 2.1 only, and the 1.6 run takes its expectation from the
 * controller's documented 1.6 offline behavior, which the architecture notes does not state.
 */
export const PENDING_16_OFFLINE =
  'OCPP 1.6 extension: the architecture notes does not state the 1.6 offline behavior this step checks, and a test never invents an expectation.';
