// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { BootReasonEnum } from '@evtivity/ocpp-protocol';
import { ActionRegistry } from '@evtivity/ocpp-protocol';
import type { CsmsClock } from '../lib/csms-clock.js';
import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import type { DeviceModel } from '../device-model/index.js';

/** The LC's own CSMS connection as the boot flow uses it (implemented by csms-link). */
export interface OwnLink {
  /** Sends an LC-initiated call (an `lc-` id); resolves with the reply payload. */
  call(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Opens the connection (with its own backoff); calls onConnected when open. */
  connect(): void;
  /** Closes the connection and keeps it closed until connect(). */
  disconnect(reason: string): void;
}

/** The member connections towards the CSMS, as LC.015 needs them. */
export interface MemberLinkGate {
  /** While blocked, no member connection to the CSMS opens. */
  setBlocked(blocked: boolean): void;
  /** Closes every member connection to the CSMS. */
  closeAll(reason: string): void;
}

export interface ChargingStationInfo {
  model: string;
  vendorName: string;
  firmwareVersion: string;
  serialNumber?: string;
}

export type BootState = 'idle' | 'booting' | 'pending' | 'accepted' | 'rejected';

/** Wait before a new BootNotification when a reply carries no interval (B01, B02, B03). */
export const DEFAULT_BOOT_RETRY_S = 60;
/** Wait before retrying a BootNotification that failed (timeout, CALLERROR). */
export const BOOT_ERROR_RETRY_MS = 30_000;

/** The longest boot or heartbeat interval the LC uses: the HeartbeatInterval maximum. */
export const MAX_INTERVAL_S = 86_400;

export interface OwnBootFlowOptions {
  link: OwnLink;
  gate: MemberLinkGate;
  scheduler: Scheduler;
  clock: CsmsClock;
  deviceModel: DeviceModel;
  chargingStation: ChargingStationInfo;
  logger: Logger;
  /** Called after each Accepted BootNotification (reports owed to the CSMS go out then). */
  onAccepted?: () => void;
}

/**
 * The LC's BootNotification client flow on its own connection ([OCA-LC] 3.5, plan 7.5, 12):
 * - Accepted: Heartbeat at the reply interval, the clock synced from `currentTime`.
 * - Pending: no effect on member connections (LC.016); a new BootNotification after the interval.
 * - Rejected: every connection to the CSMS closes and none opens until a reply that is not
 *   Rejected (LC.015); the own connection reopens after the interval to ask again.
 * A BootNotification goes out once per process start; a reconnect after that only continues.
 */
export class OwnBootFlow {
  readonly #o: OwnBootFlowOptions;
  #state: BootState = 'idle';
  #connected = false;
  #reason: BootReasonEnum = 'PowerUp';
  #retry: TimerHandle | undefined;
  #heartbeat: TimerHandle | undefined;
  #attempt = 0;

  constructor(options: OwnBootFlowOptions) {
    this.#o = options;
  }

  state(): BootState {
    return this.#state;
  }

  /** The reason the next BootNotification carries (Triggered after a TriggerMessage). */
  setReason(reason: BootReasonEnum): void {
    this.#reason = reason;
  }

