// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, createHash } from 'node:crypto';
import { forgetLearned } from '../admin/csms-change.js';
import type { DeviceModel } from '../device-model/index.js';
import type { Logger } from '../lib/logger.js';
import {
  NOTE_KEY,
  csmsHref,
  csmsOwner,
  ownedKey,
  ownerByNote,
  ownerOfKey,
} from '../lib/csms-owner.js';
import {
  CSMS_BLOCKED_KEY,
  CSMS_TRUST_COPY_KEY,
  CSMS_TRUST_KEY,
  OUTDATED_LIST,
} from '../lib/station-trust.js';
import type { ControllerMode } from '../mode/index.js';
import type { Store } from '../store/index.js';

/** The CSMS as it is set up on this controller. */
export interface ConfiguredCsms {
  mode: ControllerMode;
  identity: string;
  /** Undefined while none is set up (Universal mode). */
  url: string | undefined;
  /** The CA of the setup, never a root the CSMS installed: that one is no other CSMS. */
  ca: string;
}

/** Their mark of a setup whose cleanup was still due. */
const NOTED_CHANGE_KEY = 'lc:csmsChanged';
const PASSWORDS = 'lc:ownPasswords';
/**
 * Whom the stations are trusted by. The CSMS sends it again, and an old one is dangerous: it does not
 * know what was revoked since.
 */
const STATION_TRUST: string[] = [CSMS_TRUST_KEY, CSMS_TRUST_COPY_KEY];
/** All that is trusted because a CSMS said so. */
const TRUST = ['lc:csmsRoots', ...STATION_TRUST];

/**
 * Whom a CSMS blocked stays for good, also when all else of it goes: only its next list ends a block,
 * and a block that is gone too early lets a station in (safety rule S28).
 */
const isBlockList = (key: string): boolean => key.startsWith(`${CSMS_BLOCKED_KEY}@`);

/**
 * The entries that delete these stored values. A list of the stations leaves the note that there was
 * one: without it the authority of the bootstrap file would count again, with every certificate the
 * CSMS revoked.
 */
function dropped(values: Iterable<[string, string]>, which: (key: string) => boolean) {
  const entries: Record<`lc:${string}`, string> = {};
  for (const [key, value] of values) {
    if (!which(key) || value === '' || value === OUTDATED_LIST || isBlockList(key)) continue;
    const list = STATION_TRUST.some((name) => key.startsWith(`${name}@`));
    entries[key as `lc:${string}`] = list ? OUTDATED_LIST : '';
  }
  return entries;
}

/** The fingerprints of the CA the trust of an owner was given under, and when it was here last. */
const CA_OF = (owner: string): string => `lc:csmsCa@${owner}`;
const SEEN_BY = (owner: string): string => `lc:csmsSeen@${owner}`;
/** When a connection to it was open last, in the order of the owners. */
const OPENED_BY = (owner: string): string => `lc:csmsOpened@${owner}`;

const highest = (values: ReadonlyMap<string, string>, prefix: string): number =>
  Math.max(0, ...[...values].flatMap(([key, v]) => (key.startsWith(prefix) ? [Number(v)] : [])));

/** In no order. An unreadable CA counts by its text (`PUBLIC_CA` is one). */
function fingerprints(ca: string): string {
  const blocks = ca.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? [];
  try {
    const all = blocks.map((pem) => new X509Certificate(pem).fingerprint256);
    return all.length === 0 ? ca.trim() : [...new Set(all)].sort().join(' ');
  } catch {
    return createHash('sha256').update(ca).digest('hex');
  }
}

/**
 * At each start, before anything reads the store or connects: names the present owner, so that every
 * reader gets its data and nothing else. Each step may run again after a power cut. Returns the owner.
 */
