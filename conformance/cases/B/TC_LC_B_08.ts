// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { CsmsConnection } from '../../actors/csms.js';
import type { Station } from '../../actors/station.js';
import { Lab } from '../../lab.js';
import { csmsActions, fullPayload, minimalPayload, stationActions } from '../../runner/payloads.js';
import type { CaseDefinition, Mode, OcppVersion } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, always, PW_A, s } from '../common.js';
import { check } from '../helpers.js';
import { enableLoadBalancing, forwardOnce, SoftSteps } from './support.js';

/** The Functions values a mode offers (Universal: no LocalAuthorizationList, IS-05). */
function functionRuns(mode: Mode): string[] {
  return mode === 'evtivity'
    ? ['Proxy', 'AuthorizationCache', 'LocalAuthorizationList', 'LocalLoadBalancing']
    : ['Proxy', 'AuthorizationCache', 'LocalLoadBalancing'];
}

/** EVtivity mode timers: a short MessageTimeout bounds the guarded forwards (IS-18). */
const TIMERS = { messageTimeoutS: 10 };

/** The SEND message of OCPP 2.1 (OCPP-J 2.1 4.2.4). */
const PERIODIC_STREAM = {
  id: 1,
  pending: 0,
  basetime: '2026-12-01T12:00:00.000Z',
  data: [{ t: 0, v: '1.0' }],
};

/** True for a fixture LC01.FR.030 takes out of LC.030 under load balancing (TC_LC_G_04). */
/**
 * OCPP 1.6 calls the controller's 1.6 member guard answers itself on a limited member
 * (the architecture notes, Universal mode additions, "Member command guard": "OCPP 1.6 members keep
 * the earlier guard"). The note covers OCPP 2.0.1 and 2.1 only (p. 1), so these are Not applicable
 * steps of the 1.6 extension run.
 */
function guarded16(version: OcppVersion, action: string, p: Record<string, unknown>): boolean {
  if (version !== '1.6') return false;
  if (action === 'ChangeConfiguration' || action === 'SetChargingProfile') return true;
  return action === 'RemoteStartTransaction' && p['chargingProfile'] !== undefined;
}

/** Why the 1.6 guarded calls are Not applicable steps. */
const NA_16 =
  'Not applicable: OCPP 1.6 is outside the note ("Relevant for OCPP version: 2.0.1 and 2.1", p. 1), and the 1.6 member guard answers ChangeConfiguration, SetChargingProfile and RemoteStartTransaction with a charging profile itself on a limited member, as documented in the architecture notes (Universal mode additions, Member command guard: "OCPP 1.6 members keep the earlier guard").';

function heldTxProfile(version: OcppVersion, action: string, p: Record<string, unknown>): boolean {
  if (action !== 'SetChargingProfile') return false;
  const profile = (version === '1.6' ? p['csChargingProfiles'] : p['chargingProfile']) as
    Record<string, unknown> | undefined;
  const purpose = profile?.['chargingProfilePurpose'];
  return purpose === 'TxProfile' || purpose === 'TxDefaultProfile';
}

interface SubStep {
  name: string;
  action: string;
  payload: Record<string, unknown>;
}

/** The named step 3 sub-steps of the LocalLoadBalancing run. */
function subSteps(version: OcppVersion): SubStep[] {
  if (version === '1.6') {
    return [
      {
        name: 'ChangeConfiguration(LocalAuthorizeOffline true)',
        action: 'ChangeConfiguration',
        payload: { key: 'LocalAuthorizeOffline', value: 'true' },
      },
      {
        name: 'SetChargingProfile(ChargePointMaxProfile)',
        action: 'SetChargingProfile',
        payload: {
          connectorId: 0,
          csChargingProfiles: {
            chargingProfileId: 5001,
            stackLevel: 9,
            chargingProfilePurpose: 'ChargePointMaxProfile',
            chargingProfileKind: 'Absolute',
            chargingSchedule: {
              chargingRateUnit: 'A',
              startSchedule: '2026-12-01T12:00:00.000Z',
              chargingSchedulePeriod: [{ startPeriod: 0, limit: 32 }],
            },
          },
        },
      },
    ];
  }
  return [
    {
      name: 'SetChargingProfile(ChargingStationMaxProfile)',
      action: 'SetChargingProfile',
      payload: {
        evseId: 0,
        chargingProfile: {
          id: 5001,
          stackLevel: 9,
          chargingProfilePurpose: 'ChargingStationMaxProfile',
          chargingProfileKind: 'Absolute',
          chargingSchedule: [
            {
              id: 1,
              chargingRateUnit: 'A',
              startSchedule: '2026-12-01T12:00:00.000Z',
              chargingSchedulePeriod: [{ startPeriod: 0, limit: 32 }],
            },
          ],
        },
      },
    },
    { name: 'ClearChargingProfile({})', action: 'ClearChargingProfile', payload: {} },
    {
      name: 'SetNetworkProfile',
      action: 'SetNetworkProfile',
      payload: minimalPayload(version, 'SetNetworkProfile', 'request'),
    },
    {
      name: 'SetVariables(SmartChargingCtrlr.Enabled false)',
      action: 'SetVariables',
      payload: {
        setVariableData: [
          {
            component: { name: 'SmartChargingCtrlr' },
            variable: { name: 'Enabled' },
            attributeValue: 'false',
          },
        ],
      },
    },
    {
      name: 'RequestStartTransaction with a chargingProfile',
      action: 'RequestStartTransaction',
      payload: {
        evseId: 1,
        remoteStartId: 1,
        idToken: { idToken: 'TOKEN-RS-1', type: 'ISO14443' },
        chargingProfile: {
          id: 5002,
          stackLevel: 0,
          chargingProfilePurpose: 'TxProfile',
          chargingProfileKind: 'Relative',
          chargingSchedule: [
            {
              id: 1,
              chargingRateUnit: 'A',
              chargingSchedulePeriod: [{ startPeriod: 0, limit: 16 }],
            },
          ],
        },
      },
    },
  ];
}

