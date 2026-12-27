// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** The lowest Node version the LC runs on; equals the `engines.node` range `^26.15.0`. */
export const MIN_NODE_VERSION = { major: 26, minor: 15, patch: 0 } as const;

/**
 * True when the version satisfies `^26.15.0`: major 26, at least 26.15.0. The container
 * checks it at startup (plan task 2.8), so an image on another Node line refuses to run.
 */
export function satisfiesNodeRange(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (match === null) return false;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (major !== MIN_NODE_VERSION.major) return false;
  if (minor !== MIN_NODE_VERSION.minor) return minor > MIN_NODE_VERSION.minor;
  return patch >= MIN_NODE_VERSION.patch;
}