export async function takeOwnership(o: {
  store: Pick<Store, 'ownQueue' | 'formerSummary'> & Parameters<typeof forgetLearned>[0];
  deviceModel: DeviceModel;
  csms: ConfiguredCsms;
  logger: Logger;
}): Promise<string> {
  const { store, deviceModel, csms, logger } = o;
  const owner = csmsOwner(csms);
  const stored = (key: string): string => deviceModel.stored().get(key) ?? '';
  const entries: Record<string, string> = {};

  // A store from before the owner: its sign-in goes to the CSMS it was noted for.
  const note = stored(NOTE_KEY);
  const noted = ownerByNote(note, csms.identity);
  const passwords = stored(PASSWORDS);
  if (
    passwords !== '' &&
    noted?.startsWith('evtivity ') === true &&
    stored(NOTED_CHANGE_KEY) === ''
  )
    entries[ownedKey(PASSWORDS, noted)] = passwords;
  for (const key of [NOTED_CHANGE_KEY, PASSWORDS]) if (stored(key) !== '') entries[key] = '';

  // Another CA under the same owner is the normal renewal of a CA file, or another CSMS that answers
  // there now. The sign-in stays, because a controller without its present password stays out.
  const drop = (keys: string[]): void => {
    const mine = new Set(keys.map((key) => ownedKey(key, owner)));
    Object.assign(
      entries,
      dropped(deviceModel.stored(), (key) => mine.has(key)),
    );
  };
  const ca = fingerprints(csms.ca);
  if (stored(CA_OF(owner)) !== ca) {
    drop(TRUST);
    entries[CA_OF(owner)] = ca;
  }
  const seen = (of: string): number => Number(stored(SEEN_BY(of)) || 0);
  const last = highest(deviceModel.stored(), SEEN_BY(''));
  // Another owner than at the last start. In one commit: a power cut never leaves the old list with a
  // note that it is the one of the last start.
  if (last === 0 || seen(owner) !== last) {
    entries[SEEN_BY(owner)] = String(last + 1);
    drop(STATION_TRUST);
    // A CSMS that never sent a list here, after one that did: its own comes first too.
    const mine = ownedKey(CSMS_TRUST_KEY, owner);
    const sent = [...deviceModel.stored()].some(
      ([key, value]) => value !== '' && key.startsWith(`${CSMS_TRUST_KEY}@`),
    );
    if (csms.mode === 'evtivity' && sent && stored(mine) === '') entries[mine] = OUTDATED_LIST;
  }
  // The rows of the queue first: the note is what a power cut would leave to find their owner by.
  await store.ownQueue(owner, csms.identity);
  // For an older version that takes the messages of this store over: it knows one CSMS for all of them.
  const oneCsms = csms.url !== undefined && (await store.formerSummary()).length === 0;
  const noteNow = oneCsms ? `${csms.mode} ${csmsHref(csms.url ?? '')}` : '';
  if (noteNow !== note) entries[NOTE_KEY] = noteNow;
  await forgetLearned(store, deviceModel, owner, noted, logger);
  if (Object.keys(entries).length > 0) await deviceModel.store(entries);
  deviceModel.own(owner);
  return owner;
}

/**
 * The CSMS answered: a connection to it is open. Only then may its owner push others out, so no wrong
 * address ever does. Kept is the last other one that was reached and has any data, or one of a store
 * from before the owner. Messages stay: only the operator deletes them, or the storage limit thins them.
 */
export async function ownerConnected(deviceModel: DeviceModel, logger: Logger): Promise<void> {
  const owner = deviceModel.owner();
  const all = deviceModel.stored();
  const opened = (of: string): number => Number(all.get(OPENED_BY(of)) ?? 0);
  const last = highest(all, OPENED_BY(''));
  if (opened(owner) === 0 || opened(owner) !== last)
    await deviceModel.store({ [OPENED_BY(owner)]: String(last + 1) });
  const values = [...all].filter(
    ([key, value]) => value !== '' && value !== OUTDATED_LIST && !isBlockList(key),
  );
  const others = new Set(values.map(([key]) => ownerOfKey(key) ?? owner));
  others.delete(owner);
  const [, ...old] = [...others].sort((a, b) => opened(b) - opened(a));
  if (old.length === 0) return;
  const gone = new Set(old);
  await deviceModel.store(dropped(values, (key) => gone.has(ownerOfKey(key) ?? '')));
  logger.warn({ owners: old.length }, 'the sign-in to a CSMS long before was deleted');
}

/** The entries that delete the sign-in to every CSMS, for the commit that stores a new setup (S21). */
export const withoutSignIns = (deviceModel: DeviceModel): Record<`lc:${string}`, string> =>
  dropped(deviceModel.stored(), (key) => key === PASSWORDS || ownerOfKey(key) !== null);
