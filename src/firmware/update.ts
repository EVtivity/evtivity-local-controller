// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate } from 'node:crypto';
import type { UpdateFirmwareRequest } from '@evtivity/ocpp-protocol';
import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import type { SpoolStatus, UpdateSpool } from './spool.js';

/** The image repository the LC accepts updates from (F4, F5); the bootstrap may name a mirror. */
export const DEFAULT_IMAGE_REPOSITORY = 'ghcr.io/evtivity/evtivity-local-controller';

/**
 * The signer of LC images (F26): the cosign keyless certificate of the controller repository's
 * release workflow (`release.yml`, LCD-73) on a `v*` tag. The LC checks the request's signing certificate names it (L01.FR.21);
 * the updater checks the image signature against it again with cosign (U1).
 */
export const FIRMWARE_SIGNER_IDENTITY =
  /^https:\/\/github\.com\/EVtivity\/evtivity-local-controller\/\.github\/workflows\/release\.yml@refs\/tags\/v\d/;

/** customData of an UpdateFirmware the operator forces while members charge (U2). */
export const FORCE_VENDOR_ID = 'com.evtivity.lc';

/** How often an open update checks the spool and the members (plan safety spec 10.7). */
export const UPDATE_TICK_MS = 2_000;

/**
 * The longest an allowed install may go without a final status from the updater (L7): the
 * updater's rollback window (10 min) plus a margin. Past it the LC reports InstallationFailed and
 * accepts updates again, so a lost status sequence (a host reboot mid-run, a missing updater)
 * never blocks updates forever.
 */
export const INSTALL_DEADLINE_MS = 30 * 60_000;

/** Statuses that end an update (nothing follows them). */
const FINAL = new Set([
  'Installed',
  'InstallVerificationFailed',
  'InstallationFailed',
  'DownloadFailed',
  'InvalidSignature',
]);

const RECORD_KEY = 'lc:firmwareUpdate';
const LAST_KEY = 'lc:firmwareStatusLast';

type Phase = 'scheduled' | 'requested' | 'verified' | 'install' | 'done';

/** The one stored record of the open self update (state model of 10.7). */
interface UpdateRecord {
  requestId: number;
  location: string;
  retrieveAt: number;
  installAt: number | null;
  force: boolean;
  retries?: number;
  retryInterval?: number;
  phase: Phase;
  /** Updater lines already forwarded to the CSMS. */
  forwarded: number;
  /** The LC's own waiting status (DownloadScheduled or InstallScheduled) once sent. */
  waitingSent: string | null;
  /** When the install was allowed (phase `install`), for INSTALL_DEADLINE_MS (L7). */
  installStartedAt?: number;
}

export interface FirmwareUpdateOptions {
  /** The spool; null when the bootstrap names no updater, which refuses every update. */
  spool: UpdateSpool | null;
  imageRepository: string;
  store: {
    internal(key: string): string | undefined;
    setInternal(entries: Record<string, string>): Promise<void>;
  };
  link: { call(action: string, payload: Record<string, unknown>): Promise<unknown> };
  /** True while the own BootNotification is Accepted. */
  canSend(): boolean;
  /** The members that charge now (U2, `chargingMembers`). */
  charging(): Promise<string[]>;
  securityEvent(type: string, techInfo: string): void;
  now(): number;
  scheduler: Scheduler;
  logger: Logger;
}

export type UpdateAnswer = {
  status: 'Accepted' | 'Rejected' | 'AcceptedCanceled' | 'InvalidCertificate';
  statusInfo?: { reasonCode: string };
};

