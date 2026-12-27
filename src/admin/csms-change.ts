// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { clearCredentials } from '../credentials-cache/index.js';
import type { DeviceModel } from '../device-model/index.js';
import type { Logger } from '../lib/logger.js';
import type { ControllerMode } from '../mode/index.js';
import type { Store } from '../store/index.js';
import { clearHeldCsmsLimits } from '../zone/csms-tx-profiles.js';

/** The store key of the mode and CSMS address the stored CSMS data came from. */
export const DATA_CSMS_KEY = 'lc:dataCsmsUrl';
/** What a setup left for `forgetOldCsms` to do, in the commit that stored its settings. */
export const CSMS_CHANGED_KEY = 'lc:csmsChanged';
/** The settings are for another CSMS, or another controller there. */
export const CSMS_IS_ANOTHER = '1';
/** A new `setup` of the bootstrap file: another address means another CSMS, in every mode. */
export const CSMS_COMPARE = 'compare';

/**
 * At the start, before anything reads the store: when the CSMS address is not the one the stored
 * data came from, nothing of the old CSMS reaches the new one or keeps its effect. The waiting
 * messages are kept as refused messages (exported or sent again only on request), and the approved
 * RFID cards, the local list, the accepted station passwords and the held CSMS charging limits go.
 * The controller's own limits stay. Every step may run again: the address is stored last.
 *
 * It runs when either address was used in Universal mode, a mode switch included. EVtivity mode
 * alone works with one CSMS, so a new address in the bootstrap file is that CSMS under another
 * name. A setup is a decision for a CSMS and leaves CSMS_CHANGED_KEY in its own commit; clearing it
 * is the last step here, so a power cut anywhere in between only repeats the cleanup. Doing it here,
 * after the restart, also covers the messages that came between the code and the restart.
 */
export async function forgetOldCsms(
  store: Store,
  deviceModel: DeviceModel,
  mode: ControllerMode,
  csmsUrl: string | undefined,
  logger: Logger,
): Promise<void> {
  if (csmsUrl === undefined) return;
  const url = new URL(csmsUrl);
  const { host } = url;
  // The connections drop a trailing slash (`csmsUrlFor`): with or without it is one CSMS.
  url.pathname = url.pathname.replace(/\/+$/, '');
  const href = url.href.replace(/\/$/, '');
  const current = `${mode} ${href}`;
  const stored = deviceModel.internal(DATA_CSMS_KEY);
  const mark = deviceModel.internal(CSMS_CHANGED_KEY) ?? '';
  if (stored === current && mark === '') return;
  const [storedMode, storedHref] = stored?.split(' ') ?? [];
  if (
    mark === CSMS_IS_ANOTHER ||
    (storedHref !== undefined &&
      storedHref !== href &&
      (mark === CSMS_COMPARE || mode === 'universal' || storedMode === 'universal'))
  ) {
    const kept = await store.holdAllQueued();
    await store.clearAuthCache();
    await store.writeLocalList('Full', 0, []);
    await clearCredentials(store);
    await clearHeldCsmsLimits(store);
    logger.warn(
      { host, keptMessages: kept },
      'new CSMS address: data of the old CSMS cleared, its waiting messages kept as refused messages',
    );
  }
  await deviceModel.setInternal({ [DATA_CSMS_KEY]: current, [CSMS_CHANGED_KEY]: '' });
}
