// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  ActionRegistry,
  OcppErrorCode,
  type CertificateSignedRequest,
  type ClearChargingProfileRequest,
  type DataTransferRequest,
  type DeleteCertificateRequest,
  type GetBaseReportRequest,
  type GetInstalledCertificateIdsRequest,
  type GetReportRequest,
  type GetVariablesRequest,
  type InstallCertificateRequest,
  type PublishFirmwareRequest,
  type ResetRequest,
  type SendLocalListRequest,
  type SetChargingProfileRequest,
  type SetVariablesRequest,
  type TriggerMessageRequest,
  type UnpublishFirmwareRequest,
  type UpdateFirmwareRequest,
} from '@evtivity/ocpp-protocol';
import type { CertificateHash } from '../csms-link/csms-trust.js';
import type { CsmsClock } from '../lib/csms-clock.js';
import type { Logger } from '../lib/logger.js';
import type { Scheduler } from '../lib/scheduler.js';
import type { DeviceModel } from '../device-model/index.js';
import type { OwnBootFlow, OwnLink } from './boot.js';
import { LC_CERTIFICATE_CUSTOM_DATA, LC_KEY_TYPES, type LcCertificate } from './lc-certificate.js';

export * from './boot.js';
export * from './lc-certificate.js';
export * from './own-certificate.js';
export * from './security-events.js';

/** The answer to one CSMS call: a CALLRESULT payload or a CALLERROR. */
export type HandlerResult =
  { payload: Record<string, unknown> } | { error: { code: string; description: string } };

/** NotifyReport entries per message (B07: split over several messages with `tbc`). */
export const REPORT_CHUNK = 50;

export interface OwnHandlersOptions {
  deviceModel: DeviceModel;
  bootFlow: OwnBootFlow;
  link: OwnLink;
  scheduler: Scheduler;
  clock: CsmsClock;
  logger: Logger;
  /**
   * A Reset of the LC (B11, B12) under U2 of the safety spec 10.7: `Accepted` restarts after the
   * reply, `Scheduled` once no member charges (`IdleReset`).
   */
  onReset: (type: string) => Promise<'Accepted' | 'Scheduled'>;
  /** The LC's own firmware update (plan Task 6.2, L01). */
  firmware: {
    onUpdateFirmware(req: UpdateFirmwareRequest): Promise<Record<string, unknown>>;
    sendLastStatus(): Promise<void>;
  };
  /** Firmware files published for the members (plan Task 6.1, L03, L04). */
  publisher: {
    onPublish(req: PublishFirmwareRequest): Promise<Record<string, unknown>>;
    onUnpublish(checksum: string): Promise<Record<string, unknown>>;
    sendLastStatus(): Promise<void>;
  };
  /** Answers a DataTransfer on the own connection (vendor `com.evtivity.lc`, plan 7.6). */
  onDataTransfer: (request: DataTransferRequest) => Promise<{
    status: 'Accepted' | 'Rejected' | 'UnknownMessageId' | 'UnknownVendorId';
    data?: unknown;
  }>;
  /** Installs an LCCertificate from CertificateSigned ([OCA-LC] 3.4, plan 8.3). */
  onCertificateSigned: (
    request: CertificateSignedRequest,
  ) => Promise<{ status: 'Accepted' | 'Rejected'; reason?: string }>;
  /** The LC's local authorization list and cache (LC02, plan 8.6). */
  authData: LocalAuthData;
  /** The roots of the CSMS (M03 to M05) and the controller's own client certificate (A02). */
  roots: {
    install(pem: string): Promise<string | null>;
    list(): CertificateHash[];
    remove(hash: CertificateHash): Promise<'Accepted' | 'Failed' | 'NotFound'>;
  };
  ownCertificate: { request(): Promise<void> };
  /** The LCCertificate requests, for the CSMS's trigger (LCD-53). */
  lcCertificate: Pick<LcCertificate, 'canRequest' | 'forceRequest'>;
  /**
   * The zone budget (plan 8.4, safety spec 10.6): SetChargingProfile on evse 0 with a
   * ChargingStationMaxProfile, answered only after the budget is stored (I12). The budget decides
   * which profile and which clear it takes (I14): only the CSMS load management profile.
   */
  budget: {
    set(request: Record<string, unknown>): Promise<'Accepted' | 'Rejected'>;
    clear(request: Record<string, unknown>): Promise<'Accepted' | 'Unknown'>;
  };
}