/** True when the PEM certificate parses and names the LC image signer (L01.FR.21). */
export function signerProblem(pem: string): string | null {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    return 'unreadable';
  }
  const uris = (cert.subjectAltName ?? '')
    .split(', ')
    .filter((name) => name.startsWith('URI:'))
    .map((name) => name.slice(4));
  return uris.some((uri) => FIRMWARE_SIGNER_IDENTITY.test(uri)) ? null : 'foreign signer';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The LC's own firmware update (plan Task 6.2, D7, L01 on the own connection): checks the request,
 * hands it to the host updater through the spool, forwards the updater's steps as
 * FirmwareStatusNotification and allows the install only when no member charges or the operator
 * forced it (U2). The record is stored, so a restart (the install's own included) resumes it.
 */
export class FirmwareUpdate {
  readonly #o: FirmwareUpdateOptions;
  #timer: TimerHandle | undefined;
  #running = false;
  #closed = false;
  readonly #locationPattern: RegExp;

  constructor(o: FirmwareUpdateOptions) {
    this.#o = o;
    this.#locationPattern = new RegExp(`^${escapeRegExp(o.imageRepository)}@sha256:[0-9a-f]{64}$`);
  }

  #record(): UpdateRecord | null {
    const text = this.#o.store.internal(RECORD_KEY);
    if (text === undefined || text === '') return null;
    try {
      return JSON.parse(text) as UpdateRecord;
    } catch {
      this.#o.logger.error('stored firmware update record unreadable; dropped');
      return null;
    }
  }

  async #save(record: UpdateRecord): Promise<void> {
    await this.#o.store.setInternal({ [RECORD_KEY]: JSON.stringify(record) });
  }

  /** Resumes a stored update after a start (the new image after an install, or a restart). */
  start(): void {
    const record = this.#record();
    if (record !== null && record.phase !== 'done') this.#schedule(0);
  }

  close(): void {
    this.#closed = true;
    this.#timer?.cancel();
  }

  /** Runs the next check now (a member session ended, the own boot was accepted). */
  poke(): void {
    const record = this.#record();
    if (record !== null && record.phase !== 'done') this.#schedule(0);
  }

  async onUpdateFirmware(req: UpdateFirmwareRequest): Promise<UpdateAnswer> {
    const { firmware } = req;
    if (this.#o.spool === null)
      return { status: 'Rejected', statusInfo: { reasonCode: 'NoUpdater' } };
    if (firmware.signingCertificate === undefined || firmware.signingCertificate === '') {
      this.#o.securityEvent('InvalidFirmwareSigningCertificate', 'no signing certificate');
      return { status: 'InvalidCertificate' };
    }
    const problem = signerProblem(firmware.signingCertificate);
    if (problem !== null) {
      this.#o.securityEvent('InvalidFirmwareSigningCertificate', problem);
      return { status: 'InvalidCertificate' };
    }
    if (firmware.signature === undefined || firmware.signature === '') {
      return { status: 'Rejected', statusInfo: { reasonCode: 'Unsigned' } };
    }
    if (!this.#locationPattern.test(firmware.location)) {
      return { status: 'Rejected', statusInfo: { reasonCode: 'Location' } };
    }
    const now = this.#o.now();
    const retrieveAt = Date.parse(firmware.retrieveDateTime);
    const installAt =
      firmware.installDateTime === undefined ? null : Date.parse(firmware.installDateTime);
    if (!Number.isFinite(retrieveAt) || (installAt !== null && !Number.isFinite(installAt))) {
      return { status: 'Rejected', statusInfo: { reasonCode: 'DateTime' } };
    }
    const current = this.#record();
    let status: UpdateAnswer['status'] = 'Accepted';
    if (current !== null && current.phase !== 'done') {
      // L01.FR.24 cancel before installing; L01.FR.27 refuse once installing started, unless the
      // updater already ended it (its final status is written, not yet forwarded).
      if (current.phase === 'install' && !this.#installOverdue(current, this.#o.now())) {
        const written = await this.#o.spool.readStatuses(current.requestId);
        if (!written.some((entry) => FINAL.has(entry.status))) {
          return { status: 'Rejected', statusInfo: { reasonCode: 'Installing' } };
        }
      } else {
        status = 'AcceptedCanceled';
      }
    }
    const custom = (req as { customData?: { vendorId?: unknown; installWhileCharging?: unknown } })
      .customData;
    const record: UpdateRecord = {
      requestId: req.requestId,
      location: firmware.location,
      retrieveAt: Math.max(retrieveAt, now),
      installAt,
      force: custom?.vendorId === FORCE_VENDOR_ID && custom.installWhileCharging === true,
      ...(req.retries === undefined ? {} : { retries: req.retries }),
      ...(req.retryInterval === undefined ? {} : { retryInterval: req.retryInterval }),
      phase: 'scheduled',
      forwarded: 0,
      waitingSent: null,
    };
    // Stored before the answer, so an Accepted update survives a restart (P4).
    await this.#save(record);
    this.#o.logger.info(
      { requestId: record.requestId, location: record.location, force: record.force, status },
      'firmware update accepted',
    );
    this.#schedule(0);
    return { status };
  }

  /** TriggerMessage FirmwareStatusNotification (L01.FR.25, .26). */
  async sendLastStatus(): Promise<void> {
    const last = this.#lastStatus();
    const payload =
      last === null || last.status === 'Installed'
        ? { status: 'Idle' }
        : { status: last.status, requestId: last.requestId };
    await this.#o.link.call('FirmwareStatusNotification', payload);
  }

  /** The last status sent, or null when none was stored or it is unreadable (Idle, I6). */
  #lastStatus(): { status: string; requestId: number } | null {
    const text = this.#o.store.internal(LAST_KEY);
    if (text === undefined) return null;
    try {
      const value = JSON.parse(text) as { status?: unknown; requestId?: unknown };
      if (typeof value.status === 'string' && Number.isInteger(value.requestId)) {
        return { status: value.status, requestId: value.requestId as number };
      }
    } catch {
      // Unreadable: reported as Idle below.
    }
    this.#o.logger.error('stored firmware status unreadable; reported as Idle');
    return null;
  }

  /** An allowed install with no final status past INSTALL_DEADLINE_MS (L7). */
  #installOverdue(record: UpdateRecord, now: number): boolean {
    return (
      record.phase === 'install' &&
      record.installStartedAt !== undefined &&
      now - record.installStartedAt > INSTALL_DEADLINE_MS
    );
  }

  #schedule(ms: number): void {
    if (this.#closed) return;
    this.#timer?.cancel();
    this.#timer = this.#o.scheduler.after(ms, () => {
      void this.#tick();
    });
  }

  async #send(requestId: number, status: string, reasonCode?: string): Promise<boolean> {
    if (!this.#o.canSend()) return false;
    try {
      await this.#o.link.call('FirmwareStatusNotification', {
        status,
        requestId,
        ...(reasonCode === undefined ? {} : { statusInfo: { reasonCode } }),
      });
    } catch (err) {
      this.#o.logger.warn({ err, requestId, status }, 'firmware status not sent; sent again');
      return false;
    }
    await this.#o.store.setInternal({ [LAST_KEY]: JSON.stringify({ status, requestId }) });
    return true;
  }

  async #tick(): Promise<void> {
    if (this.#running || this.#closed) return;
    this.#running = true;
    try {
      await this.#step();
    } catch (err) {
      this.#o.logger.error({ err }, 'firmware update step failed; tried again');
    } finally {
      this.#running = false;
    }
    const record = this.#record();
    if (record !== null && record.phase !== 'done') this.#schedule(UPDATE_TICK_MS);
  }

  async #step(): Promise<void> {
    const spool = this.#o.spool;
    const record = this.#record();
    if (spool === null || record === null || record.phase === 'done') return;
    const now = this.#o.now();

    if (record.phase === 'scheduled') {
      if (now < record.retrieveAt) {
        if (record.waitingSent !== 'DownloadScheduled') {
          if (await this.#send(record.requestId, 'DownloadScheduled')) {
            await this.#save({ ...record, waitingSent: 'DownloadScheduled' });
          }
        }
        return;
      }
      await spool.writeRequest({
        requestId: record.requestId,
        location: record.location,
        ...(record.retries === undefined ? {} : { retries: record.retries }),
        ...(record.retryInterval === undefined ? {} : { retryInterval: record.retryInterval }),
      });
      await this.#save({ ...record, phase: 'requested', waitingSent: null });
      return;
    }

    // Forward the updater's steps in order, once each (across restarts: `forwarded` is stored).
    const statuses = await spool.readStatuses(record.requestId);
    let next = { ...record };
    if (next.phase === 'install' && next.installStartedAt === undefined) {
      // A record from before the deadline existed: the deadline counts from now.
      next = { ...next, installStartedAt: now };
      await this.#save(next);
    }
    if (statuses.length < next.forwarded) {
      // The updater started its status file again (a host reboot mid-run): a new sequence, which
      // is forwarded from its start, so its final status still reaches the CSMS (L7).
      this.#o.logger.warn(
        { requestId: next.requestId, lines: statuses.length, forwarded: next.forwarded },
        'updater status sequence restarted; forwarded from its start',
      );
      next = { ...next, forwarded: 0 };
    }
    for (const entry of statuses.slice(next.forwarded)) {
      if (!(await this.#send(next.requestId, entry.status, entry.reasonCode))) break;
      this.#securityEventFor(entry);
      next = { ...next, forwarded: next.forwarded + 1 };
      if (entry.status === 'SignatureVerified' && next.phase === 'requested') {
        next = { ...next, phase: 'verified' };
      }
      if (FINAL.has(entry.status)) next = { ...next, phase: 'done' };
      await this.#save(next);
    }
    if (this.#installOverdue(next, now)) {
      // L7: no final status within the deadline; the update ends as failed and new ones are taken.
      if (await this.#send(next.requestId, 'InstallationFailed', 'NoUpdaterStatus')) {
        this.#o.logger.error(
          { requestId: next.requestId },
          'no final status from the updater within the install deadline; InstallationFailed',
        );
        await this.#save({ ...next, phase: 'done' });
      }
      return;
    }
    if (next.phase !== 'verified') return;

    // U2: the install waits for its time and for no member charging, unless forced.
    const charging = next.force ? [] : await this.#o.charging();
    const timeLeft = next.installAt !== null && now < next.installAt;
    if (timeLeft || charging.length > 0) {
      if (next.waitingSent !== 'InstallScheduled') {
        if (await this.#send(next.requestId, 'InstallScheduled')) {
          await this.#save({ ...next, waitingSent: 'InstallScheduled' });
        }
      }
      return;
    }
    // Recorded before the permission is written: a restart never writes it twice.
    await this.#save({ ...next, phase: 'install', installStartedAt: now });
    await spool.writeInstall(next.requestId);
    this.#o.logger.info(
      { requestId: next.requestId, force: next.force },
      'firmware install allowed; the updater swaps the image',
    );
  }

  #securityEventFor(entry: SpoolStatus): void {
    if (entry.status === 'InvalidSignature') {
      this.#o.securityEvent('InvalidFirmwareSignature', `request ${String(entry.requestId)}`); // L01.FR.03
    }
    if (entry.status === 'Installed') {
      this.#o.securityEvent('FirmwareUpdated', `request ${String(entry.requestId)}`); // L01.FR.31
    }
  }
}
