// Copyright (c) 2026-2027 EVtivity. All rights reserved.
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
import { ownerConnected, takeOwnership, withoutSignIns } from './csms-link/csms-data.js';
import { csmsOwner } from './lib/csms-owner.js';
import { CsmsTrust, rootHash } from './csms-link/csms-trust.js';
import { OWN_PASSWORDS_KEY, OwnPassword } from './csms-link/own-password.js';
import { OwnSignIn } from './csms-link/own-sign-in.js';
import { PUBLIC_CA, trustComputerCertificates } from './csms-link/connect.js';
import { CLOSE_GRACE_MS, OwnConnection, type CsmsAuth } from './csms-link/index.js';
import { CsmsReachability } from './csms-link/reachability.js';
import { ModeState, type ControllerMode } from './mode/index.js';
import { BASIC_AUTH_PASSWORD_KEY, DeviceModel } from './device-model/index.js';
import { chargingMembers } from './firmware/charging.js';
import { IdleReset } from './firmware/idle-reset.js';
import { FirmwarePublisher } from './firmware/publish.js';
import { fileSpool } from './firmware/spool.js';
import { nativeLocationPattern, platformId } from './firmware/native-location.js';
import {
  DEFAULT_IMAGE_REPOSITORY,
  FirmwareUpdate,
  imageLocationPattern,
} from './firmware/update.js';
import type { Bootstrap } from './lib/bootstrap.js';
import { readText } from './lib/keys.js';
import { CsmsClock } from './lib/csms-clock.js';
import { startHealthServer } from './lib/health.js';
import type { Logger } from './lib/logger.js';
import { urlHost } from './lib/host-names.js';
import { systemScheduler, type Scheduler } from './lib/scheduler.js';
import { dirname, join } from 'node:path';
import { createLoadBalancer, type LoadBalancer } from './load-balancer/index.js';
import { CutOffProcedure } from './ocpp16/index.js';
import {
  HeldMessages,
  OfflineQueue,
  RETRY_HELD_MESSAGES_ID,
  StoreQuota,
} from './offline-queue/index.js';
import { setAsideStores, setAsideText, takeOverMessages } from './offline-queue/set-aside.js';
import {
  LC_KEY_TYPES,
  LcCertificate,
  type LcKeyType,
  OwnBootFlow,
  OwnCertificates,
  SecurityEvents,
  createOwnHandlers,
} from './own-handlers/index.js';
import { StationServer } from './station-server/index.js';
import { loadSettings } from './setup/settings.js';
import {
  STATION_CA_KEY,
  makeStationCertificate,
  needsRenewal,
  parseStationCa,
} from './setup/station-ca.js';
import { openStore, type Store } from './store/index.js';
import { ZONE_CONFIG_MESSAGE_ID, ZONE_STATUS_MESSAGE_ID } from './zone/config.js';
import { sourcesFor } from './mode/sources.js';
import { CSMS_CA_KEY, CSMS_URL_KEY } from './admin/actions.js';
import { Admission } from './bridge/admission.js';
import { createAdminActions } from './admin/actions.js';
import { AdminAuth } from './admin/auth.js';
import { resetHelp } from './admin/reset-help.js';
import { markInUse, takeResetRequest } from './admin/reset-request.js';
import { AdminServer } from './admin/server.js';
import { memberGuard } from './zone/member-guard.js';
import { CsmsTxProfiles, HAND_BACK_RETRY_MS } from './zone/csms-tx-profiles.js';
import { withHeldTxProfiles } from './zone/tx-guard.js';
import { MemberTakeover } from './zone/takeover.js';
import { ProfileReports } from './zone/profile-reports.js';
import { StackLevels } from './zone/stack-levels.js';
import { LOAD_MANAGEMENT_PROFILE_ID } from '@evtivity/load-rules/load-management-profiles';
import { LimitConfirmations } from './zone/limit-confirmation.js';
import { LimitProfileIds } from './zone/limit-profile-ids.js';
import { MemberMarkers } from './zone/member-markers.js';
import { MemberLanes } from './zone/member-lanes.js';
import { PendingClears } from './zone/pending-clears.js';
import {
  guardViewOf,
  memberLimitView,
  roleDefaults,
  type LimitViewSources,
} from './zone/limit-view.js';
import { withLiftEffects, type LiftContext } from './zone/lift-effects.js';
import {
  SERVER_TLS_KEY,
  SERVER_TLS_RSA_KEY,
  parseStoredServerTls,
} from './lib/server-certificate.js';
import { servedServerPairs, type ServedPair, type ServerPair } from './lib/server-pairs.js';
import { ControllerClientCertificate } from './lib/client-certificate.js';
import {
  CSMS_BLOCKED_KEY,
  CSMS_TRUST_COPY_KEY,
  CSMS_TRUST_KEY,
  STATION_TRUST_MESSAGE_ID,
  StationTrust,
} from './lib/station-trust.js';
import { ZoneState } from './zone/state.js';
import { effectiveFunctions, layoutFunctions, setLayoutFunctions } from './zone/power-sharing.js';
import { readStoredZone } from './load-balancer/stored-zone.js';
import { NEW_STORE_FUNCTIONS, type LcFunction } from './device-model/variables.js';

/** How often the LC checks whether its server certificate needs renewal (D12). */
export const LC_CERTIFICATE_CHECK_MS = 6 * 60 * 60 * 1000;

/** DataTransfer: sign in to the CSMS with the client certificate it signed (safety rule S15). */
export const USE_CERTIFICATE_MESSAGE_ID = 'UseCertificate';
/** The wait before that, so the answer goes out on the connection it came in on. */
const USE_CERTIFICATE_RECONNECT_MS = 500;

/** Vendor id of the LC's DataTransfer messages on its own connection (plan 7.6, F7). */
export const LC_VENDOR_ID = 'com.evtivity.lc';

