// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * JSON number text every parser reads the same: no exponent and no leading zero. A fraction may
 * end in zero (`16.0`, common from CSMS encoders): an integer field read from it is the same
 * value everywhere, and a field that must be an integer is checked by the guard.
 */
const CANONICAL_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/;

/**
 * Whether JSON text may be read differently by two parsers (Universal mode plan 7, reviews M3
 * and the parser differential follow-up), at every nesting level:
 * - a byte order mark;
 * - one object with the same key twice, compared after escape decoding, Unicode NFC
 *   normalization and lower-casing (JSON.parse keeps the last; other parsers keep the first, and
 *   case-insensitive bindings read `chargingProfile` and `ChargingProfile` as one key);
 * - a number in a form parsers may convert differently: an exponent (a naive integer reader
 *   takes `1e9` as 1), a leading zero (`007` may read as octal) or `-0`.
 * The text must already parse as JSON; this scanner only reads it.
 */
export function ambiguousJson(text: string): boolean {
  if (text.charCodeAt(0) === 0xfeff) return true;
  const objects: (Set<string> | null)[] = [];
  /** Whether the next string in the innermost object is a key. */
  let expectKey = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const top = objects.at(-1);
      if (expectKey && top != null) {
        const key = (JSON.parse(text.slice(i, end + 1)) as string).normalize('NFC').toLowerCase();
        if (top.has(key)) return true;
        top.add(key);
        expectKey = false;
      }
      i = end + 1;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let end = i + 1;
      while (end < text.length && /[0-9eE.+-]/.test(text[end] ?? '')) end++;
      const token = text.slice(i, end);
      if (!CANONICAL_NUMBER.test(token) || token === '-0') return true;
      i = end;
      continue;
    }
    if (ch === '{') {
      objects.push(new Set());
      expectKey = true;
    } else if (ch === '[') {
      objects.push(null);
    } else if (ch === '}' || ch === ']') {
      objects.pop();
      expectKey = false;
    } else if (ch === ',') {
      expectKey = objects.at(-1) != null;
    }
    i++;
  }
  return false;
}
