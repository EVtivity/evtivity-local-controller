// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { DataTransferRequest } from '@evtivity/ocpp-protocol';
import {
  ConnectionStates,
  MemberConnections,
  MemberList,
  createBridgeSession,
  parseMemberList,
  type SessionFactory,
} from './bridge/index.js';
import { LocalAuthorizer } from './auth/index.js';
import { CredentialsCache } from './credentials-cache/index.js';
import { CLOSE_GRACE_MS, OwnConnection, type CsmsAuth } from './csms-link/index.js';
import { CsmsReachability } from './csms-link/reachability.js';
import { ModeState, type ControllerMode } from './mode/index.js';
import { DeviceModel } from './device-model/index.js';
import { chargingMembers } from './firmware/charging.js';
import { IdleReset } from './firmware/idle-reset.js';
import { FirmwarePublisher } from './firmware/publish.js';
import { fileSpool } from './firmware/spool.js';
import { DEFAULT_IMAGE_REPOSITORY, FirmwareUpdate } from './firmware/update.js';
import type { Bootstrap } from './lib/bootstrap.js';
import { CsmsClock } from './lib/csms-clock.js';
import { startHealthServer } from './lib/health.js';
import type { Logger } from './lib/logger.js';
import { systemScheduler, type Scheduler } from './lib/scheduler.js';
import { dirname, join } from 'node:path';
import { createLoadBalancer, type LoadBalancer } from './load-balancer/index.js';
import { CutOffProcedure } from './ocpp16/index.js';
import { HeldMessages, OfflineQueue, RETRY_HELD_MESSAGES_ID } from './offline-queue/index.js';
import {
  LcCertificate,
  OwnBootFlow,
  SecurityEvents,
  createOwnHandlers,
} from './own-handlers/index.js';
import { StationServer } from './station-server/index.js';
import { openStore, type Store } from './store/index.js';
import { ZONE_CONFIG_MESSAGE_ID, ZONE_STATUS_MESSAGE_ID } from './zone/config.js';
import { sourcesFor } from './mode/sources.js';
import { CSMS_CA_KEY, CSMS_URL_KEY } from './admin/actions.js';
import { Admission } from './bridge/admission.js';
import { readFile } from 'node:fs/promises';
import { createAdminActions } from './admin/actions.js';
import { AdminAuth } from './admin/auth.js';
import { AdminServer } from './admin/server.js';
import { memberGuard } from './zone/member-guard.js';
import { MemberTakeover } from './zone/takeover.js';
import { ProfileReports } from './zone/profile-reports.js';
import { SERVER_TLS_KEY, parseStoredServerTls } from './lib/server-certificate.js';
import { ZoneState } from './zone/state.js';
import { effectiveFunctions, layoutFunctions, setLayoutFunctions } from './zone/power-sharing.js';
import { readStoredZone } from './load-balancer/stored-zone.js';
import type { LcFunction } from './device-model/variables.js';

/** How often the LC checks whether its server certificate needs renewal (D12). */
export const LC_CERTIFICATE_CHECK_MS = 6 * 60 * 60 * 1000;

/** Share of `StoreQuotaMB` at which the LC warns the CSMS (plan 7.9). */
export const STORE_WARN_SHARE = 0.8;

/** Vendor id of the LC's DataTransfer messages on its own connection (plan 7.6, F7). */
export const LC_VENDOR_ID = 'com.evtivity.lc';

/** Key material the key store hands over (Task 2.7); keys stay encrypted PEM with a passphrase. */
export interface ControllerKeys {
  storeKey: Uint8Array;
  /** The CSMS root CA of the bootstrap file; Universal mode may store it from the admin page. */
  csmsCa?: string;
  stationTls: { cert: string; key: string; passphrase?: string; clientCa?: string };
  /** The LC client certificate (profile 3 own connection and LC.082). */
  lcClient?: { cert: string; key: string; passphrase?: string };
}

export interface ControllerOptions {
  bootstrap: Bootstrap;
  keys: ControllerKeys;
  version: string;
  logger: Logger;
  scheduler?: Scheduler;
  /** The relay of a member pair; the bridge of Task 2.4 by default. */
  createSession?: SessionFactory;
  /** Called when the LC must stop: a store failure, or a Reset from the CSMS. */
  onStop: (reason: string) => void;
  /**
   * LC_ADMIN_RESET: a value not acted on before removes the admin page account at start, and a
   * new first-run code follows (review L5).
   */
  resetAdmin?: string | undefined;
}

