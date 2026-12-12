// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplementedAsync } from '../lib/not-implemented.js';

/** CSMS calls handled on the LC's own connection (plan 7.3). */
export const OWN_HANDLER_ACTIONS = [
  'GetBaseReport',
  'GetVariables',
  'SetVariables',
  'SetChargingProfile',
  'Reset',
  'SendLocalList',
  'GetLocalListVersion',
  'ClearCache',
  'CertificateSigned',
  'InstallCertificate',
  'SetNetworkProfile',
  'PublishFirmware',
  'UnpublishFirmware',
  'UpdateFirmware',
  'GetLog',
  'TriggerMessage',
  'DataTransfer',
] as const;

export type OwnHandlerAction = (typeof OWN_HANDLER_ACTIONS)[number];

/**
 * Handlers on the LC's own 2.1 connection, plus the BootNotification and SignCertificate
 * client flows the LC starts itself.
 */
export interface OwnHandlers {
  /** Answers one CSMS call; resolves with the response payload. */
  handle(action: OwnHandlerAction, payload: unknown): Promise<Record<string, unknown>>;
  /** Runs the LC's BootNotification flow (LC.011 to LC.016). */
  boot(): Promise<void>;
}

export const MODULE = 'own-handlers';
export const TASK = '2.2';

/** Stub until plan task 2.2: every operation throws NotImplementedError. */
export function createOwnHandlers(): OwnHandlers {
  return {
    handle: notImplementedAsync(MODULE, TASK, 'handle'),
    boot: notImplementedAsync(MODULE, TASK, 'boot'),
  };
}
