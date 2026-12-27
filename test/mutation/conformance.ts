// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Mutation checks of the conformance suite against the image: every
// SHALL requirement has at least one source mutation of the controller that breaks it. The mutated
// dist/ is built once per mutation and mounted over the image's /app/dist, so the suite still tests
// the container black-box; the covering cases must fail (conformance/mutation-run.ts). A case that
// fails on the unmutated controller cannot be mutation-checked: the baseline run reports it.
// Usage: npx tsx test/mutation/conformance.ts [C1 C2 ...]
//        MUTATION_MODE=universal|evtivity: only that mode's mutations, against that mode's cases.
//        MUTATION_CHECK=1: only checks that every mutation still applies.
// Needs the image (LC_IMAGE, default evtivity-local-controller:conformance) and Docker.
//
// Case choice: each mutation names covering cases that check the behavior on OCPP 2.1 and run
// quickly. Shared code runs its cases in every mode where they apply, except where `caseModes`
// keeps a timer-bound case to EVtivity mode: Universal mode keeps the default timers (ping 30 s,
// MessageTimeout 30 s, MessageAttemptInterval 60 s), which makes the same check minutes longer and
// adds nothing for shared code. LC.081 is checked through TC_LC_D_06; LC.098 and LC.099 through
// TC_LC_D_10, which needs the controller fix of LC.098 to pass unmutated.

import { runMutations, type Mode, type Mutation } from './runner.js';

interface ConformanceMutation {
  name: string;
  file: string;
  from: string;
  to: string;
  /** The requirement ids the mutation breaks (each SHALL row of the matrix needs one). */
  requirements: string[];
  /** The covering cases that must fail. */
  cases: string[];
  /** Mode-specific code (the own connection, the device model over OCPP, the admin page). */
  modes?: readonly Mode[];
  /** The modes the cases run in when not every mode (default: `modes`, else both). */
  caseModes?: readonly Mode[];
}

/** The command that runs the covering cases against the mutated build. */
function suite(cases: string[], modes: readonly Mode[] = ['evtivity', 'universal']): string[] {
  return [
    'npx',
    'tsx',
    'conformance/mutation-run.ts',
    '--cases',
    cases.join(','),
    '--modes',
    modes.join(','),
  ];
}

const EVTIVITY: readonly Mode[] = ['evtivity'];
const UNIVERSAL: readonly Mode[] = ['universal'];

