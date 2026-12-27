// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { z } from 'zod';
import { CSMS_CHANGED_KEY, CSMS_COMPARE } from '../admin/csms-change.js';
import { OWN_PASSWORDS_KEY } from '../csms-link/own-password.js';
import type { Bootstrap } from '../lib/bootstrap.js';
import type { ControllerMode } from '../mode/index.js';

/** Store key of the EVtivity mode settings the admin page took with a setup code (one record). */
export const OWN_SETUP_KEY = 'lc:ownSetupEnc';
/** Store key of the last `setup` of the bootstrap file that was applied. */
export const SETUP_ID_KEY = 'lc:setupId';

const ownSetupSchema = z.object({
  identity: z.string().min(1),
  csmsUrl: z.string().startsWith('wss://'),
  csmsCa: z.string().min(1),
  password: z.string().min(1),
});
/** Where the controller connects in EVtivity mode, and as whom. */
export type OwnSetup = z.infer<typeof ownSetupSchema>;

/** What this run uses, from the bootstrap file and what the admin page stored. */
export interface Settings {
  /** The controller's identity at the CSMS; the store is opened with the bootstrap one. */
  identity: string;
  /** EVtivity mode: the own connection. */
  csmsUrl: string | undefined;
  csmsCa: string | undefined;
  security: Bootstrap['security'];
  /** The mode a file written by hand fixes. */
  fixedMode: ControllerMode | undefined;
  /** The mode a new `setup` of the bootstrap file decides, once, over the stored one. */
  decidedMode: ControllerMode | undefined;
  /**
   * What to store once the mode is: the setup is applied. What the page stored before goes, and
   * the passwords of the CSMS before: a new CSMS is never offered an old one.
   */
  applied: Record<`lc:${string}`, string> | null;
  /** What a bootstrap file written by hand sets, the admin page only shows. */
  locks: { csms: boolean; own: boolean };
}

function parseOwnSetup(text: string | null): OwnSetup | null {
  if (text === null || text === '') return null;
  try {
    const parsed = ownSetupSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The one place that decides between the bootstrap file and the admin page. A file `setup` wrote
 * carries `setup.id`: its values are defaults the page replaces, and a new id wins once over what
 * the page stored. A file written by hand has no `setup`: what it sets, it fixes.
 */
export async function loadSettings(
  store: { getConfig(key: string): Promise<string | null> },
  bootstrap: Bootstrap,
  bootstrapCa: string | undefined,
): Promise<Settings> {
  const { setup } = bootstrap;
  const fresh = setup !== undefined && (await store.getConfig(SETUP_ID_KEY)) !== setup.id;
  const byHand = setup === undefined;
  const { mode } = bootstrap;
  const locks = {
    csms: byHand && bootstrap.csmsUrl !== undefined,
    own: byHand && (bootstrap.csmsUrl !== undefined || mode !== undefined),
  };
  const own = fresh || locks.own ? null : parseOwnSetup(await store.getConfig(OWN_SETUP_KEY));
  // One the page left and no start has acted on yet says more.
  const mark = (await store.getConfig(CSMS_CHANGED_KEY)) ?? '';
  return {
    identity: own?.identity ?? bootstrap.identity,
    csmsUrl: own?.csmsUrl ?? bootstrap.csmsUrl,
    csmsCa: own?.csmsCa ?? bootstrapCa,
    security: own === null ? bootstrap.security : { profile: 2, password: own.password },
    fixedMode: byHand ? mode : undefined,
    decidedMode: fresh ? setup.mode : undefined,
    applied: fresh
      ? {
          [SETUP_ID_KEY]: setup.id,
          [OWN_SETUP_KEY]: '',
          [OWN_PASSWORDS_KEY]: '',
          [CSMS_CHANGED_KEY]: mark === '' ? CSMS_COMPARE : mark,
        }
      : null,
    locks,
  };
}
