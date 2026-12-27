// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * The controller mode (Universal mode plan, section 4.1). Universal mode works with any OCPP CSMS
 * and takes its configuration from the admin page; EVtivity mode keeps the controller's own
 * connection to an EVtivity CSMS. The mode never switches by itself (U7): only the bootstrap file
 * or the operator on the admin page sets it, and a switch takes effect with a restart, so every
 * module runs in one mode for its whole life.
 */
export const CONTROLLER_MODES = ['universal', 'evtivity'] as const;
export type ControllerMode = (typeof CONTROLLER_MODES)[number];

/** Store key of the mode the operator chose (the only writer is `ModeStore.store`). */
export const MODE_KEY = 'lc:mode';

/** Where the mode persists: the device model's internal values (the encrypted store). */
export interface ModeStore {
  internal(key: `lc:${string}`): string | undefined;
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void>;
}

function isMode(value: string | undefined): value is ControllerMode {
  return value === 'universal' || value === 'evtivity';
}

/** Where the running mode came from, for the admin page and the startup line. */
export type ModeSource = 'bootstrap' | 'stored' | 'upgrade' | 'default';

/**
 * The mode of this run, decided once at start and never changed while the process runs.
 * `controllerMode()` is the one reader; a source guard fails on any other read of `lc:mode` or of
 * the bootstrap's `mode`.
 */
export class ModeState {
  readonly #mode: ControllerMode;
  readonly #source: ModeSource;
  readonly #store: ModeStore;

  private constructor(mode: ControllerMode, source: ModeSource, store: ModeStore) {
    this.#mode = mode;
    this.#source = source;
    this.#store = store;
  }

  /**
   * Decides the mode of this run:
   * - the bootstrap `mode`, when present, fixes it;
   * - a new `setup` of the bootstrap file decides it once (`decided`), over the stored one;
   * - else the stored mode;
   * - else (the first start of this version) a bootstrap file with the own connection's
   *   credentials (`security`) is an EVtivity install (owner decision D6): only EVtivity mode uses
   *   them, and every version from before the modes needed them. Any other start is Universal mode.
   *   What the store holds says nothing: both modes keep a member list.
   * The stamp is stored, so later data never flips the mode.
   */
  static async load(
    store: ModeStore,
    bootstrapMode: ControllerMode | undefined,
    bootstrapHasOwnCredentials = false,
    decided?: ControllerMode,
  ): Promise<ModeState> {
    if (bootstrapMode !== undefined) {
      // Remembered: a file that later leaves the mode out changes nothing.
      if (store.internal(MODE_KEY) !== bootstrapMode)
        await store.setInternal({ [MODE_KEY]: bootstrapMode });
      return new ModeState(bootstrapMode, 'bootstrap', store);
    }
    if (decided !== undefined) {
      await store.setInternal({ [MODE_KEY]: decided });
      return new ModeState(decided, 'stored', store);
    }
    const stored = store.internal(MODE_KEY);
    if (isMode(stored)) return new ModeState(stored, 'stored', store);
    const upgraded = bootstrapHasOwnCredentials;
    const mode: ControllerMode = upgraded ? 'evtivity' : 'universal';
    await store.setInternal({ [MODE_KEY]: mode });
    return new ModeState(mode, upgraded ? 'upgrade' : 'default', store);
  }

  /** The mode of this run. */
  controllerMode(): ControllerMode {
    return this.#mode;
  }

  source(): ModeSource {
    return this.#source;
  }

  /** True when the bootstrap file fixes the mode: the admin page cannot switch it. */
  fixedByBootstrap(): boolean {
    return this.#source === 'bootstrap';
  }

  /** The mode stored for the next start (after a switch), or the running one. */
  nextMode(): ControllerMode {
    const stored = this.#store.internal(MODE_KEY);
    return isMode(stored) ? stored : this.#mode;
  }

  /**
   * Stores the mode the next start runs in (a switch, section 4.4). Refused when the bootstrap
   * file fixes the mode. The caller restarts the controller once no member charges. `also`: what
   * the mode needs, stored in the same commit.
   */
  async storeNext(mode: ControllerMode, also: Record<`lc:${string}`, string> = {}): Promise<void> {
    if (this.fixedByBootstrap()) throw new Error('the bootstrap file fixes the mode');
    await this.#store.setInternal({ ...also, [MODE_KEY]: mode });
  }
}
