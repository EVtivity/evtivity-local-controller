// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, createHash } from 'node:crypto';
import type { Logger } from './logger.js';
import { UPLOAD_MAX_BYTES } from './server-certificate.js';

/**
 * Profile 3 members (the design plan): the station client CA
 * set, the member certificate rules and each member's security profile. `StationTrust` is the one
 * reader and writer of these store keys (state model, source guard in
 * test/guards/universal-guards.test.ts).
 */
export const STATION_CLIENT_CA_KEY = 'lc:stationClientCa';
export const MEMBER_CERT_RULES_KEY = 'lc:memberCertRules';
export const PROFILE3_MEMBERS_KEY = 'lc:profile3Members';

/** Most CA certificates in one bundle: the CA in use and the next one of a rollover, twice. */
export const MAX_CLIENT_CAS = 4;
/** Most denied certificate fingerprints. */
export const MAX_DENIED = 500;
/** The longest CSO name (the O RDN is at most 64 characters, RFC 5280 ub-organization-name). */
export const MAX_CSO_NAME = 64;

export interface CaInfo {
  subject: string;
  fingerprint256: string;
  validTo: string;
}

export type CaBundleCheck =
  { ok: true; pem: string; cas: CaInfo[] } | { ok: false; problem: string };

function pemCertificates(text: string): string[] {
  return text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
}

/** The fingerprint form the page and the deny list use: upper-case hex pairs with colons. */
export function normalizeFingerprint(text: string): string | null {
  const hex = text.replace(/[\s:]/g, '').toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hex)) return null;
  return (hex.match(/../g) ?? []).join(':');
}

function info(cert: X509Certificate): CaInfo {
  return { subject: cert.subject, fingerprint256: cert.fingerprint256, validTo: cert.validTo };
}

/**
 * Checks an uploaded station client CA bundle (safety spec, section 3.1): PEM, at most 64 KiB,
 * 1 to MAX_CLIENT_CAS certificates, each a CA (basicConstraints CA:TRUE) and valid now. One bad
 * certificate refuses the whole bundle. A CA without keyCertSign in its key usage admits no
 * member: OpenSSL refuses it as an issuer at the handshake and in `checkIssued`.
 */
export function checkClientCaBundle(pem: string, nowMs: number): CaBundleCheck {
  if (Buffer.byteLength(pem) > UPLOAD_MAX_BYTES)
    return { ok: false, problem: 'the file is larger than 64 KiB' };
  const blocks = pemCertificates(pem);
  if (blocks.length === 0) return { ok: false, problem: 'no PEM certificate found' };
  if (blocks.length > MAX_CLIENT_CAS)
    return { ok: false, problem: `at most ${String(MAX_CLIENT_CAS)} CA certificates` };
  const cas: X509Certificate[] = [];
  for (const block of blocks) {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(block);
    } catch {
      return { ok: false, problem: 'a certificate does not parse' };
    }
    if (!cert.ca) return { ok: false, problem: `${cert.subject} is not a CA certificate` };
    if (!(nowMs >= cert.validFromDate.getTime() && nowMs < cert.validToDate.getTime()))
      return { ok: false, problem: `${cert.subject} is not valid now` };
    cas.push(cert);
  }
  if (new Set(cas.map((c) => c.fingerprint256)).size !== cas.length)
    return { ok: false, problem: 'a CA certificate is listed twice' };
  return { ok: true, pem: cas.map((c) => c.toString()).join(''), cas: cas.map(info) };
}

/** The certificate rules the page sets: the CSO name (A00.FR.404) and the deny list. */
export interface MemberCertRules {
  /** Empty: no organization check. */
  csoName: string;
  /** Normalized SHA-256 fingerprints. */
  denied: string[];
}

export type RulesCheck = { ok: true; rules: MemberCertRules } | { ok: false; problem: string };

