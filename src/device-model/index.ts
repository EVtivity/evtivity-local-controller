// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { OWNED_KEYS, ownedKey } from '../lib/csms-owner.js';
import type {
  GetReportRequest,
  GetVariablesRequest,
  GetVariablesResponse,
  NotifyReportRequest,
  SetVariablesRequest,
  SetVariablesResponse,
} from '@evtivity/ocpp-protocol';
import {
  FUNCTIONS_KEY,
  DEFAULT_FUNCTIONS,
  VARIABLES,
  parseFunctions,
  variableKey,
  type DeviceModelContext,
  type DeviceModelLive,
  type LcFunction,
  type VariableDef,
} from './variables.js';

export * from './variables.js';

type GetVariableDataType = GetVariablesRequest['getVariableData'][number];
type GetVariableResultType = GetVariablesResponse['getVariableResult'][number];
type SetVariableDataType = SetVariablesRequest['setVariableData'][number];
type SetVariableResultType = SetVariablesResponse['setVariableResult'][number];
export type ReportDataType = NonNullable<NotifyReportRequest['reportData']>[number];

/** The part of the store the device model persists through (the FULL connection). */
export interface DeviceModelStore {
  getAllConfig(): Promise<Record<string, string>>;
  setConfig(entries: Record<string, string>): Promise<void>;
}

export type ReportBase = 'FullInventory' | 'ConfigurationInventory' | 'SummaryInventory';
type ComponentCriterion = NonNullable<GetReportRequest['componentCriteria']>[number];
type ComponentVariable = NonNullable<GetReportRequest['componentVariable']>[number];

const BOOLEAN = /^(true|false)$/;
const INTEGER = /^-?\d+$/;
const DECIMAL = /^-?\d+(\.\d+)?$/;

function sameName(a: string | undefined, b: string | undefined): boolean {
  return (a ?? '') === (b ?? '');
}

/**
 * The LC's own device model (plan 7.3, 7.5). ReadWrite values persist in the store under
 * `dm:` keys; ReadOnly values come from the bootstrap, the build or live state. Set answers
 * per OCPP 2.1 B05, Get per B06, reports per B07 and B08.
 */
export class DeviceModel {
  readonly #ctx: DeviceModelContext;
  readonly #live: DeviceModelLive;
  readonly #store: DeviceModelStore;
  readonly #values: Map<string, string>;
  readonly #listeners = new Set<(changedKeys: string[]) => void>();
  /** True when the store held nothing at the start: the first start of a new controller. */
  readonly newStore: boolean;

  private constructor(
    ctx: DeviceModelContext,
    live: DeviceModelLive,
    store: DeviceModelStore,
    values: Map<string, string>,
  ) {
    this.#ctx = ctx;
    this.#live = live;
    this.#store = store;
    this.#values = values;
    this.newStore = values.size === 0;
  }

  static async load(
    ctx: DeviceModelContext,
    live: DeviceModelLive,
    store: DeviceModelStore,
  ): Promise<DeviceModel> {
    const values = new Map(Object.entries(await store.getAllConfig()));
    return new DeviceModel(ctx, live, store, values);
  }