export const CONFORMANCE_MUTATIONS: ConformanceMutation[] = [
  {
    name: 'C1 accepted credentials stored as expired (LC.052)',
    file: 'src/credentials-cache/index.ts',
    from: 'acceptedAt: this.#o.clock.now(),',
    to: 'acceptedAt: 0,',
    requirements: ['LC.052'],
    cases: ['TC_LC_B_02'],
  },

  // Module A: the LC towards the CSMS (EVtivity mode: own connection and device model).
  {
    name: 'C2 the report names a ChargingStation component (LC.011)',
    file: 'src/device-model/index.ts',
    from: '        name: def.component,',
    to: "        name: def.component === 'AuthCacheCtrlr' ? 'ChargingStation' : def.component,",
    requirements: ['LC.011'],
    cases: ['TC_LC_A_02'],
    modes: EVTIVITY,
  },
  {
    name: 'C3 Functions reported without its MemberList data type (LC.012)',
    file: 'src/device-model/variables.ts',
    from: "    variable: 'Functions',\n    dataType: 'MemberList',",
    to: "    variable: 'Functions',\n    dataType: 'SequenceList',",
    requirements: ['LC.012'],
    cases: ['TC_LC_A_02'],
    modes: EVTIVITY,
  },
  {
    name: 'C4 a Rejected own boot leaves the member CSMS sockets open (LC.015)',
    file: 'src/own-handlers/boot.ts',
    from: "      this.#o.gate.closeAll('local controller boot rejected');\n",
    to: '',
    requirements: ['LC.015'],
    cases: ['TC_LC_A_04'],
    modes: EVTIVITY,
  },
  {
    name: 'C5 a Pending own boot closes the member CSMS sockets (LC.016)',
    file: 'src/own-handlers/boot.ts',
    from: "    if (status === 'Pending') {\n      this.#state = 'pending';",
    to: "    if (status === 'Pending') {\n      this.#o.gate.closeAll('pending');\n      this.#state = 'pending';",
    requirements: ['LC.016'],
    cases: ['TC_LC_A_05'],
    modes: EVTIVITY,
  },
  {
    name: 'C6 an update from any image repository accepted (LC.017)',
    file: 'src/firmware/update.ts',
    from: '    if (!this.#o.locationPattern.test(firmware.location)) {',
    to: "    if (firmware.location === '') {",
    requirements: ['LC.017'],
    cases: ['TC_LC_A_06'],
    // Shared code; only the EVtivity run of A_06 sends a location of another repository.
    caseModes: EVTIVITY,
  },
  {
    name: 'C7 an admin password change keeps the other sessions (LC.017)',
    file: 'src/admin/auth.ts',
    from: "    this.#sessions.clear();\n    return 'ok';",
    to: "    return 'ok';",
    requirements: ['LC.017'],
    cases: ['TC_LC_A_06'],
    modes: UNIVERSAL,
  },
  {
    name: 'C8 the LC certificate requested for another DNS name than OcppLcUrl (LC.019)',
    file: 'src/own-handlers/lc-certificate.ts',
    from: '  const host = parsed.hostname.toLowerCase();',
    to: '  const host = `lc.${parsed.hostname.toLowerCase()}`;',
    requirements: ['LC.019'],
    cases: ['TC_LC_A_08'],
    modes: EVTIVITY,
  },
  {
    name: 'C9 SmartChargingCtrlr.Enabled reported false (LC01.FR.010)',
    file: 'src/device-model/variables.ts',
    from: "    variable: 'Enabled',\n    dataType: 'boolean',\n    mutability: 'ReadOnly',\n    value: () => String(SUPPORTED_FUNCTIONS.includes('LocalLoadBalancing')),",
    to: "    variable: 'Enabled',\n    dataType: 'boolean',\n    mutability: 'ReadOnly',\n    value: () => 'false',",
    requirements: ['LC01.FR.010'],
    cases: ['TC_LC_A_09'],
    modes: EVTIVITY,
  },
  {
    name: 'C10 AuthCacheCtrlr.Available reported false (LC02.FR.010)',
    file: 'src/device-model/variables.ts',
    from: "    component: 'AuthCacheCtrlr',\n    variable: 'Available',\n    dataType: 'boolean',\n    mutability: 'ReadOnly',\n    constant: true,\n    value: () => 'true',",
    to: "    component: 'AuthCacheCtrlr',\n    variable: 'Available',\n    dataType: 'boolean',\n    mutability: 'ReadOnly',\n    constant: true,\n    value: () => 'false',",
    requirements: ['LC02.FR.010'],
    cases: ['TC_LC_A_10'],
    modes: EVTIVITY,
  },
  {
    name: 'C11 AuthCacheCtrlr.Enabled not following the AuthorizationCache function (LC02.FR.020)',
    file: 'src/device-model/variables.ts',
    from: "value: (_c, v) => String(functionsHave(v, 'AuthorizationCache')),",
    to: "value: (_c, v) => String(functionsHave(v, 'Proxy')),",
    requirements: ['LC02.FR.020'],
    cases: ['TC_LC_A_10'],
    modes: EVTIVITY,
  },
  {
    name: 'C12 LocalAuthListCtrlr.Available reported false (LC02.FR.100)',
    file: 'src/device-model/variables.ts',
    from: "    component: 'LocalAuthListCtrlr',\n    variable: 'Available',\n    dataType: 'boolean',\n    mutability: 'ReadOnly',\n    constant: true,\n    value: () => 'true',",
    to: "    component: 'LocalAuthListCtrlr',\n    variable: 'Available',\n    dataType: 'boolean',\n    mutability: 'ReadOnly',\n    constant: true,\n    value: () => 'false',",
    requirements: ['LC02.FR.100'],
    cases: ['TC_LC_A_11'],
    modes: EVTIVITY,
  },
  {
    name: 'C13 LocalAuthListCtrlr.Enabled not following the LocalAuthorizationList function (LC02.FR.110)',
    file: 'src/device-model/variables.ts',
    from: "value: (_c, v) => String(functionsHave(v, 'LocalAuthorizationList')),",
    to: "value: (_c, v) => String(functionsHave(v, 'Proxy')),",
    requirements: ['LC02.FR.110'],
    cases: ['TC_LC_A_11'],
    modes: EVTIVITY,
  },

  // Module B: admission, relay and the credentials cache.
  {
    name: 'C14 a station closing leaves its CSMS socket open (LC.022)',
    file: 'src/bridge/members.ts',
    from: "    station.once('close', () => {\n      this.#end(live, 1000, 'station connection closed');\n    });",
    to: "    station.once('close', () => {\n      live.stopPing();\n    });",
    requirements: ['LC.022'],
    cases: ['TC_LC_B_07'],
  },
  {
    name: 'C15 a CSMS call of one action not forwarded to the station (LC.030)',
    file: 'src/bridge/session.ts',
    from: '    toStation(data);\n  };\n\n  const attach',
    to: "    if (message === null || !isCall(message) || message[2] !== 'SendLocalList') toStation(data);\n  };\n\n  const attach",
    requirements: ['LC.030'],
    // H_06 step 5 forwards a SendLocalListRequest to S1 (Universal: not applicable, IS-05); B_08
    // covers the same rule over every action but runs ten minutes.
    cases: ['TC_LC_H_06'],
    caseModes: EVTIVITY,
  },
  {
    name: "C16 the station's reply to an LC call forwarded to the CSMS (LC.040)",
    file: 'src/bridge/session.ts',
    from: '    if (message !== null && isCallResult(message) && correlator.result(message[1], message[2]))\n      return;',
    to: '    if (message !== null && isCallResult(message) && correlator.result(message[1], message[2])) {\n      csms?.send(data, { binary: false });\n      return;\n    }',
    requirements: ['LC.040'],
    cases: ['TC_LC_B_09'],
  },
  {
    name: 'C17 the station Authorization header relayed changed (LC.050)',
    file: 'src/csms-link/connect.ts',
    from: '? { headers: { ...options.relayHeaders, Authorization: options.auth.header } }',
    to: "? { headers: { ...options.relayHeaders, Authorization: options.auth.header.replace('Basic ', 'basic ') } }",
    requirements: ['LC.050'],
    cases: ['TC_LC_B_02'],
  },
  {
    name: 'C18 a station the CSMS refused with 401 admitted unverified (LC.051)',
    file: 'src/bridge/members.ts',
    from: "      if (result.reason === 'unauthorized') {\n        return { accept: false, status: 401, reason: 'CSMS refused the credentials', replaced };\n      }",
    to: "      if (result.reason === 'unauthorized') {\n        const protocol = request.protocols[0] ?? 'ocpp2.1';\n        return {\n          accept: true,\n          protocol,\n          verified: false,\n          onAbandon: () => undefined,\n          onOpen: (station) => {\n            this.#open({ stationId, protocol, station, early: [], verified: false }, auth, undefined, request.relayHeaders);\n          },\n        };\n      }",
    requirements: ['LC.051'],
    cases: ['TC_LC_B_03'],
  },
  {
    name: 'C19 the cached hash uses a fixed salt (LC.053)',
    file: 'src/credentials-cache/index.ts',
    from: '  const salt = randomBytes(ARGON2.saltLength);',
    to: '  const salt = Buffer.alloc(ARGON2.saltLength);',
    requirements: ['LC.053'],
    cases: ['TC_LC_B_04'],
  },
  {
    name: 'C20 cached credentials outlive CredentialsCacheLifeTime (LC.054)',
    file: 'src/credentials-cache/index.ts',
    from: '    return this.#o.clock.now() - this.#o.lifetimeS() * 1000;',
    to: '    return this.#o.clock.now() - this.#o.lifetimeS() * 1000 * 1000;',
    requirements: ['LC.054'],
    cases: ['TC_LC_B_05'],
  },
  {
    name: 'C21 credentials the CSMS refused are cached (LC.055)',
    file: 'src/bridge/members.ts',
    from: '        // LC.051: refused credentials leave the cache too, and stay out (P5).\n        this.#o.credentials?.rejected(stationId, attempt).catch(',
    to: "        // LC.051: refused credentials leave the cache too, and stay out (P5).\n        this.#o.credentials?.accepted(stationId, request.credentials.basic?.password ?? '', attempt).catch(",
    requirements: ['LC.055'],
    cases: ['TC_LC_B_06', 'TC_LC_B_03'],
  },

  // Module C: admission without verified credentials.
  {
    name: 'C22 a station with no cached credentials admitted offline (LC.060)',
    file: 'src/bridge/members.ts',
    from: 'if (!verified && !offline.acceptWithoutAuth()) return null; // LC.060',
    to: 'if (false) return null; // LC.060',
    requirements: ['LC.060'],
    cases: ['TC_LC_C_01'],
  },
  {
    name: 'C23 AcceptConnectionWithoutAuthentication ignored (LC.061)',
    file: 'src/bridge/members.ts',
    from: 'if (!verified && !offline.acceptWithoutAuth()) return null; // LC.060',
    to: 'if (!verified) return null; // LC.060',
    requirements: ['LC.061'],
    cases: ['TC_LC_C_02'],
  },
  {
    name: 'C24 an unverified station booted Accepted (LC.063)',
    file: 'src/bridge/session.ts',
    from: "const status = bootAccepted ? offline.localBootResponse() : 'Pending';",
    to: "const status = bootAccepted ? offline.localBootResponse() : 'Accepted';",
    requirements: ['LC.063'],
    cases: ['TC_LC_C_02'],
  },
  {
    name: 'C25 an unverified station answered without SecurityError (LC.064)',
    file: 'src/bridge/session.ts',
    from: "      if (!bootAccepted && action !== 'BootNotification') {",
    to: '    if (false) {',
    requirements: ['LC.064'],
    cases: ['TC_LC_C_02'],
  },
  {
    name: 'C26 no CSMS connection opened for an unverified station (LC.065)',
    file: 'src/bridge/members.ts',
    from: '    if (live.ended || live.connecting || live.csms !== undefined) return;',
    to: '    if (live.ended || live.connecting || live.csms !== undefined || live.pair.verified === false) return;',
    requirements: ['LC.065'],
    cases: ['TC_LC_C_03', 'TC_LC_C_04'],
  },
  {
    name: 'C27 credentials the CSMS accepted on a reopen not cached (LC.066)',
    file: 'src/bridge/members.ts',
    from: '    if (live.password !== undefined && attempt !== undefined) {\n      // LC.066',
    to: '    if (live.password !== undefined && attempt === -1) {\n      // LC.066',
    requirements: ['LC.066'],
    cases: ['TC_LC_C_03'],
  },
  {
    name: 'C28 the trigger after the CSMS returned asks for another message (LC.066, LC.095)',
    file: 'src/bridge/session.ts',
    from: "      requestedMessage: 'BootNotification',",
    to: "      requestedMessage: 'Heartbeat',",
    requirements: ['LC.066', 'LC.095'],
    cases: ['TC_LC_C_03', 'TC_LC_D_08'],
  },
  {
    name: 'C29 a refused reopen keeps the station connected (LC.070, LC.094)',
    file: 'src/bridge/members.ts',
    from: "      this.#end(live, 1000, 'CSMS refused the connection');",
    to: '      this.#scheduleReopen(live);',
    requirements: ['LC.070', 'LC.094'],
    cases: ['TC_LC_C_04', 'TC_LC_D_07'],
  },

  // Module D: cached credentials, certificates and the boot after the CSMS returned.
  {
    name: 'C30 a profile 3 station not admitted on its certificate (LC.081)',
    file: 'src/bridge/members.ts',
    from: 'let verified = request.credentials.certificate !== undefined; // LC.081',
    to: 'let verified = false; // LC.081',
    requirements: ['LC.081'],
    // D_04 (the LC.081 case) fails unmutated; D_06 admits a profile 3 station offline.
    cases: ['TC_LC_D_06'],
  },
  {
    name: 'C31 a profile 3 station relayed without the LC client certificate (LC.082)',
    file: 'src/bridge/members.ts',
    from: '    if (request.credentials.certificate !== undefined) {\n      const client',
    to: '    if (request.credentials.certificate !== undefined && request.protocols.length < 0) {\n      const client',
    requirements: ['LC.082'],
    cases: ['TC_LC_D_05'],
  },
  {
    name: 'C32 the local boot answer always Pending (LC.090, LC.092)',
    file: 'src/bridge/session.ts',
    from: "const status = bootAccepted ? offline.localBootResponse() : 'Pending';",
    to: "const status = bootAccepted ? 'Pending' : 'Pending';",
    requirements: ['LC.090', 'LC.092'],
    cases: ['TC_LC_D_01', 'TC_LC_D_03'],
  },
  {
    name: 'C33 the local boot answer always Accepted (LC.091)',
    file: 'src/bridge/session.ts',
    from: "const status = bootAccepted ? offline.localBootResponse() : 'Pending';",
    to: "const status = bootAccepted ? 'Accepted' : 'Pending';",
    requirements: ['LC.091'],
    cases: ['TC_LC_D_02'],
  },
  {
    name: 'C34 a reopen relays another Authorization header than the station presented (LC.093)',
    file: 'src/bridge/members.ts',
    from: '      auth: live.auth,',
    to: "      auth: live.auth.kind === 'basic' ? { kind: 'basic', header: live.auth.header.replace('Basic ', 'basic ') } : live.auth,",
    requirements: ['LC.093'],
    cases: ['TC_LC_D_07'],
  },
  {
    name: 'C35 a refused reopen keeps the cached credentials (LC.094)',
    file: 'src/bridge/members.ts',
    from: '        await this.#o.credentials?.rejected(stationId, attempt).catch((err: unknown) => {',
    to: "        if (stationId === '') await this.#o.credentials?.rejected(stationId, attempt).catch((err: unknown) => {",
    requirements: ['LC.094'],
    cases: ['TC_LC_D_07'],
  },
  {
    name: 'C36 the station boot after the trigger answered locally, not forwarded (LC.096)',
    file: 'src/bridge/session.ts',
    from: "    action === 'TransactionEvent' ||\n    action === 'NotifyEvent' ||",
    to: "    action === 'BootNotification' ||\n    action === 'TransactionEvent' ||\n    action === 'NotifyEvent' ||",
    requirements: ['LC.096'],
    cases: ['TC_LC_D_08'],
  },
  {
    name: 'C37 no boot sent on behalf of a station that rejected the trigger (LC.097)',
    file: 'src/bridge/session.ts',
    from: "if (!alive() || trigger?.['status'] === 'Accepted') return;",
    to: "if (!alive() || trigger?.['status'] !== undefined) return;",
    requirements: ['LC.097'],
    cases: ['TC_LC_D_09'],
  },
  {
    name: 'C38 a refused boot sent on behalf keeps the cached credentials (LC.098)',
    file: 'src/bridge/session.ts',
    from: '    deps.onBootRefused?.(stationId);\n',
    to: '',
    requirements: ['LC.098'],
    cases: ['TC_LC_D_10'],
  },
  {
    name: 'C39 a refused boot sent on behalf followed by no immediate Reset (LC.099)',
    file: 'src/bridge/session.ts',
    from: "callStation('Reset', { type: 'Immediate' })",
    to: "callStation('Reset', { type: 'OnIdle' })",
    requirements: ['LC.099'],
    cases: ['TC_LC_D_10'],
  },

  // Module E: offline answers (EVtivity runs: short timers).
  {
    name: 'C40 a lost CSMS socket closes every 2.x station (LC.110)',
    file: 'src/bridge/members.ts',
    from: '    if (offline === undefined) {\n      // [P4] 6.3',
    to: "    if (offline === undefined || protocol !== 'ocpp1.6') {\n      // [P4] 6.3",
    requirements: ['LC.110'],
    cases: ['TC_LC_E_01'],
    caseModes: EVTIVITY,
  },
  {
    name: 'C41 kept statuses not sent when the CSMS returns (LC.120)',
    file: 'src/bridge/session.ts',
    from: '      const rows = await offline.statuses.listStatus(stationId, !everyStatus);',
    to: '      const rows = (await offline.statuses.listStatus(stationId, !everyStatus)).slice(0, 0);',
    requirements: ['LC.120'],
    cases: ['TC_LC_E_03'],
    caseModes: EVTIVITY,
  },
  {
    name: 'C42 an offline TransactionEvent answered with an idTokenInfo (LC.121)',
    file: 'src/bridge/session.ts',
    from: 'replyResult(id, checked.refusal === null ? {} : { idTokenInfo: checked.refusal });',
    to: "replyResult(id, { idTokenInfo: { status: 'Accepted' } });",
    requirements: ['LC.121'],
    cases: ['TC_LC_E_04'],
    caseModes: EVTIVITY,
  },
  {
    name: 'C43 an offline NotifyEvent answered but not stored (LC.122)',
    file: 'src/bridge/session.ts',
    from: "await offline.queue.enqueue(stationId, 'NotifyEvent', raw); // LC.122",
    to: 'void raw; // LC.122',
    requirements: ['LC.122'],
    cases: ['TC_LC_E_05'],
    caseModes: EVTIVITY,
  },
  {
    name: 'C44 the CSMS replies to delivered messages forwarded to the station (LC.123)',
    file: 'src/bridge/session.ts',
    from: '      if (isCallResult(message) && csmsCalls.result(message[1], message[2])) return;',
    to: '      if (isCallResult(message) && csmsCalls.result(message[1], message[2])) return toStation(data);',
    requirements: ['LC.123'],
    cases: ['TC_LC_E_04'],
    caseModes: EVTIVITY,
  },
  {
    name: 'C45 an offline Heartbeat not answered locally (LC.124)',
    file: 'src/bridge/session.ts',
    from: "      case 'Heartbeat':\n        // The LC clock is the only time source while offline (table 7.4).\n        replyResult(id, { currentTime: offline.clock.iso() });\n        return;",
    to: "      case 'Heartbeat':\n        return;",
    requirements: ['LC.124'],
    cases: ['TC_LC_E_06'],
    caseModes: EVTIVITY,
  },
  {
    name: 'C46 an offline request the LC cannot handle answered (LC.125)',
    file: 'src/bridge/session.ts',
    from: '      default:\n        // LC.125: no reply, as if the CSMS were offline.\n        return;',
    to: '      default:\n        replyResult(id, {});\n        return;',
    requirements: ['LC.125'],
    cases: ['TC_LC_E_07'],
    caseModes: EVTIVITY,
  },
  {
    name: 'C47 a station reply received offline forwarded when the CSMS returns (LC.130)',
    file: 'src/bridge/session.ts',
    from: '        endGuardClear(message[1]);\n        return;\n      }\n      const merge',
    to: '        endGuardClear(message[1]);\n        const late = (): void => {\n          if (csms === undefined) deps.scheduler.after(200, late);\n          else csms.send(data, { binary: false });\n        };\n        late();\n        return;\n      }\n      const merge',
    requirements: ['LC.130'],
    cases: ['TC_LC_E_08'],
    caseModes: EVTIVITY,
  },
  {
    name: 'C48 statuses sent online not repeated after an outage past OfflineThreshold (LC.150)',
    file: 'src/bridge/session.ts',
    from: '      const rows = await offline.statuses.listStatus(stationId, !everyStatus);',
    to: '      const rows = await offline.statuses.listStatus(stationId, true);',
    requirements: ['LC.150'],
    cases: ['TC_LC_E_10'],
    caseModes: EVTIVITY,
  },

  // Module F: delivery after the outage.
  {
    name: 'C49 queued messages acknowledged without being sent (LC.200)',
    file: 'src/bridge/session.ts',
    from: '      const delivered = await callCsmsRaw(head.action, head.payload).then(',
    to: '      const delivered = await Promise.resolve(head.payload).then(',
    requirements: ['LC.200'],
    cases: ['TC_LC_F_01'],
    caseModes: EVTIVITY,
  },
  {
    name: 'C50 a refused TransactionEvent sent once more than MessageAttempts (LC.220)',
    file: 'src/bridge/session.ts',
    from: 'if (failures >= offline.messageAttempts())',
    to: 'if (failures > offline.messageAttempts())',
    requirements: ['LC.220'],
    cases: ['TC_LC_F_02'],
    caseModes: EVTIVITY,
  },
  {
    name: 'C51 a kept status without an answer sent again (LC.230)',
    file: 'src/bridge/session.ts',
    from: "        if (outcome === 'failed')\n          deps.logger.warn({ stationId }, 'kept status not accepted; dropped');",
    to: "        if (outcome === 'failed') continue;",
    requirements: ['LC.230'],
    cases: ['TC_LC_F_04'],
    caseModes: EVTIVITY,
  },

  // Module G: load balancing.
  {
    name: 'C52 a CSMS TxProfile for a balanced member forwarded to it (LC01.FR.030)',
    file: 'src/zone/member-guard.ts',
    from: "    if (held) return { kind: 'holdTxProfile' };\n",
    to: '',
    requirements: ['LC01.FR.030'],
    cases: ['TC_LC_G_04'],
  },

  // Module H: Authorization Cache and Local Authorization List.
  {
    name: 'C53 CSMS Authorize answers never written to the Authorization Cache (LC02.FR.030)',
    file: 'src/bridge/session.ts',
    from: "        deps.functions().includes('AuthorizationCache') &&\n        validExchange(",
    to: "        deps.functions().includes('AuthorizationCache') &&\n        stationId === '' &&\n        validExchange(",
    requirements: ['LC02.FR.030'],
    cases: ['TC_LC_H_02'],
  },
  {
    name: 'C54 the Local Authorization List not read offline (LC02.FR.120)',
    file: 'src/auth/index.ts',
    from: '    if (withList && this.#settings.listActive()) {',
    to: '    if (withList && this.#settings.listActive() && nowMs < 0) {',
    requirements: ['LC02.FR.120'],
    cases: ['TC_LC_H_04'],
    // Shared code; the list reaches the LC only over the own connection (Universal: IS-05).
    caseModes: EVTIVITY,
  },
  {
    name: 'C55 SendLocalList answered Accepted without updating the list (LC02.FR.130)',
    file: 'src/own-handlers/index.ts',
    from: '      await o.authData.writeList(req.updateType, req.versionNumber, entries);',
    to: '      void entries;',
    requirements: ['LC02.FR.130'],
    cases: ['TC_LC_H_06'],
    modes: EVTIVITY,
  },

  // Module I: Proxy.
  {
    name: 'C56 Proxy re-serializes CSMS frames to the station (LC03.FR.010)',
    file: 'src/bridge/session.ts',
    from: "      toStation(data);\n      return;\n    }\n    const message = parseFrame(data.toString('utf8'));\n    if (message !== null && (isCallResult(message) || isCallError(message))) {\n      // LC.123",
    to: "      toStation(JSON.stringify(JSON.parse(data.toString('utf8'))));\n      return;\n    }\n    const message = parseFrame(data.toString('utf8'));\n    if (message !== null && (isCallResult(message) || isCallError(message))) {\n      // LC.123",
    requirements: ['LC03.FR.010'],
    cases: ['TC_LC_I_01'],
  },
  {
    name: 'C57 Proxy re-serializes station frames to the CSMS (LC03.FR.020)',
    file: 'src/bridge/session.ts',
    from: "      csms?.send(data, { binary: false });\n      return;\n    }\n    const text = data.toString('utf8');",
    to: "      csms?.send(JSON.stringify(JSON.parse(data.toString('utf8'))), { binary: false });\n      return;\n    }\n    const text = data.toString('utf8');",
    requirements: ['LC03.FR.020'],
    cases: ['TC_LC_I_02'],
  },
  {
    name: 'C58 Proxy combined with another function accepted (LC03.FR.030)',
    file: 'src/device-model/variables.ts',
    from: "  if (items.includes('Proxy') && items.length > 1) return 'Proxy cannot be combined';",
    to: "  if (items.includes('Proxy') && items.length > 9) return 'Proxy cannot be combined';",
    requirements: ['LC03.FR.030'],
    cases: ['TC_LC_I_03'],
  },
];

const MUTATIONS: Mutation[] = CONFORMANCE_MUTATIONS.map((m) => {
  const command = suite(m.cases, m.caseModes ?? m.modes);
  return {
    name: m.name,
    file: m.file,
    from: m.from,
    to: m.to,
    tests: [],
    command,
    ...(m.modes === undefined ? {} : { modes: m.modes, modeCommand: command }),
  };
});

if (import.meta.filename === process.argv[1]) runMutations(MUTATIONS, process.argv);