/** Checks the rules form: a printable CSO name and fingerprints of 32 bytes. */
export function checkMemberCertRules(csoName: string, deniedText: string): RulesCheck {
  const name = csoName.trim();
  if (name.length > MAX_CSO_NAME || !/^[\x20-\x7e]*$/.test(name))
    return { ok: false, problem: 'the CSO name must be printable ASCII, at most 64 characters' };
  const denied: string[] = [];
  for (const line of deniedText.split('\n').map((l) => l.trim())) {
    if (line === '') continue;
    const fp = normalizeFingerprint(line);
    if (fp === null)
      return { ok: false, problem: `not a SHA-256 fingerprint: ${line.slice(0, 80)}` };
    if (!denied.includes(fp)) denied.push(fp);
  }
  if (denied.length > MAX_DENIED)
    return { ok: false, problem: `at most ${String(MAX_DENIED)} denied certificates` };
  return { ok: true, rules: { csoName: name, denied } };
}

/** What the admission decision reads (section 5, state model). */
export interface TrustView {
  /** The CA set member certificates must chain to; empty: no certificate counts. */
  cas: X509Certificate[];
  csoName: string;
  denied: ReadonlySet<string>;
  profileOf(stationId: string): 2 | 3;
  /**
   * The common names a certificate of a member may have: one per certificate that counts (a renewal
   * may carry the other allowed name). Without those another member has too.
   */
  namesOf(stationId: string): ReadonlySet<string>;
  /** Members the CSMS blocked: no credential signs them in, also while the CSMS is away. */
  blocked: ReadonlySet<string>;
  /** EVtivity mode: the CSMS knows the profile of each member and decides about its password. */
  csmsDecides: boolean;
  /** SHA-256 of the authorities of the CSMS, whose certificates it signed itself. */
  csmsAuthorities: ReadonlySet<string>;
}

export interface TrustStore {
  internal(key: `lc:${string}`): string | undefined;
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void>;
}

/** The list the CSMS sends in EVtivity mode (DataTransfer `StationTrust`), as received. */
export const CSMS_TRUST_KEY = 'lc:csmsStationTrust';
/** The same list again, written in the same commit: one readable copy is enough (safety rule S23). */
export const CSMS_TRUST_COPY_KEY = 'lc:csmsStationTrustCopy';
/**
 * Stored in the place of a list that is out of date: the CSMS sent one before, and may have revoked a
 * certificate since. Not the same as no list, which a CSMS that sends none has for good.
 */
export const OUTDATED_LIST = 'outdated';
/**
 * The members the last list blocked, written in the same commit as it. A list that is outdated or does
 * not read admits no certificate, but passwords go on, so who is blocked must outlive the list: until
 * the next one says otherwise (safety rule S28).
 */
export const CSMS_BLOCKED_KEY = 'lc:csmsBlocked';
export const STATION_TRUST_MESSAGE_ID = 'StationTrust';
/** Most authorities, certificates above them, names of a member and revoked certificates. */
const MAX_LIST_CAS = 20;
// The CSMS stores up to 5 above each authority. One list too long is refused as a whole.
const MAX_LIST_CHAIN = 5 * MAX_LIST_CAS;
const MAX_NAMES = 20;
const MAX_REVOKED = 5000;

interface CsmsTrustList {
  authorities: X509Certificate[];
  /**
   * The certificates above the authorities. Only the TLS check needs them: it ends a path at a
   * self-signed certificate alone. Never an authority whose certificates count, or every other
   * authority below the same root would count too.
   */
  chain: X509Certificate[];
  /** Members with a certificate that has another name than their id: all names that count. */
  names: ReadonlyMap<string, readonly string[]>;
  revoked: string[];
  blocked: string[];
}

/** Every one a CA; null when one is not or does not parse. */
function caCertificates(pems: unknown, most: number): X509Certificate[] | null {
  if (!Array.isArray(pems) || pems.length > most) return null;
  const cas: X509Certificate[] = [];
  for (const pem of pems as unknown[]) {
    try {
      const cert = new X509Certificate(String(pem));
      if (!cert.ca) return null;
      cas.push(cert);
    } catch {
      return null;
    }
  }
  return cas;
}

