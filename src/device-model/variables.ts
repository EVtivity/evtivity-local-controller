// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { DataEnum, MutabilityEnum } from '@evtivity/ocpp-protocol';
import { readStoredZone, validZone } from '../load-balancer/stored-zone.js';

/** Values the device model reads from the bootstrap file and the build. */
export interface DeviceModelContext {
  identity: string;
  securityProfile: 2 | 3;
  /** `OcppLcUrl` default: the station-facing URL without the station identity. */
  lcUrl: string;
  lcTlsPort: number;
  /** The loopback health port (bootstrap `healthPort`); the station port may never take it. */
  healthPort: number;
  vendorName: string;
  model: string;
  firmwareVersion: string;
  serialNumber?: string;
}

/** Runtime values the device model reports but does not store. */
export interface DeviceModelLive {
  queueDepth(): number;
}

/** The functions of `LocalController.Functions` ([LC-WP] Table 1). */
export const LC_FUNCTIONS = [
  'LocalLoadBalancing',
  'AuthorizationCache',
  'LocalAuthorizationList',
  'Proxy',
] as const;
export type LcFunction = (typeof LC_FUNCTIONS)[number];

/**
 * The functions this build supports (the `valuesList` of `LocalController.Functions`).
 * `LocalLoadBalancing` runs the zone cycle of plan Phase 5 (LCD-54).
 */
export const SUPPORTED_FUNCTIONS: readonly LcFunction[] = [
  'LocalLoadBalancing',
  'AuthorizationCache',
  'LocalAuthorizationList',
  'Proxy',
];

export interface VariableDef {
  component: string;
  componentInstance?: string;
  variable: string;
  variableInstance?: string;
  dataType: DataEnum;
  mutability: MutabilityEnum;
  /** Stored value default for ReadWrite variables, or the fixed value of a ReadOnly one. */
  value: (
    ctx: DeviceModelContext,
    values: ReadonlyMap<string, string>,
    live: DeviceModelLive,
  ) => string;
  valuesList?: string;
  minLimit?: number;
  maxLimit?: number;
  unit?: string;
  /** ReadOnly and never changes for this build and bootstrap. */
  constant?: boolean;
  /** A change takes effect only after a restart (SetVariables answers RebootRequired). */
  rebootRequired?: boolean;
  /** Extra value rule beyond the data type; returns an error text or null. */
  validate?: (value: string, ctx: DeviceModelContext) => string | null;
}

/** The store key of a variable, `dm:<component>[/<instance>].<variable>[/<instance>]`. */
export function variableKey(
  def: Pick<VariableDef, 'component' | 'componentInstance' | 'variable' | 'variableInstance'>,
): string {
  const component =
    def.componentInstance === undefined
      ? def.component
      : `${def.component}/${def.componentInstance}`;
  const variable =
    def.variableInstance === undefined ? def.variable : `${def.variable}/${def.variableInstance}`;
  return `dm:${component}.${variable}`;
}

const stored =
  (fallback: (ctx: DeviceModelContext) => string) =>
  (
    ctx: DeviceModelContext,
    values: ReadonlyMap<string, string>,
    _live: DeviceModelLive,
    key?: string,
  ): string =>
    (key === undefined ? undefined : values.get(key)) ?? fallback(ctx);

/** Parses a MemberList value of `LocalController.Functions`. */
export function parseFunctions(value: string): LcFunction[] {
  return value
    .split(',')
    .map((v) => v.trim())
    .filter((v): v is LcFunction => (LC_FUNCTIONS as readonly string[]).includes(v));
}

function functionsRule(value: string): string | null {
  const items = value.split(',').map((v) => v.trim());
  if (items.length === 0 || items.some((v) => v === '')) return 'at least one function';
  if (new Set(items).size !== items.length) return 'a function listed twice';
  const unsupported = items.filter((v) => !(SUPPORTED_FUNCTIONS as readonly string[]).includes(v));
  if (unsupported.length > 0) return `not supported: ${unsupported.join(', ')}`;
  // LC03.FR.030: Proxy is never combined with another function.
  if (items.includes('Proxy') && items.length > 1) return 'Proxy cannot be combined';
  return null;
}

function urlRule(value: string): string | null {
  if (!URL.canParse(value)) return 'not a URL';
  return new URL(value).protocol === 'wss:' ? null : 'must be a wss:// URL (TLS only, D8)';
}

function functionsHave(values: ReadonlyMap<string, string>, fn: LcFunction): boolean {
  return parseFunctions(values.get(FUNCTIONS_KEY) ?? DEFAULT_FUNCTIONS).includes(fn);
}

export const DEFAULT_FUNCTIONS = 'Proxy';
export const FUNCTIONS_KEY = 'dm:LocalController.Functions';

