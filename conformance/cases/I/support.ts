// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomUUID } from 'node:crypto';
import type { Endpoint } from '../../actors/endpoint.js';
import { FIXED_TIME, fullPayload, minimalPayload, schemaOf } from '../../runner/payloads.js';
import { payloadProblem } from '../../runner/schema-check.js';
import type { OcppVersion } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';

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

function resolve(root: Schema, s: Schema): Schema {
  if (s.$ref === undefined) return s;
  const target = root.definitions?.[s.$ref.replace('#/definitions/', '')];
  if (target === undefined) throw new Error(`unresolved ${s.$ref}`);
  return resolve(root, target);
}

/** A string at the schema's maximum length (40 characters when it names none). */
function longString(s: Schema): string {
  if (s.format === 'date-time') return FIXED_TIME;
  if (s.format === 'uri') return 'https://example.test/x';
  const len = Math.max(s.minLength ?? 1, s.maxLength ?? 40);
  let out = '';
  while (out.length < len) out += 'Zz9-';
  return out.slice(0, len);
}

function num(s: Schema, integer: boolean): number {
  let v = s.minimum ?? 0;
  if (s.maximum !== undefined && v > s.maximum) v = s.maximum;
  if (integer) v = Math.ceil(v);
  if (s.multipleOf !== undefined) v = Math.ceil(v / s.multipleOf) * s.multipleOf;
  return v;
}

function buildMax(root: Schema, raw: Schema, depth: number): unknown {
  const s = resolve(root, raw);
  if (s.enum !== undefined) return s.enum[0];
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  switch (type) {
    case 'object': {
      const out: Record<string, unknown> = {};
      const required = new Set(s.required ?? []);
      for (const [name, prop] of Object.entries(s.properties ?? {})) {
        const optional = !required.has(name);
        if (optional && (depth > 5 || name === 'customData')) continue;
        out[name] = buildMax(root, prop, depth + 1);
      }
      return out;
    }
    case 'array': {
      const count = Math.min(Math.max(s.minItems ?? 1, 1), s.maxItems ?? 1);
      return Array.from({ length: count }, () => buildMax(root, s.items ?? {}, depth + 1));
    }
    case 'string':
      return longString(s);
    case 'integer':
      return num(s, true);
    case 'number':
      return num(s, false);
    case 'boolean':
      return true;
    default:
      return {};
  }
}

/**
 * A valid payload with every optional field and every string at its maximum length (TC_LC_I_01
 * "strings at their maximum length"); the full fixture when that payload does not validate.
 */
export function maxPayload(
  version: OcppVersion,
  action: string,
  kind: 'request' | 'response',
): Record<string, unknown> {
  const root = schemaOf(version, action, kind) as Schema;
  const p = buildMax(root, root, 0) as Record<string, unknown>;
  return payloadProblem(version, action, kind, p) === null ? p : fullPayload(version, action, kind);
}

/** The two fixtures of an action: minimal and long. */
export function fixtures(
  version: OcppVersion,
  action: string,
  kind: 'request' | 'response',
): [string, Record<string, unknown>][] {
  return [
    ['minimal', minimalPayload(version, action, kind)],
    ['long', maxPayload(version, action, kind)],
  ];
}

/**
 * Unusual but valid JSON (TC_LC_I_01 step 1): extra whitespace and line breaks, keys in reverse
 * schema order, the first character of each string as a \\u escape, integers written as `6.0`
 * and `6e0` in turn, other numbers with an `E0` exponent.
 */
export function unusualJson(value: unknown): string {
  let n = 0;
  const write = (v: unknown, indent: string): string => {
    if (v === null) return 'null';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'number') {
      if (Number.isInteger(v)) return n++ % 2 === 0 ? `${String(v)}.0` : `${String(v)}e0`;
      return `${String(v)}E0`;
    }
    if (typeof v === 'string') {
      const json = JSON.stringify(v);
      const first = v.codePointAt(0);
      if (first === undefined || first > 0x7e || first < 0x20 || v[0] === '"' || v[0] === '\\')
        return json;
      return `"\\u${first.toString(16).padStart(4, '0')}${json.slice(2)}`;
    }
    const inner = `${indent}   `;
    if (Array.isArray(v)) {
      if (v.length === 0) return '[ ]';
      return `[\n${inner}${v.map((x) => write(x, inner)).join(` ,\n${inner}`)}\n${indent} ]`;
    }
    const entries = Object.entries(v as Record<string, unknown>).reverse();
    if (entries.length === 0) return '{ }';
    return `{\n${inner}${entries.map(([k, x]) => `${JSON.stringify(k)} :\t${write(x, inner)}`).join(` ,\n${inner}`)}\n${indent} }`;
  };
  return write(value, '');
}

/** A CALL frame in the unusual form; returns its id and text. */
export function unusualCall(action: string, payload: unknown): { id: string; text: string } {
  const id = randomUUID();
  return { id, text: `[ 2 ,  "${id}" ,\t"${action}" ,\n${unusualJson(payload)} ]` };
}

/** A CALLRESULT frame in the unusual form. */
export function unusualResult(id: string, payload: unknown): string {
  return `[3,\n  "${id}" ,  ${unusualJson(payload)}\n]`;
}

/** A CALLERROR frame in the unusual form, with an escaped description and details. */
export function unusualError(id: string): string {
  return `[ 4 , "${id}" , "GenericError" , "\\u0047eneric error from the sender \\u00e9" , { "detail" : 1.0 , "why" : "\\u0078" } ]`;
}

/** Waits until `to` received a frame with the message id; returns its text or undefined. */
export async function frameAt(
  to: Endpoint,
  id: string,
  from: number,
  type: number | number[],
  timeoutMs = 15_000,
): Promise<string | undefined> {
  const find = (): string | undefined =>
    to.frames
      .slice(from)
      .find(
        (f) =>
          f.dir === 'in' &&
          (Array.isArray(type) ? type : [type]).includes(Number(f.message?.[0])) &&
          f.message?.[1] === id,
      )?.text;
  try {
    await waitUntil(() => find() !== undefined, `frame ${id} at ${to.label}`, timeoutMs);
  } catch {
    return undefined;
  }
  return find();
}

/** True when the reply to `id` reached `endpoint` (any type). */
export async function replied(
  endpoint: Endpoint,
  id: string,
  timeoutMs = 15_000,
): Promise<boolean> {
  try {
    await endpoint.waitReply(id, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/** A request payload outside its schema (TC_LC_I_01 step 3): a Reset with a numeric type. */
export function invalidReset(): { action: string; payload: Record<string, unknown> } {
  return { action: 'Reset', payload: { type: 42, unexpected: true } };
}

/** An action name no OCPP version defines. */
export const UNKNOWN_ACTION = 'ConformanceUnknownAction';
