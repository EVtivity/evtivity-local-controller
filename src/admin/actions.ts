// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  membersAtRating,
  repeatedLifts,
  withoutStackLevel,
  zoneBudgetText,
  type MemberLimitState,
} from './limit-alarms.js';
import { X509Certificate, randomInt } from 'node:crypto';
import type { UpdateFirmwareRequest } from '@evtivity/ocpp-protocol';
import { LOAD_MANAGEMENT_PROFILE_ID } from '@evtivity/load-rules/load-management-profiles';
import { ADMISSION_KEY, type Admission } from '../bridge/admission.js';
import { parseMemberList, type MemberList } from '../bridge/member-list.js';
import type { MemberConnections } from '../bridge/members.js';
import type { CsmsStatus } from '../csms-link/reachability.js';
import type { DeviceModel } from '../device-model/index.js';
import {
  checkServerTls,
  parseStoredServerTls,
  SERVER_TLS_KEY,
  SERVER_TLS_RSA_KEY,
} from '../lib/server-certificate.js';
import { checkClientTls, type ControllerClientCertificate } from '../lib/client-certificate.js';
import {
  checkClientCaBundle,
  checkMemberCertRules,
  type StationTrust,
} from '../lib/station-trust.js';
import type { LoadBalancer } from '../load-balancer/index.js';
import type { ModeState } from '../mode/index.js';
import type { QueuedMessage, Store } from '../store/index.js';
import { compileLocalLayout, localLayoutSchema } from '../zone/local-layout.js';
import {
  CSMS_ZONE_KEY,
  LAYOUT_REMOVED,
  LOCAL_LAYOUT_KEY,
  LOCAL_LAYOUT_VERSION_KEY,
  LOCAL_ZONE_KEY,
} from '../zone/effective.js';

/** Set while the guided first setup is open: from the first-run code to Finish, never later. */
export const SETUP_OPEN_KEY = 'lc:setupOpen';

const LOCKED_TEXT =
  'The bootstrap file sets the CSMS or the mode. Remove mode, csmsUrl, csmsRootCaFile and security from it and restart the controller to set them here.';

const HOST_WANTED =
  'enter a DNS name, an IPv4 or an IPv6 address, without wss:// and without a port';

/** Why stations cannot connect under this name, or null. */
function stationHostProblem(name: string | null): string | null {
  if (name === null) return HOST_WANTED;
  return loopbackName(name)
    ? `no station can reach ${name}: it means "this computer" on every computer. Enter the name or the network address of the controller`
    : null;
}

const sentence = (text: string): string =>
  `${text.slice(0, 1).toUpperCase()}${text.slice(1)}${text.endsWith('.') ? '' : '.'}`;

/** The answer to a layout form opened before the last change (review M3). */
export const STALE_LAYOUT = 'the layout changed since you opened it; open it again';
import { readStoredZone } from '../load-balancer/stored-zone.js';
import type { Logger } from '../lib/logger.js';
import { parseFunctions } from '../device-model/variables.js';
import { layoutFunctions, powerSharingLabel, setLayoutFunctions } from '../zone/power-sharing.js';
import type { LayoutDraft } from './layout-editor.js';
import { withoutSignIns } from '../csms-link/csms-data.js';
import { canonicalHost, inUrl, loopbackName, urlHost } from '../lib/host-names.js';
import {
  PUBLIC_CA,
  testCsms,
  trustComputerCertificates,
  type PlainProblem,
} from '../csms-link/connect.js';
import {
  SetupCodeError,
  redeemSetupCode,
  type SetupBundle,
  type SetupCodeProblem,
} from '../setup/setup-code.js';
import { OWN_SETUP_KEY, type OwnSetup } from '../setup/settings.js';
import {
  STATION_CA_KEY,
  makeStationCertificate,
  parseStationCa,
  type StationCa,
} from '../setup/station-ca.js';
import type { StationCertificateKind } from './start.js';
import type { FormerMessages, AdminActions } from './server.js';
import { describeOwner } from '../lib/csms-owner.js';
import { admissionLabel, modeLabel } from './ui.js';

/** The answer to a Certificate page form opened before the last profile 3 change. */
export const STALE_TRUST =
  'the certificate settings changed since you opened the page; open it again';

/** A certificate expiring within this many days shows on the Status page. */
const EXPIRY_WARNING_DAYS = 30;

