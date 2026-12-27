// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * CSMS side (plan 7.2, 7.3): one client websocket per connected station on the same path, plus
 * the LC's own. TLS only, compression offered, backoff with jitter on the own connection, ping.
 */
export * from './connect.js';
export * from './keepalive.js';
export * from './own-connection.js';

export const MODULE = 'csms-link';