const isName = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** Reads a list; null when any part of it is not valid. */
export function parseCsmsTrust(data: unknown): CsmsTrustList | null {
  const list = (data ?? {}) as Partial<Record<keyof CsmsTrustList | 'schemaVersion', unknown>>;
  if (list.schemaVersion !== 1) return null;
  const { names, revoked, blocked } = list;
  const authorities = caCertificates(list.authorities, MAX_LIST_CAS);
  const chain = caCertificates(list.chain, MAX_LIST_CHAIN);
  if (authorities === null || chain === null) return null;
  if (!Array.isArray(names) || !Array.isArray(revoked) || revoked.length > MAX_REVOKED) return null;
  if (!Array.isArray(blocked) || !blocked.every(isName)) return null;
  const named = new Map<string, readonly string[]>();
  for (const entry of names as unknown[]) {
    const { stationId, names: own } = (entry ?? {}) as { stationId?: unknown; names?: unknown };
    if (!isName(stationId) || !Array.isArray(own)) return null;
    if (own.length === 0 || own.length > MAX_NAMES || !own.every(isName)) return null;
    named.set(stationId, own);
  }
  const denied = (revoked as unknown[]).map((text) => normalizeFingerprint(String(text)));
  if (denied.includes(null)) return null;
  return {
    authorities,
    chain,
    names: named,
    revoked: denied.filter((fp) => fp !== null),
    blocked,
  };
}

const NO_RULES: MemberCertRules = { csoName: '', denied: [] };

/**
 * The one reader of the station client CA (`stationClientCa()`), the member certificate rules
 * and the member profiles, and their one writer. The bootstrap CA wins over the stored one.
 * Every unreadable value fails closed: an unreadable CA or rules leave no CA (no certificate
 * counts), and an unreadable profile list sets '*': every member is profile 3 (no password
 * counts) until the page stores a list again.
 */
export class StationTrust {
  readonly #store: TrustStore;
  readonly #bootstrapCa: string | undefined;
  readonly #csoName: (() => string) | undefined;
  readonly #logger: Logger;
  readonly #listeners: (() => void)[] = [];
  #cas: X509Certificate[] = [];
  #rules: MemberCertRules = NO_RULES;
  #profile3 = new Set<string>();
  #unreadable: string[] = [];
  /**
   * Null: none was ever sent. `outdated`, `unreadable`: one was, and no certificate counts until the
   * next one arrives, also none of the authority in the bootstrap file.
   */
  #fromCsms: CsmsTrustList | 'outdated' | 'unreadable' | null = null;
  /** Whom the CSMS blocked, whatever became of its list. */
  #blocked: ReadonlySet<string> = new Set();
  readonly #readsCsms: boolean;
  readonly #members: () => readonly string[];

  /**
   * `csoName`: EVtivity mode's CSO name source, the variable the CSMS sets
   * (`EVtivityLocalController.StationCertificateOrganization`, safety spec O3); it wins over the
   * stored rules. Universal mode leaves it out: the page's rules decide.
   */
  constructor(o: {
    store: TrustStore;
    bootstrapCa?: string;
    csoName?: () => string;
    /** EVtivity mode: the CSMS sends the authorities (safety rule S21). */
    fromCsms?: boolean;
    /** The members now, whose identities are names too. */
    members?: () => readonly string[];
    logger: Logger;
  }) {
    this.#readsCsms = o.fromCsms === true;
    this.#members = o.members ?? (() => []);
    this.#store = o.store;
    this.#bootstrapCa = o.bootstrapCa;
    this.#csoName = o.csoName;
    this.#logger = o.logger;
    this.#load();
  }

