// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, randomInt } from 'node:crypto';
import type { UpdateFirmwareRequest } from '@evtivity/ocpp-protocol';
import { LOAD_MANAGEMENT_PROFILE_ID } from '@evtivity/load-rules/load-management-profiles';
import { ADMISSION_KEY, type Admission } from '../bridge/admission.js';
import { parseMemberList, type MemberList } from '../bridge/member-list.js';
import type { MemberConnections } from '../bridge/members.js';
import type { DeviceModel } from '../device-model/index.js';
import { checkServerTls, SERVER_TLS_KEY } from '../lib/server-certificate.js';
import type { LoadBalancer } from '../load-balancer/index.js';
import type { ModeState } from '../mode/index.js';
import type { Store } from '../store/index.js';
import { compileLocalLayout } from '../zone/local-layout.js';
import {
  CSMS_ZONE_KEY,
  LAYOUT_REMOVED,
  LOCAL_LAYOUT_KEY,
  LOCAL_LAYOUT_VERSION_KEY,
  LOCAL_ZONE_KEY,
} from '../zone/effective.js';

/** The answer to a layout form opened before the last change (review M3). */
export const STALE_LAYOUT = 'the layout changed since you opened it; open it again';
import { readStoredZone } from '../load-balancer/stored-zone.js';
import type { Logger } from '../lib/logger.js';
import { parseFunctions } from '../device-model/variables.js';
import { layoutFunctions, powerSharingLabel, setLayoutFunctions } from '../zone/power-sharing.js';
import type { LayoutDraft } from './layout-editor.js';
import type { AdminActions } from './server.js';
import { admissionLabel, modeLabel } from './http.js';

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
  deviceModel: DeviceModel;
  store: Store;
  memberList: MemberList;
  admission: Admission;
  members: MemberConnections;
  balancer: LoadBalancer;
  /** The CSMS of the bootstrap file, when it sets one. */
  bootstrapCsmsUrl: string | undefined;
  csmsUrl: string | undefined;
  csmsReachable: () => boolean;
  queueDepth: () => number;
  /** The controller's key passphrase: the uploaded server key is stored encrypted under it. */
  keyPassphrase: string | undefined;
  /** The host the station-facing certificate must name (the `OcppLcUrl` host). */
  certificateHost: () => string;
  applyServerTls: (tls: { cert: string; key: string; passphrase: string }) => void;
  dropCredentials: (stationId: string) => void;
  retryHeld: (data: unknown) => Promise<{ status: string; data?: { released: number } }>;
  updateFirmware: (req: UpdateFirmwareRequest) => Promise<Record<string, unknown>>;
  /** Restarts the controller: `OnIdle` once no member charges, `Immediate` at once. */
  restart: (type: 'OnIdle' | 'Immediate') => Promise<string>;
  now: () => number;
  logger: Logger;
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
  const powerSharing = (): string =>
    powerSharingLabel(
      d.mode.controllerMode(),
      universal() ? storedZone() : readStoredZone(() => undefined),
      d.deviceModel.functions(),
    );
  return {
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
      CSMS: d.csmsUrl ?? 'Not set up',
      'CSMS reachable': d.csmsReachable() ? 'Yes' : 'No',
      Admission: admissionLabel(d.admission.kind()),
      'Admitted stations': d.admission.list().join(', ') || 'None',
      'Connected stations': d.members.stationIds().sort().join(', ') || 'None',
      'Power sharing': powerSharing().replace(/^./, (c) => c.toUpperCase()),
      'Zone budget (kW)': d.balancer.zoneBudgetKw().toFixed(1),
      'Queued messages': String(d.queueDepth()),
    }),
    overview: () => ({
      csmsReachable: d.csmsReachable(),
      admitted: d.admission.list().length,
      connected: d.members.stationIds().length,
      budgetKw: d.balancer.zoneBudgetKw(),
      queued: d.queueDepth(),
    }),
    csms: () => ({ url: d.csmsUrl ?? null, fromBootstrap: d.bootstrapCsmsUrl !== undefined }),
    async setCsms(url, caPem) {
      if (d.bootstrapCsmsUrl !== undefined) return 'the bootstrap file sets the CSMS';
      const parsed = URL.parse(url);
      if (parsed === null || parsed.protocol !== 'wss:') return 'the CSMS URL must use wss://';
      try {
        new X509Certificate(caPem);
      } catch (err) {
        return `the CSMS root CA does not parse (${err instanceof Error ? err.message : 'invalid'})`;
      }
      await d.deviceModel.setInternal({ [CSMS_URL_KEY]: url, [CSMS_CA_KEY]: caPem });
      return null;
    },
    members: () => ({
      admission: d.admission.kind(),
      list: d.memberList.list(),
      open: d.deviceModel.internal(ADMISSION_KEY) === 'open',
    }),
    async setMembers(list, open) {
      const parsed = parseMemberList({ schemaVersion: 1, members: list });
      if (parsed === null) return 'each line must be one station identity, at most 200, no repeats';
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
      return this.saveLayoutDraft(input as LayoutDraft, version);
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
    async setServerTls(certPem, keyPem, passphrase) {
      if (d.keyPassphrase === undefined)
        return 'the controller has no key passphrase to store the key under';
      const result = checkServerTls({
        certPem,
        keyPem,
        ...(passphrase === '' ? {} : { keyPassphrase: passphrase }),
        host: d.certificateHost(),
        nowMs: d.now(),
        storePassphrase: d.keyPassphrase,
      });
      if (!result.ok) return result.problem;
      await d.deviceModel.setInternal({ [SERVER_TLS_KEY]: JSON.stringify(result.tls) });
      d.applyServerTls({ ...result.tls, passphrase: d.keyPassphrase });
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
    async retryHeld(stationId) {
      const reply = await d.retryHeld({
        schemaVersion: 1,
        ...(stationId === null ? {} : { stationId }),
      });
      return reply.data?.released ?? 0;
    },
    async exportHeld() {
      const held = await d.store.heldSummary();
      const stations = [];
      for (const h of held) {
        stations.push({
          stationId: h.stationId,
          messages: await d.store.peekQueue(h.stationId, 10_000),
        });
      }
      return { exportedAt: new Date(d.now()).toISOString(), stations };
    },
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
      const info = reply['statusInfo'] as { reasonCode?: string } | undefined;
      return `${String(reply['status'])}${info?.reasonCode === undefined ? '' : ` (${info.reasonCode})`}`;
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
}
