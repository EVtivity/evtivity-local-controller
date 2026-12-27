// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Where a requirement stands for this controller:
 * - `met`: the controller meets it; a test title names the id.
 * - `partly`: the controller meets part of it; a test title names the id, `note` says what is
 *   missing (the architecture notes, "Deviations from the OCA note").
 * - `not-met`: the controller does not meet it; `note` says what it does instead.
 * - `csms`: a duty of the CSMS, not of the controller.
 * - `station`: behavior of the charging station, not of the controller.
 */
export type RequirementStatus = 'met' | 'partly' | 'not-met' | 'csms' | 'station';

export interface Requirement {
  id: string;
  /** What the requirement asks, in short. */
  text: string;
  status: RequirementStatus;
  note?: string;
}

/**
 * Every requirement id of the OCA application note "Local Controllers in OCPP 2.x", v1.0,
 * 01-12-2026 ([OCA-LC], the architecture notes): sections 4.1 to 4.3 (LC.0xx) and the use cases of
 * section 5 (LC01, LC02, LC03).
 */
export const REQUIREMENTS: readonly Requirement[] = [
  {
    id: 'LC.010',
    text: 'Own websocket to the CSMS with its own identity (RECOMMENDED)',
    status: 'met',
    note: 'EVtivity mode; Universal mode has no own connection (configuration through the admin page, note section 2).',
  },
  {
    id: 'LC.011',
    text: 'No ChargingStation, EVSE or Connector component in a device model report',
    status: 'met',
  },
  { id: 'LC.012', text: 'Report LocalController with Functions', status: 'met' },
  {
    id: 'LC.014',
    text: 'The CSMS SHOULD assume Proxy when the LC reports no Functions',
    status: 'csms',
  },
  {
    id: 'LC.015',
    text: 'Own boot Rejected: close every CSMS socket, open none until a boot not Rejected',
    status: 'met',
  },
  { id: 'LC.016', text: 'Own boot Pending does not affect member connections', status: 'met' },
  {
    id: 'LC.017',
    text: 'LC actively managed: security updates and credential changes',
    status: 'met',
  },
  {
    id: 'LC.018',
    text: 'Secure boot and hardware-backed key storage RECOMMENDED',
    status: 'partly',
    note: 'Encrypted store (SQLCipher) and encrypted PKCS#8 keys; no secure boot or TPM use yet (the architecture notes, Deviations).',
  },
  { id: 'LC.019', text: 'CSR DNS name unique to LC and matching OcppLcUrl', status: 'met' },
  {
    id: 'LC.020',
    text: 'Highest common version in Sec-WebSocket-Protocol',
    status: 'met',
    note: 'One version per upgrade, the highest shared one first; the next one alone only after the CSMS refused the subprotocol (no subprotocol selected or HTTP 400).',
  },
  { id: 'LC.022', text: 'Station link lost: close its CSMS socket', status: 'met' },
  {
    id: 'LC.030',
    text: 'Forward every request both ways unless another requirement says otherwise',
    status: 'met',
    note: 'Every CSMS call to a member is forwarded unchanged (canonical JSON for guarded actions), a call that could lift the controller limit after room. Exceptions a rule requires or allows: a TxProfile or TxDefaultProfile held, and a clear that names a held one answered from the store (LC01.FR.030); a frame that cannot be read or does not meet its schema, or that holds a repeated key or an integer in a fraction or exponent form, answered with a CALLERROR (OCPP-J 4.2.3, RFC 8259 section 4); an action that is not in the OCPP action set of the member version (exact match) answered NotImplemented before the guard (OCPP-J 4.1.6, 4.1.7, 4.3); a second CSMS CALL while one is outstanding waits in the member lane, and one still queued at its deadline, when it has timed out at the CSMS, is dropped unsent and unanswered (OCPP-J 4.1.1); OCPP 1.6 members keep the guard (the note covers OCPP 2.0.1 and 2.1 only). A lifting call that finds no room before the CSMS timeout, or whose record cannot be stored, answered CALLERROR InternalError: the controller could otherwise not keep the allocation of LC01.FR.020 (the conformance guide, Interpretation register). the architecture notes, Deviations.',
  },
  {
    id: 'LC.040',
    text: "Forward responses both ways; replies to LC's own calls stay at LC",
    status: 'met',
    note: 'With load balancing the answers to GetChargingProfiles and ClearChargingProfile also cover the CSMS profiles the controller holds (LC01.FR.030); nothing a station answers is left out.',
  },
  {
    id: 'LC.050',
    text: 'Open CSMS socket for the station with its unverified credentials',
    status: 'met',
  },
  { id: 'LC.051', text: 'CSMS does not authenticate: close station socket', status: 'met' },
  { id: 'LC.052', text: 'CSMS accepts: accept and cache credentials', status: 'met' },
  { id: 'LC.053', text: 'Only a salted hash, never the password', status: 'met' },
  {
    id: 'LC.054',
    text: 'Remove credentials older than CredentialsCacheLifeTime since last accept',
    status: 'met',
  },
  {
    id: 'LC.055',
    text: 'Cache only credentials the station presented and CSMS accepted',
    status: 'met',
  },
  {
    id: 'LC.060',
    text: 'CSMS away, no cache, AcceptConnectionWithoutAuthentication false: refuse',
    status: 'met',
  },
  {
    id: 'LC.061',
    text: 'Same with the option true: accept unverified',
    status: 'met',
  },
  {
    id: 'LC.063',
    text: 'Unverified station boot: Pending',
    status: 'met',
  },
  {
    id: 'LC.064',
    text: 'Unverified station, any other message before Accepted: CALLERROR SecurityError',
    status: 'met',
  },
  {
    id: 'LC.065',
    text: 'Open CSMS socket with unverified credentials when CSMS is or comes online',
    status: 'met',
  },
  {
    id: 'LC.066',
    text: 'CSMS authenticated: TriggerMessage(BootNotification), cache credentials',
    status: 'met',
  },
  { id: 'LC.067', text: 'The station answers the trigger and boots', status: 'station' },
  { id: 'LC.070', text: 'CSMS did not authenticate: close station socket', status: 'met' },
  {
    id: 'LC.080',
    text: 'A profile 2 station with cached credentials that rebooted sends a boot',
    status: 'station',
  },
  {
    id: 'LC.081',
    text: 'Profile 3 station with valid client certificate: accept',
    status: 'met',
  },
  { id: 'LC.082', text: 'Open CSMS socket for it with the LC client certificate', status: 'met' },
  { id: 'LC.083', text: 'The CSMS checks the station is in the LC cluster', status: 'csms' },
  { id: 'LC.084', text: 'A profile 3 station that rebooted sends a boot', status: 'station' },
  {
    id: 'LC.090',
    text: 'LocalBootNotificationResponse = Accepted: answer Accepted',
    status: 'met',
  },
  {
    id: 'LC.091',
    text: 'LocalBootNotificationResponse Pending: answer Pending',
    status: 'met',
  },
  {
    id: 'LC.092',
    text: 'LocalBootNotificationResponse Rejected: answer Rejected',
    status: 'met',
  },
  {
    id: 'LC.093',
    text: 'Open CSMS socket with the presented credentials when CSMS is or comes online',
    status: 'met',
  },
  { id: 'LC.094', text: 'CSMS rejects: close station, drop cached credentials', status: 'met' },
  { id: 'LC.095', text: 'CSMS authenticates: TriggerMessage(BootNotification)', status: 'met' },
  { id: 'LC.096', text: 'Trigger Accepted: forward the station boot', status: 'met' },
  {
    id: 'LC.097',
    text: "Trigger Rejected: LC sends the boot with the station's data",
    status: 'met',
  },
  {
    id: 'LC.098',
    text: 'CSMS answers Rejected or Pending: drop cached credentials',
    status: 'met',
    note: 'The drop goes through the credentials cache, which fences every attempt issued so far: an acceptance still hashing never writes the entry back, and a fenced entry never verifies.',
  },
  { id: 'LC.099', text: 'Then Reset(Immediate) the station', status: 'met' },
  {
    id: 'LC.100',
    text: 'No local LB: MAY close member sockets',
    status: 'met',
    note: 'Not used: the controller supports load balancing and keeps the sockets open with every function (LC.110).',
  },
  {
    id: 'LC.110',
    text: 'Local LB supported: keep member sockets open',
    status: 'met',
    note: 'With a full disk the controller closes the one station whose TransactionEvent it cannot store, so the station keeps it (the architecture notes, Offline Queue).',
  },
  {
    id: 'LC.120',
    text: 'StatusNotification or NotifyEvent(AvailabilityState): accept, keep only the latest, forward later',
    status: 'met',
  },
  {
    id: 'LC.121',
    text: 'TransactionEvent: answer empty, store, forward later',
    status: 'met',
  },
  {
    id: 'LC.122',
    text: 'Other NotifyEvents within OfflineQueuingSeverity: answer, store, forward',
    status: 'met',
  },
  { id: 'LC.123', text: 'Discard CSMS replies to the queued messages', status: 'met' },
  {
    id: 'LC.124',
    text: 'Answer what LC can handle locally',
    status: 'met',
  },
  { id: 'LC.125', text: 'Anything else: no answer', status: 'met' },
  {
    id: 'LC.130',
    text: 'Station reply to a CSMS call while offline: neither store nor forward',
    status: 'met',
  },
  {
    id: 'LC.140',
    text: 'Low memory: MAY drop Updated events without a limit trigger',
    status: 'met',
  },
  {
    id: 'LC.150',
    text: 'After more than OfflineThreshold: send current availability of every EVSE',
    status: 'met',
  },
  {
    id: 'LC.200',
    text: 'Send all stored messages',
    status: 'met',
    note: 'Those of a station that is not connected go when it connects again (LC.022 closes its CSMS connection until then; the conformance guide, Interpretation register).',
  },
  {
    id: 'LC.220',
    text: 'TransactionEvent refused or timed out: retry per E13',
    status: 'met',
    note: 'After the last attempt the message leaves the queue. A copy stays for the operator and goes out again only on request.',
  },
  { id: 'LC.230', text: 'Other request timed out: drop', status: 'met' },
  {
    id: 'LC01.FR.010',
    text: 'LC that supports LB: report SmartChargingCtrlr.Enabled true and Functions containing LocalLoadBalancing',
    status: 'met',
  },
  {
    id: 'LC01.FR.020',
    text: 'Allocate EMS ExternalConstraints, CSMS ChargingStationMaxProfile on LC, or a configured capacity among stations as Tx(Default)Profiles',
    status: 'met',
    note: "Each member's share goes out as the controller's TxProfile on every charging EVSE; the station maximum at the top stack level carries the whole share as the backstop (the architecture notes, Shares as Tx profiles).",
  },
  {
    id: 'LC01.FR.030',
    text: 'CSMS Tx(Default)Profile for a member: do not forward it; make the allocation adhere to it',
    status: 'met',
    note: 'Held and answered by the controller and folded into its share TxProfile per EVSE and transaction, never above it; a CSMS clear of Tx purposes is forwarded and applied to the store (the architecture notes, CSMS transaction limits).',
  },
  {
    id: 'LC01.FR.040',
    text: 'MAY set TxDefaultProfile as a safe minimum',
    status: 'met',
    note: 'A TxDefaultProfile on EVSE 0 at 0 W (owner decision D3) when a member becomes limited, cleared when it stops being limited.',
  },
  { id: 'LC02.FR.010', text: 'Report AuthCacheCtrlr.Available true', status: 'met' },
  {
    id: 'LC02.FR.020',
    text: 'Enabled true and Functions with AuthorizationCache once enabled',
    status: 'met',
  },
  { id: 'LC02.FR.030', text: 'Answer Authorize from the cache (C12)', status: 'met' },
  { id: 'LC02.FR.100', text: 'Report LocalAuthListCtrlr.Available true', status: 'met' },
  {
    id: 'LC02.FR.110',
    text: 'Enabled true and Functions with LocalAuthorizationList once enabled',
    status: 'met',
  },
  { id: 'LC02.FR.120', text: 'Answer Authorize from the local list (C13, C14)', status: 'met' },
  { id: 'LC02.FR.130', text: 'Apply SendLocalList and answer', status: 'met' },
  { id: 'LC03.FR.010', text: 'Proxy: CSMS messages to station unaltered', status: 'met' },
  { id: 'LC03.FR.020', text: 'Proxy: station messages to CSMS unaltered', status: 'met' },
  { id: 'LC03.FR.030', text: 'Proxy never combined with another function', status: 'met' },
];

