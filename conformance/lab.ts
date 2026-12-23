// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { Csms, type CsmsConnection } from './actors/csms.js';
import type { Reply } from './actors/endpoint.js';
import { Gate } from './actors/gate.js';
import { Station, type ConnectResult, type StationOptions } from './actors/station.js';
import { AdminClient } from './controller/admin-client.js';
import { createCasePki, type CasePki } from './controller/pki.js';
import { ControllerContainer } from './controller/container.js';
import type { CaseContext, Mode } from './runner/types.js';
import { StepFailure, check } from './runner/types.js';
import { holdWindow, waitUntil } from './runner/wait.js';

/** The controller's own identity (bootstrap `identity`, RS-EV). */
export const OWN_ID = 'LC01';
/** The vendor id of the EVtivity DataTransfer messages on the own connection. */
export const LC_VENDOR = 'com.evtivity.lc';
/** The admin password RS-UN sets. */
export const ADMIN_PASSWORD = 'conformance-admin-pw-1';
/** Start-up bound: image start, store open, key derivation (argon2id) and TLS listeners. */
export const START_TIMEOUT_MS = 90_000;

/** The controller image under test (`LC_IMAGE`, default the local build tag). */
export function imageUnderTest(): string {
  return process.env['LC_IMAGE'] ?? 'evtivity-local-controller:conformance';
}

/** The offline and admission settings both configuration channels carry. */
export interface LcSettings {
  functions?: string;
  acceptWithoutAuth?: boolean;
  localBoot?: 'Accepted' | 'Pending' | 'Rejected';
  cacheLifetimeS?: number;
  offlineTxForUnknownId?: boolean;
}

/** Timer values in force for the run (configured in EVtivity mode, defaults in Universal mode). */
export interface Timers {
  pingS: number;
  messageTimeoutS: number;
  offlineThresholdS: number;
  attemptIntervalS: number;
  attempts: number;
}

/** Defaults of the controller's device model (OCPPCommCtrlr), in force where nothing sets them. */
export const DEFAULT_TIMERS: Timers = {
  pingS: 30,
  messageTimeoutS: 30,
  offlineThresholdS: 60,
  attemptIntervalS: 60,
  attempts: 3,
};

export interface LabOptions {
  /** Stations the CSMS knows, with their passwords. */
  stations: Record<string, string>;
  /** Members the controller admits (default: the stations). */
  members?: string[];
  /** Timers to set in EVtivity mode (smallest accepted values keep cases short). */
  timers?: Partial<Timers>;
  /** Profile 3: the station client CA and the controller client certificate are set up. */
  profile3?: boolean;
  /** Mount the update spool and name it in the bootstrap file. */
  updates?: boolean;
  /** Changes the bootstrap file before the start. */
  bootstrap?: (b: Record<string, unknown>) => void;
  /** Extra files for /config. */
  files?: Record<string, string>;
  /** Do not start the controller in `create` (a case starts it itself). */
  deferStart?: boolean;
  /** Own BootNotification answers in order; the last one repeats (EVtivity mode). */
  ownBoot?: ('Accepted' | 'Pending' | 'Rejected')[];
  /** Own BootNotification interval (s). */
  ownBootInterval?: number;
}

/**
 * The test bench of one case run: a case PKI, the runner CSMS behind a TCP
 * gate, the controller container and its configuration channel (the own connection in EVtivity
 * mode, the admin page in Universal mode), and the runner stations.
 */
export class Lab {
  readonly pki: CasePki;
  readonly csms: Csms;
  gate!: Gate;
  container!: ControllerContainer;
  readonly admin: AdminClient;
  readonly passphrase = randomBytes(12).toString('hex');
  readonly passwords: Map<string, string>;
  members: string[];
  timers: Timers;
  readonly stations: Station[] = [];
  /** Own BootNotification answers sent so far. */
  ownBoots = 0;
  #ownBoot: ('Accepted' | 'Pending' | 'Rejected')[];
  readonly #o: LabOptions;