export interface Controller {
  /** The mode of this run (Universal mode plan 4.1). */
  mode: ModeState;
  /** The admin page port, or null when the bootstrap turns the page off. */
  adminPort: number | null;
  /** The zone budget the cycle runs on now, kW (U3). */
  zoneBudgetKw(): number;
  stationPort: number;
  healthPort: number;
  store: Store;
  deviceModel: DeviceModel;
  members: MemberConnections;
  memberList: MemberList;
  own: OwnConnection;
  bootFlow: OwnBootFlow;
  stop(): Promise<void>;
}

/**
 * The NotifyEvent that tells the CSMS the stored `OcppLcTlsPort` could not be bound and the
 * station server listens on the bootstrap port instead (M3). `actualValue` is the port in use.
 */
export function portFallbackEvent(
  fallback: { configuredPort: number; boundPort: number; code: string },
  nowMs: number,
): Record<string, unknown> {
  const timestamp = new Date(nowMs).toISOString();
  return {
    generatedAt: timestamp,
    seqNo: 0,
    eventData: [
      {
        eventId: 1,
        timestamp,
        trigger: 'Alerting',
        actualValue: String(fallback.boundPort),
        techCode: fallback.code.slice(0, 50),
        techInfo: `OcppLcTlsPort ${String(fallback.configuredPort)} cannot be bound; listening on the bootstrap port ${String(fallback.boundPort)}`,
        eventNotificationType: 'HardWiredNotification',
        component: { name: 'LocalController' },
        variable: { name: 'OcppLcTlsPort' },
      },
    ],
  };
}

function defaultLcUrl(bootstrap: Bootstrap): string {
  return (
    bootstrap.stationListen.publicUrl ??
    `wss://${bootstrap.stationListen.host}:${String(bootstrap.stationListen.port)}${bootstrap.stationListen.path}`
  );
}