/** The ids the controller meets in full or in part: each needs a named test. */
export const REQUIRED_IDS: readonly string[] = REQUIREMENTS.filter(
  (r) => r.status === 'met' || r.status === 'partly',
).map((r) => r.id);

const ID = String.raw`(?:LC\.\d{3}|LC0[1-3]\.FR\.\d{3})`;

/**
 * A test name that starts with one or more requirement ids, such as `LC.121 answers {} and
 * queues`, `LC.063 and LC.064 ...`, `LC.090 to LC.092 ...` or `LC.051, LC.094 ...`.
 */
const TEST_TITLE = new RegExp(
  String.raw`\bit(?:\.each\([^)]*\))?\(\s*['"\x60](${ID}(?:(?:\s*,\s*|\s+and\s+|\s+to\s+)${ID})*)\b`,
  'g',
);

/** `LC.090 to LC.092` gives LC.090, LC.091 and LC.092; ids with different prefixes give none. */
function idRange(from: string, to: string): string[] {
  const split = (id: string): [string, number] => [id.slice(0, -3), Number(id.slice(-3))];
  const [prefix, first] = split(from);
  const [toPrefix, last] = split(to);
  if (prefix !== toPrefix || last < first) return [];
  return Array.from(
    { length: last - first + 1 },
    (_, i) => prefix + String(first + i).padStart(3, '0'),
  );
}

/** The requirement ids named at the start of test titles in the given source text. */
export function requirementIdsIn(source: string): string[] {
  const ids: string[] = [];
  for (const match of source.matchAll(TEST_TITLE)) {
    const list = match[1] ?? '';
    const parts = list.split(/(\s*,\s*|\s+and\s+|\s+to\s+)/);
    for (let i = 0; i < parts.length; i += 2) {
      const id = parts[i] ?? '';
      const next = parts[i + 2];
      if (/^\s+to\s+$/.test(parts[i + 1] ?? '') && next !== undefined) {
        ids.push(...idRange(id, next));
        i += 2;
      } else ids.push(id);
    }
  }
  return [...new Set(ids)];
}

/** Every requirement id with a test in a `*.test.ts` file under the given folders. */
export async function testedRequirementIds(roots: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const root of roots) {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.test.ts')) continue;
      // The check's own example titles name ids on purpose; they test nothing.
      if (entry.name === 'requirements.test.ts') continue;
      const text = await readFile(join(entry.parentPath, entry.name), 'utf8');
      for (const id of requirementIdsIn(text)) found.add(id);
    }
  }
  return found;
}
