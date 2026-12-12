// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplemented } from '../lib/not-implemented.js';

export type AttributeType = 'Actual' | 'Target' | 'MinSet' | 'MaxSet';

export type SetVariableStatus =
  | 'Accepted'
  | 'Rejected'
  | 'UnknownComponent'
  | 'UnknownVariable'
  | 'NotSupportedAttributeType'
  | 'RebootRequired';

/**
 * The LC's own variables (plan 7.3, 7.5): `LocalController.*`, `SmartChargingCtrlr`,
 * `AuthCacheCtrlr`, `LocalAuthListCtrlr`, `OCPPCommCtrlr`, `SecurityCtrlr`,
 * `CustomizationCtrlr` and the `EVtivityLocalController` component.
 */
export interface DeviceModel {
  get(component: string, variable: string, attributeType?: AttributeType): string | undefined;
  set(
    component: string,
    variable: string,
    value: string,
    attributeType?: AttributeType,
  ): SetVariableStatus;
}

export const MODULE = 'device-model';
export const TASK = '2.2';

/** Stub until plan task 2.2: every operation throws NotImplementedError. */
export function createDeviceModel(): DeviceModel {
  return {
    get: notImplemented(MODULE, TASK, 'get'),
    set: notImplemented(MODULE, TASK, 'set'),
  };
}
