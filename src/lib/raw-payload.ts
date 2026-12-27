// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * The payload of an OCPP-J CALL frame (`[2, "<id>", "<action>", <payload>]`) as the exact text the
 * sender wrote, so a queued message reaches the CSMS byte-identical (invariant I6): parsing and
 * serializing again could change number spellings, escapes or key order. Returns null when the
 * frame is not a CALL of that shape; the caller has already parsed it with `parseFrame`.
 */
export function rawCallPayload(text: string): string | null {
  let i = 0;
  const skipWs = (): void => {
    while (i < text.length && /\s/.test(text.charAt(i))) i++;
  };
  const expect = (char: string): boolean => {
    skipWs();
    if (text.charAt(i) !== char) return false;
    i++;
    return true;
  };
  const skipString = (): boolean => {
    skipWs();
    if (text.charAt(i) !== '"') return false;
    i++;
    while (i < text.length) {
      const c = text.charAt(i);
      if (c === '\\') {
        i += 2;
        continue;
      }
      i++;
      if (c === '"') return true;
    }
    return false;
  };
  const skipNumber = (): boolean => {
    skipWs();
    const start = i;
    while (i < text.length && /[-+0-9.eE]/.test(text.charAt(i))) i++;
    return i > start;
  };
  if (!expect('[') || !skipNumber() || !expect(',') || !skipString() || !expect(',')) return null;
  if (!skipString() || !expect(',')) return null;
  const end = text.lastIndexOf(']');
  if (end <= i) return null;
  const payload = text.slice(i, end).trim();
  return payload.startsWith('{') && payload.endsWith('}') ? payload : null;
}

/** A CALL frame around a payload text, keeping the payload bytes as given (I6). */
export function callFrame(id: string, action: string, rawPayload: string): string {
  return `[2,${JSON.stringify(id)},${JSON.stringify(action)},${rawPayload}]`;
}
