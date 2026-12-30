// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { clearCredentials } from '../credentials-cache/index.js';
import type { DeviceModel } from '../device-model/index.js';
import type { Logger } from '../lib/logger.js';
import type { Store } from '../store/index.js';
import { clearHeldCsmsLimits } from '../zone/csms-tx-profiles.js';

/** The CSMS (`csmsOwner`) the approved RFID cards, the local list and the rest below came from. */
export const LEARNED_FROM_KEY = 'lc:learnedFrom';

/**
 * What the controller learned from a CSMS and learns again: the approved RFID cards, the local list,
 * the accepted station passwords and the held CSMS charging limits. For another owner they go before
 * anything reads them. The controller's own limits stay. The owner is stored last, so a power cut
 * only repeats the cleanup. `noted`: the owner by the note of a version before.
 */
export async function forgetLearned(
  store: Pick<Store, 'clearAuthCache' | 'writeLocalList'> &
    Parameters<typeof clearCredentials>[0] &
    Parameters<typeof clearHeldCsmsLimits>[0],
  deviceModel: DeviceModel,
  owner: string,
  noted: string | null,
  logger: Logger,
): Promise<void> {
  const from = deviceModel.stored().get(LEARNED_FROM_KEY) ?? noted;
  if (from !== null && from !== owner) {
    await store.clearAuthCache();
    await store.writeLocalList('Full', 0, []);
    await clearCredentials(store);
    await clearHeldCsmsLimits(store);
    logger.warn('another CSMS: what the controller learned from the one before is cleared');
  }
  if (deviceModel.stored().get(LEARNED_FROM_KEY) !== owner)
    await deviceModel.store({ [LEARNED_FROM_KEY]: owner });
}