type RawDef = Omit<VariableDef, 'value'> & {
  value: (
    ctx: DeviceModelContext,
    values: ReadonlyMap<string, string>,
    live: DeviceModelLive,
    key?: string,
  ) => string;
};

const RAW: RawDef[] = [
  // LocalController ([P2A] 3.2.39 common variables, [LC-WP] Table 1).
  {
    component: 'LocalController',
    variable: 'Enabled',
    dataType: 'boolean',
    mutability: 'ReadOnly',
    constant: true,
    value: () => 'true',
  },
  {
    component: 'LocalController',
    variable: 'Functions',
    dataType: 'MemberList',
    mutability: 'ReadWrite',
    valuesList: SUPPORTED_FUNCTIONS.join(','),
    value: stored(() => DEFAULT_FUNCTIONS),
    validate: functionsRule,
  },
  {
    component: 'LocalController',
    variable: 'LocalBootNotificationResponse',
    dataType: 'OptionList',
    mutability: 'ReadWrite',
    valuesList: 'Accepted,Pending,Rejected',
    // [LC-WP] 7 WARNING: Accepted only with a local list or cache; plan 11 default Pending.
    value: stored(() => 'Pending'),
  },
  {
    component: 'LocalController',
    variable: 'AcceptConnectionWithoutAuthentication',
    dataType: 'boolean',
    mutability: 'ReadWrite',
    // LC.061 note 1; plan 11: default false, set only by the CSMS.
    value: stored(() => 'false'),
  },
  {
    component: 'LocalController',
    variable: 'CredentialsCacheLifeTime',
    dataType: 'integer',
    mutability: 'ReadWrite',
    unit: 's',
    minLimit: 60,
    // 30 days (LCD-09).
    value: stored(() => '2592000'),
  },
  {
    component: 'LocalController',
    variable: 'OcppLcUrl',
    dataType: 'string',
    mutability: 'ReadWrite',
    value: stored((ctx) => ctx.lcUrl),
    validate: urlRule,
  },
  {
    component: 'LocalController',
    variable: 'OcppLcTlsPort',
    dataType: 'integer',
    mutability: 'ReadWrite',
    minLimit: 1,
    maxLimit: 65535,
    rebootRequired: true,
    // A port the station server cannot take would stop every start (M3, LCD-32).
    validate: (value, ctx) =>
      ctx.healthPort !== 0 && Number(value) === ctx.healthPort ? 'the health port' : null,
    value: stored((ctx) => String(ctx.lcTlsPort)),
  },
  {
    component: 'LocalController',
    variable: 'Identity',
    dataType: 'string',
    mutability: 'ReadOnly',
    constant: true,
    value: (ctx) => ctx.identity,
  },
  {
    component: 'LocalController',
    variable: 'Manufacturer',
    dataType: 'string',
    mutability: 'ReadOnly',
    constant: true,
    value: (ctx) => ctx.vendorName,
  },
  {
    component: 'LocalController',
    variable: 'Model',
    dataType: 'string',
    mutability: 'ReadOnly',
    constant: true,
    value: (ctx) => ctx.model,
  },
  {
    component: 'LocalController',
    variable: 'SerialNumber',
    dataType: 'string',
    mutability: 'ReadOnly',
    constant: true,
    value: (ctx) => ctx.serialNumber ?? ctx.identity,
  },

  // LC01.FR.010: SmartChargingCtrlr.Enabled follows LocalLoadBalancing.
  {
    component: 'SmartChargingCtrlr',
    variable: 'Available',
    dataType: 'boolean',
    mutability: 'ReadOnly',
    value: () => String(SUPPORTED_FUNCTIONS.includes('LocalLoadBalancing')),
  },
  {
    component: 'SmartChargingCtrlr',
    variable: 'Enabled',
    dataType: 'boolean',
    mutability: 'ReadOnly',
    value: (_c, v) => String(functionsHave(v, 'LocalLoadBalancing')),
  },

  // LC02.FR.010 and .020.
  {
    component: 'AuthCacheCtrlr',
    variable: 'Available',
    dataType: 'boolean',
    mutability: 'ReadOnly',
    constant: true,
    value: () => 'true',
  },
  {
    component: 'AuthCacheCtrlr',
    variable: 'Enabled',
    dataType: 'boolean',
    mutability: 'ReadOnly',
    value: (_c, v) => String(functionsHave(v, 'AuthorizationCache')),
  },
  {
    component: 'AuthCacheCtrlr',
    variable: 'LifeTime',
    dataType: 'integer',
    mutability: 'ReadWrite',
    unit: 's',
    minLimit: 0,
    value: stored(() => '86400'),
  },

  // LC02.FR.100 and .110.
  {
    component: 'LocalAuthListCtrlr',
    variable: 'Available',
    dataType: 'boolean',
    mutability: 'ReadOnly',
    constant: true,
    value: () => 'true',
  },
  {
    component: 'LocalAuthListCtrlr',
    variable: 'Enabled',
    dataType: 'boolean',
    mutability: 'ReadOnly',
    value: (_c, v) => String(functionsHave(v, 'LocalAuthorizationList')),
  },

  // I7: unknown idTokens offline only when the CSMS sets this true.
  {
    component: 'AuthCtrlr',
    variable: 'OfflineTxForUnknownIdEnabled',
    dataType: 'boolean',
    mutability: 'ReadWrite',
    value: stored(() => 'false'),
  },

  {
    component: 'OCPPCommCtrlr',
    variable: 'HeartbeatInterval',
    dataType: 'integer',
    mutability: 'ReadWrite',
    unit: 's',
    minLimit: 1,
    // Timer variables have maximums: Node turns a delay above 2^31-1 ms into 1 ms (L2).
    maxLimit: 86_400,
    value: stored(() => '300'),
  },
  {
    component: 'OCPPCommCtrlr',
    variable: 'OfflineThreshold',
    dataType: 'integer',
    mutability: 'ReadWrite',
    unit: 's',
    minLimit: 0,
    maxLimit: 86_400,
    value: stored(() => '60'),
  },
  {
    component: 'OCPPCommCtrlr',
    variable: 'MessageTimeout',
    variableInstance: 'Default',
    dataType: 'integer',
    mutability: 'ReadWrite',
    unit: 's',
    minLimit: 1,
    maxLimit: 600,
    value: stored(() => '30'),
  },
  // E13 retries of queued TransactionEvents after the CSMS returns (LC.220).
  {
    component: 'OCPPCommCtrlr',
    variable: 'MessageAttempts',
    variableInstance: 'TransactionEvent',
    dataType: 'integer',
    mutability: 'ReadWrite',
    minLimit: 1,
    maxLimit: 100,
    value: stored(() => '3'),
  },
  {
    component: 'OCPPCommCtrlr',
    variable: 'MessageAttemptInterval',
    variableInstance: 'TransactionEvent',
    dataType: 'integer',
    mutability: 'ReadWrite',
    unit: 's',
    minLimit: 1,
    maxLimit: 3_600,
    value: stored(() => '60'),
  },
  {
    component: 'OCPPCommCtrlr',
    variable: 'WebSocketPingInterval',
    dataType: 'integer',
    mutability: 'ReadWrite',
    unit: 's',
    minLimit: 0,
    maxLimit: 3_600,
    value: stored(() => '30'),
  },

  {
    component: 'SecurityCtrlr',
    variable: 'SecurityProfile',
    dataType: 'integer',
    mutability: 'ReadOnly',
    constant: true,
    value: (ctx) => String(ctx.securityProfile),
  },
  {
    component: 'SecurityCtrlr',
    variable: 'Identity',
    dataType: 'string',
    mutability: 'ReadOnly',
    constant: true,
    value: (ctx) => ctx.identity,
  },
  {
    component: 'SecurityCtrlr',
    variable: 'OrganizationName',
    dataType: 'string',
    mutability: 'ReadWrite',
    value: stored(() => ''),
  },

  // [LC-WP] 3.4: the LCCertificate customization is implemented.
  {
    component: 'CustomizationCtrlr',
    variable: 'CustomImplementationEnabled',
    variableInstance: 'org.openchargealliance.othercertificate',
    dataType: 'boolean',
    mutability: 'ReadOnly',
    constant: true,
    value: () => 'true',
  },

  // EVtivityLocalController (plan 7.3, 7.6, 7.9).
  {
    component: 'EVtivityLocalController',
    variable: 'QueueDepth',
    dataType: 'integer',
    mutability: 'ReadOnly',
    value: (_c, _v, live) => String(live.queueDepth()),
  },
  {
    component: 'EVtivityLocalController',
    variable: 'ZoneConfigHash',
    dataType: 'string',
    mutability: 'ReadOnly',
    // The hash of the configuration the zone runs: none while the stored one is unreadable (U4),
    // so the CSMS sees the controller has no current configuration.
    value: (_c, v) => validZone(readStoredZone(() => v.get('lc:zoneConfig')))?.hash ?? '',
  },
  {
    component: 'EVtivityLocalController',
    variable: 'ZoneConfigSchemaVersions',
    dataType: 'MemberList',
    mutability: 'ReadOnly',
    constant: true,
    value: () => '1',
  },
  {
    component: 'EVtivityLocalController',
    variable: 'StoreQuotaMB',
    dataType: 'integer',
    mutability: 'ReadWrite',
    unit: 'MB',
    minLimit: 64,
    value: stored(() => '2048'),
  },
];

/** Every variable of the LC device model. No ChargingStation, EVSE or Connector component (LC.011). */
export const VARIABLES: readonly VariableDef[] = RAW.map((raw) => {
  const key = variableKey(raw);
  return { ...raw, value: (ctx, values, live) => raw.value(ctx, values, live, key) };
});
