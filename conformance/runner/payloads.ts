// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { ActionRegistry, ActionRegistry16, ActionRegistry201 } from '@evtivity/ocpp-protocol';
import type { OcppVersion } from './types.js';

/**
 * Payloads generated from the strict OCA JSON schemas embedded in `@evtivity/ocpp-protocol`
 * (TC_LC_B_08 fixtures, default replies): the minimal one (required fields only) and the
 * full one (every optional field too). Both are valid by construction; the self-test validates
 * every generated payload of every action and version.
 */
interface Schema {
  type?: string | string[];
  $ref?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  enum?: unknown[];
  items?: Schema;
  minimum?: number;
  maximum?: number;
  format?: string;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  multipleOf?: number;
  definitions?: Record<string, Schema>;
}

type Registry = Record<
  string,
  { validateRequest: { schema: unknown }; validateResponse: { schema: unknown } }
>;

const REGISTRIES: Record<OcppVersion, Registry> = {
  '2.1': ActionRegistry,
  '2.0.1': ActionRegistry201,
  '1.6': ActionRegistry16,
};

/** A fixed timestamp keeps generated payloads reproducible. */
export const FIXED_TIME = '2026-12-01T12:00:00.000Z';

function resolve(root: Schema, schema: Schema): Schema {
  if (schema.$ref === undefined) return schema;
  const name = schema.$ref.replace('#/definitions/', '');
  const target = root.definitions?.[name];
  if (target === undefined) throw new Error(`unresolved ${schema.$ref}`);
  return resolve(root, target);
}

function stringValue(s: Schema, full: boolean, key: string): string {
  if (s.format === 'date-time') return FIXED_TIME;
  if (s.format === 'uri') return 'https://example.test/x';
  const base = full ? `${key}Value` : 'x';
  const max = s.maxLength ?? 64;
  const min = s.minLength ?? 1;
  let out = base.slice(0, max);
  while (out.length < min) out += 'x';
  return out;
}

function numberValue(s: Schema, integer: boolean): number {
  let v = s.minimum ?? 0;
  if (s.maximum !== undefined && v > s.maximum) v = s.maximum;
  if (s.minimum === undefined && s.maximum !== undefined && s.maximum < 0) v = s.maximum;
  if (integer) v = Math.ceil(v);
  if (s.multipleOf !== undefined) v = Math.ceil(v / s.multipleOf) * s.multipleOf;
  return v;
}

function build(root: Schema, raw: Schema, full: boolean, depth: number, key: string): unknown {
  const s = resolve(root, raw);
  if (s.enum !== undefined) return s.enum[0];
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  switch (type) {
    case 'object': {
      const out: Record<string, unknown> = {};
      const required = new Set(s.required ?? []);
      for (const [name, prop] of Object.entries(s.properties ?? {})) {
        const optional = !required.has(name);
        if (optional && (!full || depth > 5)) continue;
        // customData only where required: its vendorId must be the receiver's to mean anything.
        if (optional && name === 'customData') continue;
        out[name] = build(root, prop, full, depth + 1, name);
      }
      return out;
    }
    case 'array': {
      const count = Math.max(s.minItems ?? 0, full ? 1 : 0, s.minItems === undefined ? 1 : 0);
      const items = s.items ?? {};
      return Array.from({ length: Math.min(count, s.maxItems ?? count) }, () =>
        build(root, items, full, depth + 1, key),
      );
    }
    case 'string':
      return stringValue(s, full, key);
    case 'integer':
      return numberValue(s, true);
    case 'number':
      return numberValue(s, false);
    case 'boolean':
      return full;
    default:
      return {};
  }
}

/** The JSON schema of an action's request or response. */
export function schemaOf(
  version: OcppVersion,
  action: string,
  kind: 'request' | 'response',
): unknown {
  const entry = REGISTRIES[version][action];
  if (entry === undefined) throw new Error(`unknown action ${action} in OCPP ${version}`);
  return (kind === 'request' ? entry.validateRequest : entry.validateResponse).schema;
}

