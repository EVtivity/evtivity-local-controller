// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Whose the data in the store is (safety rule S21 of the certificate plan in the CSMS repository).
// Everything the controller got from a CSMS, and every message that waits for one, carries its owner.
// A reader names the present owner and gets nothing else, so nothing has to be moved, marked or taken
// back when the CSMS changes.

import type { ControllerMode } from '../mode/index.js';

/** One CSMS address, however it is written: the connections drop a trailing slash (`csmsUrlFor`). */
export function csmsHref(csmsUrl: string): string {
  const url = new URL(csmsUrl);
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.href.replace(/\/$/, '');
}

/** The one key of a CSMS: the mode, the identity of the controller there, and its address. */
export function csmsOwner(o: {
  mode: ControllerMode;
  identity: string;
  /** Undefined while none is set up. */
  url: string | undefined;
}): string {
  return `${o.mode} ${o.identity} ${o.url === undefined ? '-' : csmsHref(o.url)}`;
}

/** What an owner is, for the page of the operator. The identity may hold any character but the ends. */
export function describeOwner(owner: string): { mode: string; identity: string; url: string } {
  const parts = owner.split(' ');
  return { mode: parts[0] ?? '', identity: parts.slice(1, -1).join(' '), url: parts.at(-1) ?? '' };
}

/** The config key in which a version before noted the mode and the CSMS address of its data. */
export const NOTE_KEY = 'lc:dataCsmsUrl';
/** Marks a row of a store from before the owner; the rest is what that version noted. */
export const NOTED = 'noted ';

/**
 * The owner by the note of a version before (`<mode> <address>`, no identity: it is taken for the one
 * of now). Null without a note.
 */
export function ownerByNote(note: string, identity: string): string | null {
  const [mode, url] = note.split(' ');
  if ((mode !== 'evtivity' && mode !== 'universal') || url === undefined || !URL.canParse(url))
    return null;
  return csmsOwner({ mode, identity, url });
}

/**
 * The values in the config table that belong to a CSMS. The device model reads and writes them under
 * the present owner only (`DeviceModel.own`). A new one goes into this list and nowhere else.
 */
export const OWNED_KEYS: ReadonlySet<string> = new Set([
  'lc:ownPasswords',
  'lc:ownCertificates',
  'lc:ownCertificateRequests',
  'lc:csmsRoots',
  'lc:csmsStationTrust',
  'lc:csmsStationTrustCopy',
  'lc:csmsBlocked',
]);

/** Where a value of an owner is stored. */
export const ownedKey = (key: string, owner: string): string => `${key}@${owner}`;

/** The owner of a stored key, or null for one that belongs to the controller itself. */
export function ownerOfKey(stored: string): string | null {
  const at = stored.indexOf('@');
  return at !== -1 && OWNED_KEYS.has(stored.slice(0, at)) ? stored.slice(at + 1) : null;
}