/** True for the customData of a TriggerMessage that asks for the LCCertificate (LCD-53). */
function isLcCertificateTrigger(customData: unknown): boolean {
  const custom = customData as { vendorId?: unknown; otherCertificateType?: unknown } | undefined;
  return (
    custom?.vendorId === LC_CERTIFICATE_CUSTOM_DATA.vendorId &&
    custom.otherCertificateType === LC_CERTIFICATE_CUSTOM_DATA.otherCertificateType
  );
}

/** The stored local list and authorization cache, as the own handlers change them. */
export interface LocalAuthData {
  /** The local list version; 0 when none was ever sent (D02.FR.02). */
  listVersion(): Promise<number>;
  writeList(
    mode: 'Full' | 'Differential',
    version: number,
    entries: { idToken: string; idTokenInfo: string | null }[],
  ): Promise<void>;
  clearCache(): Promise<void>;
}

/** CSMS calls handled on the LC's own connection in this build. */
export const HANDLED_ACTIONS = [
  'GetBaseReport',
  'GetReport',
  'GetVariables',
  'SetVariables',
  'Reset',
  'TriggerMessage',
  'DataTransfer',
  'CertificateSigned',
  'InstallCertificate',
  'GetInstalledCertificateIds',
  'DeleteCertificate',
  'SendLocalList',
  'GetLocalListVersion',
  'ClearCache',
  'SetChargingProfile',
  'ClearChargingProfile',
  'UpdateFirmware',
  'PublishFirmware',
  'UnpublishFirmware',
] as const;

type Registry = Record<
  string,
  { validateRequest: ((data: unknown) => boolean) & { errors?: unknown } }
>;

/**
 * Handlers on the LC's own 2.1 connection (plan 7.3). Each request is validated against the
 * generated OCPP 2.1 schema first. Actions OCPP 2.1 defines that this build does not handle yet
 * answer NotSupported; unknown actions NotImplemented (OCPP-J 4.2.3).
 */