/** Store keys of the CSMS set up on the admin page (Universal mode). */
export const CSMS_URL_KEY = 'lc:csmsUrl';
export const CSMS_CA_KEY = 'lc:csmsRootCa';

/** The offline settings the admin page sets in Universal mode (Task 5): component, variable. */
export const OFFLINE_VARIABLES: readonly [string, string][] = [
  // LocalLoadBalancing on or off (power sharing), beside the authorization functions.
  ['LocalController', 'Functions'],
  ['LocalController', 'AcceptConnectionWithoutAuthentication'],
  ['LocalController', 'LocalBootNotificationResponse'],
  ['LocalController', 'CredentialsCacheLifeTime'],
  ['AuthCtrlr', 'OfflineTxForUnknownIdEnabled'],
];

export interface AdminActionDeps {
  mode: ModeState;
  /** An image controller takes an image digest as its update, a native one a release archive. */
  installKind: 'image' | 'native';
  deviceModel: DeviceModel;
  store: Store;
  memberList: MemberList;
  admission: Admission;
  members: MemberConnections;
  balancer: LoadBalancer;
  /** What a bootstrap file written by hand fixes: the CSMS, the EVtivity mode settings. */
  locks: { csms: boolean; own: boolean };
  /** The bootstrap file is one `evtivity-lc setup` wrote: its certificate is only a start. */
  installed: boolean;
  csmsUrl: string | undefined;
  /** The CA of the CSMS of this run. */
  csmsCa: string | undefined;
  /** Why the controller's own station certificate was not renewed, or null. */
  renewalProblem: () => string | null;
  /** The stations that charge now: a restart waits for them. */
  charging: () => Promise<string[]>;
  csmsStatus: () => CsmsStatus;
  queueDepth: () => number;
  /** The store size against its quota and what was dropped (LC.140). */
  storeStatus: () => string;
  /** One line per store set aside when an update went back (I8). */
  storesSetAside?: string[];
  /** The controller's key passphrase: the uploaded server key is stored encrypted under it. */
  keyPassphrase: string | undefined;
  /** The controller's identity at the CSMS in this run. */
  identity: string;
  /** EVtivity mode: whether the CSMS accepted the controller, and why the last attempt failed. */
  ownState: () => { accepted: boolean; problem: PlainProblem | null };
  /** The address stations connect to, without their identity. */
  stationUrl: () => string;
  /** The port the station server listens on. */
  stationPort: () => number;
  /** The host the station-facing certificate must name (the `OcppLcUrl` host). */
  certificateHost: () => string;
  /** Serves what the store now holds (the station port re-reads `servedServerPairs`). */
  applyServerTls: () => void;
  /** What the station port serves now (`servedServerPairs`, T1). */
  servedServerPairs: () => readonly {
    type: string;
    subject: string;
    validTo: string;
    selfSigned: boolean;
  }[];
  /** Profile 3 members (profile 3 plan): the station client CA, the rules and the profiles. */
  stationTrust: StationTrust;
  /** The certificate the controller presents to the CSMS for profile 3 members (D1 (a)). */
  controllerClient: ControllerClientCertificate;
  /** Refused member certificates since the start, with the last reason and time. */
  certificateRefusals: () => { count: number; lastReason: string; lastAtMs: number };
  dropCredentials: (stationId: string) => void;
  /** The held rows changed on this page: the CSMS gets the new count (EVtivity mode). */
  heldChanged: () => void;
  retryHeld: (data: unknown) => Promise<{ status: string; data?: { released: number } }>;
  /** Sends the messages that wait for a CSMS before to the present one. */
  sendFormer: (owner: string) => Promise<number>;
  updateFirmware: (req: UpdateFirmwareRequest) => Promise<Record<string, unknown>>;
  /** Restarts the controller: `OnIdle` once no member charges, `Immediate` at once. */
  restart: (type: 'OnIdle' | 'Immediate') => Promise<string>;
  now: () => number;
  logger: Logger;
  /** Each limited member's count reasons and lifts (the redesign's Status page alarms). */
  memberLimits?: () => MemberLimitState[];
}

/** The CSMS line of the Status details. */
function reachableText(csms: CsmsStatus): string {
  if (csms.state === 'online') return 'Yes';
  if (csms.state === 'waiting')
    return 'Not known yet. The connection opens with the first station.';
  return csms.problem === null ? 'No' : `No: ${csms.problem}`;
}

