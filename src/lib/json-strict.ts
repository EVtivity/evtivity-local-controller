// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** An integer field's number: digits only, no fraction (not even `.0`) and no exponent. */
const CANONICAL_INTEGER = /^-?(0|[1-9]\d*)$/;
/**
 * Fields (lower-cased) the member command guard reads as integers: profile and transaction ids,
 * stack levels, EVSE and connector numbers. A firmware integer reader stops at a dot, so
 * `100.9999999999999999` is 100 there and 101 in JavaScript (review).
 */
export const INTEGER_FIELDS = new Set([
  'id',
  'chargingprofileid',
  'stacklevel',
  'evseid',
  'connectorid',
  'transactionid',
]);

interface Container {
  /** The keys seen so far in an object (as JSON names, letter case kept); null for an array. */
  keys: Set<string> | null;
  /** The key that holds this container (its numbers count as that field). */
  key: string | null;
}

/**
 * Whether a call to a member the controller limits must be refused because its meaning depends
 * on the parser (Universal mode plan 7 and its reviews). The guard forwards an inspected call
 * re-serialized, which settles number forms and spacing; these remain, at every nesting level:
 * - an object key with a character outside ASCII (OCPP field names are ASCII; Unicode case rules
 *   such as U+017F or the Kelvin sign fold into ASCII letters in some bindings);
 * - one object with the same key twice, compared after escape decoding and ASCII lower-casing
 *   (JSON.parse keeps the last; other parsers keep the first, and case-insensitive bindings read
 *   `chargingProfile` and `ChargingProfile` as one key);
 * - in an integer field (INTEGER_FIELDS, also inside an array under it) a number with a fraction
 *   or an exponent: JSON.parse would round `100.9999999999999999` to 101 before the guard saw it.
 * The text must already parse as JSON; this scanner only reads it.
 */
export function ambiguousJson(text: string): boolean {
  const stack: Container[] = [];
  /** Whether the next string in the innermost object is a key. */
  let expectKey = false;
  /** The key whose value comes next (null inside an array or before a key). */
  let valueKey: string | null = null;
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const top = stack.at(-1);
      if (expectKey && top?.keys != null) {
        // Review L1: a key repeated in one object is ambiguous (RFC 8259 section 4: "the
        // behavior of software that receives such an object is unpredictable"), compared as JSON
        // compares names, after unescaping and with letter case kept. A key the schemas do not
        // name (another case, non-ASCII) is refused by the schema check instead.
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        expectKey = false;
        // Integer fields are matched without letter case: a key in another case is refused by
        // the schema anyway, and its number must not slip past the number-form rule first.
        valueKey = key.toLowerCase();
      } else {
        valueKey = null;
      }
      i = end + 1;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let end = i + 1;
      while (end < text.length && /[0-9eE.+-]/.test(text[end] ?? '')) end++;
      const token = text.slice(i, end);
      const top = stack.at(-1);
      const field = valueKey ?? (top?.keys === null ? top.key : null);
      const integer = field !== null && INTEGER_FIELDS.has(field);
      if (integer && !CANONICAL_INTEGER.test(token)) return true;
      // A number too large for a double (1e400) reads as Infinity here and otherwise elsewhere.
      if (!Number.isFinite(Number(token))) return true;
      valueKey = null;
      i = end;
      continue;
    }
    if (ch === '{') {
      stack.push({ keys: new Set(), key: valueKey });
      expectKey = true;
      valueKey = null;
    } else if (ch === '[') {
      stack.push({ keys: null, key: valueKey });
      valueKey = null;
    } else if (ch === '}' || ch === ']') {
      stack.pop();
      expectKey = false;
      valueKey = null;
    } else if (ch === ',') {
      expectKey = stack.at(-1)?.keys != null;
      valueKey = null;
    }
    i++;
  }
  return false;
}