  #load(): void {
    const problems: string[] = [];
    const caText = this.#bootstrapCa ?? this.#store.internal(STATION_CLIENT_CA_KEY);
    let cas: X509Certificate[] = [];
    if (caText !== undefined && caText !== '') {
      try {
        cas = pemCertificates(caText).map((pem) => new X509Certificate(pem));
      } catch {
        // fail-closed: an unreadable CA set admits no certificate.
        cas = [];
        problems.push('station client CA unreadable');
      }
    }
    this.#cas = cas;
    const rulesText = this.#store.internal(MEMBER_CERT_RULES_KEY);
    if (rulesText !== undefined && rulesText !== '') {
      try {
        const parsed = JSON.parse(rulesText) as Partial<MemberCertRules>;
        if (typeof parsed.csoName !== 'string' || !Array.isArray(parsed.denied))
          throw new Error('shape');
        this.#rules = { csoName: parsed.csoName, denied: parsed.denied.map(String) };
      } catch {
        // fail-closed: unreadable rules admit no certificate (the CA set is dropped).
        this.#cas = [];
        problems.push('member certificate rules unreadable');
      }
    }
    const profileText = this.#store.internal(PROFILE3_MEMBERS_KEY);
    if (profileText !== undefined && profileText !== '') {
      try {
        const parsed = JSON.parse(profileText) as unknown;
        if (!Array.isArray(parsed) || !parsed.every((s) => typeof s === 'string'))
          throw new Error('shape');
        this.#profile3 = new Set(parsed);
      } catch {
        // fail-closed: an unreadable profile list admits no password from anyone it may name
        // (passwords are refused until the page stores a list again).
        this.#profile3 = new Set(['*']);
        problems.push('member profiles unreadable');
      }
    }
    this.#fromCsms = this.#readsCsms ? this.#storedList() : null;
    if (this.#fromCsms === 'unreadable') problems.push('authorities of the CSMS unreadable');
    if (this.#fromCsms === 'outdated')
      problems.push('waiting for the list of the CSMS: its last one is outdated');
    this.#blocked = new Set(this.#readsCsms ? this.#blockedNow(problems) : []);
    this.#unreadable = problems;
    for (const p of problems) this.#logger.error({ problem: p }, 'profile 3 settings unreadable');
  }

  /**
   * The station client CA PEM for the TLS context, or undefined for none: the authorities that count
   * and, for the path alone, the certificates above them. `view().cas` decides which certificate
   * counts.
   */
  stationClientCa(): string | undefined {
    const cas = this.#all();
    if (cas.length === 0) return undefined;
    const above = typeof this.#fromCsms === 'string' ? [] : (this.#fromCsms?.chain ?? []);
    return [...new Set([...cas, ...above].map((c) => c.toString()))].join('');
  }

  /** The list the CSMS sent last, from either copy. */
  #storedList(): CsmsTrustList | 'outdated' | 'unreadable' | null {
    const copies = [CSMS_TRUST_KEY, CSMS_TRUST_COPY_KEY] as const;
    const texts = copies.map((key) => this.#store.internal(key) ?? '').filter((t) => t !== '');
    if (texts.includes(OUTDATED_LIST)) return 'outdated';
    for (const text of texts) {
      try {
        const list = parseCsmsTrust(JSON.parse(text));
        if (list !== null) return list;
      } catch {
        // The other copy may read.
      }
    }
    return texts.length === 0 ? null : 'unreadable';
  }

  #blockedNow(problems: string[]): readonly string[] {
    if (this.#fromCsms !== null && typeof this.#fromCsms !== 'string')
      return this.#fromCsms.blocked;
    const text = this.#store.internal(CSMS_BLOCKED_KEY) ?? '';
    if (text === '') return [];
    try {
      const ids = JSON.parse(text) as unknown;
      if (Array.isArray(ids) && ids.every(isName)) return ids;
    } catch {
      // Said below.
    }
    // Neither the list nor this reads. The others keep charging: a blocked member has no cached
    // password any more (it went when the list came), and no certificate counts.
    problems.push('blocked stations of the CSMS unreadable');
    return [];
  }

  /**
   * Every CA whose certificates count now: those of this controller, then those the CSMS named. None
   * while the list of the CSMS is outdated or does not read: it also says which ones are revoked.
   */
  #all(): X509Certificate[] {
    if (typeof this.#fromCsms === 'string') return [];
    const own = new Set(this.#cas.map((c) => c.fingerprint256));
    const more = this.#fromCsms?.authorities.filter((c) => !own.has(c.fingerprint256)) ?? [];
    return [...this.#cas, ...more];
  }

  /**
   * Stores the list the CSMS sent (EVtivity mode): it replaces the one before. False when it is not
   * valid; the one before then stays.
   */
  async setFromCsms(data: unknown): Promise<boolean> {
    const list = this.#readsCsms ? parseCsmsTrust(data) : null;
    if (list === null) return false;
    const text = JSON.stringify(data);
    await this.#write({
      [CSMS_TRUST_KEY]: text,
      [CSMS_TRUST_COPY_KEY]: text,
      [CSMS_BLOCKED_KEY]: list.blocked.length === 0 ? '' : JSON.stringify(list.blocked),
    });
    return true;
  }

  /** Where the CA set comes from. */
  caSource(): 'bootstrap' | 'store' | 'csms' | 'none' {
    if (this.#bootstrapCa !== undefined) return 'bootstrap';
    if (this.#cas.length > 0) return 'store';
    return this.#all().length === 0 ? 'none' : 'csms';
  }

  view(): TrustView {
    const profile3 = this.#profile3;
    const list = typeof this.#fromCsms === 'string' ? null : this.#fromCsms;
    const members = this.#members();
    const listed = (id: string): readonly string[] => list?.names.get(id) ?? [id];
    const namesOf = (id: string): ReadonlySet<string> => {
      const others = new Set([...members, ...(list?.names.keys() ?? [])]);
      others.delete(id);
      const taken = new Set([...others].flatMap(listed));
      return new Set(listed(id).filter((name) => !taken.has(name)));
    };
    return {
      cas: this.#all(),
      csoName: this.rules().csoName,
      denied: new Set([...this.#rules.denied, ...(list?.revoked ?? [])]),
      profileOf: (id) => (profile3.has(id) || profile3.has('*') ? 3 : 2),
      namesOf,
      blocked: this.#blocked,
      csmsDecides: this.#readsCsms,
      csmsAuthorities: new Set(list?.authorities.map((ca) => ca.fingerprint256)),
    };
  }

  /** Whom the controller trusts for station certificates now, wherever it comes from. */
  cas(): CaInfo[] {
    return this.#all().map(info);
  }

  rules(): MemberCertRules {
    return this.#csoName === undefined ? this.#rules : { ...this.#rules, csoName: this.#csoName() };
  }

  /** The CSO name source changed (EVtivity mode): the listeners recheck the open connections. */
  csoNameChanged(): void {
    for (const l of this.#listeners) l();
  }

  /**
   * True when a new profile 3 list differs from the enforced one: the raw set (with the '*' of
   * an unreadable list) or any unreadable stored value counts as different, so the change always
   * needs the password then (security check finding).
   */
  profile3Changes(ids: readonly string[]): boolean {
    if (this.#unreadable.length > 0 || this.#profile3.has('*')) return true;
    const next = new Set(ids);
    return next.size !== this.#profile3.size || [...next].some((id) => !this.#profile3.has(id));
  }

  profile3Members(): string[] {
    return [...this.#profile3].filter((id) => id !== '*').sort();
  }

  /**
   * The edit counter of the profile 3 settings: every Certificate page form carries it, and a
   * form opened before the last change is refused (two uploads at once, failure table).
   */
  version(): string {
    return createHash('sha256')
      .update(
        JSON.stringify([
          this.#store.internal(STATION_CLIENT_CA_KEY) ?? '',
          this.#store.internal(MEMBER_CERT_RULES_KEY) ?? '',
          this.#store.internal(PROFILE3_MEMBERS_KEY) ?? '',
        ]),
      )
      .digest('hex')
      .slice(0, 16);
  }

  /** Problems of the stored values, for the Status page. */
  problems(): string[] {
    return this.#unreadable;
  }

  onChange(listener: () => void): void {
    this.#listeners.push(listener);
  }

  async #write(entries: Record<`lc:${string}`, string>): Promise<void> {
    await this.#store.setInternal(entries);
    this.#load();
    for (const l of this.#listeners) l();
  }

  /** Stores a checked bundle (store before apply); refused while the bootstrap sets the CA. */
  async setCas(pem: string): Promise<string | null> {
    if (this.#bootstrapCa !== undefined) return 'the bootstrap file sets the station client CA';
    await this.#write({ [STATION_CLIENT_CA_KEY]: pem });
    return null;
  }

  async removeCas(): Promise<string | null> {
    if (this.#bootstrapCa !== undefined) return 'the bootstrap file sets the station client CA';
    await this.#write({ [STATION_CLIENT_CA_KEY]: '' });
    return null;
  }

  async setRules(rules: MemberCertRules): Promise<void> {
    await this.#write({ [MEMBER_CERT_RULES_KEY]: JSON.stringify(rules) });
  }

  async setProfile3Members(ids: string[]): Promise<void> {
    await this.#write({ [PROFILE3_MEMBERS_KEY]: JSON.stringify([...new Set(ids)].sort()) });
  }
}