/** The admin page's view of the controller (plan 5.4): every change stores before it applies. */
export function createAdminActions(d: AdminActionDeps): AdminActions {
  /** Disconnects the stations the admission no longer admits (a list or layout change). */
  const enforceAdmission = (): void => {
    for (const id of d.members.stationIds()) {
      if (d.admission.has(id)) continue;
      d.members.disconnect(id, 'no longer admitted');
      d.dropCredentials(id);
    }
  };
  const storedZone = () => readStoredZone(() => d.deviceModel.internal(LOCAL_ZONE_KEY));
  const universal = (): boolean => d.mode.controllerMode() === 'universal';
  /** Universal mode: `Functions` follows the stored layout (owner decision 2026-12-19). */
  const matchFunctions = async (): Promise<void> => {
    if (!universal()) return;
    const functions = layoutFunctions(
      d.deviceModel.functions().join(','),
      storedZone().kind !== 'none',
    );
    if (functions !== null) await setLayoutFunctions(d.deviceModel, functions, d.logger);
  };
  /** The rows of the last export: only these can be deleted (safety spec G4). */
  let exported: { stationId: string; seq: number }[] = [];
  /** The version every Certificate page form carries: the trust, the profiles and the upload. */
  const trustVersion = (): string => `${d.stationTrust.version()}${d.controllerClient.version()}`;
  /** The warning of a certificate that expired or expires soon; empty when it is good. */
  const expiring = (label: string, validTo: string): string[] => {
    const end = Date.parse(validTo);
    if (end <= d.now()) return [`${label} expired ${validTo}`];
    if (end <= d.now() + EXPIRY_WARNING_DAYS * 24 * 3600 * 1000)
      return [`${label} expires ${validTo}`];
    return [];
  };
  /** The certificates the station port serves: without a valid one no station can connect. */
  const stationCertificates = (): string =>
    d
      .servedServerPairs()
      .map((p) => {
        const label = p.type.toUpperCase();
        return expiring(label, p.validTo)[0] ?? `${label} valid until ${p.validTo}`;
      })
      .join('; ') || 'None';
  /** The profile 3 line of the Status page: the CA set, problems and certificates near expiry. */
  const profile3Status = (): string => {
    const cas = d.stationTrust.cas();
    const parts: string[] = [...d.stationTrust.problems()];
    if (cas.length === 0) parts.push('no station client CA');
    for (const ca of cas) parts.push(...expiring('station client CA', ca.validTo));
    const client = d.controllerClient.describe();
    if (client === null) {
      if (cas.length > 0) parts.push('no controller client certificate');
    } else parts.push(...expiring('controller client certificate', client.validTo));
    return parts.length === 0 ? `On, ${String(cas.length)} CA` : parts.join('; ');
  };
  /** Refused member certificates (the A00.FR.408 security event's stand-in, review Info). */
  const refusedCertificates = (): string => {
    const r = d.certificateRefusals();
    return r.count === 0
      ? 'None'
      : `${String(r.count)}, last ${new Date(r.lastAtMs).toISOString()}: ${r.lastReason}`;
  };
  const powerSharing = (): string =>
    powerSharingLabel(
      d.mode.controllerMode(),
      universal() ? storedZone() : readStoredZone(() => undefined),
      d.deviceModel.functions(),
    );
  const csmsLine = (): string => {
    const { url, next } = actions.csms();
    if (next === null) return url ?? 'Not set up';
    return `${url === null ? '' : `${url}, `}${next} after a restart`;
  };
  /** Why a CSMS address or its CA cannot be used, or null. */
  const csmsProblem = (url: string, ca: string): string | null => {
    const parsed = URL.parse(url);
    if (parsed === null || parsed.protocol !== 'wss:') return 'the CSMS URL must use wss://';
    if (ca === PUBLIC_CA) return null;
    try {
      new X509Certificate(ca);
      return null;
    } catch (err) {
      return `the CSMS root CA does not parse (${err instanceof Error ? err.message : 'invalid'})`;
    }
  };
  /** Stores the name the stations connect to; false when the address does not take it. */
  const setStationHost = async (name: string): Promise<boolean> => {
    const url = new URL(d.stationUrl());
    url.hostname = inUrl(name);
    if (urlHost(url.toString()) !== name) return false;
    await d.deviceModel.set([
      {
        component: { name: 'LocalController' },
        variable: { name: 'OcppLcUrl' },
        attributeValue: url.toString(),
      },
    ]);
    return d.certificateHost() === name;
  };
  /** Where the certificate the stations see comes from. */
  const stationCertificateKind = (): StationCertificateKind => {
    if (!universal()) return 'csms';
    const uploaded = parseStoredServerTls(d.deviceModel.internal(SERVER_TLS_KEY));
    const ca = parseStationCa(d.deviceModel.internal(STATION_CA_KEY));
    if (uploaded !== null) {
      const leaf = new X509Certificate(uploaded.cert);
      return ca !== null && leaf.checkIssued(new X509Certificate(ca.cert)) ? 'own' : 'uploaded';
    }
    const [served] = d.servedServerPairs();
    // One that signs itself is what an installation starts with, and no station trusts it. In a
    // file written by hand it is somebody's choice.
    return d.installed && served?.selfSigned !== false ? 'none' : 'uploaded';
  };
  /** A setup code was used in this run: its settings apply after the restart. */
  let newSetup = false;
  const actions: AdminActions = {
    powerSharing,
    mode: () => ({
      running: d.mode.controllerMode(),
      next: d.mode.nextMode(),
      fixed: d.mode.fixedByBootstrap(),
    }),
    status: () => ({
      Mode:
        d.mode.nextMode() === d.mode.controllerMode()
          ? modeLabel(d.mode.controllerMode())
          : `${modeLabel(d.mode.controllerMode())}, ${modeLabel(d.mode.nextMode())} at the next start`,
      CSMS: csmsLine(),
      'CSMS reachable': reachableText(d.csmsStatus()),
      Admission: admissionLabel(d.admission.kind()),
      'Admitted stations': d.admission.list().join(', ') || 'None',
      'Connected stations': d.members.stationIds().sort().join(', ') || 'None',
      'Power sharing': powerSharing().replace(/^./, (c) => c.toUpperCase()),
      'Zone budget (kW)': d.balancer.zoneBudgetKw().toFixed(1),
      'Zone within its budget':
        powerSharing() === 'on' ? zoneBudgetText(d.balancer.zoneStatus()) : 'Power sharing is off',
      'Queued messages': String(d.queueDepth()),
      Store: d.storeStatus(),
      ...((d.storesSetAside ?? []).length > 0
        ? { 'Stores set aside': (d.storesSetAside ?? []).join('; ') }
        : {}),
      'Station certificate': stationCertificates(),
      'Profile 3': profile3Status(),
      'Refused certificates': refusedCertificates(),
      'Members at their rating': membersAtRating(d.memberLimits?.() ?? []),
      'Repeated CSMS lifts': repeatedLifts(d.memberLimits?.() ?? []),
    }),
    overview: () => ({
      csms: d.csmsStatus(),
      admitted: d.admission.list().length,
      connected: d.members.stationIds().length,
      budgetKw: d.balancer.zoneBudgetKw(),
      queued: d.queueDepth(),
      withoutStackLevel: withoutStackLevel(d.memberLimits?.() ?? []),
      certificateWarnings: d
        .servedServerPairs()
        .flatMap((p) => expiring(`${p.type.toUpperCase()} station certificate`, p.validTo))
        .concat(
          d.renewalProblem() === null
            ? []
            : [
                `The controller could not renew its station certificate (${d.renewalProblem() ?? ''}). It tries again every 6 hours. Create it again on the Certificate page.`,
              ],
        ),
    }),
    csms: () => {
      const saved = d.locks.csms || !universal() ? undefined : d.deviceModel.internal(CSMS_URL_KEY);
      return {
        url: d.csmsUrl ?? null,
        // A new CA for the same address is a change like a new address.
        next:
          saved === undefined ||
          (saved === d.csmsUrl && d.deviceModel.internal(CSMS_CA_KEY) === d.csmsCa)
            ? null
            : saved,
        fromBootstrap: d.locks.csms,
      };
    },
    async setCsms(url, caPem) {
      if (d.locks.csms) return 'the bootstrap file sets the CSMS';
      const problem = csmsProblem(url, caPem);
      if (problem !== null) return problem;
      await d.deviceModel.setInternal({ [CSMS_URL_KEY]: url, [CSMS_CA_KEY]: caPem });
      return null;
    },
    async testCsms(url, ca) {
      const problem = csmsProblem(url, ca);
      if (problem !== null) return { text: sentence(problem), detail: '' };
      if (ca === PUBLIC_CA) trustComputerCertificates();
      return testCsms(url, ca);
    },
    async connectEvtivity(address, code, ca) {
      const said = (about: SetupCodeProblem, message: string, detail = '') => ({
        about,
        message,
        detail,
      });
      if (d.locks.own || d.mode.fixedByBootstrap()) {
        return said('other', LOCKED_TEXT);
      }
      trustComputerCertificates();
      let bundle: SetupBundle;
      try {
        bundle = await redeemSetupCode({ address, code, ...(ca === '' ? {} : { ca }) });
      } catch (err) {
        if (err instanceof SetupCodeError) return said(err.about, err.message, err.detail);
        throw err;
      }
      const own: OwnSetup = {
        identity: bundle.identity,
        csmsUrl: bundle.csmsUrl,
        csmsCa: bundle.csmsRootCaPem,
        password: bundle.password,
      };
      // One commit: the new mode never starts without its settings.
      await d.mode.storeNext('evtivity', {
        [OWN_SETUP_KEY]: JSON.stringify(own),
        ...withoutSignIns(d.deviceModel),
      });
      newSetup = true;
      const port = d.stationPort();
      const results = await d.deviceModel.set(
        [
          ['OcppLcUrl', `wss://${bundle.dnsName}:${String(bundle.stationPort)}/ocpp`] as const,
          // The port that is open now stays when the CSMS names the same one.
          ...(bundle.stationPort === port
            ? []
            : [['OcppLcTlsPort', String(bundle.stationPort)] as const]),
        ].map(([name, attributeValue]) => ({
          component: { name: 'LocalController' },
          variable: { name },
          attributeValue,
        })),
      );
      for (const r of results) {
        if (r.attributeStatus !== 'Accepted' && r.attributeStatus !== 'RebootRequired')
          d.logger.warn({ variable: r.variable.name, status: r.attributeStatus }, 'not taken');
      }
      return null;
    },
    ownState: () => d.ownState(),
    locks: () => ({ ...d.locks, mode: d.mode.fixedByBootstrap() }),
    stations: () => ({
      url: d.stationUrl(),
      host: d.certificateHost(),
      certificate: stationCertificateKind(),
    }),
    async createStationCertificate(host) {
      const name = canonicalHost(host);
      const wrong = stationHostProblem(name);
      if (name === null || wrong !== null) return wrong;
      if (d.keyPassphrase === undefined)
        return 'the controller has no key passphrase to store the key under';
      const make = (ca: StationCa | null) =>
        makeStationCertificate({
          ca,
          host: name,
          passphrase: d.keyPassphrase ?? '',
          nowMs: d.now(),
        });
      const ca = parseStationCa(d.deviceModel.internal(STATION_CA_KEY));
      let made: ReturnType<typeof make>;
      try {
        made = make(ca);
      } catch (err) {
        if (ca === null) throw err;
        // Its key does not open any more (another key passphrase): only a new CA helps.
        d.logger.error({ err }, 'the station CA cannot sign; a new one is made');
        made = make(null);
      }
      if (!(await setStationHost(name))) return HOST_WANTED;
      await d.deviceModel.setInternal({
        [STATION_CA_KEY]: JSON.stringify(made.ca),
        [SERVER_TLS_KEY]: JSON.stringify(made.tls),
      });
      d.applyServerTls();
      return null;
    },
    stationCa: () => parseStationCa(d.deviceModel.internal(STATION_CA_KEY))?.cert ?? null,
    guide: () => d.deviceModel.internal(SETUP_OPEN_KEY) === '1',
    async startGuide() {
      // A controller that has a CSMS is set up, whoever uses a first-run code (a reset account).
      const open = universal() && d.csmsUrl === undefined && actions.csms().next === null;
      if (open) await d.deviceModel.setInternal({ [SETUP_OPEN_KEY]: '1' });
      return open;
    },
    endGuide: () => d.deviceModel.setInternal({ [SETUP_OPEN_KEY]: '' }),
    restart: () => d.restart('OnIdle'),
    charging: async () => (await d.charging()).length,
    restartNeeded: () =>
      newSetup || d.mode.nextMode() !== d.mode.controllerMode() || actions.csms().next !== null,
    members: () => ({
      admission: d.admission.kind(),
      list: d.memberList.list(),
      open: d.deviceModel.internal(ADMISSION_KEY) === 'open',
      profile3: d.stationTrust.profile3Members(),
    }),
    profile3Changes: (ids) => d.stationTrust.profile3Changes(ids),
    async setMembers(list, open, profile3 = []) {
      const parsed = parseMemberList({ schemaVersion: 1, members: list });
      if (parsed === null) return 'each line must be one station identity, at most 200, no repeats';
      const p3 = parseMemberList({ schemaVersion: 1, members: profile3 });
      if (p3 === null)
        return 'each profile 3 line must be one station identity, at most 200, no repeats';
      const unlisted = open ? [] : p3.filter((id) => !parsed.includes(id));
      if (unlisted.length > 0)
        return `profile 3 stations must be listed members: ${unlisted.join(', ')}`;
      // D2: stored first; a member moved to profile 3 that signed in with a password is closed.
      await d.stationTrust.setProfile3Members(p3);
      // U2: open admission and power sharing are never on together.
      const zone = d.deviceModel.internal(LOCAL_ZONE_KEY);
      if (open && zone !== undefined && zone !== '' && zone !== LAYOUT_REMOVED) {
        return 'open admission is off while a panel layout is stored';
      }
      // Open admission ends the hold of a removed layout: no layout is stored then (review L3).
      await d.deviceModel.setInternal({
        [ADMISSION_KEY]: open ? 'open' : 'list',
        ...(open && zone === LAYOUT_REMOVED ? { [LOCAL_ZONE_KEY]: '' } : {}),
      });
      if (open && zone === LAYOUT_REMOVED) {
        await matchFunctions();
        d.balancer.reload();
      }
      await d.memberList.replace(parsed);
      enforceAdmission();
      return null;
    },
    layoutDraft: () => {
      const stored = d.deviceModel.internal(LOCAL_LAYOUT_KEY);
      if (stored === undefined || stored === '') return null;
      try {
        return JSON.parse(stored) as LayoutDraft;
      } catch (err) {
        d.logger.warn({ err }, 'stored layout draft unreadable; the editor starts empty');
        return null;
      }
    },
    layoutStatus() {
      const draft = this.layoutDraft();
      const active = readStoredZone(() => d.deviceModel.internal(LOCAL_ZONE_KEY)).kind === 'valid';
      if (draft === null) return { active, problems: [] };
      const compiled = compileLocalLayout(draft);
      return { active, problems: compiled.ok ? [] : compiled.problems };
    },
    layoutVersion: () => Number(d.deviceModel.internal(LOCAL_LAYOUT_VERSION_KEY) ?? '0'),
    async saveLayoutDraft(draft, version) {
      if (version !== this.layoutVersion()) return [STALE_LAYOUT];
      // The draft is stored either way; it becomes the zone only when it compiles (store first).
      const compiled = compileLocalLayout(draft);
      await d.deviceModel.setInternal({
        [LOCAL_LAYOUT_VERSION_KEY]: String(version + 1),
        [LOCAL_LAYOUT_KEY]: JSON.stringify(draft),
        ...(compiled.ok ? { [LOCAL_ZONE_KEY]: JSON.stringify(compiled.body) } : {}),
      });
      if (!compiled.ok) return compiled.problems;
      // The layout turns power sharing on: LocalLoadBalancing in place of Proxy.
      await matchFunctions();
      d.balancer.reload();
      enforceAdmission();
      return [];
    },
    async setLayout(json, version) {
      let input: unknown;
      try {
        input = JSON.parse(json);
      } catch {
        return ['the layout is not valid JSON'];
      }
      // Only a complete layout becomes a draft: the editor cannot show one with missing parts.
      const shape = localLayoutSchema.safeParse(input);
      if (!shape.success) {
        return shape.error.issues.map((i) => `${i.path.join('.') || '(layout)'}: ${i.message}`);
      }
      // With the defaults filled in: the editor reads every field.
      return this.saveLayoutDraft(shape.data, version);
    },
    async removeLayout(version) {
      if (version !== this.layoutVersion()) return [STALE_LAYOUT];
      await d.deviceModel.setInternal({
        [LOCAL_LAYOUT_VERSION_KEY]: String(version + 1),
        [LOCAL_LAYOUT_KEY]: '',
        [LOCAL_ZONE_KEY]: LAYOUT_REMOVED,
      });
      // Power sharing reads off, and the cycle keeps every member at 0 kW (U4) until a layout
      // is stored again: the stations are never released to their rating. LocalLoadBalancing
      // stays in Functions while that hold runs.
      await matchFunctions();
      d.balancer.reload();
      enforceAdmission();
      return [];
    },
    async clearBudgetCap() {
      await d.balancer.onBudgetClear({ chargingProfileId: LOAD_MANAGEMENT_PROFILE_ID });
    },
    async setServerTls(certPem, keyPem, passphrase, host) {
      if (d.keyPassphrase === undefined)
        return 'the controller has no key passphrase to store the key under';
      const name = host === undefined ? undefined : canonicalHost(host);
      const wrong = name === undefined ? null : stationHostProblem(name);
      if (name === null || wrong !== null) return wrong;
      const result = checkServerTls({
        certPem,
        keyPem,
        ...(passphrase === '' ? {} : { keyPassphrase: passphrase }),
        host: name ?? d.certificateHost(),
        nowMs: d.now(),
        storePassphrase: d.keyPassphrase,
      });
      if (!result.ok) return result.problem;
      if (name !== undefined && !(await setStationHost(name))) return HOST_WANTED;
      await d.deviceModel.setInternal({ [SERVER_TLS_KEY]: JSON.stringify(result.tls) });
      d.applyServerTls();
      return null;
    },
    async setServerTlsRsa(certPem, keyPem, passphrase) {
      if (d.keyPassphrase === undefined)
        return 'the controller has no key passphrase to store the key under';
      const result = checkServerTls({
        certPem,
        keyPem,
        ...(passphrase === '' ? {} : { keyPassphrase: passphrase }),
        host: d.certificateHost(),
        nowMs: d.now(),
        storePassphrase: d.keyPassphrase,
        rsa: true,
      });
      if (!result.ok) return result.problem;
      // Stored before it applies; the EC pair keeps serving beside it (T1).
      await d.deviceModel.setInternal({ [SERVER_TLS_RSA_KEY]: JSON.stringify(result.tls) });
      d.applyServerTls();
      return null;
    },
    async removeServerTlsRsa() {
      await d.deviceModel.setInternal({ [SERVER_TLS_RSA_KEY]: '' });
      d.applyServerTls();
      return null;
    },
    servedServerPairs: () =>
      d.servedServerPairs().map((p) => ({ type: p.type, subject: p.subject, validTo: p.validTo })),
    hasServerTlsRsa: () =>
      parseStoredServerTls(d.deviceModel.internal(SERVER_TLS_RSA_KEY)) !== null,
    stationSecurity: () => ({
      version: trustVersion(),
      caSource: d.stationTrust.caSource(),
      cas: d.stationTrust.cas(),
      rules: d.stationTrust.rules(),
      client: d.controllerClient.describe(),
      clientFromBootstrap: d.controllerClient.fromBootstrap(),
      problems: d.stationTrust.problems(),
    }),
    async setClientCa(pem, version) {
      if (version !== trustVersion()) return STALE_TRUST;
      const result = checkClientCaBundle(pem, d.now());
      if (!result.ok) return result.problem;
      return d.stationTrust.setCas(result.pem);
    },
    removeClientCa: (version) =>
      version !== trustVersion() ? Promise.resolve(STALE_TRUST) : d.stationTrust.removeCas(),
    async setControllerClient(certPem, keyPem, passphrase, version) {
      if (version !== trustVersion()) return STALE_TRUST;
      if (d.keyPassphrase === undefined)
        return 'the controller has no key passphrase to store the key under';
      const result = checkClientTls({
        certPem,
        keyPem,
        ...(passphrase === '' ? {} : { keyPassphrase: passphrase }),
        nowMs: d.now(),
        storePassphrase: d.keyPassphrase,
      });
      if (!result.ok) return result.problem;
      return d.controllerClient.set(result.stored);
    },
    async setCertRules(csoName, denied, version) {
      if (version !== trustVersion()) return STALE_TRUST;
      const result = checkMemberCertRules(csoName, denied);
      if (!result.ok) return result.problem;
      await d.stationTrust.setRules(result.rules);
      return null;
    },
    offline: () =>
      Object.fromEntries(
        OFFLINE_VARIABLES.map(([c, v]) => [`${c}.${v}`, d.deviceModel.value(c, v) ?? '']),
      ),
    async setOffline(values) {
      const submitted = values['LocalController.Functions'];
      if (universal() && submitted !== undefined) {
        const sharing = parseFunctions(submitted).includes('LocalLoadBalancing');
        if (sharing !== (storedZone().kind !== 'none')) {
          return [
            'LocalController.Functions: in Universal mode the panel layout turns power sharing (LocalLoadBalancing) on and off; store or remove the layout instead',
          ];
        }
      }
      const data = OFFLINE_VARIABLES.flatMap(([c, v]) => {
        const value = values[`${c}.${v}`];
        return value === undefined
          ? []
          : [{ component: { name: c }, variable: { name: v }, attributeValue: value }];
      });
      const results = await d.deviceModel.set(data);
      return results
        .filter((r) => r.attributeStatus !== 'Accepted')
        .map((r) => `${r.component.name}.${r.variable.name}: ${r.attributeStatus}`);
    },
    held: () => d.store.heldSummary(),
    async former() {
      const byOwner = new Map<string, FormerMessages>();
      for (const { owner, stationId, count, oldestAt } of await d.store.formerSummary()) {
        const one = byOwner.get(owner) ?? { owner, ...describeOwner(owner), stations: [] };
        one.stations.push({ stationId, count, oldestAt });
        byOwner.set(owner, one);
      }
      return [...byOwner.values()];
    },
    sendFormer: (owner) => d.sendFormer(owner),
    async retryHeld(stationId) {
      const reply = await d.retryHeld({
        schemaVersion: 1,
        ...(stationId === null ? {} : { stationId }),
      });
      return reply.data?.released ?? 0;
    },
    async exportHeld() {
      const held = [...(await d.store.heldSummary()), ...(await d.store.formerSummary())];
      const stations: { stationId: string; messages: QueuedMessage[] }[] = [];
      for (const stationId of new Set(held.map((h) => h.stationId))) {
        const messages = await d.store.peekHeld(stationId, 10_000, true);
        stations.push({ stationId, messages });
      }
      return {
        file: { exportedAt: new Date(d.now()).toISOString(), stations },
        delivered: () => {
          exported = stations.flatMap((s) =>
            s.messages.map(({ stationId, seq }) => ({ stationId, seq })),
          );
        },
      };
    },
    exportedHeld: () => exported.length,
    async deleteExportedHeld() {
      const rows = exported;
      exported = [];
      const deleted = await d.store.deleteHeld(rows);
      d.heldChanged();
      return deleted;
    },
    installKind: () => d.installKind,
    async requestUpdate(location, force) {
      // The forced install carries the controller's own customData (FirmwareUpdate reads it).
      const customData = force
        ? { customData: { vendorId: 'com.evtivity.lc', installWhileCharging: true } }
        : {};
      const request = {
        requestId: randomInt(1, 2_147_483_647),
        firmware: { location, retrieveDateTime: new Date(d.now()).toISOString() },
        ...customData,
      };
      const reply = await d.updateFirmware(request);
      const info = reply['statusInfo'] as
        { reasonCode?: string; additionalInfo?: string } | undefined;
      const reason = info?.reasonCode === undefined ? '' : ` (${info.reasonCode})`;
      return {
        accepted: String(reply['status']).startsWith('Accepted'),
        status: `${String(reply['status'])}${reason}`,
        problem: info?.additionalInfo ?? null,
      };
    },
    async switchMode(mode, force) {
      if (d.mode.fixedByBootstrap()) return 'the bootstrap file sets the mode';
      if (mode === 'universal') {
        // Leaving EVtivity mode (4.4): the CSMS configuration becomes the local starting point;
        // the stored CSMS budget stays a cap until the operator drops it (U3).
        const csmsZone = d.deviceModel.internal(CSMS_ZONE_KEY);
        if (d.deviceModel.internal(LOCAL_ZONE_KEY) === undefined && csmsZone !== undefined) {
          await d.deviceModel.setInternal({ [LOCAL_ZONE_KEY]: csmsZone });
        }
      }
      await d.mode.storeNext(mode);
      const status = await d.restart(force ? 'Immediate' : 'OnIdle');
      return status === 'Accepted' || status === 'Scheduled' ? null : `restart ${status}`;
    },
    audit: (limit, kind) => d.store.listAudit(limit, kind),
    appendAudit: (row, kind) => d.store.appendAudit(row, kind),
  };
  return actions;
}
