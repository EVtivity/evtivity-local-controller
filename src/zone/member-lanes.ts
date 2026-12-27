// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * One serialized lane per member (the design plan,
 * section 3.2, "Per-member lane"; design change after the security review found four races of
 * one kind). Every operation that changes what a station holds or what the controller believes
 * about it runs in its member's lane, one at a time, and reads the current state when it runs:
 * the controller's own profile sends and clears, the pending clears of a member that left, the
 * CSMS calls the guard forwards, marker sets and releases, the takeover's reads and its
 * confirmation and release decisions, a leave and a rejoin.
 *
 * Priority (security review): a `high` operation (the controller's own sends, which lower a limit
 * or send the backstop, and its reads) runs before every queued `normal` one (CSMS forwards). It
 * never interrupts the operation running.
 *
 * Each lane has a generation. An operation that supersedes what a running read or loop learned
 * (a lifting forward, a marker set, a leave, a rejoin, a new connection) raises it inside its
 * operation. A long operation is a series of lane operations: it takes the generation when it
 * starts and runs each later step with `runIf`, which does nothing once a later operation raised
 * it. A lane operation never waits for anything that needs the same lane (the room of the one
 * limit path is waited for outside it), and the zone cycle never waits for a lane it does not
 * send on.
 */

export interface Lane {
  /** The generation when this operation started running. */
  readonly generation: number;
  /** Raises the member's generation: operations that took an older one are superseded. */
  bump(): void;
}

export type LanePriority = 'high' | 'normal';

/** A lane operation skipped because its lane did not free in time (`runOrSkip`). */
export class LaneBusyError extends Error {
  constructor(stationId: string) {
    super(`the lane of ${stationId} was busy`);
    this.name = 'LaneBusyError';
  }
}

interface Queued {
  priority: LanePriority;
  start: () => void;
}

export class MemberLanes {
  readonly #queues = new Map<string, Queued[]>();
  readonly #busy = new Set<string>();
  readonly #generations = new Map<string, number>();

  /** The member's current generation (taken by a long operation when it starts). */
  generation(stationId: string): number {
    return this.#generations.get(stationId) ?? 0;
  }

  /** Operations waiting in the member's lane (not counting the one running). */
  queued(stationId: string): number {
    return this.#queues.get(stationId)?.length ?? 0;
  }

  /**
   * Runs `op` in the member's lane: after the running one, `high` before every queued `normal`
   * one, otherwise in arrival order.
   */
  run<T>(
    stationId: string,
    op: (lane: Lane) => Promise<T>,
    priority: LanePriority = 'normal',
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        let result: Promise<T>;
        try {
          result = op({
            generation: this.generation(stationId),
            bump: () => {
              this.#generations.set(stationId, this.generation(stationId) + 1);
            },
          });
        } catch (err) {
          result = Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }
        result.then(resolve, reject).finally(() => {
          this.#next(stationId);
        });
      };
      const queue = this.#queues.get(stationId) ?? [];
      const entry: Queued = { priority, start };
      if (priority === 'high') {
        const firstNormal = queue.findIndex((q) => q.priority === 'normal');
        if (firstNormal < 0) queue.push(entry);
        else queue.splice(firstNormal, 0, entry);
      } else queue.push(entry);
      this.#queues.set(stationId, queue);
      if (!this.#busy.has(stationId)) this.#next(stationId);
    });
  }

  /**
   * Runs `op` in the lane only when its turn comes before `startBy` settles; otherwise it is
   * skipped and the call rejects with `LaneBusyError` (security review: the zone cycle never
   * waits behind a member's lane; a limit not sent counts as not answered, the safe side).
   */
  runOrSkip<T>(
    stationId: string,
    op: (lane: Lane) => Promise<T>,
    priority: LanePriority,
    startBy: Promise<void>,
  ): Promise<T> {
    let late = false;
    let started = false;
    return new Promise<T>((resolve, reject) => {
      // The caller learns at once that the lane was busy; the operation is skipped when its turn
      // comes later.
      void startBy.then(() => {
        if (started) return;
        late = true;
        reject(new LaneBusyError(stationId));
      });
      this.run(
        stationId,
        async (lane) => {
          if (late) return undefined;
          started = true;
          resolve(await op(lane));
          return undefined;
        },
        priority,
      ).catch(reject);
    });
  }

  /** Runs `op` in the lane only while the generation is still `generation` when its turn comes. */
  async runIf<T>(
    stationId: string,
    generation: number,
    op: (lane: Lane) => Promise<T>,
    priority: LanePriority = 'normal',
  ): Promise<{ ran: true; value: T } | { ran: false }> {
    return this.run(
      stationId,
      async (lane) =>
        lane.generation === generation
          ? { ran: true as const, value: await op(lane) }
          : { ran: false as const },
      priority,
    );
  }

  #next(stationId: string): void {
    const queue = this.#queues.get(stationId) ?? [];
    const head = queue.shift();
    if (head === undefined) {
      this.#busy.delete(stationId);
      this.#queues.delete(stationId);
      return;
    }
    this.#busy.add(stationId);
    head.start();
  }
}