export function createOwnHandlers(o: OwnHandlersOptions): {
  handle(action: string, payload: unknown): Promise<HandlerResult>;
} {
  const registry = ActionRegistry as unknown as Registry;

  const sendReport = async (
    requestId: number,
    entries: ReturnType<DeviceModel['report']>,
  ): Promise<void> => {
    const generatedAt = o.clock.iso();
    for (let seqNo = 0; seqNo * REPORT_CHUNK < entries.length; seqNo++) {
      const part = entries.slice(seqNo * REPORT_CHUNK, (seqNo + 1) * REPORT_CHUNK);
      const tbc = (seqNo + 1) * REPORT_CHUNK < entries.length;
      try {
        await o.link.call('NotifyReport', {
          requestId,
          generatedAt,
          seqNo,
          tbc,
          reportData: part,
        });
      } catch (err) {
        o.logger.warn({ err, requestId, seqNo }, 'NotifyReport failed; report stopped');
        return;
      }
    }
  };

  const handlers: Record<
    (typeof HANDLED_ACTIONS)[number],
    (payload: never) => Promise<HandlerResult>
  > = {
    GetVariables: (req: GetVariablesRequest) =>
      Promise.resolve({ payload: { getVariableResult: o.deviceModel.get(req.getVariableData) } }),
    SetVariables: async (req: SetVariablesRequest) => ({
      payload: { setVariableResult: await o.deviceModel.set(req.setVariableData) },
    }),
    GetBaseReport: (req: GetBaseReportRequest) => {
      o.scheduler.after(
        0,
        () => void sendReport(req.requestId, o.deviceModel.report(req.reportBase)),
      );
      return Promise.resolve({ payload: { status: 'Accepted' } });
    },
    // B08: the selected variables, or EmptyResultSet when none is selected (B08.FR.15).
    GetReport: (req: GetReportRequest) => {
      const entries = o.deviceModel.customReport(req.componentCriteria, req.componentVariable);
      if (entries.length === 0) return Promise.resolve({ payload: { status: 'EmptyResultSet' } });
      o.scheduler.after(0, () => void sendReport(req.requestId, entries));
      return Promise.resolve({ payload: { status: 'Accepted' } });
    },
    Reset: async (req: ResetRequest) => {
      // The LC has no EVSEs (LC.011): a reset of one is refused.
      if (req.evseId !== undefined) return { payload: { status: 'Rejected' } };
      return { payload: { status: await o.onReset(req.type) } };
    },
    UpdateFirmware: async (req: UpdateFirmwareRequest) => ({
      payload: await o.firmware.onUpdateFirmware(req),
    }),
    PublishFirmware: async (req: PublishFirmwareRequest) => ({
      payload: await o.publisher.onPublish(req),
    }),
    UnpublishFirmware: async (req: UnpublishFirmwareRequest) => ({
      payload: await o.publisher.onUnpublish(req.checksum),
    }),
    DataTransfer: async (req: DataTransferRequest) => ({ payload: await o.onDataTransfer(req) }),
    CertificateSigned: async (req: CertificateSignedRequest) => {
      const result = await o.onCertificateSigned(req);
      return {
        payload:
          result.reason === undefined
            ? { status: result.status }
            : { status: result.status, statusInfo: { reasonCode: result.reason.slice(0, 20) } },
      };
    },
    // The controller has no use for the other roots: a station keeps its own.
    InstallCertificate: async (req: InstallCertificateRequest) => {
      if (req.certificateType !== 'CSMSRootCertificate') return { payload: { status: 'Rejected' } };
      const problem = await o.roots.install(req.certificate);
      return {
        payload:
          problem === null
            ? { status: 'Accepted' }
            : { status: 'Rejected', statusInfo: { reasonCode: problem.slice(0, 20) } },
      };
    },
    GetInstalledCertificateIds: (req: GetInstalledCertificateIdsRequest) => {
      const asked = req.certificateType?.includes('CSMSRootCertificate') !== false;
      const roots = asked ? o.roots.list() : [];
      if (roots.length === 0) return Promise.resolve({ payload: { status: 'NotFound' } });
      const certificateHashDataChain = roots.map((certificateHashData) => ({
        certificateType: 'CSMSRootCertificate',
        certificateHashData,
      }));
      return Promise.resolve({ payload: { status: 'Accepted', certificateHashDataChain } });
    },
    DeleteCertificate: async (req: DeleteCertificateRequest) => ({
      payload: { status: await o.roots.remove(req.certificateHashData) },
    }),
    // LC02.FR.130, D01: the cluster's local list. Refused (Failed) while LocalAuthorizationList
    // is not an active function, as GetLocalListVersion then reports no list (D02.FR.03).
    SendLocalList: async (req: SendLocalListRequest) => {
      if (!o.deviceModel.hasFunction('LocalAuthorizationList')) {
        return { payload: { status: 'Failed' } };
      }
      const current = await o.authData.listVersion();
      if (req.updateType === 'Differential' && req.versionNumber <= current) {
        return { payload: { status: 'VersionMismatch' } }; // D01.FR.19
      }
      const keys = new Set<string>();
      const entries: { idToken: string; idTokenInfo: string | null }[] = [];
      for (const item of req.localAuthorizationList ?? []) {
        const key = `${item.idToken.type}:${item.idToken.idToken}`;
        if (keys.has(key)) return { payload: { status: 'Failed' } }; // D01.FR.06
        keys.add(key);
        entries.push({
          idToken: key,
          idTokenInfo: item.idTokenInfo === undefined ? null : JSON.stringify(item.idTokenInfo),
        });
      }
      // A Full list without entries empties the list (D01.FR.04); a Differential one changes
      // only the version (D01.FR.05).
      await o.authData.writeList(req.updateType, req.versionNumber, entries);
      return { payload: { status: 'Accepted' } };
    },
    GetLocalListVersion: async () => ({
      payload: {
        versionNumber: o.deviceModel.hasFunction('LocalAuthorizationList')
          ? await o.authData.listVersion()
          : 0,
      },
    }),
    // C11.FR.03, C11.FR.04: Rejected while the cache is off or cannot be cleared.
    ClearCache: async () => {
      if (!o.deviceModel.hasFunction('AuthorizationCache')) {
        return { payload: { status: 'Rejected' } };
      }
      try {
        await o.authData.clearCache();
        return { payload: { status: 'Accepted' } };
      } catch (err) {
        o.logger.error({ err }, 'authorization cache not cleared');
        return { payload: { status: 'Rejected' } };
      }
    },
    SetChargingProfile: async (req: SetChargingProfileRequest) => ({
      payload: {
        status: await o.budget.set(req as unknown as Record<string, unknown>),
      },
    }),
    // The CSMS clears the budget it set by its profile id; the zone root's capacity then bounds
    // the zone. Every other clear (another id, or by criteria alone) is Unknown (I14).
    ClearChargingProfile: async (req: ClearChargingProfileRequest) => ({
      payload: { status: await o.budget.clear(req as unknown as Record<string, unknown>) },
    }),
    TriggerMessage: (req: TriggerMessageRequest) => {
      if (req.evse !== undefined) return Promise.resolve({ payload: { status: 'Rejected' } });
      if (req.requestedMessage === 'BootNotification') {
        // F06.FR.17: refused once the boot was accepted.
        if (o.bootFlow.state() === 'accepted') {
          return Promise.resolve({ payload: { status: 'Rejected' } });
        }
        o.bootFlow.setReason('Triggered');
        o.scheduler.after(0, () => void o.bootFlow.boot());
        return Promise.resolve({ payload: { status: 'Accepted' } });
      }
      if (req.requestedMessage === 'Heartbeat') {
        o.scheduler.after(0, () => void o.bootFlow.heartbeat());
        return Promise.resolve({ payload: { status: 'Accepted' } });
      }
      if (req.requestedMessage === 'SignChargingStationCertificate') {
        // Without the LCCertificate customData: the client certificate of the own connection (A02).
        if (req.customData === undefined) {
          o.scheduler.after(0, () => {
            o.ownCertificate.request().catch((err: unknown) => {
              o.logger.warn(
                { err },
                'client certificate not requested; the CSMS triggers it again',
              );
            });
          });
          return Promise.resolve({ payload: { status: 'Accepted' } });
        }
        // LCD-53: only when OcppLcUrl names a DNS name, so an Accepted trigger is never one that
        // fails.
        if (!isLcCertificateTrigger(req.customData) || !o.lcCertificate.canRequest()) {
          return Promise.resolve({ payload: { status: 'Rejected' } });
        }
        // A new request for each key type (A00.FR.421: the EC and the RSA certificate).
        o.scheduler.after(0, () => {
          void (async () => {
            for (const type of LC_KEY_TYPES) {
              await o.lcCertificate.forceRequest(type).catch((err: unknown) => {
                o.logger.warn({ err, type }, 'triggered LC certificate request failed');
              });
            }
          })();
        });
        return Promise.resolve({ payload: { status: 'Accepted' } });
      }
      if (
        req.requestedMessage === 'FirmwareStatusNotification' ||
        req.requestedMessage === 'PublishFirmwareStatusNotification'
      ) {
        // L01.FR.25, .26 and L03.FR.10, .11: the last status sent, Idle after the final one.
        const source =
          req.requestedMessage === 'FirmwareStatusNotification' ? o.firmware : o.publisher;
        o.scheduler.after(0, () => {
          source.sendLastStatus().catch((err: unknown) => {
            o.logger.warn({ err, requested: req.requestedMessage }, 'triggered status not sent');
          });
        });
        return Promise.resolve({ payload: { status: 'Accepted' } });
      }
      return Promise.resolve({ payload: { status: 'NotImplemented' } });
    },
  };

  return {
    async handle(action, payload) {
      const entry = registry[action];
      if (entry === undefined) {
        return {
          error: { code: OcppErrorCode.NotImplemented, description: `unknown action ${action}` },
        };
      }
      if (!entry.validateRequest(payload)) {
        return {
          error: { code: OcppErrorCode.FormatViolation, description: `invalid ${action} request` },
        };
      }
      if (!(HANDLED_ACTIONS as readonly string[]).includes(action)) {
        return {
          error: { code: OcppErrorCode.NotSupported, description: `${action} is not supported` },
        };
      }
      const handler = handlers[action as (typeof HANDLED_ACTIONS)[number]] as (
        p: unknown,
      ) => Promise<HandlerResult>;
      return handler(payload);
    },
  };
}

export const MODULE = 'own-handlers';
