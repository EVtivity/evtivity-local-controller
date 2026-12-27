// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** The stored rows the offline authorization reads (the FULL connection). */
export interface AuthStore {
  getLocalListEntry(idToken: string): Promise<string | null>;
  getAuthCache(idToken: string): Promise<{
    idTokenInfo: string;
    expiresAt: number | null;
    updatedAt: number;
  } | null>;
}

/** The settings the offline authorization follows, read at each decision. */
export interface AuthSettings {
  /** `LocalController.Functions` contains LocalAuthorizationList (LC02.FR.110). */
  listActive(): boolean;
  /** `LocalController.Functions` contains AuthorizationCache (LC02.FR.020). */
  cacheActive(): boolean;
  /** `AuthCtrlr.OfflineTxForUnknownIdEnabled` (default false, I7). */
  unknownAllowed(): boolean;
  /** `AuthCacheCtrlr.LifeTime` in seconds: the age limit of a cache entry without its own expiry. */
  cacheLifetimeS(): number;
  /**
   * The local clock the store writes a cache entry's `updatedAt` with (the system clock): the
   * LifeTime age is measured on it, never on the CSMS-synced clock, so a clock offset or its
   * reset after a restart cannot stretch an entry's life (L4).
   */
  localNow(): number;
}

/** An offline decision for one idToken. */
export interface OfflineDecision {
  status: string;
  /** The idTokenInfo to answer with (2.x shape; the 1.6 answer takes only the status). */
  idTokenInfo: Record<string, unknown>;
  /**
   * True when the local list or a valid cache entry holds a status other than Accepted: the CSMS
   * itself refused this token, so a transaction with it must not go on (I7).
   */
  refused: boolean;
  source: 'list' | 'cache' | 'unknown';
}

/** The key of a 2.x idToken in the cache and the local list (`<type>:<idToken>`, LCD-16). */
export function tokenKey(token: { idToken: string; type: string }): string {
  return `${token.type}:${token.idToken}`;
}

/** The key of a 1.6 idTag in the cache (LCD-16). */
export function idTagKey(idTag: string): string {
  return `1.6:${idTag}`;
}