  /** Called with the changed store keys after each accepted SetVariables. */
  onChange(listener: (changedKeys: string[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The active functions; none stored means Proxy (LC.014). */
  functions(): LcFunction[] {
    return parseFunctions(this.#values.get(FUNCTIONS_KEY) ?? DEFAULT_FUNCTIONS);
  }

  hasFunction(fn: LcFunction): boolean {
    return this.functions().includes(fn);
  }

  /** The Actual value of a variable, or undefined when the model has no such variable. */
  value(component: string, variable: string, variableInstance?: string): string | undefined {
    const def = VARIABLES.find(
      (d) =>
        d.component === component &&
        d.variable === variable &&
        sameName(d.variableInstance, variableInstance),
    );
    return def === undefined ? undefined : this.#valueOf(def);
  }

  /** An integer variable; throws when the model has none (a programming error). */
  integer(component: string, variable: string, variableInstance?: string): number {
    const value = this.value(component, variable, variableInstance);
    if (value === undefined || !INTEGER.test(value)) {
      throw new Error(`${component}.${variable} is not an integer variable`);
    }
    return Number(value);
  }

  /** A stored LC value outside the OCPP variables (zone configuration hash, member list). */
  internal(key: `lc:${string}`): string | undefined {
    return this.#values.get(this.#place(key));
  }

  #owner: string | undefined;

  /** The CSMS whose values (`OWNED_KEYS`) are read and written from now on (`takeOwnership`). */
  own(owner: string): void {
    this.#owner = owner;
  }

  /** The present CSMS; throws before it is named. */
  owner(): string {
    if (this.#owner === undefined) throw new Error('the owner is not known yet');
    return this.#owner;
  }

  /** Where a value is stored: one that belongs to a CSMS under its owner, and never without one. */
  #place(key: string): string {
    if (!OWNED_KEYS.has(key)) return key;
    if (this.#owner === undefined) throw new Error(`${key} was used before its owner is known`);
    return ownedKey(key, this.#owner);
  }

  /** Every stored value by its place, for `takeOwnership` alone (a source guard). */
  stored(): ReadonlyMap<string, string> {
    return this.#values;
  }

  /** Writes values by their place, for `takeOwnership` alone (a source guard). */
  async store(entries: Record<string, string>): Promise<void> {
    await this.#store.setConfig(entries);
    for (const [key, value] of Object.entries(entries)) this.#values.set(key, value);
  }

  async setInternal(entries: Record<`lc:${string}`, string>): Promise<void> {
    await this.store(
      Object.fromEntries(Object.entries(entries).map(([key, v]) => [this.#place(key), v])),
    );
    for (const listener of this.#listeners) listener(Object.keys(entries));
  }

  /** Stores ReadWrite values the LC itself sets (HeartbeatInterval from a boot reply, B01). */
  async setOwn(entries: { component: string; variable: string; value: string }[]): Promise<void> {
    const writes: Record<string, string> = {};
    for (const entry of entries) {
      const found = this.#find({ name: entry.component }, { name: entry.variable });
      if ('status' in found || found.def.mutability === 'ReadOnly') {
        throw new Error(`${entry.component}.${entry.variable} is not a ReadWrite variable`);
      }
      // The LC's own writes obey the same rules as the CSMS's (L2).
      const problem = this.#check(found.def, entry.value);
      if (problem !== null) {
        throw new Error(`${entry.component}.${entry.variable}: ${problem}`);
      }
      writes[variableKey(found.def)] = entry.value;
    }
    await this.#store.setConfig(writes);
    for (const [key, value] of Object.entries(writes)) this.#values.set(key, value);
    for (const listener of this.#listeners) listener(Object.keys(writes));
  }

  #valueOf(def: VariableDef): string {
    return def.value(this.#ctx, this.#values, this.#live);
  }

  #find(
    component: { name: string; instance?: string },
    variable: { name: string; instance?: string },
  ): { def: VariableDef } | { status: 'UnknownComponent' | 'UnknownVariable' } {
    const ofComponent = VARIABLES.filter(
      (d) => d.component === component.name && sameName(d.componentInstance, component.instance),
    );
    if (ofComponent.length === 0) return { status: 'UnknownComponent' };
    const def = ofComponent.find(
      (d) => d.variable === variable.name && sameName(d.variableInstance, variable.instance),
    );
    return def === undefined ? { status: 'UnknownVariable' } : { def };
  }

  get(requests: GetVariableDataType[]): GetVariableResultType[] {
    return requests.map((req) => {
      const base = { component: req.component, variable: req.variable };
      const attributeType = req.attributeType ?? 'Actual';
      const found = this.#find(req.component, req.variable);
      if ('status' in found) return { ...base, attributeStatus: found.status };
      if (attributeType !== 'Actual') {
        return { ...base, attributeType, attributeStatus: 'NotSupportedAttributeType' };
      }
      if (found.def.mutability === 'WriteOnly') {
        return { ...base, attributeType, attributeStatus: 'Rejected' };
      }
      return {
        ...base,
        attributeType,
        attributeStatus: 'Accepted',
        attributeValue: this.#valueOf(found.def),
      };
    });
  }

  #check(def: VariableDef, value: string): string | null {
    switch (def.dataType) {
      case 'boolean':
        if (!BOOLEAN.test(value)) return 'not a boolean';
        break;
      case 'integer':
        if (!INTEGER.test(value)) return 'not an integer';
        break;
      case 'decimal':
        if (!DECIMAL.test(value)) return 'not a decimal';
        break;
      case 'OptionList':
        if (!(def.valuesList ?? '').split(',').includes(value)) return 'not in the values list';
        break;
      default:
        break;
    }
    if (def.dataType === 'integer' || def.dataType === 'decimal') {
      const n = Number(value);
      if (def.minLimit !== undefined && n < def.minLimit) return 'below the minimum';
      if (def.maxLimit !== undefined && n > def.maxLimit) return 'above the maximum';
    }
    return def.validate?.(value, this.#ctx) ?? null;
  }

  /**
   * Applies SetVariables: every entry is checked first, the accepted values persist in one
   * commit, and only then are they answered Accepted (or RebootRequired).
   */
  async set(requests: SetVariableDataType[]): Promise<SetVariableResultType[]> {
    const writes: Record<string, string> = {};
    const results: SetVariableResultType[] = requests.map((req) => {
      const base = { component: req.component, variable: req.variable };
      const attributeType = req.attributeType ?? 'Actual';
      const found = this.#find(req.component, req.variable);
      if ('status' in found) return { ...base, attributeStatus: found.status };
      if (attributeType !== 'Actual') {
        return { ...base, attributeType, attributeStatus: 'NotSupportedAttributeType' };
      }
      const { def } = found;
      if (def.mutability === 'ReadOnly') {
        return {
          ...base,
          attributeType,
          attributeStatus: 'Rejected',
          attributeStatusInfo: { reasonCode: 'ReadOnly' },
        };
      }
      const problem = this.#check(def, req.attributeValue);
      if (problem !== null) {
        return {
          ...base,
          attributeType,
          attributeStatus: 'Rejected',
          attributeStatusInfo: { reasonCode: 'InvalidValue', additionalInfo: problem },
        };
      }
      writes[variableKey(def)] = def.storedValue?.(req.attributeValue) ?? req.attributeValue;
      if (def.alsoStore !== undefined) {
        const { value } = def.alsoStore;
        const key = this.#place(def.alsoStore.key);
        writes[key] = value(req.attributeValue, writes[key] ?? this.#values.get(key));
      }
      return {
        ...base,
        attributeType,
        attributeStatus: def.rebootRequired === true ? 'RebootRequired' : 'Accepted',
      };
    });
    const keys = Object.keys(writes);
    if (keys.length > 0) {
      await this.#store.setConfig(writes);
      for (const [key, value] of Object.entries(writes)) this.#values.set(key, value);
      for (const listener of this.#listeners) listener(keys);
    }
    return results;
  }

  /** The report entries of a GetBaseReport (B07). */
  report(base: ReportBase): ReportDataType[] {
    const defs = VARIABLES.filter((def) => {
      if (base === 'ConfigurationInventory') return def.mutability !== 'ReadOnly';
      if (base === 'SummaryInventory') {
        return def.variable === 'Available' || def.variable === 'Enabled';
      }
      return true;
    });
    return defs.map((def) => this.#entry(def));
  }

  /**
   * The report entries of a GetReport (OCPP 2.1 B08, safety spec R1): the variables of the named
   * components (B08.FR.11, every variable when none is named, B08.FR.20, every instance when none
   * is named, B08.FR.21 and FR.25) whose component meets one of the criteria (B08.FR.07 to FR.10,
   * OR between them, B08.FR.13); with both, their intersection (B08.FR.05). A component with an
   * EVSE matches nothing: the controller has none (LC.011). Empty: EmptyResultSet (B08.FR.15).
   */
  customReport(
    criteria?: readonly ComponentCriterion[],
    componentVariables?: readonly ComponentVariable[],
  ): ReportDataType[] {
    const componentKey = (d: Pick<VariableDef, 'component' | 'componentInstance'>): string =>
      `${d.component}\u0000${d.componentInstance ?? ''}`;
    const named = (def: VariableDef): boolean =>
      componentVariables === undefined ||
      componentVariables.length === 0 ||
      componentVariables.some((cv) => {
        if (cv.component.name !== def.component) return false;
        if (cv.component.evse !== undefined) return false;
        if (cv.component.instance !== undefined && cv.component.instance !== def.componentInstance)
          return false;
        if (cv.variable === undefined) return true;
        if (cv.variable.name !== def.variable) return false;
        return cv.variable.instance === undefined || cv.variable.instance === def.variableInstance;
      });
    const valueIn = (component: string, variable: string): string | undefined => {
      const def = VARIABLES.find(
        (d) =>
          componentKey(d) === component &&
          d.variable === variable &&
          d.variableInstance === undefined,
      );
      return def === undefined ? undefined : this.#valueOf(def);
    };
    const meets = (def: VariableDef): boolean => {
      if (criteria === undefined || criteria.length === 0) return true;
      const key = componentKey(def);
      return criteria.some((c) => {
        const value = valueIn(key, c);
        return c === 'Problem' ? value === 'true' : value === undefined || value === 'true';
      });
    };
    return VARIABLES.filter((def) => named(def) && meets(def)).map((def) => this.#entry(def));
  }

  #entry(def: VariableDef): ReportDataType {
    return {
      component: {
        name: def.component,
        ...(def.componentInstance === undefined ? {} : { instance: def.componentInstance }),
      },
      variable: {
        name: def.variable,
        ...(def.variableInstance === undefined ? {} : { instance: def.variableInstance }),
      },
      variableAttribute: [
        {
          type: 'Actual',
          ...(def.mutability === 'WriteOnly' ? {} : { value: this.#valueOf(def) }),
          mutability: def.mutability,
          persistent: true,
          constant: def.constant === true,
        },
      ],
      variableCharacteristics: {
        dataType: def.dataType,
        supportsMonitoring: false,
        ...(def.valuesList === undefined ? {} : { valuesList: def.valuesList }),
        ...(def.unit === undefined ? {} : { unit: def.unit }),
        ...(def.minLimit === undefined ? {} : { minLimit: def.minLimit }),
        ...(def.maxLimit === undefined ? {} : { maxLimit: def.maxLimit }),
      },
    };
  }
}

export const MODULE = 'device-model';
