// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * JSON number text every parser reads the same: no exponent and no leading zero. A fraction may
 * end in zero (`16.0`, common from CSMS encoders) in a decimal field such as a limit.
 */
const CANONICAL_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/;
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
  /** The keys seen so far in an object (lower-cased); null for an array. */
  keys: Set<string> | null;
  /** The key that holds this container (its numbers count as that field). */
  key: string | null;
}

/**
 * Whether JSON text may be read differently by two parsers (Universal mode plan 7 and its
 * reviews), at every nesting level:
 * - a byte order mark;
 * - an object key with a character outside ASCII (OCPP field names are ASCII; Unicode case rules
 *   such as U+017F or the Kelvin sign fold into ASCII letters in some bindings);
 * - one object with the same key twice, compared after escape decoding and ASCII lower-casing
 *   (JSON.parse keeps the last; other parsers keep the first, and case-insensitive bindings read
 *   `chargingProfile` and `ChargingProfile` as one key);
 * - a number with an exponent, a leading zero or `-0`, and in an integer field (INTEGER_FIELDS,
 *   also inside an array under it) any fraction.
 * The text must already parse as JSON; this scanner only reads it.
 */
export function ambiguousJson(text: string): boolean {
  if (text.charCodeAt(0) === 0xfeff) return true;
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
        const raw = JSON.parse(text.slice(i, end + 1)) as string;
        if (!/^[\x20-\x7e]*$/.test(raw)) return true;
        const key = raw.toLowerCase();
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        expectKey = false;
        valueKey = key;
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
      if (token === '-0' || !(integer ? CANONICAL_INTEGER : CANONICAL_NUMBER).test(token)) {
        return true;
      }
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