/** Sends every fixture one way and returns the failures and the count. */
async function sweep(
  from: CsmsConnection | Station,
  to: CsmsConnection | Station,
  version: OcppVersion,
  actions: string[],
  kind: 'request',
  timeoutMs: number,
  skip: (action: string, p: Record<string, unknown>) => boolean,
): Promise<{ failures: string[]; sent: number; skipped: number }> {
  const failures: string[] = [];
  let sent = 0;
  let skipped = 0;
  for (const action of actions) {
    for (const [label, payload] of [
      ['minimal', minimalPayload(version, action, kind)],
      ['full', fullPayload(version, action, kind)],
    ] as const) {
      if (skip(action, payload)) {
        skipped++;
        continue;
      }
      sent++;
      const r = await forwardOnce(from, to, action, payload, timeoutMs);
      if (!r.ok) failures.push(`${action} (${label}): ${r.problem ?? ''}`);
    }
  }
  return { failures, sent, skipped };
}

export const TC_LC_B_08: CaseDefinition = {
  id: 'TC_LC_B_08',
  name: 'Every request forwarded both ways',
  module: 'B',
  requirements: [{ id: 'LC.030', section: '4.1', page: '21' }],
  doc: {
    purpose:
      'The LC forwards every request in both directions unless another v1.0 requirement says otherwise (LC.030).',
    prerequisites: ['RS-EV or RS-UN with member S1 known to the CSMS with password pwA.'],
    configuration: {
      evtivity: `One run per Functions value: Proxy, AuthorizationCache, LocalAuthorizationList (SetVariables), then LocalLoadBalancing with RS-LB (Functions LocalLoadBalancing, the ZoneConfig DataTransfer with S1 and a 150 A ChargingStationMaxProfile budget on EVSE 0). MessageTimeout ${String(TIMERS.messageTimeoutS)} s. OfflineTxForUnknownIdEnabled and every local pre-authorize setting stay off, so Authorize goes to the CSMS.`,
      universal:
        'One run per Functions value: Proxy, AuthorizationCache (admin page Offline form), then LocalLoadBalancing with RS-LB (a panel layout with S1 stored on the admin page adds it). MessageTimeout keeps its default of 30 s.',
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-LB'],
    steps: [
      {
        station:
          'Per run: S1 connects (RS-ON), then sends every CS to CSMS request action of its version twice, with the minimal payload and with every optional field (generated from the strict schema), one at a time; on 2.1 also the SEND NotifyPeriodicEventStream.',
        expected:
          'The CSMS receives each with the same message id, action and a deep-equal payload; the answer reaches S1 before the next one is sent.',
      },
      {
        csms: 'Per run: sends every CSMS to CS request action of the version on /S1, minimal and full, one at a time.',
        expected:
          "S1 receives each with the same message id, action and a deep-equal payload; S1's answer reaches the CSMS (checked in TC_LC_B_09).",
      },
      {
        expected:
          'Exception the v1.0 text defines, left out here and checked by TC_LC_G_04: SetChargingProfileRequest with TxProfile or TxDefaultProfile from the CSMS while load balancing is active (LC01.FR.030). The generated fixtures use another purpose, so none is left out unless a version generates one.',
      },
      {
        csms: 'LocalLoadBalancing run only, each its own step: SetChargingProfileRequest(ChargingStationMaxProfile, stack level 9); ClearChargingProfileRequest({}); SetNetworkProfileRequest; SetVariablesRequest(SmartChargingCtrlr.Enabled false); RequestStartTransactionRequest with a TxProfile chargingProfile. OCPP 1.6: ChangeConfiguration(LocalAuthorizeOffline true) and SetChargingProfile(ChargePointMaxProfile).',
        expected:
          'Each is forwarded to S1 unchanged, after a delay of at most the CSMS message timeout (IS-18), because no v1.0 requirement makes it an exception.',
      },
      {
        expected:
          "Over each run: S1 receives no request the CSMS did not send, other than the LC's own load balancing requests in the LocalLoadBalancing run.",
      },
    ],
    notes: [
      'Step numbers: run r (1 to 4) records step 10r+1 (CS to CSMS), 10r+2 (CSMS to CS), 10r+3 onward (the sub-steps of the LocalLoadBalancing run) and 10r+9 (the over-the-run check).',
      'Each fixture waits for its reply before the next is sent, so no CSMS call overlaps another (OCPP-J 4.1.1). The bound per fixture is 15 s, and in the LocalLoadBalancing run MessageTimeout + 10 s (a guarded forward may wait up to the CSMS message timeout, IS-18).',
      `OCPP 1.6 run (extension), LocalLoadBalancing: ${NA_16} The 1.6 fixtures of these actions are left out of step 2 and step 3 is recorded Not applicable.`,
      'Universal mode cannot set LocalAuthorizationList (IS-05), so its runs are Proxy, AuthorizationCache and LocalLoadBalancing.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (up to 90 s) + per run a reconnect and about 200 fixtures (2.1) of tens of ms each,
  // + the guarded sub-steps (up to MessageTimeout each: 7 x 30 s in Universal).
  budgetMs: () => 600_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: TIMERS });
    const steps = new SoftSteps(ctx);
    const v = ctx.version;
    for (const [r, fn] of functionRuns(lab.mode).entries()) {
      const base = (r + 1) * 10;
      const lb = fn === 'LocalLoadBalancing';
      if (lb) {
        await enableLoadBalancing(lab, [{ id: 'S1', version: v }]);
      } else {
        await lab.configure({ functions: fn, offlineTxForUnknownId: false });
      }
      const { station, csms } = await lab.online('S1');
      const csmsMark = csms.mark();
      const stationMark = station.mark();
      const timeoutMs = lb ? s(lab.timers.messageTimeoutS) + 10_000 : 15_000;
      await steps.step(
        base + 1,
        `[${fn}] every CS to CSMS request forwarded unchanged`,
        async () => {
          const res = await sweep(
            station,
            csms,
            v,
            stationActions(v),
            'request',
            timeoutMs,
            () => false,
          );
          if (v === '2.1') {
            const m = csms.mark();
            const id = `send-${String(Date.now())}`;
            station.sendRaw(JSON.stringify([6, id, 'NotifyPeriodicEventStream', PERIODIC_STREAM]));
            try {
              await waitUntil(
                () => csms.frames.slice(m).some((f) => f.message?.[0] === 6 && f.message[1] === id),
                'the SEND at the CSMS',
                timeoutMs,
              );
              const got = csms.frames.slice(m).find((f) => f.message?.[1] === id);
              if (JSON.stringify(got?.message?.[3]) !== JSON.stringify(PERIODIC_STREAM))
                res.failures.push('NotifyPeriodicEventStream payload changed');
            } catch {
              res.failures.push('NotifyPeriodicEventStream (SEND) not forwarded');
            }
            res.sent++;
          }
          check(res.failures.length === 0, res.failures.join('; '));
          return `${String(res.sent)} requests forwarded unchanged and answered`;
        },
      );
      await steps.step(
        base + 2,
        `[${fn}] every CSMS to CS request forwarded unchanged`,
        async () => {
          const res = await sweep(csms, station, v, csmsActions(v), 'request', timeoutMs, (a, p) =>
            lb ? heldTxProfile(v, a, p) || guarded16(v, a, p) : false,
          );
          check(res.failures.length === 0, res.failures.join('; '));
          return `${String(res.sent)} requests forwarded unchanged and answered${res.skipped > 0 ? `, ${String(res.skipped)} left out (LC01.FR.030, or the OCPP 1.6 guard)` : ''}`;
        },
      );
      if (lb && v === '1.6') {
        ctx.notApplicableStep(
          base + 3,
          `[${fn}] the 1.6 guarded calls (ChangeConfiguration, SetChargingProfile, RemoteStartTransaction with a charging profile) and the 1.6 sub-steps`,
          NA_16,
        );
      } else if (lb) {
        for (const [i, sub] of subSteps(v).entries()) {
          await steps.step(
            base + 3 + i,
            `[${fn}] ${sub.name} forwarded within the CSMS message timeout`,
            async () => {
              const at = Date.now();
              const out = await forwardOnce(csms, station, sub.action, sub.payload, timeoutMs);
              check(out.ok, out.problem ?? 'not forwarded');
              return `forwarded after ${String(Date.now() - at)} ms; S1 answer ${out.reply ?? ''} reached the CSMS`;
            },
          );
        }
      }
      await steps.step(
        base + 9,
        `[${fn}] S1 got no request the CSMS did not send${lb ? ' (except the LC load balancing calls)' : ''}`,
        () => {
          const sentIds = new Set(
            csms.frames
              .slice(csmsMark)
              .filter((f) => f.dir === 'out' && f.message?.[0] === 2)
              .map((f) => String(f.message?.[1])),
          );
          const extra = station.calls(undefined, stationMark).filter((c) => !sentIds.has(c.id));
          const names = [...new Set(extra.map((c) => c.action))].join(', ');
          if (lb) return `${String(extra.length)} LC load balancing calls (${names})`;
          check(
            extra.length === 0,
            `S1 received ${String(extra.length)} calls the CSMS did not send: ${names}`,
          );
          return 'none';
        },
      );
      station.close();
      await csms.waitClosed(30_000);
    }
    steps.finish();
  },
};