  onConnected(): void {
    this.#connected = true;
    if (this.#state === 'accepted') {
      this.#scheduleHeartbeat();
      return;
    }
    if (this.#state === 'booting' || this.#state === 'pending') return;
    void this.boot();
  }

  onDisconnected(): void {
    this.#connected = false;
    this.#heartbeat?.cancel();
    this.#heartbeat = undefined;
  }

  stop(): void {
    this.#retry?.cancel();
    this.#heartbeat?.cancel();
  }

  /** Sends one BootNotification and acts on its reply. */
  async boot(): Promise<void> {
    this.#retry?.cancel();
    this.#retry = undefined;
    if (!this.#connected) return;
    const attempt = ++this.#attempt;
    const wasRejected = this.#state === 'rejected';
    this.#state = 'booting';
    const payload: Record<string, unknown> = {
      reason: this.#reason,
      chargingStation: {
        model: this.#o.chargingStation.model,
        vendorName: this.#o.chargingStation.vendorName,
        firmwareVersion: this.#o.chargingStation.firmwareVersion,
        ...(this.#o.chargingStation.serialNumber === undefined
          ? {}
          : { serialNumber: this.#o.chargingStation.serialNumber }),
      },
    };
    let reply: Record<string, unknown>;
    try {
      reply = await this.#o.link.call('BootNotification', payload);
    } catch (err) {
      if (attempt !== this.#attempt) return;
      this.#state = wasRejected ? 'rejected' : 'idle';
      this.#o.logger.warn({ err }, 'own BootNotification failed; retrying');
      this.#retry = this.#o.scheduler.after(BOOT_ERROR_RETRY_MS, () => void this.boot());
      return;
    }
    if (attempt !== this.#attempt) return;
    if (!ActionRegistry.BootNotification.validateResponse(reply)) {
      this.#state = wasRejected ? 'rejected' : 'idle';
      this.#o.logger.warn('own BootNotification reply is not valid OCPP 2.1; retrying');
      this.#retry = this.#o.scheduler.after(BOOT_ERROR_RETRY_MS, () => void this.boot());
      return;
    }
    const status = reply['status'] as 'Accepted' | 'Pending' | 'Rejected';
    // At most the HeartbeatInterval maximum (one day), so a huge interval never reaches a timer
    // or the stored variable (L2).
    const intervalS =
      typeof reply['interval'] === 'number' ? Math.min(reply['interval'], MAX_INTERVAL_S) : 0;
    this.#o.clock.sync(reply['currentTime']);
    this.#reason = 'PowerUp';
    if (status === 'Rejected') {
      this.#state = 'rejected';
      this.#o.logger.warn('own BootNotification Rejected; closing every CSMS connection (LC.015)');
      this.#o.gate.setBlocked(true);
      this.#o.gate.closeAll('local controller boot rejected');
      this.#o.link.disconnect('boot rejected');
      this.#connected = false;
      const waitMs = (intervalS > 0 ? intervalS : DEFAULT_BOOT_RETRY_S) * 1000;
      this.#retry = this.#o.scheduler.after(waitMs, () => {
        this.#o.link.connect();
      });
      return;
    }
    // Any reply that is not Rejected lets the member connections open again (LC.015).
    this.#o.gate.setBlocked(false);
    if (status === 'Pending') {
      this.#state = 'pending';
      const waitMs = (intervalS > 0 ? intervalS : DEFAULT_BOOT_RETRY_S) * 1000;
      this.#retry = this.#o.scheduler.after(waitMs, () => void this.boot());
      return;
    }
    this.#state = 'accepted';
    if (intervalS > 0) {
      try {
        await this.#o.deviceModel.setOwn([
          { component: 'OCPPCommCtrlr', variable: 'HeartbeatInterval', value: String(intervalS) },
        ]);
      } catch (err) {
        // The interval stays as stored; the store failure itself stops the LC (P9).
        this.#o.logger.error({ err }, 'heartbeat interval not stored');
      }
    }
    this.#scheduleHeartbeat();
    this.#o.onAccepted?.();
  }

  #scheduleHeartbeat(): void {
    this.#heartbeat?.cancel();
    if (!this.#connected || this.#state !== 'accepted') return;
    const intervalS = this.#o.deviceModel.integer('OCPPCommCtrlr', 'HeartbeatInterval');
    this.#heartbeat = this.#o.scheduler.after(intervalS * 1000, () => {
      void this.heartbeat().finally(() => {
        this.#scheduleHeartbeat();
      });
    });
  }

  /** Sends a Heartbeat and syncs the clock from its reply. */
  async heartbeat(): Promise<void> {
    if (!this.#connected || this.#state !== 'accepted') return;
    try {
      const reply = await this.#o.link.call('Heartbeat', {});
      this.#o.clock.sync(reply['currentTime']);
    } catch (err) {
      this.#o.logger.debug({ err }, 'own Heartbeat failed');
    }
  }
}
