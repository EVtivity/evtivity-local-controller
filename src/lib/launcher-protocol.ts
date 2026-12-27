// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** What the controller process and the launcher of a native install agree on. */

/** Exit code of a store newer than this version: only the store copy of an update helps. */
export const EXIT_STORE_SCHEMA = 65;

/**
 * The start of the folder name, beside the store, of the store of a version that was taken back. The
 * launcher makes the folder, the controller takes its waiting messages over, and nothing deletes it.
 */
export const STORE_SET_ASIDE = 'store-set-aside-';

/** Environment variable with the version of the package, set by the launcher. */
export const PACKAGE_VERSION_ENV = 'LC_PACKAGE_VERSION';

/** The message the launcher stops the controller with. */
export const SHUTDOWN_MESSAGE = { type: 'shutdown' } as const;