  private constructor(
    readonly ctx: CaseContext,
    o: LabOptions,
    pki: CasePki,
  ) {
    this.#o = o;
    this.pki = pki;
    this.passwords = new Map(Object.entries(o.stations));
    this.members = o.members ?? Object.keys(o.stations);
    this.timers = { ...DEFAULT_TIMERS, ...(ctx.mode === 'evtivity' ? o.timers : {}) };
    this.#ownBoot = o.ownBoot ?? ['Accepted'];
    this.admin = new AdminClient(0, this.pki.caCert);
    this.csms = new Csms({
      cert: this.pki.csmsCert,
      key: this.pki.csmsKey,
      ca: this.pki.caCert,
      violations: ctx.violations,
      ownIdentity: ctx.mode === 'evtivity' ? OWN_ID : undefined,
      passwords: this.passwords,
      relayCertificateCn: OWN_ID,
    });
    this.csms.handle(OWN_ID, (action) => this.#ownReply(action));
  }

  get mode(): Mode {
    return this.ctx.mode;
  }

  /** Builds the bench and, unless deferred, starts the controller in its reusable state. */
  static async create(ctx: CaseContext, o: LabOptions): Promise<Lab> {
    const pki = await createCasePki(OWN_ID);
    const lab = new Lab(ctx, o, pki);
    ctx.defer(() => lab.dispose());
    await lab.csms.start();
    lab.gate = new Gate(lab.csms.port);
    await lab.gate.start();
    lab.container = new ControllerContainer({
      image: imageUnderTest(),
      config: await lab.#configFiles(),
      ...(o.updates === true ? { updates: true } : {}),
      ...(process.env['LC_DIST_OVERRIDE'] === undefined
        ? {}
        : { distOverride: process.env['LC_DIST_OVERRIDE'] }),
      ...(process.env['LC_PLATFORM'] === undefined ? {} : { platform: process.env['LC_PLATFORM'] }),
    });
    if (o.deferStart !== true) await lab.start();
    return lab;
  }

  #ownReply(action: string): Reply | undefined {
    if (action !== 'BootNotification') return undefined;
    const status = this.#ownBoot[Math.min(this.ownBoots, this.#ownBoot.length - 1)] ?? 'Accepted';
    this.ownBoots++;
    return {
      result: {
        status,
        interval: this.#o.ownBootInterval ?? (status === 'Accepted' ? 300 : 10),
        currentTime: new Date().toISOString(),
      },
    };
  }

  /** Sets the own BootNotification answers from now on. */
  setOwnBoot(statuses: ('Accepted' | 'Pending' | 'Rejected')[]): void {
    this.#ownBoot = statuses;
    this.ownBoots = 0;
  }

  /** The CSMS URL the controller uses (through the gate and the Docker host gateway). */
  get csmsUrl(): string {
    return `wss://host.docker.internal:${String(this.gate.port)}/ocpp`;
  }