/** Key material the key store hands over (Task 2.7); keys stay encrypted PEM with a passphrase. */
export interface ControllerKeys {
  storeKey: Uint8Array;
  /** The CSMS root CA of the bootstrap file; Universal mode may store it from the admin page. */
  csmsCa?: string;
  stationTls: { cert: string; key: string; passphrase?: string; clientCa?: string };
  /** The bootstrap RSA station-side pair (A00.FR.421), served beside an EC one. */
  stationTlsRsa?: { cert: string; key: string; passphrase?: string };
  /** The LC client certificate (profile 3 own connection and LC.082). */
  lcClient?: { cert: string; key: string; passphrase?: string };
}

export interface ControllerOptions {
  bootstrap: Bootstrap;
  keys: ControllerKeys;
  version: string;
  /** The version of the package on this host, which may be older than the running one. */
  packageVersion?: string | undefined;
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
  // What refers to each other; each is set where it is made.
  const late: {
    bootFlow?: OwnBootFlow;
    handle?: ReturnType<typeof createOwnHandlers>['handle'];
    stationServer?: StationServer;
    signIn?: OwnSignIn;
    members?: () => string[];
  } = {};
  const store = await openStore({
    path: bootstrap.storeFile,
    key: keys.storeKey,
    // A package install has its launcher do it, for every version and not only for a change.
    copyBeforeMigration: bootstrap.updates?.kind !== 'native',
    onFatal: (error) => {
      logger.fatal({ err: error }, 'store failed');
      o.onStop('store failed');
    },
  });
  const takenOver: string[] = [];
  let queueDepth = await store.queueDepth();
  // The bootstrap file and what the admin page stored, decided in one place.
  const settings = await loadSettings(store, bootstrap, keys.csmsCa);
  const deviceModel = await DeviceModel.load(
    {
      identity: settings.identity,
      get securityProfile() {
        return late.signIn?.profile() ?? settings.security?.profile ?? 2;
      },
      lcUrl: defaultLcUrl(bootstrap),
      lcTlsPort: bootstrap.stationListen.port,
      healthPort: bootstrap.healthPort,
      vendorName: 'EVtivity',
      model: 'Local Controller',
      firmwareVersion: o.version,
      installKind: bootstrap.updates?.kind ?? 'image',
      platform: platformId(),
      releaseBaseUrl:
        bootstrap.updates?.kind === 'native' ? bootstrap.updates.releaseBaseUrl : undefined,
      packageVersion: o.packageVersion,
    },
    { queueDepth: () => queueDepth },
    store,
  );
  // The mode of this run (Universal mode plan 4.1): fixed until the process restarts.
  const modeState = await ModeState.load(
    deviceModel,
    settings.fixedMode,
    settings.security !== undefined,
    settings.decidedMode,
  );
  // One commit with the end of every sign-in: a new setup never meets an old one (S21).
  if (settings.applied !== null)
    await deviceModel.store({ ...settings.applied, ...withoutSignIns(deviceModel) });
  const mode: ControllerMode = modeState.controllerMode();
  // Everything that differs between the modes, picked once (plan 4.2).
  const sources = sourcesFor(mode);
  {
    const missing = sources.needs.filter((key) => settings[key] === undefined);
    if (missing.length > 0) {
      await store.close();
      throw new Error(`EVtivity mode needs ${missing.join(', ')} in the bootstrap file`);
    }
  }
  // The CSMS the members connect to: the bootstrap's, or in Universal mode the admin page's.
  // Without one, every member connection waits (503) until the operator sets it up.
  // The address and its CA always come from the same place.
  const storedCsms =
    sources.csmsFromStore &&
    !settings.locks.csms &&
    deviceModel.internal(CSMS_URL_KEY) !== undefined;
  const csmsUrl = storedCsms ? deviceModel.internal(CSMS_URL_KEY) : settings.csmsUrl;
  const csmsCa = storedCsms ? deviceModel.internal(CSMS_CA_KEY) : settings.csmsCa;
  if (csmsCa === PUBLIC_CA) trustComputerCertificates();
  const csmsConfigured = csmsUrl !== undefined && csmsCa !== undefined;
  const csms = { mode, identity: settings.identity, url: csmsUrl, ca: csmsCa ?? '' };
  // Before anything reads the queue: what stations sent to a version that was taken back (I8).
  await takeOverMessages({
    store,
    storeFile: bootstrap.storeFile,
    owner: csmsOwner(csms),
    identity: csms.identity,
    report: (text) => takenOver.push(text),
    logger,
  });
  // What the admin page says about them: read after the messages were taken over.
  const storesSetAside = (await setAsideStores(bootstrap.storeFile)).map(setAsideText);
  // S21: from here on every reader gets the data of this CSMS and nothing else.
  await takeOwnership({ store, deviceModel, csms, logger });
  // The first connection to it that opens, of the controller or of a station.
  let reached = false;
  const csmsReached = (): void => {
    if (reached) return;
    reached = true;
    ownerConnected(deviceModel, logger).catch((err: unknown) => {
      reached = false;
      logger.error({ err }, 'the data of a CSMS long before was not deleted; tried again');
    });
  };
  // EVtivity mode: the CSMS installs its next root beside the one of the setup (CsmsTrust).
  const csmsTrust = sources.ownConnection
    ? new CsmsTrust({ setup: csmsCa ?? '', store: deviceModel, logger })
    : null;
  const csmsRoots = (): string => csmsTrust?.ca() ?? csmsCa ?? '';
  // Profile 3 members (profile 3 plan): the one reader of the station client CA, the certificate
  // rules and the member profiles, and of the controller client certificate. The bootstrap
  // values win; Universal mode adds the admin page's.
  const emptyStore = {
    internal: () => undefined,
    setInternal: () => Promise.reject(new Error('EVtivity mode keeps profile 3 in the bootstrap')),
  };
  /** EVtivity mode: only the list the CSMS sends is in the store. */
  const isCsmsList = (key: string): boolean =>
    key === CSMS_TRUST_KEY || key === CSMS_TRUST_COPY_KEY || key === CSMS_BLOCKED_KEY;
  const csmsTrustStore = {
    internal: (key: `lc:${string}`) => (isCsmsList(key) ? deviceModel.internal(key) : undefined),
    setInternal: (entries: Record<`lc:${string}`, string>) =>
      Object.keys(entries).every(isCsmsList)
        ? deviceModel.setInternal(entries)
        : emptyStore.setInternal(),
  };
  const stationTrust = new StationTrust({
    store: sources.stationTrustFromStore ? deviceModel : csmsTrustStore,
    ...(keys.stationTls.clientCa === undefined ? {} : { bootstrapCa: keys.stationTls.clientCa }),
    fromCsms: sources.ownConnection,
    members: () => late.members?.() ?? [],
    // EVtivity mode: the CSMS sets the CSO name (A00.FR.404, safety spec O3).
    ...(sources.stationTrustFromStore
      ? {}
      : {
          csoName: () =>
            deviceModel.value('EVtivityLocalController', 'StationCertificateOrganization') ?? '',
        }),
    logger,
  });
  if (!sources.stationTrustFromStore) {
    // O2: a new CSO name applies to new connections at once and rechecks the open ones.
    deviceModel.onChange((keys) => {
      if (keys.some((k) => k.endsWith('EVtivityLocalController.StationCertificateOrganization')))
        stationTrust.csoNameChanged();
    });
  }
  const controllerClient = new ControllerClientCertificate({
    store: sources.stationTrustFromStore ? deviceModel : emptyStore,
    ...(keys.lcClient === undefined ? {} : { bootstrap: keys.lcClient }),
    ...(keys.stationTls.passphrase === undefined ? {} : { passphrase: keys.stationTls.passphrase }),
  });
  logger.info({ mode, source: modeState.source(), csmsConfigured }, 'controller mode');
  queueDepth = await store.queueDepth();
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
    // An existing store keeps its functions, a never-set value (Proxy) included.
    if (deviceModel.newStore) await setLayoutFunctions(deviceModel, NEW_STORE_FUNCTIONS, logger);
    const functions = layoutFunctions(
      deviceModel.functions().join(','),
      readStoredZone(() => sources.zoneText(deviceModel)).kind !== 'none',
    );
    if (functions !== null) await setLayoutFunctions(deviceModel, functions, logger);
  }
  let stopped = false;
  // Store quota (LC.140): a warning at 80 percent, thinning at the quota.
  const storeQuota = new StoreQuota({
    store,
    quotaBytes: () => deviceModel.integer('EVtivityLocalController', 'StoreQuotaMB') * 1024 * 1024,
    now: () => scheduler.now(),
    report: (type, info) => {
      securityEvents.report(type, info);
    },
    dropped: () => {
      heldMessages.report();
    },
    logger,
  });
  const refreshDepth = (): void => {
    if (stopped) return;
    store.queueDepth().then(
      (n) => {
        queueDepth = n;
      },
      () => undefined,
    );
    storeQuota.check().catch((err: unknown) => {
      logger.warn({ err }, 'store size not read');
    });
    scheduler.after(10_000, refreshDepth);
  };
  scheduler.after(10_000, refreshDepth);

  const clock = new CsmsClock(scheduler);
  const memberList = new MemberList(deviceModel);
  late.members = () => memberList.list();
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
  /** A new CSMS budget can arrive: only over the own connection, so EVtivity mode only. */
  const budgetLinkUp = (): boolean => sources.ownConnection && own.isOpen();
  // Local power sharing (plan Phase 5): the live member state and the zone cycle.
  const zone: { balancer?: LoadBalancer } = {};
  // A session start or end also wakes a scheduled OnIdle reset and a waiting install (U2).
  const firmwareWake: { poke?: () => void } = {};
  // The controller's own reads of members' profiles (U11), answered on the member sessions.
  const profileReports = new ProfileReports(scheduler);
  // One serialized lane per member: every operation that changes what a station holds or what
  // the controller believes about it runs there (redesign plan, per-member lane).
  const lanes = new MemberLanes();
  /** How long a zone cycle send waits for its member's lane to free. */
  const LANE_START_MS = 2_000;
  /** A call to the member's session; only ever run inside its lane (a source guard). */
  const stationCall = (
    id: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const session = members.session(id);
    return session === undefined
      ? Promise.reject(new Error('the station is not connected'))
      : session.callStation(action, payload);
  };
  // The members' top stack levels, read per connection by the takeover (redesign U13).
  const stackLevels = new StackLevels();
  // The takeover of newly limited members (review H1), set once the members exist.
  const takeoverRef: { current?: MemberTakeover } = {};
  // The member calls, set once the members exist (used by the held profiles' station clears).
  const callMemberRef: {
    current: (
      id: string,
      action: string,
      payload: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
  } = { current: () => Promise.reject(new Error('members not ready')) };
  // Looks at the credentials of the open member connections again.
  const recheckRef: { current?: () => void } = {};
  // Hands held CSMS transaction limits back to members the controller no longer limits (U12).
  const handBackRef: { current?: () => void } = {};
  const zoneState = new ZoneState((stationId, event) => {
    zone.balancer?.trigger();
    if (event === 'session') {
      firmwareWake.poke?.();
      if (zoneState.sessions(stationId).length === 0) recheckRef.current?.();
    }
    if (event === 'connection' && !zoneState.isOnline(stationId)) {
      takeoverRef.current?.disconnected(stationId);
      stackLevels.forget(stationId);
    }
  });
  const protocols = new Map<string, string>();
  // CSMS TxProfile and TxDefaultProfile limits the controller holds for limited members (U12).
  const heldTx = new CsmsTxProfiles({
    store,
    logger,
    now: () => scheduler.now(),
    onChange: () => zone.balancer?.trigger(),
    // Review L3: the station's copy of a reused id goes, through the one limit path (U9).
    clearStationCopy: (id, profileId) => {
      const deadline =
        scheduler.now() + deviceModel.integer('OCPPCommCtrlr', 'MessageTimeout', 'Default') * 1000;
      void balancer
        .liftLimit(id, deadline, () =>
          callMemberRef.current(id, 'ClearChargingProfile', {
            chargingProfileId: profileId,
            // The one purpose a limited member gets forwarded besides the held ones.
            chargingProfileCriteria: { chargingProfilePurpose: 'PriorityCharging' },
          }),
        )
        .catch((err: unknown) => {
          logger.warn(
            { err, stationId: id, profileId },
            'station copy of a held profile id not cleared',
          );
        });
    },
  });
  await heldTx.load();
  // The sources of memberLimitView (redesign U13, U14), each read only through it.
  const confirmations = new LimitConfirmations();
  const profileIds = new LimitProfileIds({ store, logger });
  await profileIds.load();
  const markers = new MemberMarkers({ store, logger });
  await markers.load();
  const pendingClears = new PendingClears({ store, logger });
  await pendingClears.load();
  /** The member's view from the decision function; null when it has no plan (fail closed). */
  const viewOf = (stationId: string) => {
    const member = zone.balancer?.memberDefaults(stationId) ?? null;
    return member === null
      ? null
      : memberLimitView(limitSources, stationId, member, scheduler.now());
  };
  const liftContext: LiftContext = {
    caps: heldTx,
    // Runs inside the member's lane operation of the forward, which raised its generation.
    setMarker: async (id, kind) => {
      await markers.set(id, kind);
      if (kind === 'networkChange') takeoverRef.current?.networkMarkerSet(id, lanes.generation(id));
    },
    retire: (id, profileId) => {
      const member = zone.balancer?.memberDefaults(id) ?? null;
      return profileIds.retire(
        id,
        profileId,
        roleDefaults(member?.stationMaxDefaultId ?? LOAD_MANAGEMENT_PROFILE_ID),
      );
    },
    lifted: (id) => {
      confirmations.lifted(id, scheduler.now());
      takeoverRef.current?.reestablish(id);
    },
    unconfirm: (id) => {
      confirmations.unconfirm(id);
      takeoverRef.current?.reestablish(id);
    },
  };
  const limitSources: LimitViewSources = {
    stackLevels,
    confirmations,
    ids: profileIds,
    markers,
    stationCapKw: (id, circuit, nowMs) => heldTx.stationCapKw(id, circuit, nowMs),
    lifting: () => false,
    refusedTop: (id) => zone.balancer?.refusedAtTop(id) ?? false,
  };
  /** When each member's CSMS socket went away, as the zone cycle saw it (maxOfflineDuration). */
  const offlineSince = new Map<string, number>();
  const memberSessions = (stationId: string) =>
    zoneState.sessions(stationId).map((s) => ({
      evseNumber: s.evseNumber,
      transactionId: s.transactionId,
      startedAtMs: s.startedAtMs,
      startSeen: s.startSeenAtMs !== undefined,
    }));
  const balancer = createLoadBalancer({
    store,
    limitView: (stationId, member, nowMs) => {
      const view = memberLimitView(limitSources, stationId, member, nowMs);
      return {
        counting: view.counting,
        ...(view.count.at === 'rating' ? { reasons: view.count.reasons } : {}),
        capKw: view.capKw,
        stackLevel: view.plan.stackLevel,
        stationMaxId: view.plan.stationMaxId,
        holdSends: view.plan.waitUntilMs > nowMs,
        txId: view.plan.txId,
        txDefaultId: view.plan.txDefaultId,
      };
    },
    pendingClears,
    limitSent: (stationId, lowered) => {
      confirmations.limitSent(stationId, scheduler.now(), lowered);
    },
    heldTxCaps: (stationId, circuit, sessions, nowMs) => {
      // OCPP 2.1 maxOfflineDuration: since when the member's CSMS socket is away (local_only),
      // as the cycle first saw it.
      if (states.get(stationId) === 'local_only') {
        if (!offlineSince.has(stationId)) offlineSince.set(stationId, nowMs);
      } else offlineSince.delete(stationId);
      return heldTx.evseCaps(
        stationId,
        circuit,
        sessions,
        nowMs,
        offlineSince.get(stationId) ?? null,
      );
    },
    state: zoneState,
    config: {
      read: () => sources.zoneText(deviceModel),
      write: (json, hash) => sources.storeZone(deviceModel, json, hash),
    },
    active: () => runs('LocalLoadBalancing'),
    linkUp: budgetLinkUp,
    // The zone cycle never waits behind a member's lane: a limit whose turn does not come within
    // LANE_START_MS is not sent and counts as not answered (the safe side).
    call: (stationId, action, payload) =>
      lanes.runOrSkip(
        stationId,
        () => stationCall(stationId, action, payload),
        'high',
        new Promise<void>((resolve) => {
          scheduler.after(LANE_START_MS, resolve);
        }),
      ),
    callIf: (stationId, generation, action, payload) =>
      lanes.runIf(stationId, generation, () => stationCall(stationId, action, payload), 'high'),
    lanes,
    protocolOf: (stationId) => protocols.get(stationId),
    scheduler,
    csmsNow: () => clock.now(),
    logger,
    onConfigChange: () => {
      takeoverRef.current?.sweep(zoneState.online());
      handBackRef.current?.();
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
    scheduler,
    logger,
  });
  // LC.098, I-11: through the cache, which fences every attempt issued so far (safety spec K1).
  const dropCredentials = (stationId: string): void => {
    credentials.drop(stationId).catch((err: unknown) => {
      logger.error({ err, stationId }, 'cached credentials not removed');
    });
  };
  const members: MemberConnections = new MemberConnections({
    // Never used while `csmsConfigured` is false: the members stay blocked then (below).
    csmsBaseUrl: csmsUrl ?? '',
    csmsCa: csmsRoots,
    namesCertificates: sources.ownConnection,
    // Signed in with a certificate, it has no use for a password any more, online or not.
    onCertificateAccepted: dropCredentials,
    onCsmsSocket: (_stationId, open) => {
      reachability.memberSocketChanged();
      if (open) csmsReached();
      // Universal mode: a member reaching the CSMS shows it is back; the others reopen now.
      if (open && sources.reopenOnMemberSocket) members.csmsReachable();
    },
    onCsmsFailure: (problem) => {
      reachability.attemptFailed(problem);
    },
    scheduler,
    logger,
    states,
    handshakeTimeoutS: () => deviceModel.integer('OCPPCommCtrlr', 'MessageTimeout', 'Default'),
    pingIntervalS: () => deviceModel.integer('OCPPCommCtrlr', 'WebSocketPingInterval'),
    credentials,
    isMember: (id) => admission.has(id),
    hasRoom: (id) => admission.hasRoom(id),
    lcClient: () =>
      (sources.ownConnection ? late.signIn?.proven(clock.now()) : null) ??
      controllerClient.current(clock.now()),
    offline: {
      owed: async (stationId) =>
        (await offlineQueue.head(stationId)) !== undefined ||
        (await store.listStatus(stationId, true)).length > 0,
      checkCached: (stationId, password) => credentials.check(stationId, password),
      acceptWithoutAuth: () =>
        deviceModel.value('LocalController', 'AcceptConnectionWithoutAuthentication') === 'true',
    },
    cutOff,
    createSession: (pair) => {
      protocols.set(pair.stationId, pair.protocol);
      zoneState.connected(pair.stationId);
      const session = (o.createSession ?? bridgeSession)(pair);
      // The member's session exists once this returns: its takeover can start (review H1).
      scheduler.after(0, () => {
        takeoverRef.current?.connected(pair.stationId);
        takeoverRef.current?.check(pair.stationId);
        handBackRef.current?.();
      });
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
        notStored: () => {
          securityEvents.report(
            'TransactionEventNotStored',
            `${pair.stationId}: event not stored, station closed`,
          );
          members.closeNotStored(pair.stationId);
        },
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
        decide: (stationId, protocol, action, payload) => {
          // U5, U9: the ids and the top level come only from memberLimitView.
          const view = guardViewOf(viewOf(stationId));
          return withLiftEffects(
            liftContext,
            stationId,
            protocol,
            payload,
            withHeldTxProfiles(
              {
                profiles: heldTx,
                circuit: (id) => balancer.memberCircuit(id),
                sessions: memberSessions,
                resend: (id) => {
                  balancer.resendOwnTx(id);
                },
                view: () => view,
              },
              stationId,
              protocol,
              action,
              payload,
              memberGuard(protocol, action, payload, view),
            ),
          );
        },
        liftLimit: (stationId, deadlineMs, send) => balancer.liftLimit(stationId, deadlineMs, send),
        inLane: (stationId, op) => lanes.run(stationId, op),
      },
      reports: profileReports,
      observe: {
        call: (stationId, action, payload) => {
          zoneState.observeCall(stationId, action, payload, scheduler.now());
          heldTx.observeCall(stationId, action, payload);
        },
        result: (stationId, action, request, response) => {
          zoneState.observeReply(stationId, action, request, response);
        },
      },
    });
  }

  /** An LC call to a connected member, in its lane (redesign: per-member lane). */
  const callMember = (
    id: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> =>
    // The controller's own calls (limits, the backstop, its reads) go before queued CSMS forwards.
    lanes.run(id, () => stationCall(id, action, payload), 'high');
  callMemberRef.current = callMember;
  takeoverRef.current = new MemberTakeover({
    limits: (id) => balancer.limitsMember(id),
    connected: (id) => members.session(id) !== undefined,
    protocolOf: (id) => protocols.get(id),
    call: callMember,
    // The takeover's clears go out only through the one limit path (U9).
    clear: async (id, payload, fence) => {
      const deadline =
        scheduler.now() + deviceModel.integer('OCPPCommCtrlr', 'MessageTimeout', 'Default') * 1000;
      const result = await balancer.liftLimit(id, deadline, async () => {
        if (fence === undefined) return callMember(id, 'ClearChargingProfile', payload);
        // In the lane, only while nothing superseded the takeover's reads and the profile is
        // still a controller leftover by the ledger (review Info).
        const fenced = await lanes.runIf(
          id,
          fence.generation,
          () =>
            fence.stillLeftover()
              ? stationCall(id, 'ClearChargingProfile', payload)
              : Promise.resolve(null),
          'high',
        );
        return fenced.ran ? fenced.value : null;
      });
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
    confirmations,
    plan: (id) => {
      const member = balancer.memberDefaults(id);
      if (member === null) return null;
      const view = memberLimitView(limitSources, id, member, scheduler.now());
      return {
        stackLevel: view.plan.stackLevel,
        generationId: view.plan.generationId,
        isLeftover: view.plan.isLeftover,
        smartChargingOffByCsms: view.markers.smartChargingOff,
        networkChange: view.markers.networkChange,
        waitUntilMs: view.plan.waitUntilMs,
      };
    },
    foundStationMax: async (id, profile) => {
      if (profile.raw === undefined) throw new Error('a station maximum without its profile');
      await heldTx.stationMaxSent(id, protocols.get(id) ?? 'ocpp2.1', {
        evseId: 0,
        chargingProfile: profile.raw,
      });
      heldTx.stationMaxReply(id, profile.id, 'Accepted');
    },
    releaseMarker: (id, kind) => markers.release(id, kind),
    lanes,
    readStackLevel: (id) =>
      stackLevels.read(id, protocols.get(id) ?? 'ocpp2.1', (action, payload) =>
        callMember(id, action, payload),
      ),
    now: () => scheduler.now(),
    scheduler,
    logger,
  });
  // A member the controller no longer limits takes its held CSMS transaction limits back (U12).
  const handingBack = new Set<string>();
  const handBackHeld = (): void => {
    for (const id of heldTx.stationIds()) {
      if (handingBack.has(id) || balancer.limitsMember(id) || members.session(id) === undefined) {
        continue;
      }
      handingBack.add(id);
      void heldTx
        .handBack(id, protocols.get(id) ?? 'ocpp2.1', memberSessions(id), (action, payload) =>
          callMember(id, action, payload),
        )
        .then((left) => {
          // A refused hand-back is tried again (bounded in `handBack`, review L5).
          if (left) scheduler.after(HAND_BACK_RETRY_MS, () => handBackRef.current?.());
        })
        .finally(() => handingBack.delete(id));
    }
  };
  handBackRef.current = handBackHeld;
  // Power sharing turned on or off changes which members the controller limits.
  deviceModel.onChange(() => {
    takeoverRef.current?.sweep(zoneState.online());
    handBackHeld();
  });
  if (!csmsConfigured) {
    members.setBlocked(true);
    logger.warn('no CSMS set up yet; stations are refused until the admin page sets one');
  }
  // The own connection's credentials (EVtivity mode). Universal mode never opens the own
  // connection (plan 4.3): `own.connect()` runs only in EVtivity mode, so the empty values below
  // are never sent.
  const { security } = settings;
  const ownPassword =
    security?.profile === 2
      ? new OwnPassword(settings.identity, security.password, {
          read: () => deviceModel.internal(OWN_PASSWORDS_KEY),
          write: (text) => deviceModel.setInternal({ [OWN_PASSWORDS_KEY]: text }),
        })
      : null;
  const ownCertificate = ((): CsmsAuth => {
    if (security?.profile !== 3) return { kind: 'basic', header: '' };
    if (keys.lcClient === undefined) throw new Error('profile 3 needs the LC client certificate');
    return { kind: 'certificate', ...keys.lcClient };
  })();

  const signIn = new OwnSignIn({
    password: ownPassword,
    bootstrap: security?.profile === 3 ? ownCertificate : null,
    store: deviceModel,
    logger,
    onDiscarded: () => {
      securityEvents.report(
        'DiscardedRenewedClientCertificate',
        'the CSMS refused the renewed client certificate',
      );
    },
  });
  // The connection, the boot flow and the handlers refer to each other; these are set below.
  late.signIn = signIn;
  const own = new OwnConnection({
    baseUrl: csmsUrl ?? '',
    identity: settings.identity,
    ca: csmsRoots,
    auth: () => signIn.auth(),
    onAuth: (result) => {
      if (result === 'no_answer') {
        signIn.unreachable();
        return;
      }
      const stored = result === 'accepted' ? signIn.accepted() : signIn.refused();
      stored.catch((err: unknown) => {
        logger.error({ err }, 'what the CSMS accepted was not stored; found again by trying');
      });
    },
    scheduler,
    logger,
    messageTimeoutS: () => deviceModel.integer('OCPPCommCtrlr', 'MessageTimeout', 'Default'),
    pingIntervalS: () => deviceModel.integer('OCPPCommCtrlr', 'WebSocketPingInterval'),
    onCall: (action, payload) =>
      late.handle === undefined
        ? Promise.resolve({ error: { code: 'InternalError', description: 'starting' } })
        : late.handle(action, payload),
    onConnected: () => {
      csmsReached();
      late.bootFlow?.onConnected();
      // Plan 12 order: the own connection first, then every lost member socket reopens (LC.093).
      members.csmsReachable();
      if (late.bootFlow?.state() === 'accepted') void securityEvents.flush();
    },
    onDisconnected: () => late.bootFlow?.onDisconnected(),
  });
  const securityEvents = new SecurityEvents(own, logger, () => clock.iso());
  // OCPP 2.1 A01.FR.11 and FR.12: the change is logged, never the password.
  deviceModel.onChange((changed) => {
    if (ownPassword === null || !changed.includes(BASIC_AUTH_PASSWORD_KEY)) return;
    ownPassword.changed();
    securityEvents.report('ReconfigurationOfSecurityParameters', 'CSMS password changed');
    // The connection is open now: not left for the next reconnect.
    if (late.bootFlow?.state() === 'accepted') void securityEvents.flush();
  });
  // Review M5: lost held CSMS transaction profiles are an operator alert (the security event
  // path, like a full store), sent with the next flush.
  // Kept until the CSMS is back, as every security event: the store set aside stays on this host.
  for (const text of takenOver) securityEvents.report('StoreSetAside', text);
  const heldProblem = heldTx.problem();
  if (heldProblem !== null) securityEvents.report('HeldChargingProfilesLost', heldProblem);
  // The LC server certificate the CSMS signs (plan 8.3); served instead of the bootstrap one
  // once installed, renewed at two thirds of its life.
  const lcCertificate = new LcCertificate({
    store: deviceModel,
    link: own,
    identity: settings.identity,
    lcUrl: () => deviceModel.value('LocalController', 'OcppLcUrl') ?? defaultLcUrl(bootstrap),
    now: () => clock.now(),
    logger,
    // An installed EC or RSA certificate changes what the station port serves (T1).
    apply: () => {
      applyServerPairs();
    },
  });
  // One request per key type (A00.FR.421): the EC and the RSA certificate.
  const requestLcCertificate = (): void => {
    void (async () => {
      for (const type of LC_KEY_TYPES) {
        await lcCertificate.maybeRequest(type).catch((err: unknown) => {
          logger.warn(
            { err, type },
            'LC certificate request failed; tried again at the next check',
          );
        });
      }
    })();
  };
  /** The own connection only: the members keep theirs (safety rule S16). */
  const reconnectOwn = (afterMs: number): void => {
    scheduler.after(afterMs, () => {
      own.reconnect('signing in with the certificate');
    });
  };
  const ownCertificates = new OwnCertificates({
    store: deviceModel,
    link: own,
    signIn,
    identity: settings.identity,
    organization: () => deviceModel.value('SecurityCtrlr', 'OrganizationName') ?? '',
    roots: () => csmsTrust?.roots() ?? [],
    now: () => clock.now(),
    reconnect: reconnectOwn,
    logger,
  });
  /** The name or address stations connect to, as a certificate names it. */
  const stationHost = (): string =>
    urlHost(deviceModel.value('LocalController', 'OcppLcUrl') ?? defaultLcUrl(bootstrap)) ??
    bootstrap.stationListen.host;
  /** Why the last renewal failed. The certificate served now goes on; nothing stops for it. */
  let renewalProblem: string | null = null;
  /** Universal mode: a certificate of the controller's own CA is renewed by itself. */
  const renewStationCertificate = (): void => {
    const { passphrase } = keys.stationTls;
    const ca = parseStationCa(deviceModel.internal(STATION_CA_KEY));
    const served = parseStoredServerTls(deviceModel.internal(SERVER_TLS_KEY));
    if (!sources.serverTlsFromStore || passphrase === undefined || ca === null || served === null)
      return;
    const failed = (err: unknown): void => {
      logger.error({ err }, 'station certificate not renewed; tried again at the next check');
      renewalProblem = err instanceof Error ? err.message : String(err);
    };
    try {
      const host = stationHost();
      if (!needsRenewal({ ca, served, host, nowMs: clock.now() })) return;
      const { tls } = makeStationCertificate({ ca, host, passphrase, nowMs: clock.now() });
      deviceModel.setInternal({ [SERVER_TLS_KEY]: JSON.stringify(tls) }).then(() => {
        renewalProblem = null;
        logger.info({ host }, 'station certificate renewed');
        applyServerPairs();
      }, failed);
    } catch (err) {
      failed(err);
    }
  };
  const checkLcCertificate = (): void => {
    if (stopped) return;
    scheduler.after(LC_CERTIFICATE_CHECK_MS, checkLcCertificate);
    renewStationCertificate();
    if (!sources.ownConnection) return;
    // An installed certificate that expired stops being served (T2).
    applyServerPairs();
    if (bootFlow.state() === 'accepted') requestLcCertificate();
  };
  scheduler.after(LC_CERTIFICATE_CHECK_MS, checkLcCertificate);
  /**
   * What the station port serves (safety spec T1), the first usable pair of each key type in a
   * fixed order: Universal mode's uploads (the first slot, then the RSA slot), the installed EC and
   * RSA LCCertificates, the bootstrap pair and the bootstrap RSA pair
   * (`stationTls.rsaCertificateFile`). Only the main certificate (the first-slot upload or the
   * installed EC LCCertificate) replaces the bootstrap pair; an RSA pair alone serves beside it.
   */
  const servedPairs = (): ServedPair[] => {
    const passphrase = keys.stationTls.passphrase;
    const uploaded = (key: `lc:${string}`): ServerPair | null => {
      if (!sources.serverTlsFromStore || passphrase === undefined) return null;
      const tls = parseStoredServerTls(deviceModel.internal(key));
      return tls === null ? null : { ...tls, passphrase };
    };
    const installed = (type: LcKeyType): ServerPair | null => {
      const tls = lcCertificate.installed(type);
      return tls === null ? null : { cert: tls.cert, key: tls.key };
    };
    const main = [uploaded(SERVER_TLS_KEY), installed('ec')];
    const hasMain = servedServerPairs(main).length > 0;
    return servedServerPairs([
      main[0],
      uploaded(SERVER_TLS_RSA_KEY),
      main[1],
      installed('rsa'),
      hasMain ? null : keys.stationTls,
      keys.stationTlsRsa,
    ]);
  };
  const trustCa = stationTrust.stationClientCa();
  const clientCa = trustCa === undefined ? {} : { clientCa: trustCa };
  /** The first served pair, which the admin page serves without its own certificate. */
  const firstPair = (pairs: readonly ServedPair[]): ControllerKeys['stationTls'] => {
    const first = pairs[0];
    if (first === undefined) return { ...keys.stationTls, ...clientCa };
    return {
      cert: first.cert,
      key: first.key,
      ...(first.passphrase === undefined ? {} : { passphrase: first.passphrase }),
      ...clientCa,
    };
  };
  let serverPairs = servedPairs();
  if (serverPairs.length === 0) {
    throw new Error(
      'no usable station TLS certificate: the bootstrap stationTls key does not open or does not match its certificate',
    );
  }
  let stationTls: ControllerKeys['stationTls'] = firstPair(serverPairs);
  const applyServerPairs = (): void => {
    serverPairs = servedPairs();
    stationTls = firstPair(serverPairs);
    late.stationServer?.setServerPairs(serverPairs);
  };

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
    if (req.messageId === USE_CERTIFICATE_MESSAGE_ID) {
      if (!(await signIn.use())) return { status: 'Rejected' };
      // Once the answer is out.
      if (signIn.profile() === 2) reconnectOwn(USE_CERTIFICATE_RECONNECT_MS);
      return { status: 'Accepted' };
    }
    if (req.messageId === STATION_TRUST_MESSAGE_ID) {
      if (!(await stationTrust.setFromCsms(req.data))) return { status: 'Rejected' };
      // Their open connections ended with the change. No cached password opens the next one (S28).
      for (const id of stationTrust.view().blocked) dropCredentials(id);
      return { status: 'Accepted' };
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
    locationPattern:
      bootstrap.updates?.kind === 'native'
        ? nativeLocationPattern(bootstrap.updates.releaseBaseUrl, platformId())
        : imageLocationPattern(bootstrap.updates?.imageRepository ?? DEFAULT_IMAGE_REPOSITORY),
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
  await publisher.start().catch((err: unknown) => {
    // Published station firmware is an extra: the stations charge without it.
    logger.error({ err }, 'published firmware not available');
  });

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
    onCertificateSigned: (req) =>
      req.customData === undefined
        ? ownCertificates.onCertificateSigned(req.certificateChain)
        : lcCertificate.onCertificateSigned(req),
    roots: {
      install: (pem) =>
        csmsTrust?.install(pem, clock.now()) ?? Promise.resolve('no own connection'),
      list: () =>
        csmsTrust?.roots().flatMap((root) => {
          const hash = rootHash(root);
          return hash === null ? [] : [hash];
        }) ?? [],
      remove: (hash) => csmsTrust?.remove(hash, own.serverRoot()) ?? Promise.resolve('NotFound'),
    },
    ownCertificate: ownCertificates,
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
      tls: { ...stationTls, pairs: serverPairs },
      trust: () => stationTrust.view(),
      isMember: (id) => admission.has(id),
      admit: (request) => members.admit(request),
      verifyCachedPassword: (id, password) => credentials.verifiedAt(id, password),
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
  /** EVtivity mode: a list of the CSMS never ends a session; its end comes back here (S16). */
  function recheckMembers(): void {
    late.stationServer?.recheck(
      sources.ownConnection ? (id) => zoneState.sessions(id).length > 0 : undefined,
      (id) => {
        void members.passwordOnly(id);
      },
    );
  }
  recheckRef.current = recheckMembers;
  // A trust change applies to new connections at once and closes the open ones it no longer
  // admits (invariant P5).
  stationTrust.onChange(() => {
    late.stationServer?.setClientCa(stationTrust.stationClientCa());
    recheckMembers();
  });
  // The admin page (plan 5.4): on by default, in both modes (EVtivity mode read-only, D2).
  let admin: AdminServer | null = null;
  let adminPort: number | null = null;
  const adminListen = bootstrap.admin;
  const health = await startHealthServer(
    bootstrap.healthPort,
    () => ({
      mode,
      ownBoot: bootFlow.state(),
      stationServer: stationListening,
      adminPage: adminListen?.enabled === false || adminPort !== null,
      version: o.version,
    }),
    charging,
  );
  ports.station = stationPort;
  const startAdminPage = async (): Promise<void> => {
    const auth = new AdminAuth({
      store: deviceModel,
      now: () => scheduler.now(),
      codeFile:
        adminListen?.firstRunCodeFile ?? join(dirname(bootstrap.storeFile), 'admin-first-run-code'),
      logger,
    });
    const storeFolder = dirname(bootstrap.storeFile);
    try {
      const asked = await takeResetRequest(storeFolder);
      const byValue = o.resetAdmin !== undefined && o.resetAdmin !== '';
      // First, so that a setup never takes this controller for an unused one.
      if ((asked || byValue) && auth.hasAccount()) await markInUse(storeFolder);
      const done = await auth.resetOnce(o.resetAdmin);
      if (asked) await auth.reset();
      if (asked || done) {
        logger.warn('admin page account removed, as asked for on this host');
        await store.appendAudit({ address: 'host', account: '', event: 'admin_reset', detail: '' });
      }
    } catch (err) {
      // The page goes on with the account it has: a request nobody can remove must not keep it off.
      logger.error({ err, folder: storeFolder }, 'the admin page password was not reset');
    }
    await auth.startFirstRun();
    await auth.resumeSession();
    const adminTls =
      adminListen?.certificateFile !== undefined && adminListen.keyFile !== undefined
        ? {
            cert: await readText(adminListen.certificateFile, 'admin page certificate'),
            key: await readText(adminListen.keyFile, 'admin page key'),
            ...(keys.stationTls.passphrase === undefined
              ? {}
              : { passphrase: keys.stationTls.passphrase }),
          }
        : stationTls;
    const actions = createAdminActions({
      memberLimits: () =>
        members.stationIds().flatMap((id) => {
          if (!balancer.limitsMember(id)) return [];
          const view = viewOf(id);
          return [
            {
              stationId: id,
              reasons: view === null || view.count.at === 'limit' ? [] : view.count.reasons,
              liftsLastHour: confirmations.liftsInLastHour(id, scheduler.now()),
            },
          ];
        }),
      mode: modeState,
      installKind: bootstrap.updates?.kind ?? 'image',
      deviceModel,
      store,
      memberList,
      admission,
      members,
      balancer,
      locks: settings.locks,
      installed: bootstrap.setup !== undefined,
      csmsUrl,
      csmsCa,
      csmsStatus: () => reachability.status(),
      queueDepth: () => queueDepth,
      storeStatus: () => storeQuota.status(),
      storesSetAside,
      keyPassphrase: keys.stationTls.passphrase,
      identity: settings.identity,
      ownState: () => ({
        accepted: sources.ownConnection && bootFlow.state() === 'accepted',
        problem: sources.ownConnection ? own.problem() : null,
      }),
      stationUrl: () =>
        deviceModel.value('LocalController', 'OcppLcUrl') ?? defaultLcUrl(bootstrap),
      stationPort: () => stationPort,
      certificateHost: stationHost,
      renewalProblem: () => renewalProblem,
      charging,
      applyServerTls: () => {
        applyServerPairs();
      },
      servedServerPairs: () => serverPairs,
      stationTrust,
      controllerClient,
      certificateRefusals: () =>
        late.stationServer?.certificateRefusals() ?? { count: 0, lastReason: '', lastAtMs: 0 },
      dropCredentials,
      heldChanged: () => {
        heldMessages.report();
      },
      retryHeld: (data) => heldMessages.retry(data),
      sendFormer: (owner) => heldMessages.sendFormer(owner),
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
      identity: settings.identity,
      resetHelp: resetHelp({
        native: bootstrap.updates?.kind === 'native',
        platform: process.platform,
        storeFolder: dirname(bootstrap.storeFile),
        codeFile:
          adminListen?.firstRunCodeFile ??
          join(dirname(bootstrap.storeFile), 'admin-first-run-code'),
      }),
      now: () => scheduler.now(),
    });
    adminPort = await admin.start();
  };
  if (adminListen?.enabled !== false) {
    await startAdminPage().catch(async (err: unknown) => {
      // The stations charge without the page (a port another program holds, an unreadable
      // certificate). The health endpoint says that it is missing, so an update that breaks it is
      // still taken back.
      logger.error({ err }, 'the admin page did not start');
      await admin?.stop().catch(() => undefined);
      admin = null;
    });
  }
  balancer.start();
  renewStationCertificate();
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
