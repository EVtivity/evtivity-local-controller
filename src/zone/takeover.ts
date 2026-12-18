// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Logger } from '../lib/logger.js';
import type { Scheduler } from '../lib/scheduler.js';

/** How long a takeover that failed waits before it runs again. */
export const TAKEOVER_RETRY_MS = 30_000;

export interface TakeoverOptions {
  /** True while the controller limits the member (the guard's condition). */
  limits(stationId: string): boolean;
  connected(stationId: string): boolean;
  protocolOf(stationId: string): string | undefined;
  /** An LC call to the member; resolves its reply payload, rejects on an error or a timeout. */
  call(
    stationId: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /** Counts the member at its rating until `release` (the zone's pin). */
  pin(stationId: string): string;
  release(stationId: string, token: string): void;
  scheduler: Scheduler;
  logger: Logger;
}

/**
 * The takeover of a member that becomes limited (review H1, safety spec state `takeover`):
 * profiles and settings from before may still win over the controller's limit, a foreign station
 * maximum at a higher stack level or smart charging turned off. Until the member confirms both are
 * gone, the zone counts it at its rating:
 * 1. ClearChargingProfile by purpose (the station maximum; 1.6 the charge point maximum), no id,
 *    so every such profile goes, the controller's own one too (the cycle sends it again);
 * 2. OCPP 2.x: GetVariables SmartChargingCtrlr.Enabled, and SetVariables it to true when it is not.
 * A refusal, an error or a timeout keeps the member at its rating and tries again later. A member
 * that disconnects is taken over again when it comes back.
 */
export class MemberTakeover {
  readonly #o: TakeoverOptions;
  readonly #done = new Set<string>();
  readonly #running = new Map<string, string>();
  /** The limited period of each member: a run counts only for the period it started in. */
  readonly #epoch = new Map<string, number>();

  constructor(options: TakeoverOptions) {
    this.#o = options;
  }

  /** The member is taken over (both confirmed) since it last connected. */
  confirmed(stationId: string): boolean {
    return this.#done.has(stationId);
  }

  disconnected(stationId: string): void {
    this.#endPeriod(stationId);
  }

  /** The member's limited period ended: its takeover and any run in flight no longer count. */
  #endPeriod(stationId: string): void {
    this.#done.delete(stationId);
    this.#epoch.set(stationId, (this.#epoch.get(stationId) ?? 0) + 1);
    const token = this.#running.get(stationId);
    this.#running.delete(stationId);
    if (token !== undefined) this.#o.release(stationId, token);
  }

  /**
   * A takeover belongs to one limited period (review High): a member the controller stops
   * limiting loses it, so the next limited period starts with clear and confirm again, the member
   * counted at its rating until then. Call on every change of what the controller limits.
   */
  sweep(stationIds: readonly string[]): void {
    for (const id of stationIds) {
      if (!this.#o.limits(id)) {
        if (this.#done.has(id) || this.#running.has(id)) this.#endPeriod(id);
      } else this.check(id);
    }
  }

  /** Starts the takeover of a connected member the controller limits and has not taken over. */
  check(stationId: string): void {
    if (this.#done.has(stationId) || this.#running.has(stationId)) return;
    if (!this.#o.connected(stationId) || !this.#o.limits(stationId)) return;
    const token = this.#o.pin(stationId);
    this.#running.set(stationId, token);
    void this.#run(stationId, token, this.#epoch.get(stationId) ?? 0);
  }

  /** True while the run that started in `epoch` still belongs to the member's current period. */
  #current(stationId: string, token: string, epoch: number): boolean {
    return (this.#epoch.get(stationId) ?? 0) === epoch && this.#running.get(stationId) === token;
  }

  async #run(stationId: string, token: string, epoch: number): Promise<void> {
    let ok = false;
    try {
      ok = await this.#takeOver(stationId);
    } catch (err) {
      this.#o.logger.warn({ err, stationId }, 'member takeover failed; counted at its rating');
    }
    // A run from an earlier limited period never marks the current one done (review race).
    if (!this.#current(stationId, token, epoch)) {
      this.check(stationId);
      return;
    }
    if (ok && this.#o.limits(stationId)) {
      this.#done.add(stationId);
      this.#running.delete(stationId);
      this.#o.release(stationId, token);
      this.#o.logger.info({ stationId }, 'member taken over');
      return;
    }
    // Still pinned at its rating: try again later while it stays connected and limited.
    this.#o.scheduler.after(TAKEOVER_RETRY_MS, () => {
      if (!this.#current(stationId, token, epoch)) return;
      if (!this.#o.connected(stationId) || !this.#o.limits(stationId)) {
        this.#running.delete(stationId);
        this.#o.release(stationId, token);
        return;
      }
      void this.#run(stationId, token, epoch);
    });
  }

  async #takeOver(stationId: string): Promise<boolean> {
    const v16 = this.#o.protocolOf(stationId) === 'ocpp1.6';
    const cleared = await this.#o.call(
      stationId,
      'ClearChargingProfile',
      v16
        ? { chargingProfilePurpose: 'ChargePointMaxProfile' }
        : { chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' } },
    );
    // Unknown: the station holds no such profile.
    if (cleared['status'] !== 'Accepted' && cleared['status'] !== 'Unknown') return false;
    if (v16) return true;
    const ref = { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'Enabled' } };
    const read = await this.#o.call(stationId, 'GetVariables', { getVariableData: [ref] });
    const result = (read['getVariableResult'] as Record<string, unknown>[] | undefined)?.[0];
    const status = result?.['attributeStatus'];
    // A station without the variable cannot turn smart charging off.
    if (status === 'UnknownComponent' || status === 'UnknownVariable') return true;
    if (status === 'Accepted' && result?.['attributeValue'] === 'true') return true;
    const set = await this.#o.call(stationId, 'SetVariables', {
      setVariableData: [{ ...ref, attributeValue: 'true' }],
    });
    const setResult = (set['setVariableResult'] as Record<string, unknown>[] | undefined)?.[0];
    return setResult?.['attributeStatus'] === 'Accepted';
  }
}