  async #encrypted(pem: string, name: string): Promise<string> {
    return readFileSync(await this.pki.encryptedKeyFile(pem, this.passphrase, name), 'utf8');
  }

  /** The bootstrap file of RS-EV or RS-UN. */
  bootstrap(): Record<string, unknown> {
    const evtivity = this.mode === 'evtivity';
    const b: Record<string, unknown> = {
      identity: OWN_ID,
      mode: this.mode,
      ...(evtivity ? { csmsUrl: this.csmsUrl, csmsRootCaFile: '/config/csms-ca.crt' } : {}),
      ...(evtivity ? { security: { profile: 2, password: 'lc-own-credentials-1' } } : {}),
      admin: { enabled: !evtivity, host: '0.0.0.0', port: 9443 },
      stationListen: {
        host: '0.0.0.0',
        port: 8443,
        path: '/ocpp',
        publicUrl: 'wss://lc01.site.test:8443/ocpp',
      },
      stationTls: {
        certificateFile: '/config/server.crt',
        keyFile: '/config/server.p8',
        ...(this.#o.profile3 === true && evtivity
          ? { clientCaFile: '/config/station-ca.crt' }
          : {}),
        // An RSA pair beside the EC one (A00.FR.421).
        rsaCertificateFile: '/config/server-rsa.crt',
        rsaKeyFile: '/config/server-rsa.p8',
      },
      storeFile: '/data/lc.db',
      keys: {
        provider: 'file',
        passphraseFile: '/config/passphrase',
        storeKeyFile: '/config/store.p8',
      },
      ...(this.#o.updates === true ? { updates: { spoolDir: '/updates' } } : {}),
    };
    if (this.#o.profile3 === true && evtivity) {
      // Profile 3 relays present the controller client certificate (LC.082). EVtivity mode takes
      // it from the bootstrap file's own credentials.
      b['security'] = {
        profile: 3,
        clientCertificateFile: '/config/lc-client.crt',
        clientKeyFile: '/config/lc-client.p8',
      };
    }
    this.#o.bootstrap?.(b);
    return b;
  }

  async #configFiles(): Promise<Record<string, string>> {
    return {
      'bootstrap.json': JSON.stringify(this.bootstrap(), null, 2),
      'csms-ca.crt': this.pki.caCert,
      'station-ca.crt': this.pki.caCert,
      'server.crt': this.pki.lcServerCert,
      'server.p8': await this.#encrypted(this.pki.lcServerKey, 'server'),
      'store.p8': await this.#encrypted(this.pki.lcClientKey, 'store'),
      'lc-client.crt': this.pki.lcClientCert,
      'lc-client.p8': await this.#encrypted(this.pki.lcClientKey, 'lc-client'),
      passphrase: this.passphrase,
      'server-rsa.crt': this.pki.lcServerRsaCert,
      'server-rsa.p8': await this.#encrypted(this.pki.lcServerRsaKey, 'server-rsa'),
      ...this.#o.files,
    };
  }

  /** Rewrites /config (a credentials change before a restart, TC_LC_A_06). */
  rewriteConfig(change: (b: Record<string, unknown>) => void): void {
    const b = this.bootstrap();
    change(b);
    this.container.writeConfig({ 'bootstrap.json': JSON.stringify(b, null, 2) });
  }

  /** Starts the container and brings it to RS-EV or RS-UN. */
  async start(): Promise<void> {
    await this.container.start();
    await this.container.waitListening(START_TIMEOUT_MS, this.pki.caCert);
    if (this.mode === 'evtivity') await this.reachEvtivity();
    else await this.reachUniversal();
  }

  /** RS-EV: own connection, boot Accepted, member list and the case timers. */
  async reachEvtivity(from = 0): Promise<CsmsConnection> {
    const own = await this.csms.waitConnection(OWN_ID, START_TIMEOUT_MS, from);
    const boot = await own.waitCall('BootNotification', 30_000);
    await waitUntil(
      () => own.frames.some((f) => f.dir === 'out' && f.message?.[1] === boot.id),
      'the own boot answer',
      10_000,
    );
    if (this.#ownBoot[0] !== 'Accepted') return own;
    await this.sendMembers(this.members);
    const t = this.#o.timers ?? {};
    const vars: [string, string, string | undefined, string][] = [];
    if (t.pingS !== undefined)
      vars.push(['OCPPCommCtrlr', 'WebSocketPingInterval', undefined, String(t.pingS)]);
    if (t.messageTimeoutS !== undefined)
      vars.push(['OCPPCommCtrlr', 'MessageTimeout', 'Default', String(t.messageTimeoutS)]);
    if (t.offlineThresholdS !== undefined)
      vars.push(['OCPPCommCtrlr', 'OfflineThreshold', undefined, String(t.offlineThresholdS)]);
    if (t.attemptIntervalS !== undefined)
      vars.push([
        'OCPPCommCtrlr',
        'MessageAttemptInterval',
        'TransactionEvent',
        String(t.attemptIntervalS),
      ]);
    if (t.attempts !== undefined)
      vars.push(['OCPPCommCtrlr', 'MessageAttempts', 'TransactionEvent', String(t.attempts)]);
    if (vars.length > 0) await this.setVariables(vars);
    return own;
  }

  /** The own connection (EVtivity mode). */
  own(): CsmsConnection {
    const own = this.csms.connection(OWN_ID);
    if (own === undefined) throw new StepFailure('no own connection');
    return own;
  }

  /** SetVariables on the own connection; every item must be Accepted (or RebootRequired). */
  async setVariables(items: [string, string, string | undefined, string][]): Promise<string[]> {
    const reply = await this.own().call('SetVariables', {
      setVariableData: items.map(([component, variable, instance, value]) => ({
        component: { name: component },
        variable: { name: variable, ...(instance === undefined ? {} : { instance }) },
        attributeValue: value,
      })),
    });
    const results = (reply['setVariableResult'] ?? []) as {
      attributeStatus: string;
      variable: { name: string };
    }[];
    return results.map((r) => r.attributeStatus);
  }

  /** SetVariables that must all be Accepted. */
  async setVariablesOk(items: [string, string, string | undefined, string][]): Promise<void> {
    const statuses = await this.setVariables(items);
    check(
      statuses.every((s) => s === 'Accepted'),
      `SetVariables ${items.map((i) => `${i[0]}.${i[1]}=${i[3]}`).join(', ')} answered ${statuses.join(', ')}`,
    );
  }

  /** GetVariables on the own connection: value or the attributeStatus. */
  async getVariable(
    component: string,
    variable: string,
    instance?: string,
  ): Promise<{ status: string; value?: string }> {
    const reply = await this.own().call('GetVariables', {
      getVariableData: [
        {
          component: { name: component },
          variable: { name: variable, ...(instance === undefined ? {} : { instance }) },
        },
      ],
    });
    const r = (
      (reply['getVariableResult'] ?? []) as { attributeStatus: string; attributeValue?: string }[]
    )[0];
    return {
      status: r?.attributeStatus ?? 'missing',
      ...(r?.attributeValue === undefined ? {} : { value: r.attributeValue }),
    };
  }

  /** Members: the MemberList DataTransfer (EVtivity) or the admin page list (Universal). */
  async sendMembers(members: string[], profile3: string[] = []): Promise<void> {
    this.members = members;
    if (this.mode === 'evtivity') {
      const reply = await this.own().call('DataTransfer', {
        vendorId: LC_VENDOR,
        messageId: 'MemberList',
        data: { schemaVersion: 1, members },
      });
      check(reply['status'] === 'Accepted', `MemberList answered ${String(reply['status'])}`);
      return;
    }
    await this.admin.postOk('/members', {
      list: members.join('\n'),
      profile3: profile3.join('\n'),
      ...(profile3.length > 0 ? { password: ADMIN_PASSWORD } : {}),
    });
  }

  /** RS-UN: first-run code, admin password, sign-in, CSMS and members on the admin page. */
  async reachUniversal(): Promise<void> {
    await this.container.waitAdmin(START_TIMEOUT_MS, this.pki.caCert);
    this.admin.port = this.container.adminPort;
    let code: Buffer | undefined;
    await waitUntil(
      async () => {
        code = await this.container.copyOut('/data/admin-first-run-code');
        return code !== undefined;
      },
      'the first-run code file',
      30_000,
    );
    await this.admin.setup((code ?? Buffer.alloc(0)).toString('utf8').trim(), ADMIN_PASSWORD);
    await this.signIn();
    await this.admin.postOk('/csms', {
      url: this.csmsUrl,
      ca: this.pki.caCert,
      password: ADMIN_PASSWORD,
    });
    if (this.#o.profile3 === true) await this.universalProfile3();
    await this.sendMembers(this.members, this.#o.profile3 === true ? this.members : []);
    // The CSMS setting applies after a restart (the admin page guide); sessions end there.
    await this.restart();
  }

  /** `docker restart`, then the listeners and (Universal mode) a new admin session. */
  async restart(): Promise<void> {
    await this.container.restart();
    await this.container.waitListening(START_TIMEOUT_MS, this.pki.caCert);
    if (this.mode === 'universal') {
      await this.container.waitAdmin(START_TIMEOUT_MS, this.pki.caCert);
      await this.signIn();
    }
  }

  /**
   * Connects until accepted within a bound (one attempt a second, so the controller's limit of 10
   * upgrades a minute per address is kept): for a step whose precondition the controller stores
   * asynchronously, such as the credentials cache write after an acceptance (LC.052, a salted
   * argon2id hash). Returns the first accepted result or the last refusal.
   */
  async connectWithin(
    id: string,
    o: Partial<StationOptions>,
    boundMs = 5000,
  ): Promise<ConnectResult> {
    const until = Date.now() + boundMs;
    for (;;) {
      const r = await this.tryStation(id, o);
      if (r.ok || Date.now() + 1000 > until) return r;
      await holdWindow(1000, () => null);
    }
  }

  async signIn(): Promise<void> {
    this.admin.port = this.container.adminPort;
    const r = await this.admin.signIn(ADMIN_PASSWORD);
    check(r.status === 302 || r.status === 303, `admin sign-in answered HTTP ${String(r.status)}`);
  }

  /** Universal profile 3: the station client CA and the controller client certificate. */
  async universalProfile3(): Promise<void> {
    await this.admin.postOk(
      '/certificate/client-ca',
      {
        ca: this.pki.caCert,
        version: await this.admin.certificateVersion(),
        password: ADMIN_PASSWORD,
      },
      '/certificate',
    );
    await this.admin.postOk(
      '/certificate/client',
      {
        cert: this.pki.lcClientCert,
        key: await this.#encrypted(this.pki.lcClientKey, 'lc-client-admin'),
        passphrase: this.passphrase,
        version: await this.admin.certificateVersion(),
        password: ADMIN_PASSWORD,
      },
      '/certificate',
    );
  }

  /** Applies settings through the mode's channel (SetVariables or the admin page). */
  async configure(s: LcSettings): Promise<void> {
    const pairs: [string, string][] = [];
    if (s.functions !== undefined) pairs.push(['Functions', s.functions]);
    if (s.acceptWithoutAuth !== undefined)
      pairs.push(['AcceptConnectionWithoutAuthentication', String(s.acceptWithoutAuth)]);
    if (s.localBoot !== undefined) pairs.push(['LocalBootNotificationResponse', s.localBoot]);
    if (s.cacheLifetimeS !== undefined)
      pairs.push(['CredentialsCacheLifeTime', String(s.cacheLifetimeS)]);
    if (this.mode === 'evtivity') {
      const items: [string, string, string | undefined, string][] = pairs.map(([v, value]) => [
        'LocalController',
        v,
        undefined,
        value,
      ]);
      if (s.offlineTxForUnknownId !== undefined)
        items.push([
          'AuthCtrlr',
          'OfflineTxForUnknownIdEnabled',
          undefined,
          String(s.offlineTxForUnknownId),
        ]);
      if (items.length > 0) await this.setVariablesOk(items);
      return;
    }
    const form: Record<string, string> = {};
    for (const [v, value] of pairs) form[`LocalController.${v}`] = value;
    if (s.offlineTxForUnknownId !== undefined)
      form['AuthCtrlr.OfflineTxForUnknownIdEnabled'] = String(s.offlineTxForUnknownId);
    if (Object.keys(form).length > 0) await this.admin.postOk('/offline', form);
  }

  /** Connects a station; profile 3 runs present the station certificate. */
  async tryStation(id: string, o: Partial<StationOptions> = {}): Promise<ConnectResult> {
    const profile3 = this.ctx.profile === 3 && o.password === undefined && o.cert === undefined;
    const password = o.password ?? (profile3 ? undefined : this.passwords.get(id));
    const result = await Station.connect({
      id,
      port: this.container.stationPort,
      ca: this.pki.caCert,
      version: o.version ?? this.ctx.version,
      violations: this.ctx.violations,
      ...(password === undefined ? {} : { password }),
      ...(profile3 ? { cert: await this.pki.station(id) } : {}),
      ...o,
    });
    if (result.ok) {
      this.stations.push(result.station);
      this.ctx.defer(() => {
        result.station.terminate();
      });
    }
    return result;
  }

  /** Connects a station and fails the step when the controller refuses it. */
  async station(id: string, o: Partial<StationOptions> = {}): Promise<Station> {
    const r = await this.tryStation(id, o);
    if (!r.ok)
      throw new StepFailure(
        `${id} was refused (${r.status === undefined ? (r.error ?? 'no status') : `HTTP ${String(r.status)}`})`,
      );
    return r.station;
  }

  /**
   * RS-ON: the station connects, the controller opens its path at the CSMS, the station boots and
   * gets the CSMS answer. Returns the station and its CSMS connection.
   */
  async online(
    id: string,
    o: Partial<StationOptions> = {},
  ): Promise<{ station: Station; csms: CsmsConnection }> {
    const from = this.csms.connections.length;
    const station = await this.station(id, o);
    const csms = await this.csms.waitConnection(id, 30_000, from);
    const boot = station.boot();
    await station.waitReply(boot, 30_000, 'BootNotification');
    return { station, csms };
  }

  /**
   * RS-OFF: the CSMS goes away (refused, silent or no TLS server). Refused and no TLS reset every
   * socket at once; silent ends when the controller has closed every socket it had through the
   * gate (it noticed the missed pongs or responses, note section 4.2, p. 24).
   */
  async goOffline(kind: 'refused' | 'silent' | 'notls'): Promise<void> {
    if (kind === 'refused') await this.gate.refuse();
    else if (kind === 'silent') await this.gate.silence();
    else await this.gate.noTls();
    if (kind === 'silent') {
      await waitUntil(
        () => this.gate.silencedOpen() === 0,
        'the controller to close its sockets to the silent CSMS',
        this.lossBoundMs('silent'),
      );
    }
  }

  /** RS-CACHED: the station was accepted online, then closes; the LC closes its CSMS path (LC.022). */
  async cached(id: string, o: Partial<StationOptions> = {}): Promise<{ acceptedAt: number }> {
    const { station, csms } = await this.online(id, o);
    const acceptedAt = csms.upgrade.at;
    station.close();
    await csms.waitClosed(30_000);
    return { acceptedAt };
  }

  /** The CSMS comes back. */
  async goOnline(): Promise<void> {
    await this.gate.online();
  }

  /**
   * Bound for the controller to notice a CSMS loss: refused shows at once (socket closed);
   * silent needs the missed pong (two ping intervals) plus the message timeout.
   */
  lossBoundMs(kind: 'refused' | 'silent' | 'notls'): number {
    return kind === 'silent'
      ? (this.timers.pingS * 3 + this.timers.messageTimeoutS) * 1000 + 15_000
      : 20_000;
  }

  async dispose(): Promise<void> {
    for (const s of this.stations) s.terminate();
    if (this.ctx.violations.length > 0 || process.env['LC_KEEP_LOGS'] === '1') {
      this.ctx.log(`controller log tail:\n${await this.container.tail(40)}`);
    }
    await this.container.remove();
    await this.gate.stop();
    await this.csms.stop();
    this.pki.close();
    rmSync(this.pki.dir, { recursive: true, force: true });
  }
}
