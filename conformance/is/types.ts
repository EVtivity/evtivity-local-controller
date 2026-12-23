// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * One implementation statement item, like an OCTT PICS entry. A case is Not
 * applicable only through an unsupported item with its reason, never to hide a failure.
 */
export interface IsItem {
  id: string;
  description: string;
  supported: boolean;
  /** Why it is not supported; required when `supported` is false. */
  reason?: string;
  /** A declared value (IS-14 action list, IS-17 allowance, IS-18 delay, IS-11 minimum). */
  value?: string | number | readonly string[];
}

export interface ImplementationStatement {
  mode: 'evtivity' | 'universal';
  items: readonly IsItem[];
}

/** The item with the id; throws on an unknown id (a case naming a missing item is a bug). */
export function isItem(is: ImplementationStatement, id: string): IsItem {
  const item = is.items.find((i) => i.id === id);
  if (item === undefined) throw new Error(`unknown implementation statement item ${id}`);
  return item;
}