/** A valid payload with the required fields only. */
export function minimalPayload(
  version: OcppVersion,
  action: string,
  kind: 'request' | 'response',
): Record<string, unknown> {
  const root = schemaOf(version, action, kind) as Schema;
  return build(root, root, false, 0, action) as Record<string, unknown>;
}

/** A valid payload with every optional field too (depth-bounded). */
export function fullPayload(
  version: OcppVersion,
  action: string,
  kind: 'request' | 'response',
): Record<string, unknown> {
  const root = schemaOf(version, action, kind) as Schema;
  return build(root, root, true, 0, action) as Record<string, unknown>;
}

/**
 * Direction of each action: who sends the request. OCPP 2.x Part 2 and OCPP 1.6 section 4 and
 * 5. DataTransfer goes both ways and is listed in both.
 */
const CS_TO_CSMS: Record<OcppVersion, readonly string[]> = {
  '1.6': [
    'Authorize',
    'BootNotification',
    'DataTransfer',
    'DiagnosticsStatusNotification',
    'FirmwareStatusNotification',
    'Heartbeat',
    'MeterValues',
    'StartTransaction',
    'StatusNotification',
    'StopTransaction',
    'LogStatusNotification',
    'SecurityEventNotification',
    'SignCertificate',
    'SignedFirmwareStatusNotification',
  ],
  '2.0.1': [
    'Authorize',
    'BootNotification',
    'ClearedChargingLimit',
    'DataTransfer',
    'FirmwareStatusNotification',
    'Get15118EVCertificate',
    'GetCertificateStatus',
    'Heartbeat',
    'LogStatusNotification',
    'MeterValues',
    'NotifyChargingLimit',
    'NotifyCustomerInformation',
    'NotifyDisplayMessages',
    'NotifyEVChargingNeeds',
    'NotifyEVChargingSchedule',
    'NotifyEvent',
    'NotifyMonitoringReport',
    'NotifyReport',
    'PublishFirmwareStatusNotification',
    'ReportChargingProfiles',
    'ReservationStatusUpdate',
    'SecurityEventNotification',
    'SignCertificate',
    'StatusNotification',
    'TransactionEvent',
  ],
  '2.1': [
    'Authorize',
    'BatterySwap',
    'BootNotification',
    'ClearedChargingLimit',
    'DataTransfer',
    'FirmwareStatusNotification',
    'Get15118EVCertificate',
    'GetCertificateChainStatus',
    'GetCertificateStatus',
    'Heartbeat',
    'LogStatusNotification',
    'MeterValues',
    'NotifyAllowedEnergyTransfer',
    'NotifyChargingLimit',
    'NotifyCustomerInformation',
    'NotifyDERAlarm',
    'NotifyDERStartStop',
    'NotifyDisplayMessages',
    'NotifyEVChargingNeeds',
    'NotifyEVChargingSchedule',
    'NotifyEvent',
    'NotifyMonitoringReport',
    'NotifyPriorityCharging',
    'NotifyQRCodeScanned',
    'NotifyReport',
    'NotifySettlement',
    'NotifyWebPaymentStarted',
    'OpenPeriodicEventStream',
    'ClosePeriodicEventStream',
    'PublishFirmwareStatusNotification',
    'PullDynamicScheduleUpdate',
    'ReportChargingProfiles',
    'ReportDERControl',
    'ReservationStatusUpdate',
    'SecurityEventNotification',
    'SignCertificate',
    'StatusNotification',
    'TransactionEvent',
    'VatNumberValidation',
  ],
};

/** Request actions the station sends (CS to CSMS), restricted to the version's registry. */
export function stationActions(version: OcppVersion): string[] {
  const known = new Set(Object.keys(REGISTRIES[version]));
  return CS_TO_CSMS[version].filter((a) => known.has(a));
}

/** Request actions the CSMS sends (CSMS to CS): every other action, and DataTransfer. */
export function csmsActions(version: OcppVersion): string[] {
  const cs = new Set(CS_TO_CSMS[version]);
  return Object.keys(REGISTRIES[version]).filter((a) => !cs.has(a) || a === 'DataTransfer');
}