/** Wires the modules of plan 7.3 and starts the station side and the own connection. */
export async function startController(o: ControllerOptions): Promise<Controller> {
  const scheduler = o.scheduler ?? systemScheduler;
  const { bootstrap, keys, logger } = o;
  const store = await openStore({
    path: bootstrap.storeFile,
    key: keys.storeKey,
    onFatal: (error) => {
      logger.fatal({ err: error }, 'store failed');
      o.onStop('store failed');
    },
  });
  let queueDepth = await store.queueDepth();
  const deviceModel = await DeviceModel.load(
    {
      identity: bootstrap.identity,
      securityProfile: bootstrap.security?.profile ?? 2,
      lcUrl: defaultLcUrl(bootstrap),
      lcTlsPort: bootstrap.stationListen.port,
      healthPort: bootstrap.healthPort,
      vendorName: 'EVtivity',
      model: 'Local Controller',
      firmwareVersion: o.version,
    },
    { queueDepth: () => queueDepth },
    store,
  );
  // The mode of this run (Universal mode plan 4.1): fixed until the process restarts.
  const modeState = await ModeState.load(
    deviceModel,
    bootstrap.mode,
    bootstrap.security !== undefined,
  );
  const mode: ControllerMode = modeState.controllerMode();
  // Everything that differs between the modes, picked once (plan 4.2).
  const sources = sourcesFor(mode);
  {
    const missing = sources.bootstrapNeeds.filter((key) => bootstrap[key] === undefined);
    if (missing.length > 0) {
      await store.close();
      throw new Error(`EVtivity mode needs ${missing.join(', ')} in the bootstrap file`);
    }
  }
  // The CSMS the members connect to: the bootstrap's, or in Universal mode the admin page's.
  // Without one, every member connection waits (503) until the operator sets it up.
  const csmsUrl =
    bootstrap.csmsUrl ?? (sources.csmsFromStore ? deviceModel.internal(CSMS_URL_KEY) : undefined);
  const csmsCa =
    keys.csmsCa ?? (sources.csmsFromStore ? deviceModel.internal(CSMS_CA_KEY) : undefined);
  const csmsConfigured = csmsUrl !== undefined && csmsCa !== undefined;
  logger.info({ mode, source: modeState.source(), csmsConfigured }, 'controller mode');
  // Universal mode: the panel layout drives power sharing (owner decision 2026-12-19). A store
  // from before, or one an EVtivity-mode run left, may name other functions: match them to the
  // stored layout once, so the Offline page shows what runs.
  // The functions that run, one source for the cycle, the bridge and the authorization paths.
  const runningFunctions = (): LcFunction[] =>
    effectiveFunctions(
      mode,
      readStoredZone(() => sources.zoneText(deviceModel)),
      deviceModel.functions(),
    );
  const runs = (fn: LcFunction): boolean => runningFunctions().includes(fn);
  if (mode === 'universal') {
    const functions = layoutFunctions(
      deviceModel.functions().join(','),
      readStoredZone(() => sources.zoneText(deviceModel)).kind !== 'none',
    );
    if (functions !== null) await setLayoutFunctions(deviceModel, functions, logger);
  }
  let stopped = false;
  // Store quota (plan 7.9, F14): at 80 percent a security event, at 100 percent the LC.140 drops,
  // no new offline station, and the stations answered locally are closed so they queue themselves.
  let storeFull = false;
  let storeHigh = false;
  const checkStoreSize = async (): Promise<void> => {
    const quota = deviceModel.integer('EVtivityLocalController', 'StoreQuotaMB') * 1024 * 1024;
    const size = await store.sizeBytes();
    const high = size >= quota * STORE_WARN_SHARE;
    const full = size >= quota;
    if (high && !storeHigh) {
      securityEvents.report(
        'StoreQuotaHigh',
        `store ${String(Math.round(size / 1048576))} MB of ${String(quota / 1048576)} MB`,
      );
    }
    if (full && !storeFull) {
      logger.error(
        { size, quota },
        'store at its quota; stations answered locally are closed (F14)',
      );
      members.closeLocalOnly('local controller store full');
    }
    storeHigh = high;
    storeFull = full;
  };
  const refreshDepth = (): void => {
    if (stopped) return;
    store.queueDepth().then(
      (n) => {
        queueDepth = n;
      },
      () => undefined,
    );
    checkStoreSize().catch((err: unknown) => {
      logger.warn({ err }, 'store size not read');
    });
    scheduler.after(10_000, refreshDepth);
  };
  scheduler.after(10_000, refreshDepth);

  const clock = new CsmsClock(scheduler);
  const memberList = new MemberList(deviceModel);
  // Which stations may connect (plan 5.1, U2): the one decision the station side reads.
  const admission = new Admission({
    source: sources.admission,
    store: deviceModel,
    memberList,
    connected: () => members.stationIds(),
  });
  const states = new ConnectionStates(store, logger);
  const credentials = new CredentialsCache({
    store,
    clock: scheduler,
    lifetimeS: () => deviceModel.integer('LocalController', 'CredentialsCacheLifeTime'),
    logger,
  });
  await credentials.init();
  const purgeCredentials = (): void => {
    if (stopped) return;
    credentials.purgeExpired().catch((err: unknown) => {
      logger.error({ err }, 'credentials purge failed');
    });
    scheduler.after(60_000, purgeCredentials);
  };
  scheduler.after(60_000, purgeCredentials);
  const offlineQueue = new OfflineQueue(store);
  const authorizer = new LocalAuthorizer(store, {
    listActive: () => runs('LocalAuthorizationList'),
    cacheActive: () => runs('AuthorizationCache'),
    unknownAllowed: () => deviceModel.value('AuthCtrlr', 'OfflineTxForUnknownIdEnabled') === 'true',
    cacheLifetimeS: () => deviceModel.integer('AuthCacheCtrlr', 'LifeTime'),
    localNow: () => scheduler.now(),
  });
  const reachability = new CsmsReachability({
    signal: sources.reachability,
    ownOpen: () => own.isOpen(),
    memberSocketsOpen: () => members.csmsSocketsOpen(),
    offlineThresholdS: () => deviceModel.integer('OCPPCommCtrlr', 'OfflineThreshold'),
    now: () => scheduler.now(),
  });
  /** The CSMS counts as reachable (plan 6.2): the 1.6 cut-off reads only this. */
  const csmsReachable = (): boolean => reachability.reachable();
  /** A new CSMS budget can arrive: only over the own connection, so EVtivity mode only. */
  const budgetLinkUp = (): boolean => sources.ownConnection && own.isOpen();
  // Local power sharing (plan Phase 5): the live member state and the zone cycle.
  const zone: { balancer?: LoadBalancer } = {};
  // A session start or end also wakes a scheduled OnIdle reset and a waiting install (U2).
  const firmwareWake: { poke?: () => void } = {};
  // The controller's own reads of members' profiles (U11), answered on the member sessions.
  const profileReports = new ProfileReports(scheduler);
  // The takeover of newly limited members (review H1), set once the members exist.
  const takeoverRef: { current?: MemberTakeover } = {};
  const zoneState = new ZoneState((stationId, event) => {
    zone.balancer?.trigger();
    if (event === 'session') firmwareWake.poke?.();
    if (event === 'connection' && !zoneState.isOnline(stationId)) {
      takeoverRef.current?.disconnected(stationId);
    }
  });
  const protocols = new Map<string, string>();
  const balancer = createLoadBalancer({
    store,
    state: zoneState,
    config: {
      read: () => sources.zoneText(deviceModel),
      write: (json, hash) => sources.storeZone(deviceModel, json, hash),
    },
    active: () => runs('LocalLoadBalancing'),
    linkUp: budgetLinkUp,
    call: (stationId, action, payload) => {
      const session = members.session(stationId);
      return session === undefined
        ? Promise.reject(new Error('the station is not connected'))
        : session.callStation(action, payload);
    },
    protocolOf: (stationId) => protocols.get(stationId),
    scheduler,
    logger,
    onConfigChange: () => {
      takeoverRef.current?.sweep(zoneState.online());
    },
    reportStatus: (status) => {
      if (bootFlow.state() !== 'accepted') return;
      own
        .call('DataTransfer', {
          vendorId: LC_VENDOR_ID,
          messageId: ZONE_STATUS_MESSAGE_ID,
          data: status,
        })
        .catch((err: unknown) => {
          logger.warn({ err }, 'zone status not sent; sent again after the next cycle');
        });
    },
  });
  zone.balancer = balancer;
  await balancer.init();
  const cutOff = new CutOffProcedure({
    limits: balancer.cutOffLimits,
    linkUp: csmsReachable,
    scheduler,
    logger,
  });
  const dropCredentials = (stationId: string): void => {
    store.deleteCredential(stationId).catch((err: unknown) => {
      logger.error({ err, stationId }, 'cached credentials not removed');
    });
  };
  const members: MemberConnections = new MemberConnections({
    // Never used while `csmsConfigured` is false: the members stay blocked then (below).
    csmsBaseUrl: csmsUrl ?? '',
    csmsCa: csmsCa ?? '',
    onCsmsSocket: (_stationId, open) => {
      reachability.memberSocketChanged();
      // Universal mode: a member reaching the CSMS shows it is back; the others reopen now.
      if (open && sources.reopenOnMemberSocket) members.csmsReachable();
    },
    scheduler,
    logger,
    states,
    handshakeTimeoutS: () => deviceModel.integer('OCPPCommCtrlr', 'MessageTimeout', 'Default'),
    pingIntervalS: () => deviceModel.integer('OCPPCommCtrlr', 'WebSocketPingInterval'),
    credentials,
    isMember: (id) => admission.has(id),
    hasRoom: (id) => admission.hasRoom(id),
    ...(keys.lcClient === undefined ? {} : { lcClient: keys.lcClient }),
    offline: {
      owed: async (stationId) =>
        (await offlineQueue.head(stationId)) !== undefined ||
        (await store.listStatus(stationId, true)).length > 0,
      checkCached: async (stationId, password) => {
        if ((await store.getCredential(stationId)) === null) return 'none';
        return (await credentials.verify(stationId, password)) ? 'match' : 'mismatch';
      },
      acceptWithoutAuth: () =>
        deviceModel.value('LocalController', 'AcceptConnectionWithoutAuthentication') === 'true',
      proxy: () => runs('Proxy'),
      storeFull: () => storeFull,
    },
    cutOff,
    createSession: (pair) => {
      protocols.set(pair.stationId, pair.protocol);
      zoneState.connected(pair.stationId);
      const session = (o.createSession ?? bridgeSession)(pair);
      // The member's session exists once this returns: its takeover can start (review H1).
      scheduler.after(0, () => takeoverRef.current?.check(pair.stationId));
      return {
        ...session,
        stop: () => {
          zoneState.disconnected(pair.stationId);
          session.stop();
        },
      };
    },
  });
  function bridgeSession(pair: Parameters<SessionFactory>[0]): ReturnType<SessionFactory> {
    return createBridgeSession(pair, {
      functions: runningFunctions,
      store,
      scheduler,
      logger,
      messageTimeoutS: () => deviceModel.integer('OCPPCommCtrlr', 'MessageTimeout', 'Default'),
      offline: {
        queue: offlineQueue,
        statuses: store,
        auth: authorizer,
        clock,
        heartbeatIntervalS: () => deviceModel.integer('OCPPCommCtrlr', 'HeartbeatInterval'),
        offlineThresholdS: () => deviceModel.integer('OCPPCommCtrlr', 'OfflineThreshold'),
        localBootResponse: () =>
          deviceModel.value('LocalController', 'LocalBootNotificationResponse') ?? 'Pending',
        messageAttempts: () =>
          deviceModel.integer('OCPPCommCtrlr', 'MessageAttempts', 'TransactionEvent'),
        messageAttemptIntervalS: () =>
          deviceModel.integer('OCPPCommCtrlr', 'MessageAttemptInterval', 'TransactionEvent'),
        storeFull: () => storeFull,
        securityEvent: (type, techInfo) => {
          securityEvents.report(type, techInfo);
          if (bootFlow.state() === 'accepted') void securityEvents.flush();
        },
        heldChanged: () => {
          heldMessages.report();
        },
        queueChanged: (stationId) => {
          heldMessages.queueChanged(stationId);
        },
      },
      onBootRefused: dropCredentials,
      // The member command guard runs in both modes (plan 7, U5) on every member the controller
      // limits, whatever any CSMS sends; calls to other members pass unchanged (LCD-39).
      guard: {
        limits: (stationId) => balancer.limitsMember(stationId),
        decide: (stationId, protocol, action, payload) =>
          memberGuard(protocol, action, payload, balancer.controllerProfileIds(stationId)),
        liftLimit: (stationId, deadlineMs, send) => balancer.liftLimit(stationId, deadlineMs, send),
      },
      reports: profileReports,
      observe: {
        call: (stationId, action, payload) => {
          zoneState.observeCall(stationId, action, payload, scheduler.now());
        },
        result: (stationId, action, request, response) => {
          zoneState.observeReply(stationId, action, request, response);
        },
      },
    });
  }

  /** An LC call to a connected member. */
  const callMember = (
    id: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const session = members.session(id);
    return session === undefined
      ? Promise.reject(new Error('the station is not connected'))
      : session.callStation(action, payload);
  };
  takeoverRef.current = new MemberTakeover({
    limits: (id) => balancer.limitsMember(id),
    connected: (id) => members.session(id) !== undefined,
    protocolOf: (id) => protocols.get(id),
    call: callMember,
    // The takeover's clears go out only through the one limit path (U9).
    clear: async (id, payload) => {
      const deadline =
        scheduler.now() + deviceModel.integer('OCPPCommCtrlr', 'MessageTimeout', 'Default') * 1000;
      const result = await balancer.liftLimit(id, deadline, () =>
        callMember(id, 'ClearChargingProfile', payload),
      );
      if (!result.sent) logger.info({ stationId: id }, 'takeover clear not sent: no room or held');
      return result.sent ? result.value : null;
    },
    readProfiles: (id, purpose) =>
      profileReports.read(id, purpose, (action, payload) => callMember(id, action, payload)),
    ownsLimit: (id, profile, sinceMs) => balancer.ownsLimitProfile(id, profile, sinceMs),
    limitAccepted: (id, sinceMs) => balancer.limitAcceptedSince(id, sinceMs),
    pin: (id) => balancer.pin(id),
    release: (id, token) => {
      balancer.unpin(id, token);
    },
    now: () => scheduler.now(),
    scheduler,
    logger,
  });
  // Power sharing turned on or off changes which members the controller limits.
  deviceModel.onChange(() => {
    takeoverRef.current?.sweep(zoneState.online());
  });
  if (!csmsConfigured) {
    members.setBlocked(true);
    logger.warn('no CSMS set up yet; stations are refused until the admin page sets one');
  }
  // The own connection's credentials (EVtivity mode). Universal mode never opens the own
  // connection (plan 4.3): `own.connect()` runs only in EVtivity mode, so the empty values below
  // are never sent.
  const security = bootstrap.security;
  const ownAuth: CsmsAuth =
    security === undefined
      ? { kind: 'basic', header: '' }
      : security.profile === 2
        ? {
            kind: 'basic',
            header: `Basic ${Buffer.from(`${bootstrap.identity}:${security.password}`).toString('base64')}`,
          }
        : (() => {
            if (keys.lcClient === undefined)
              throw new Error('profile 3 needs the LC client certificate');
            return { kind: 'certificate' as const, ...keys.lcClient };
          })();

  // The connection, the boot flow and the handlers refer to each other; these are set below.
  const late: {
    bootFlow?: OwnBootFlow;
    handle?: ReturnType<typeof createOwnHandlers>['handle'];
    stationServer?: StationServer;
  } = {};
  const own = new OwnConnection({
    baseUrl: csmsUrl ?? '',
    identity: bootstrap.identity,
    ca: csmsCa ?? '',
    auth: ownAuth,
    scheduler,
    logger,
    messageTimeoutS: () => deviceModel.integer('OCPPCommCtrlr', 'MessageTimeout', 'Default'),
    pingIntervalS: () => deviceModel.integer('OCPPCommCtrlr', 'WebSocketPingInterval'),
    onCall: (action, payload) =>
      late.handle === undefined
        ? Promise.resolve({ error: { code: 'InternalError', description: 'starting' } })
        : late.handle(action, payload),
    onConnected: () => {
      late.bootFlow?.onConnected();
      // Plan 12 order: the own connection first, then every lost member socket reopens (LC.093).
      members.csmsReachable();
      if (late.bootFlow?.state() === 'accepted') void securityEvents.flush();
    },
    onDisconnected: () => late.bootFlow?.onDisconnected(),
  });
  const securityEvents = new SecurityEvents(own, logger, () => clock.iso());
  // The LC server certificate the CSMS signs (plan 8.3); served instead of the bootstrap one
  // once installed, renewed at two thirds of its life.
  const lcCertificate = new LcCertificate({
    store: deviceModel,
    link: own,
    identity: bootstrap.identity,
    lcUrl: () => deviceModel.value('LocalController', 'OcppLcUrl') ?? defaultLcUrl(bootstrap),
    now: () => clock.now(),
    logger,
    apply: (tls) => {
      stationTls = { ...stationTls, cert: tls.cert, key: tls.key };
      delete stationTls.passphrase;
      late.stationServer?.setTls(tls);
    },
  });
  const requestLcCertificate = (): void => {
    lcCertificate.maybeRequest().catch((err: unknown) => {
      logger.warn({ err }, 'LC certificate request failed; tried again at the next check');
    });
  };
  const checkLcCertificate = (): void => {
    if (stopped || !sources.ownConnection) return;
    if (bootFlow.state() === 'accepted') requestLcCertificate();
    scheduler.after(LC_CERTIFICATE_CHECK_MS, checkLcCertificate);
  };
  scheduler.after(LC_CERTIFICATE_CHECK_MS, checkLcCertificate);
  const installedCertificate = lcCertificate.installed();
  // Universal mode serves the certificate uploaded on the admin page (plan 5.4) when there is one.
  const uploadedTls = sources.serverTlsFromStore
    ? parseStoredServerTls(deviceModel.internal(SERVER_TLS_KEY))
    : null;
  const clientCa =
    keys.stationTls.clientCa === undefined ? {} : { clientCa: keys.stationTls.clientCa };
  let stationTls: ControllerKeys['stationTls'] =
    uploadedTls !== null && keys.stationTls.passphrase !== undefined
      ? {
          cert: uploadedTls.cert,
          key: uploadedTls.key,
          passphrase: keys.stationTls.passphrase,
          ...clientCa,
        }
      : installedCertificate === null
        ? keys.stationTls
        : { cert: installedCertificate.cert, key: installedCertificate.key, ...clientCa };

  const bootFlow = new OwnBootFlow({
    link: own,
    gate: members,
    scheduler,
    clock,
    deviceModel,
    chargingStation: {
      model: 'Local Controller',
      vendorName: 'EVtivity',
      firmwareVersion: o.version,
    },
    logger,
    onAccepted: () => {
      reportPortFallback();
      void securityEvents.flush();
      heldMessages.report();
      requestLcCertificate();
      firmwareUpdate.poke();
      void publisher.flush();
    },
  });
  late.bootFlow = bootFlow;
  // Held TransactionEvents (E13, LCD-49): the snapshot to the CSMS and its retry request.
  const heldMessages = new HeldMessages({
    queue: offlineQueue,
    link: own,
    vendorId: LC_VENDOR_ID,
    canSend: () => bootFlow.state() === 'accepted',
    resumeDrain: (stationId) => members.session(stationId)?.resumeDrain(),
    logger,
  });

  const onDataTransfer = async (
    req: DataTransferRequest,
  ): Promise<{
    status: 'Accepted' | 'Rejected' | 'UnknownMessageId' | 'UnknownVendorId';
    data?: unknown;
  }> => {
    if (req.vendorId !== LC_VENDOR_ID) return { status: 'UnknownVendorId' };
    if (req.messageId === RETRY_HELD_MESSAGES_ID) return heldMessages.retry(req.data);
    if (req.messageId === ZONE_CONFIG_MESSAGE_ID) {
      return { status: await balancer.onZoneConfig(req.data) };
    }
    if (req.messageId !== 'MemberList') return { status: 'UnknownMessageId' };
    const list = parseMemberList(req.data);
    if (list === null) return { status: 'Rejected' };
    const removed = await memberList.replace(list);
    for (const id of removed) {
      members.disconnect(id, 'removed from the member list');
      // A station that left the list may not connect offline with its old credentials (I-11).
      dropCredentials(id);
    }
    logger.info({ members: list.length, removed: removed.length }, 'member list stored');
    return { status: 'Accepted' };
  };

  // U2 of the safety spec 10.7: the one decision whether members charge.
  const charging = (): Promise<string[]> =>
    chargingMembers({
      members: () => admission.list(),
      sessions: (id) => zoneState.chargingSessions(id, scheduler.now()),
      statuses: (id) => store.listStatus(id),
      connected: (id) => members.session(id) !== undefined,
    });
  const idleReset = new IdleReset({
    charging,
    reset: (type) => {
      o.onStop(`reset ${type}`);
    },
    scheduler,
    logger,
  });
  // Without an own connection (Universal mode) no CSMS hears the controller's own update: each
  // status is logged and stored, and the update goes on (an install requested on the admin page
  // waited for a CSMS that never comes; found by the both-modes firmware test).
  const firmwareLink = sources.ownConnection
    ? own
    : {
        call: (action: string, payload: Record<string, unknown>): Promise<unknown> => {
          logger.info({ action, ...payload }, 'controller firmware status');
          return Promise.resolve({});
        },
      };
  const firmwareUpdate = new FirmwareUpdate({
    spool: bootstrap.updates === undefined ? null : fileSpool(bootstrap.updates.spoolDir),
    imageRepository: bootstrap.updates?.imageRepository ?? DEFAULT_IMAGE_REPOSITORY,
    store: deviceModel,
    link: firmwareLink,
    canSend: () => !sources.ownConnection || bootFlow.state() === 'accepted',
    charging,
    securityEvent: (type, techInfo) => {
      securityEvents.report(type, techInfo);
      if (bootFlow.state() === 'accepted') void securityEvents.flush();
    },
    now: () => clock.now(),
    scheduler,
    logger,
  });
  const ports: { station?: number } = {};
  const publisher = new FirmwarePublisher({
    dir: bootstrap.firmwareDir ?? join(dirname(bootstrap.storeFile), 'firmware'),
    store: deviceModel,
    link: own,
    canSend: () => bootFlow.state() === 'accepted',
    publicBase: () => {
      const lcUrl = deviceModel.value('LocalController', 'OcppLcUrl') ?? defaultLcUrl(bootstrap);
      return `https://${new URL(lcUrl).host.replace(/:\d+$/, '')}:${String(ports.station ?? bootstrap.stationListen.port)}`;
    },
    scheduler,
    logger,
  });
  firmwareWake.poke = () => {
    idleReset.poke();
    firmwareUpdate.poke();
  };
  await publisher.start();

  const ownHandlers = createOwnHandlers({
    deviceModel,
    bootFlow,
    link: own,
    scheduler,
    clock,
    logger,
    onReset: (type) => idleReset.onReset(type),
    firmware: {
      onUpdateFirmware: async (req) => firmwareUpdate.onUpdateFirmware(req),
      sendLastStatus: () => firmwareUpdate.sendLastStatus(),
    },
    publisher: {
      onPublish: async (req) => publisher.onPublish(req),
      onUnpublish: async (checksum) => publisher.onUnpublish(checksum),
      sendLastStatus: () => publisher.sendLastStatus(),
    },
    onDataTransfer,
    onCertificateSigned: (req) => lcCertificate.onCertificateSigned(req),
    lcCertificate,
    budget: {
      set: (request) => balancer.onBudget(request),
      clear: (request) => balancer.onBudgetClear(request),
    },
    authData: {
      listVersion: async () => Number((await store.getConfig('LocalAuthListCtrlr.Version')) ?? '0'),
      writeList: (mode, version, entries) => store.writeLocalList(mode, version, entries),
      clearCache: () => store.clearAuthCache(),
    },
  });
  late.handle = (action, payload) => ownHandlers.handle(action, payload);

  let portFallback: { configuredPort: number; boundPort: number; code: string } | undefined;
  let portFallbackReported = false;
  function reportPortFallback(): void {
    if (portFallback === undefined || portFallbackReported) return;
    const fallback = portFallback;
    portFallbackReported = true;
    own.call('NotifyEvent', portFallbackEvent(fallback, clock.now())).catch((err: unknown) => {
      portFallbackReported = false;
      logger.warn({ err }, 'OcppLcTlsPort fallback not reported; retried after the next boot');
    });
  }

  // The own connection opens first, so the CSMS can always reach the LC to correct its settings,
  // whatever happens to the station port (M3).
  if (sources.ownConnection) own.connect();
  const stationServerOn = (port: number): StationServer =>
    new StationServer({
      host: bootstrap.stationListen.host,
      port,
      path: bootstrap.stationListen.path,
      tls: stationTls,
      isMember: (id) => admission.has(id),
      admit: (request) => members.admit(request),
      verifyCachedPassword: async (id, password) =>
        (await credentials.verify(id, password))
          ? ((await store.getCredential(id))?.acceptedAt ?? null)
          : null,
      credentialsLifetimeMs: () =>
        deviceModel.integer('LocalController', 'CredentialsCacheLifeTime') * 1000,
      onRequest: (req, res) => publisher.serve(req, res),
      logger,
    });
  const configuredPort = deviceModel.integer('LocalController', 'OcppLcTlsPort');
  let stationServer = stationServerOn(configuredPort);
  late.stationServer = stationServer;
  let stationPort: number;
  try {
    try {
      stationPort = await stationServer.start();
    } catch (err) {
      if (configuredPort === bootstrap.stationListen.port) throw err;
      // A stored OcppLcTlsPort that cannot be bound falls back to the bootstrap port and is
      // reported to the CSMS, which keeps the stored value to correct (M3, LCD-32).
      const code = (err as { code?: unknown }).code;
      logger.error(
        { configuredPort, bootstrapPort: bootstrap.stationListen.port, code },
        'OcppLcTlsPort cannot be bound; listening on the bootstrap port',
      );
      stationServer = stationServerOn(bootstrap.stationListen.port);
      late.stationServer = stationServer;
      stationPort = await stationServer.start();
      portFallback = {
        configuredPort,
        boundPort: stationPort,
        code: typeof code === 'string' ? code : 'unknown',
      };
      if (bootFlow.state() === 'accepted') reportPortFallback();
    }
  } catch (err) {
    stopped = true;
    bootFlow.stop();
    publisher.close();
    own.disconnect('station port failed');
    await store.close();
    throw err;
  }
  let stationListening = true;
  const health = await startHealthServer(bootstrap.healthPort, () => ({
    mode,
    ownBoot: bootFlow.state(),
    stationServer: stationListening,
  }));
  ports.station = stationPort;
  // The admin page (plan 5.4): on by default, in both modes (EVtivity mode read-only, D2).
  let admin: AdminServer | null = null;
  let adminPort: number | null = null;
  const adminListen = bootstrap.admin;
  if (adminListen?.enabled !== false) {
    const auth = new AdminAuth({
      store: deviceModel,
      now: () => scheduler.now(),
      codeFile:
        adminListen?.firstRunCodeFile ?? join(dirname(bootstrap.storeFile), 'admin-first-run-code'),
      logger,
    });
    if (await auth.resetOnce(o.resetAdmin)) {
      logger.warn('admin page account removed by LC_ADMIN_RESET');
      await store.appendAudit({ address: 'host', account: '', event: 'admin_reset', detail: '' });
    }
    await auth.startFirstRun();
    const adminTls =
      adminListen?.certificateFile !== undefined && adminListen.keyFile !== undefined
        ? {
            cert: await readFile(adminListen.certificateFile, 'utf8'),
            key: await readFile(adminListen.keyFile, 'utf8'),
            ...(keys.stationTls.passphrase === undefined
              ? {}
              : { passphrase: keys.stationTls.passphrase }),
          }
        : stationTls;
    const actions = createAdminActions({
      mode: modeState,
      deviceModel,
      store,
      memberList,
      admission,
      members,
      balancer,
      bootstrapCsmsUrl: bootstrap.csmsUrl,
      csmsUrl,
      csmsReachable,
      queueDepth: () => queueDepth,
      keyPassphrase: keys.stationTls.passphrase,
      certificateHost: () =>
        URL.parse(deviceModel.value('LocalController', 'OcppLcUrl') ?? defaultLcUrl(bootstrap))
          ?.hostname ?? bootstrap.stationListen.host,
      applyServerTls: (tls) => {
        stationTls = { ...stationTls, ...tls };
        stationServer.setTls(tls);
      },
      dropCredentials,
      retryHeld: (data) => heldMessages.retry(data),
      updateFirmware: (req) => firmwareUpdate.onUpdateFirmware(req),
      restart: (type) => idleReset.onReset(type),
      now: () => clock.now(),
      logger,
    });
    admin = new AdminServer({
      // An EVtivity mode install with no admin block (an upgraded one) keeps the page on loopback.
      host: adminListen?.host ?? sources.adminDefaultHost,
      port: adminListen?.port ?? 9443,
      tls: adminTls,
      auth,
      actions,
      logger,
      identity: bootstrap.identity,
      now: () => scheduler.now(),
    });
    adminPort = await admin.start();
  }
  balancer.start();
  firmwareUpdate.start();
  logger.info({ stationPort, members: admission.list().length }, 'local controller running');

  return {
    mode: modeState,
    adminPort,
    zoneBudgetKw: () => balancer.zoneBudgetKw(),
    stationPort,
    healthPort: health.port,
    store,
    deviceModel,
    members,
    memberList,
    own,
    bootFlow,
    async stop() {
      stopped = true;
      bootFlow.stop();
      balancer.close();
      cutOff.stop();
      idleReset.close();
      firmwareUpdate.close();
      publisher.close();
      own.disconnect('stopping');
      members.closeAll('local controller stopping');
      // Pairs end before the store closes, so their last states are written (CLOSE_GRACE_MS).
      await members.drained(CLOSE_GRACE_MS + 500);
      stationListening = false;
      await stationServer.stop();
      await admin?.stop();
      await health.stop();
      await store.close();
    },
  };
}
