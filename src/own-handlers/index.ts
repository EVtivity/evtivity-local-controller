// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  ActionRegistry,
  OcppErrorCode,
  type CertificateSignedRequest,
  type DataTransferRequest,
  type GetBaseReportRequest,
  type GetVariablesRequest,
  type ResetRequest,
  type SetVariablesRequest,
  type TriggerMessageRequest,
} from '@evtivity/ocpp-protocol';
import type { CsmsClock } from '../lib/csms-clock.js';
import type { Logger } from '../lib/logger.js';
import type { Scheduler } from '../lib/scheduler.js';
import type { DeviceModel } from '../device-model/index.js';
import type { OwnBootFlow, OwnLink } from './boot.js';

export * from './boot.js';
export * from './lc-certificate.js';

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
  /** Restarts the LC after a Reset reply went out (the container runtime starts it again). */
  onReset: (type: string) => void;
  /** Answers a DataTransfer on the own connection (vendor `com.evtivity.lc`, plan 7.6). */
  onDataTransfer: (request: DataTransferRequest) => Promise<{
    status: 'Accepted' | 'Rejected' | 'UnknownMessageId' | 'UnknownVendorId';
    data?: unknown;
  }>;
  /** Installs an LCCertificate from CertificateSigned ([LC-WP] 3.4, plan 8.3). */
  onCertificateSigned: (
    request: CertificateSignedRequest,
  ) => Promise<{ status: 'Accepted' | 'Rejected'; reason?: string }>;
}

/** CSMS calls handled on the LC's own connection in this build. */
export const HANDLED_ACTIONS = [
  'GetBaseReport',
  'GetVariables',
  'SetVariables',
  'Reset',
  'TriggerMessage',
  'DataTransfer',
  'CertificateSigned',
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
    base: GetBaseReportRequest['reportBase'],
  ): Promise<void> => {
    const entries = o.deviceModel.report(base);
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
      o.scheduler.after(0, () => void sendReport(req.requestId, req.reportBase));
      return Promise.resolve({ payload: { status: 'Accepted' } });
    },
    Reset: (req: ResetRequest) => {
      // The LC has no EVSEs (LC.011): a reset of one is refused.
      if (req.evseId !== undefined) return Promise.resolve({ payload: { status: 'Rejected' } });
      o.scheduler.after(0, () => {
        o.onReset(req.type);
      });
      return Promise.resolve({ payload: { status: 'Accepted' } });
    },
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