function parseInfo(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function idToken(value: unknown): { idToken: string; type: string } | null {
  if (typeof value !== 'object' || value === null) return null;
  const token = value as Record<string, unknown>;
  return typeof token['idToken'] === 'string' && typeof token['type'] === 'string'
    ? { idToken: token['idToken'], type: token['type'] }
    : null;
}

const STATUSES_16 = new Set(['Accepted', 'Blocked', 'Expired', 'Invalid', 'ConcurrentTx']);

/**
 * Offline authorization of the LC (LC.124, LC02.FR.030, LC02.FR.120, invariant I7): while the
 * CSMS is unreachable an idToken is accepted only from the CSMS-pushed local list or from a CSMS
 * reply in the shared cache that is still valid, and an unknown one only when the CSMS set
 * `OfflineTxForUnknownIdEnabled`. Order (C14.FR.03): the local list first, then the cache.
 * - A list entry counts with its status; an Accepted entry past its `cacheExpiryDateTime` is
 *   Expired.
 * - A cache entry counts while valid: until its `cacheExpiryDateTime`, or `AuthCacheCtrlr.LifeTime`
 *   after the CSMS last answered for it when the CSMS gave no expiry (never without a bound). An
 *   entry the CSMS limited to some EVSEs (`evseId`) is not used: its EVSE ids belong to the
 *   station that asked, and the cache is shared by every member (plan finding 11).
 * - A list entry the CSMS limited to some EVSEs (`evseId`) counts only as a refusal; an Accepted
 *   one is not used, for the same reason as a restricted cache entry (I3).
 * - Anything else is Unknown, refused unless unknown tokens are allowed.
 */
export class LocalAuthorizer {
  readonly #store: AuthStore;
  readonly #settings: AuthSettings;

  constructor(store: AuthStore, settings: AuthSettings) {
    this.#store = store;
    this.#settings = settings;
  }

  /** LC.124: the LC answers an Authorize itself only when it has a list, a cache or the option. */
  handles(): boolean {
    return (
      this.#settings.listActive() || this.#settings.cacheActive() || this.#settings.unknownAllowed()
    );
  }

  async decide(key: string, nowMs: number, withList: boolean): Promise<OfflineDecision> {
    if (withList && this.#settings.listActive()) {
      const entry = await this.#store.getLocalListEntry(key);
      const info = entry === null ? null : parseInfo(entry);
      if (info !== null && typeof info['status'] === 'string') {
        const expiry =
          typeof info['cacheExpiryDateTime'] === 'string'
            ? Date.parse(info['cacheExpiryDateTime'])
            : NaN;
        const status =
          info['status'] === 'Accepted' && !Number.isNaN(expiry) && expiry <= nowMs
            ? 'Expired'
            : info['status'];
        const restricted = Array.isArray(info['evseId']) && info['evseId'].length > 0;
        if (!(restricted && status === 'Accepted')) {
          return {
            status,
            idTokenInfo: { ...info, status },
            refused: status !== 'Accepted',
            source: 'list',
          };
        }
      }
    }
    if (this.#settings.cacheActive()) {
      const row = await this.#store.getAuthCache(key);
      const info = row === null ? null : parseInfo(row.idTokenInfo);
      if (row !== null && info !== null && typeof info['status'] === 'string') {
        // A CSMS expiry is CSMS time (nowMs); the LifeTime age is local time, as updatedAt (L4).
        const valid =
          row.expiresAt === null
            ? this.#settings.localNow() - row.updatedAt < this.#settings.cacheLifetimeS() * 1000
            : nowMs < row.expiresAt;
        const restricted = Array.isArray(info['evseId']) && info['evseId'].length > 0;
        if (valid && !restricted) {
          return {
            status: info['status'],
            idTokenInfo: info,
            refused: info['status'] !== 'Accepted',
            source: 'cache',
          };
        }
      }
    }
    const status = this.#settings.unknownAllowed() ? 'Accepted' : 'Unknown';
    return { status, idTokenInfo: { status }, refused: false, source: 'unknown' };
  }

  /**
   * The local AuthorizeResponse payload for a station request, or null when the LC does not
   * answer it (LC.125: no list, no cache, no unknown option; or a request it cannot read).
   */
  async authorizeResponse(
    protocol: string,
    request: Record<string, unknown>,
    nowMs: number,
  ): Promise<Record<string, unknown> | null> {
    if (!this.handles()) return null;
    if (protocol === 'ocpp1.6') {
      const idTag = request['idTag'];
      if (typeof idTag !== 'string') return null;
      // The local list holds 2.x idTokens with a type; a 1.6 idTag has none, so 1.6 members use
      // the cache entries of their own replies and the unknown option (LCD-48).
      const decision = await this.decide(idTagKey(idTag), nowMs, false);
      const status = STATUSES_16.has(decision.status) ? decision.status : 'Invalid';
      return { idTagInfo: { status } };
    }
    const token = idToken(request['idToken']);
    if (token === null) return null;
    const decision = await this.decide(tokenKey(token), nowMs, true);
    return { idTokenInfo: decision.idTokenInfo };
  }

  /**
   * For a queued TransactionEvent with an idToken (2.x): the idTokenInfo of a definite local
   * refusal (list or cache entry with a status other than Accepted), else null. The LC answers
   * such an event with it, so the station ends the transaction as it would on the CSMS's own
   * answer (E05), and a refused token never keeps charging offline (I7, LCD-46).
   */
  async transactionRefusal(
    payload: Record<string, unknown>,
    nowMs: number,
  ): Promise<Record<string, unknown> | null> {
    const token = idToken(payload['idToken']);
    if (token === null) return null;
    const decision = await this.decide(tokenKey(token), nowMs, true);
    return decision.refused ? decision.idTokenInfo : null;
  }
}

export const MODULE = 'auth';
