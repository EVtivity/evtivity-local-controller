// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Whether JSON text may be read differently by two parsers (Universal mode plan 7, review M3): a
 * byte order mark, or an object with the same key twice (JSON.parse keeps the last, other parsers
 * the first or refuse). Keys compare after escape decoding, so `"id"` and `"id"` are the
 * same key. The text must already parse as JSON; this scanner only reads it.
 */
export function ambiguousJson(text: string): boolean {
  if (text.charCodeAt(0) === 0xfeff) return true;
  const objects: (Set<string> | null)[] = [];
  /** Whether the next string in the innermost object is a key. */
  let expectKey = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const raw = text.slice(i, end + 1);
      const top = objects.at(-1);
      if (expectKey && top != null) {
        const key = JSON.parse(raw) as string;
        if (top.has(key)) return true;
        top.add(key);
        expectKey = false;
      }
      i = end + 1;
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
