// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CsmsStatus } from '../csms-link/reachability.js';
import type { Logger } from '../lib/logger.js';
import type { CaInfo, MemberCertRules } from '../lib/station-trust.js';
import type { ControllerMode } from '../mode/index.js';
import type { AuditRow, HeldSummary } from '../store/core.js';
import { ADMIN_USER, type AdminAuth, type AdminSession } from './auth.js';
import {
  LayoutEditError,
  applyLayoutEdit,
  renderLayoutEditor,
  type LayoutDraft,
} from './layout-editor.js';
import {
  BodyTooLargeError,
  LOGO_PATH,
  SESSION_COOKIE,
  STYLESHEET_PATH,
  cookie,
  readForm,
  redirect,
  securityHeaders,
  sendHtml,
} from './http.js';
import { LOGO_SVG } from './logo.js';
import { ADMIN_CSS } from './style.js';
import {
  Forms,
  REQUIRED_NOTE,
  admissionLabel,
  badge,
  banner,
  card,
  emptyState,
  grid,
  hint,
  link,
  modeLabel,
  mono,
  note,
  p,
  page,
  table,
  tiles,
  type Content,
  type FieldOptions,
  type Html,
  type PageFrame,
} from './ui.js';

/** What the admin page reads and changes; the controller implements it (plan 5.4). */
export interface AdminActions {
  mode(): { running: ControllerMode; next: ControllerMode; fixed: boolean };
  status(): Record<string, string>;
  /** The figures of the Status page summary. */
  overview(): {
    csms: CsmsStatus;
    admitted: number;
    connected: number;
    budgetKw: number;
    queued: number;
    /** Station certificates that expired or expire soon: the stations then cannot connect. */
    certificateWarnings: string[];
  };
  /** "on" or "off": the panel layout in Universal mode, the CSMS in EVtivity mode. */
  powerSharing(): string;
  /** `url` is the CSMS of this run, `next` the saved one that applies after a restart. */
  csms(): { url: string | null; next: string | null; fromBootstrap: boolean };
  setCsms(url: string, caPem: string): Promise<string | null>;
  members(): { admission: string; list: string[]; open: boolean; profile3: string[] };
  /** `profile3`: the members that sign in only with a client certificate (D2). */
  setMembers(list: string[], open: boolean, profile3?: string[]): Promise<string | null>;
  /** True when this profile 3 list is not the enforced one (the change needs the password). */
  profile3Changes(ids: string[]): boolean;
  layoutDraft(): LayoutDraft | null;
  layoutStatus(): { active: boolean; problems: string[] };
  /** Stores the draft; it becomes the zone when it compiles. Returns the compile problems. */
  saveLayoutDraft(draft: LayoutDraft, version: number): Promise<string[]>;
  /** The layout's edit counter; every layout form carries it (review M3). */
  layoutVersion(): number;
  /** Imports a layout as JSON (the draft). */
  setLayout(json: string, version: number): Promise<string[]>;
  /** Removes the layout: power sharing then holds every member at 0 kW (U2 to U4). */
  removeLayout(version: number): Promise<string[]>;
  /** Drops a CSMS budget kept from EVtivity mode: the panel capacity bounds the zone (U3). */
  clearBudgetCap(): Promise<void>;
  setServerTls(certPem: string, keyPem: string, passphrase: string): Promise<string | null>;
  /** The RSA slot (A00.FR.421): an RSA pair served beside the first one. */
  setServerTlsRsa(certPem: string, keyPem: string, passphrase: string): Promise<string | null>;
  removeServerTlsRsa(): Promise<string | null>;
  /** What the station port serves now, one pair per key type. */
  servedServerPairs(): { type: string; subject: string; validTo: string }[];
  /** True while the RSA slot holds an upload. */
  hasServerTlsRsa(): boolean;
  /** Profile 3 members (profile 3 plan): what the Certificate page shows. */
  stationSecurity(): {
    /** Every Certificate page form carries it; a stale one is refused. */
    version: string;
    caSource: 'bootstrap' | 'store' | 'none';
    cas: CaInfo[];
    rules: MemberCertRules;
    client: { subject: string; validTo: string } | null;
    clientFromBootstrap: boolean;
    problems: string[];
  };
  setClientCa(pem: string, version: string): Promise<string | null>;
  removeClientCa(version: string): Promise<string | null>;
  setControllerClient(
    certPem: string,
    keyPem: string,
    passphrase: string,
    version: string,
  ): Promise<string | null>;
  setCertRules(csoName: string, denied: string, version: string): Promise<string | null>;
  offline(): Record<string, string>;
  setOffline(values: Record<string, string>): Promise<string[]>;
  held(): Promise<HeldSummary[]>;
  retryHeld(stationId: string | null): Promise<number>;
  /** `delivered` makes the exported messages deletable: called once the file went out. */
  exportHeld(): Promise<{ file: unknown; delivered: () => void }>;
  /** How many messages the last export holds that were not deleted yet. */
  exportedHeld(): number;
  /** Deletes the messages of the last export; resolves with how many went. */
  deleteExportedHeld(): Promise<number>;
  /** `problem` says why a request was refused, when its status does not. */
  requestUpdate(
    location: string,
    force: boolean,
  ): Promise<{ accepted: boolean; status: string; problem: string | null }>;
  switchMode(mode: ControllerMode, force: boolean): Promise<string | null>;
  audit(limit: number, kind?: 'change' | 'attempt'): Promise<AuditRow[]>;
  appendAudit(
    row: { address: string; account: string; event: string; detail: string },
    kind?: 'change' | 'attempt',
  ): Promise<void>;
}

const NO_YES = [
  ['false', 'No'],
  ['true', 'Yes'],
] as const;

/** The offline settings in plain words (component.variable, as the actions name them). */
const OFFLINE_FIELDS: Record<string, { label: string } & FieldOptions> = {
  'LocalController.Functions': {
    label: 'Controller functions',
    hint: 'Comma separated: Proxy, AuthorizationCache, LocalAuthorizationList, LocalLoadBalancing.',
  },
  'LocalController.AcceptConnectionWithoutAuthentication': {
    label: 'Accept stations without authentication',
    options: NO_YES,
  },
  'LocalController.LocalBootNotificationResponse': {
    label: 'Boot answer while the CSMS is unreachable',
    options: [
      ['Pending', 'Pending'],
      ['Accepted', 'Accepted'],
      ['Rejected', 'Rejected'],
    ],
    hint: 'Accepted only with a local list or cache.',
  },
  'LocalController.CredentialsCacheLifeTime': {
    label: 'Credentials cache lifetime',
    unit: 'seconds',
    type: 'number',
    step: 1,
    min: 60,
  },
  'AuthCtrlr.OfflineTxForUnknownIdEnabled': {
    label: 'Allow offline charging for unknown RFID cards',
    options: NO_YES,
  },
};

/** Settings pages: Universal mode only. EVtivity mode shows them read-only (decision D2): hidden. */
const UNIVERSAL_ONLY = new Set([
  '/held/retry',
  '/layout.json',
  '/layout/top',
  '/layout/node',
  '/layout/node/add',
  '/layout/node/remove',
  '/layout/station',
  '/layout/station/remove',
  '/layout/remove',
  '/csms',
  '/members',
  '/layout',
  '/offline',
  '/certificate',
  '/certificate/rsa',
  '/certificate/rsa/remove',
  '/certificate/client-ca',
  '/certificate/client-ca/remove',
  '/certificate/client',
  '/certificate/rules',
  '/updates',
  '/budget',
]);

const CSMS_BADGES = {
  online: badge('Online', 'ok'),
  offline: badge('Offline', 'bad'),
  waiting: badge('Waiting for a station', 'info'),
} as const;

const AFTER_RESTART = badge('Applies after a restart', 'warn');
const FROM_BOOTSTRAP = p(badge('Set by the bootstrap file', 'info'));

/** The certificate chain, private key and passphrase fields of an upload, then the password. */
const keyPairFields = (
  f: Forms,
  chain: { label: string; hint: string },
  key: { label: string; hint: string } = { label: 'Private key', hint: 'PEM.' },
): Html =>
  grid(
    f.field(chain.label, 'cert', { textarea: true, required: true, hint: chain.hint }),
    f.field(key.label, 'key', { textarea: true, required: true, hint: key.hint }),
    f.password('Key passphrase', 'passphrase', {
      required: false,
      autocomplete: 'off',
      hint: 'Only when the key is encrypted.',
    }),
    adminPassword(f),
  );

const adminPassword = (f: Forms, label = 'Admin password'): Html =>
  f.password(label, 'password', { hint: 'This change needs the password again.' });

/** A certificate subject on one line. */
const subjectLine = (subject: string): string => subject.replace(/\n/g, ', ');

export interface AdminServerOptions {
  host: string;
  port: number;
  tls: { cert: string; key: string; passphrase?: string };
  auth: AdminAuth;
  actions: AdminActions;
  logger: Logger;
  /** The controller's identity, shown in the header of every signed-in page. */
  identity: string;
  /** The clock of the attempt windows. */
  now: () => number;
}

/** One attempt row per address in this window (review M4). */
export const ATTEMPT_WINDOW_MS = 10 * 60_000;

/**
 * The admin page (Universal mode plan 5.4): its own HTTPS listener, server-rendered HTML with no
 * script, a POST with the session's CSRF token and a matching Origin for every change, and an
 * audit row written before every change applies (U8).
 */
export class AdminServer {
  readonly #o: AdminServerOptions;
  readonly #server: Server;
  /** Per address: the window of the last written attempt row and the attempts not written. */
  readonly #attempts = new Map<string, { startedAtMs: number; suppressed: number }>();

  constructor(options: AdminServerOptions) {
    this.#o = options;
    this.#server = createServer(
      {
        cert: options.tls.cert,
        key: options.tls.key,
        ...(options.tls.passphrase === undefined ? {} : { passphrase: options.tls.passphrase }),
        minVersion: 'TLSv1.2',
      },
      (req, res) => {
        this.#handle(req, res).catch((err: unknown) => {
          if (err instanceof BodyTooLargeError) {
            sendMessage(res, 413, 'Too Large', 'The form is too large.');
            return;
          }
          this.#o.logger.error({ err }, 'admin page request failed');
          if (!res.headersSent) sendMessage(res, 500, 'Error', 'The request failed.');
        });
      },
    );
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(this.#o.port, this.#o.host, () => {
        this.#server.off('error', reject);
        resolve();
      });
    });
    return (this.#server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.#server.close(() => {
        resolve();
      });
    });
  }

  setTls(tls: { cert: string; key: string; passphrase?: string }): void {
    this.#server.setSecureContext({ ...tls, minVersion: 'TLSv1.2' });
  }

  async #audit(
    req: IncomingMessage,
    account: string,
    event: string,
    detail: string,
  ): Promise<void> {
    await this.#o.actions.appendAudit({ address: address(req), account, event, detail });
  }

  /**
   * A failed or throttled sign-in or setup (review M4): one row per address and window in the
   * attempt log, apart from the change log; the next window's row counts the ones not written.
   */
  async #attempt(req: IncomingMessage, event: string, detail: string): Promise<void> {
    const from = address(req);
    const now = this.#o.now();
    const window = this.#attempts.get(from);
    if (window !== undefined && now - window.startedAtMs < ATTEMPT_WINDOW_MS) {
      window.suppressed++;
      return;
    }
    const earlier = window?.suppressed ?? 0;
    this.#attempts.set(from, { startedAtMs: now, suppressed: 0 });
    if (this.#attempts.size > 10_000) this.#attempts.clear();
    const note = earlier > 0 ? ` (${String(earlier)} more in the window before, not written)` : '';
    await this.#o.actions.appendAudit(
      { address: from, account: '', event, detail: `${detail}${note}` },
      'attempt',
    );
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://admin.invalid');
    const path = url.pathname;
    const { auth, actions } = this.#o;
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.writeHead(405, securityHeaders()).end();
      return;
    }
    if (req.method === 'GET' && path === LOGO_PATH) {
      res.writeHead(200, { ...securityHeaders(), 'content-type': 'image/svg+xml' });
      res.end(LOGO_SVG);
      return;
    }
    if (req.method === 'GET' && path === STYLESHEET_PATH) {
      // The stylesheet is the same for everyone and holds no data: the sign-in page needs it too.
      res.writeHead(200, { ...securityHeaders(), 'content-type': 'text/css; charset=utf-8' });
      res.end(ADMIN_CSS);
      return;
    }
    if (req.method === 'POST' && !sameOrigin(req)) {
      sendMessage(res, 403, 'Refused', 'The request came from another site.');
      return;
    }
    if (!auth.hasAccount()) {
      await this.#firstRun(req, res, path);
      return;
    }
    if (path === '/sign-in') {
      await this.#signIn(req, res);
      return;
    }
    const token = cookie(req, SESSION_COOKIE);
    const session = auth.session(token);
    if (session === null) {
      if (req.method === 'POST') {
        sendMessage(res, 403, 'Signed Out', 'Sign in again.');
        return;
      }
      redirect(res, '/sign-in');
      return;
    }
    let body: URLSearchParams = new URLSearchParams();
    if (req.method === 'POST') {
      body = await readForm(req);
      if (!sameToken(body.get('csrf') ?? '', session.csrf)) {
        sendMessage(res, 403, 'Refused', 'The form is out of date. Open the page again.');
        return;
      }
    }
    const universal = actions.mode().running === 'universal';
    if (!universal && UNIVERSAL_ONLY.has(path)) {
      sendMessage(
        res,
        404,
        'Not Found',
        'The CSMS sets this in EVtivity mode.',
        this.#frame(path, session),
      );
      return;
    }
    if (path === '/sign-out' && req.method === 'POST') {
      await this.#audit(req, session.account, 'sign_out', '');
      auth.signOut(token);
      redirect(res, '/sign-in', {
        'set-cookie': `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`,
      });
      return;
    }
    if (req.method === 'POST') {
      await this.#post(req, res, path, body, session, token);
      return;
    }
    await this.#get(res, path, session, universal);
  }

  async #firstRun(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (req.method === 'POST' && path === '/setup') {
      const body = await readForm(req);
      const result = await this.#o.auth.setup(body.get('code') ?? '', body.get('password') ?? '');
      if (result === 'ok') {
        await this.#audit(req, ADMIN_USER, 'setup', 'first-run code used');
        redirect(res, '/sign-in');
        return;
      }
      await this.#attempt(req, 'setup_failed', typeof result === 'string' ? result : 'password');
      sendHtml(
        res,
        400,
        this.#setupPage(
          typeof result === 'string'
            ? { field: 'code', message: 'The first-run code is not valid.' }
            : { field: 'password', message: `The password is too weak: ${result.problem}.` },
        ),
      );
      return;
    }
    sendHtml(res, 200, this.#setupPage(null));
  }

  #setupPage(error: { field: 'code' | 'password'; message: string } | null): Html {
    const f = new Forms(null);
    const at = (field: 'code' | 'password'): string | null =>
      error?.field === field ? error.message : null;
    return page(
      'Set Up the Local Controller',
      [
        p(
          'Enter the first-run code from the file the controller wrote on the gateway (admin-first-run-code next to its store) and choose the admin password.',
        ),
        REQUIRED_NOTE,
        f.form('/setup', 'Set Up', [
          f.field('First-run code', 'code', {
            required: true,
            autocomplete: 'off',
            error: at('code'),
          }),
          f.password('Admin password', 'password', {
            autocomplete: 'new-password',
            minlength: 12,
            hint: 'At least 12 characters.',
            error: at('password'),
          }),
        ]),
      ],
      null,
    );
  }

  async #signIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'POST') {
      const body = await readForm(req);
      const user = body.get('user') ?? '';
      const result = await this.#o.auth.signIn(user, body.get('password') ?? '', address(req));
      if (result.ok) {
        await this.#audit(req, user, 'sign_in', '');
        redirect(res, '/', {
          'set-cookie': `${SESSION_COOKIE}=${result.token}; Path=/; Secure; HttpOnly; SameSite=Strict`,
        });
        return;
      }
      await this.#attempt(req, 'sign_in_failed', result.reason);
      const message =
        result.reason === 'wait'
          ? `Too many attempts. Try again in ${String(Math.ceil((result.retryAfterMs ?? 0) / 1000))} seconds.`
          : 'The name or password is wrong.';
      sendHtml(res, result.reason === 'wait' ? 429 : 401, this.#signInPage(message));
      return;
    }
    sendHtml(res, 200, this.#signInPage(null));
  }

  #signInPage(error: string | null): Html {
    const f = new Forms(null);
    // One message for a wrong name and a wrong password alike: it belongs to the whole form.
    return page(
      'Sign In',
      [
        error !== null && banner('bad', error),
        f.form('/sign-in', 'Sign In', [
          f.field('Name', 'user', { value: 'admin', required: true, autocomplete: 'username' }),
          f.password('Password'),
        ]),
      ],
      null,
    );
  }

  /** The header and nav of a signed-in page. */
  #frame(path: string, session: AdminSession): PageFrame {
    const running = this.#o.actions.mode().running;
    return {
      path,
      identity: this.#o.identity,
      mode: modeLabel(running),
      universal: running === 'universal',
      csrf: session.csrf,
    };
  }

  async #get(
    res: ServerResponse,
    path: string,
    session: AdminSession,
    universal: boolean,
  ): Promise<void> {
    if (path === '/layout.json') {
      res.writeHead(200, {
        ...securityHeaders(),
        'content-type': 'application/json',
        'content-disposition': 'attachment; filename="layout.json"',
      });
      res.end(JSON.stringify(this.#o.actions.layoutDraft(), null, 2));
      return;
    }
    await this.#show(res, 200, path, session, universal, null);
  }

  /** Sends one page, with a banner above it (the result of a save) when there is one. */
  async #show(
    res: ServerResponse,
    status: number,
    path: string,
    session: AdminSession,
    universal: boolean,
    notice: Content,
  ): Promise<void> {
    const view = await this.#view(path, session, universal);
    if (view === null) {
      sendMessage(res, 404, 'Not Found', 'No such page.', this.#frame(path, session));
      return;
    }
    sendHtml(
      res,
      status,
      page(view.title, [notice, view.body], this.#frame(path, session), view.lead),
    );
  }

  async #view(
    path: string,
    session: AdminSession,
    universal: boolean,
  ): Promise<{ title: string; lead?: string; body: Content } | null> {
    const { actions } = this.#o;
    const f = new Forms(session.csrf);
    switch (path) {
      case '/': {
        const o = actions.overview();
        const m = actions.mode();
        const c = actions.csms();
        const sharing = actions.powerSharing();
        return {
          title: 'Status',
          lead: 'How the controller runs now.',
          body: [
            tiles([
              {
                label: 'Mode',
                value: modeLabel(m.running),
                hint: m.next === m.running ? null : `${modeLabel(m.next)} at the next start.`,
              },
              c.url === null && c.next !== null
                ? { label: 'CSMS', badge: AFTER_RESTART, value: c.next, mono: true, hint: null }
                : c.url === null
                  ? {
                      label: 'CSMS',
                      badge: badge('Not set up', 'warn'),
                      hint: [
                        'No CSMS set up yet. ',
                        universal
                          ? ['Set the CSMS address on the ', link('/csms', 'CSMS'), ' page.']
                          : 'The bootstrap file names it.',
                      ],
                    }
                  : {
                      label: 'CSMS',
                      badge: CSMS_BADGES[o.csms.state],
                      value: c.url,
                      mono: true,
                      hint: [
                        o.csms.state === 'waiting' &&
                          'The connection opens with the first station that connects. ',
                        c.next !== null && `${c.next} applies after a restart. `,
                        o.csms.problem !== null && `Last attempt: ${o.csms.problem}. `,
                        `${String(o.queued)} ${o.queued === 1 ? 'message' : 'messages'} queued for it.`,
                      ],
                    },
              {
                label: 'Stations',
                value: `${String(o.connected)} of ${String(o.admitted)} connected`,
                hint: `${admissionLabel(actions.members().admission)}.`,
              },
              {
                label: 'Power sharing',
                badge: sharing === 'on' ? badge('On', 'ok') : badge('Off', 'off'),
                value: `${o.budgetKw.toFixed(1)} kW`,
                hint:
                  sharing === 'on' || sharing === 'off'
                    ? 'Zone budget.'
                    : sharing.replace(/^off \(|\)$/g, ''),
              },
            ]),
            o.certificateWarnings.length > 0 &&
              card(
                'Station Certificate',
                o.certificateWarnings.map((w) => banner('warn', w)),
                hint(
                  'Stations cannot connect with an expired certificate. ',
                  universal
                    ? ['Upload a new one on the ', link('/certificate', 'Certificate'), ' page.']
                    : 'The CSMS renews it, or the bootstrap file names a new one.',
                ),
              ),
            card('Details', table(null, Object.entries(actions.status()))),
          ],
        };
      }
      case '/csms': {
        const c = actions.csms();
        const queued = c.url === null ? 0 : actions.overview().queued;
        return {
          title: 'CSMS',
          lead: 'The central system the controller connects to.',
          body: [
            card(
              'Current CSMS',
              c.url === null && c.next === null
                ? emptyState('No CSMS set up yet.', 'Set its address and root CA below.')
                : [
                    c.url !== null && mono(c.url),
                    c.fromBootstrap && FROM_BOOTSTRAP,
                    c.next !== null && [mono(c.next), p(AFTER_RESTART)],
                  ],
            ),
            card(
              'Change the CSMS',
              note('A change applies after the controller restarts.'),
              c.url !== null &&
                note(
                  'With a new address the controller forgets the RFID cards, station passwords and charging limits of the current CSMS. Messages still waiting for it are kept on the ',
                  link('/held', 'Refused Messages'),
                  ' page and are not sent to the new CSMS on their own. Limits stored on the stations themselves stay until they are cleared there.',
                  queued > 0 && [' ', badge(`${String(queued)} waiting now`, 'warn')],
                ),
              REQUIRED_NOTE,
              f.form('/csms', 'Save', [
                grid(
                  f.field('CSMS URL', 'url', {
                    type: 'url',
                    required: true,
                    pattern: 'wss://.+',
                    value: c.next ?? c.url,
                    hint: 'Starts with wss://.',
                  }),
                  adminPassword(f),
                ),
                f.field('CSMS root CA', 'ca', {
                  textarea: true,
                  required: true,
                  hint: 'The PEM certificate of the CA that signed the CSMS certificate.',
                }),
              ]),
            ),
          ],
        };
      }
      case '/members': {
        const m = actions.members();
        return {
          title: 'Members',
          lead: 'The stations the controller admits.',
          body: card(
            null,
            p('Admission now: ', badge(admissionLabel(m.admission), 'info')),
            note('With a panel layout, exactly its stations are admitted.'),
            f.form('/members', 'Save', [
              f.field('Station identities', 'list', {
                value: m.list.join('\n'),
                textarea: true,
                hint:
                  m.list.length === 0
                    ? 'No stations listed yet. Enter one station identity per line, at most 200.'
                    : 'One per line, at most 200.',
              }),
              f.check('Admit any station the CSMS accepts', 'open', {
                checked: m.open,
                hint: 'Only without a panel layout.',
              }),
              f.field('Profile 3 stations', 'profile3', {
                value: m.profile3.join('\n'),
                textarea: true,
                hint: 'Stations that sign in only with a client certificate (security profile 3), one per line. Such a station with a valid certificate is accepted and any password it sends is ignored; one that offers only a password is refused. Every other station signs in with a password (profile 2) or a client certificate. Set up the station client CA on the Certificate page.',
              }),
              f.password('Admin password', 'password', {
                required: false,
                hint: 'Needed only when the profile 3 stations change.',
              }),
            ]),
          ),
        };
      }
      case '/layout': {
        const sharing = actions.powerSharing();
        return {
          title: 'Panel Layout',
          lead: 'The electrical tree that bounds what the stations may draw.',
          body: [
            p(
              'Power sharing: ',
              sharing === 'on'
                ? badge('On', 'ok')
                : badge(sharing === 'off' ? 'Off' : sharing, 'off'),
            ),
            renderLayoutEditor(
              actions.layoutDraft(),
              session.csrf,
              actions.layoutStatus(),
              actions.layoutVersion(),
            ),
          ],
        };
      }
      case '/offline':
        return {
          title: 'Offline',
          lead: 'How stations are served while the CSMS cannot be reached.',
          body: card(
            null,
            universal &&
              note(
                'LocalLoadBalancing follows the panel layout: storing a layout adds it, and it stays while a removed layout holds the stations at 0 kW. Open admission after a removed layout takes it out.',
              ),
            f.form(
              '/offline',
              'Save',
              grid(
                Object.entries(actions.offline()).map(([key, value]) => {
                  const o = OFFLINE_FIELDS[key];
                  return o === undefined
                    ? f.field(key, key, { value })
                    : f.field(o.label, key, {
                        ...o,
                        value,
                        hint: `${o.hint ?? ''} OCPP variable ${key}.`.trim(),
                      });
                }),
              ),
            ),
          ),
        };
      case '/certificate':
        return {
          title: 'Certificate',
          lead: 'The server certificates the stations see, and the client certificates of profile 3 stations.',
          body: this.#certificateCards(f),
        };
      case '/held': {
        const held = await actions.held();
        const exported = actions.exportedHeld();
        return {
          title: 'Refused Messages',
          lead: 'Transaction messages the CSMS refused after every attempt, and messages that waited for an earlier CSMS. The controller sends them only on request.',
          body: [
            card(
              null,
              held.length === 0
                ? emptyState(
                    'No refused messages.',
                    'A transaction message the CSMS refuses appears here, to export or send again.',
                  )
                : table(
                    ['Station', 'Refused', 'Oldest'],
                    held.map((h) => [
                      h.stationId,
                      badge(`${String(h.count)} refused`, 'warn'),
                      new Date(h.oldestAt).toISOString(),
                    ]),
                  ),
            ),
            // EVtivity mode: the CSMS asks for the messages again.
            universal &&
              card(
                'Send Again',
                f.form(
                  '/held/retry',
                  'Send Again',
                  f.field('Station', 'stationId', {
                    hint: 'Empty: every station. The messages go to the CSMS set up now.',
                  }),
                ),
              ),
            card(
              'Export',
              f.form('/held/export', 'Export JSON', null, { kind: 'secondary' }),
              exported === 0
                ? hint('After an export you can delete the exported messages here.')
                : f.confirm(
                    '/held/delete',
                    {
                      open: 'Delete Exported Messages',
                      warning: `Deletes the ${String(exported)} messages of the last export from the controller. They cannot be sent to the CSMS any more.`,
                      submit: 'Delete',
                    },
                    adminPassword(f),
                  ),
            ),
          ],
        };
      }
      case '/updates':
        return {
          title: 'Updates',
          lead: 'Install a new controller image through the host update helper.',
          body: card(
            'Request an Update',
            REQUIRED_NOTE,
            f.form('/updates', 'Request Update', [
              grid(
                f.field('Image', 'location', { required: true, hint: 'repository@sha256:digest' }),
                adminPassword(f),
              ),
              f.check('Install while members charge', 'force'),
            ]),
          ),
        };
      case '/mode': {
        const m = actions.mode();
        const other: ControllerMode = m.running === 'universal' ? 'evtivity' : 'universal';
        const title = `Switch to ${modeLabel(other)}`;
        return {
          title: 'Mode',
          lead: 'Universal mode works with any CSMS. EVtivity mode is run by the EVtivity CSMS.',
          body: [
            card(
              null,
              p('Running: ', badge(modeLabel(m.running), 'ok')),
              p('Next start: ', badge(modeLabel(m.next), m.next === m.running ? 'info' : 'warn')),
            ),
            m.fixed
              ? card(null, p('The bootstrap file sets the mode.'))
              : card(
                  title,
                  f.confirm(
                    '/mode',
                    {
                      open: title,
                      warning:
                        'The controller restarts once no member charges, and then runs in the other mode.',
                      submit: title,
                      hidden: { mode: other },
                    },
                    [
                      f.check('Restart now, even while members charge', 'force'),
                      adminPassword(f, 'Password'),
                    ],
                  ),
                ),
          ],
        };
      }
      case '/audit': {
        const log = (rows: AuditRow[], empty: string): Html =>
          table(
            ['Time', 'Address', 'Account', 'Event', 'Detail'],
            rows.map((r) => [
              new Date(r.at).toISOString(),
              r.address,
              r.account,
              r.event,
              r.detail,
            ]),
            empty,
          );
        return {
          title: 'Audit Log',
          lead: 'Every sign-in and change, written before the change applies.',
          body: [
            card('Changes', log(await actions.audit(500), 'No changes yet.')),
            card(
              'Failed Sign-Ins',
              log(await actions.audit(200, 'attempt'), 'No failed sign-ins.'),
            ),
          ],
        };
      }
      case '/account':
        return {
          title: 'Account',
          lead: 'The admin account of this page.',
          body: card(
            'Change the Password',
            REQUIRED_NOTE,
            f.form(
              '/account',
              'Change Password',
              grid(
                f.password('Current password', 'current'),
                f.password('New password', 'next', {
                  autocomplete: 'new-password',
                  minlength: 12,
                  hint: 'At least 12 characters. Every session ends after the change.',
                }),
              ),
            ),
          ),
        };
      default:
        return null;
    }
  }

  #certificateCards(f: Forms): Html[] {
    const { actions } = this.#o;
    const sec = actions.stationSecurity();
    const hidden = { version: sec.version };
    const caCard = card(
      'Station Client CA',
      note(
        'Member client certificates (security profile 3) must be issued by one of these CAs. A change applies to new connections at once and closes the open ones it no longer admits.',
      ),
      sec.problems.length > 0 && p(badge(sec.problems.join('; '), 'bad')),
      sec.caSource === 'bootstrap' && FROM_BOOTSTRAP,
      table(
        ['Subject', 'SHA-256 fingerprint', 'Valid until'],
        sec.cas.map((c) => [subjectLine(c.subject), c.fingerprint256, c.validTo]),
        'No station client CA set up: no client certificate counts, and stations sign in with a password.',
      ),
      sec.caSource !== 'bootstrap' && [
        REQUIRED_NOTE,
        f.form(
          '/certificate/client-ca',
          'Upload',
          [
            f.field('CA certificates', 'ca', {
              textarea: true,
              required: true,
              hint: 'PEM, 1 to 4 CA certificates, at most 64 KiB. Upload the root or issuing CA of the member certificates (stations may send their intermediates, up to 3), and the next one during a CA change. Each must be a CA certificate valid now.',
            }),
            adminPassword(f),
          ],
          { hidden },
        ),
        sec.cas.length > 0 &&
          f.confirm(
            '/certificate/client-ca/remove',
            {
              open: 'Remove the station client CA',
              warning:
                'Profile 3 stations are disconnected and refused until a CA is uploaded again.',
              check: 'I want to remove the station client CA.',
              submit: 'Remove',
              hidden,
            },
            adminPassword(f),
          ),
      ],
    );
    const rulesCard = card(
      'Member Certificate Rules',
      REQUIRED_NOTE,
      f.form(
        '/certificate/rules',
        'Save',
        [
          f.field('CSO name', 'cso', {
            value: sec.rules.csoName,
            hint: 'When set, a member certificate must name it as its organization (O), as OCPP A00.FR.404 asks. Leave empty for no check.',
          }),
          f.field('Denied certificates', 'denied', {
            value: sec.rules.denied.join('\n'),
            textarea: true,
            hint: 'SHA-256 fingerprints of revoked member certificates, one per line, at most 500. A denied certificate is refused and its open connection closed.',
          }),
          adminPassword(f),
        ],
        { hidden },
      ),
    );
    const clientCard = card(
      'Controller Client Certificate',
      note(
        'The controller presents this certificate to the CSMS for every profile 3 station (OCA LC.082). The CSMS must accept it for each station identity. Without a valid one, profile 3 stations wait.',
      ),
      sec.client === null
        ? p(badge('Not set up', 'warn'))
        : [mono(subjectLine(sec.client.subject)), hint(`Valid until ${sec.client.validTo}.`)],
      sec.clientFromBootstrap
        ? FROM_BOOTSTRAP
        : [
            REQUIRED_NOTE,
            f.form(
              '/certificate/client',
              'Upload',
              keyPairFields(f, {
                label: 'Client certificate chain',
                hint: 'PEM, the leaf certificate first.',
              }),
              { hidden },
            ),
          ],
    );
    const rsaCard = card(
      'Station-Facing RSA Server Certificate',
      note(
        'Stations that offer only the TLS_RSA cipher suites (OCPP 2.1 A00.FR.421) get this certificate. The certificate above keeps serving every other station.',
      ),
      REQUIRED_NOTE,
      f.form(
        '/certificate/rsa',
        'Upload',
        keyPairFields(
          f,
          {
            label: 'RSA certificate chain',
            hint: 'PEM, the leaf certificate first. It must name the controller host. Give it the keyEncipherment key usage, which the TLS_RSA suites need.',
          },
          { label: 'RSA private key', hint: 'PEM, an RSA key of at least 2048 bits.' },
        ),
      ),
      actions.hasServerTlsRsa() &&
        f.confirm(
          '/certificate/rsa/remove',
          {
            open: 'Remove the RSA server certificate',
            warning: 'Stations that offer only the TLS_RSA cipher suites can no longer connect.',
            check: 'I want to remove the RSA server certificate.',
            submit: 'Remove',
          },
          adminPassword(f),
        ),
    );
    return [
      card(
        'Served Server Certificates',
        table(
          ['Key type', 'Subject', 'Valid until'],
          actions
            .servedServerPairs()
            .map((s) => [s.type.toUpperCase(), subjectLine(s.subject), s.validTo]),
          'No server certificate is served.',
        ),
      ),
      card(
        'Station-Facing Server Certificate',
        REQUIRED_NOTE,
        f.form(
          '/certificate',
          'Upload',
          keyPairFields(f, {
            label: 'Server certificate chain',
            hint: 'PEM, the leaf certificate first.',
          }),
        ),
      ),
      rsaCard,
      caCard,
      rulesCard,
      clientCard,
    ];
  }

  async #post(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    body: URLSearchParams,
    session: AdminSession,
    token: string | undefined,
  ): Promise<void> {
    const { actions, auth } = this.#o;
    const account = session.account;
    const universal = actions.mode().running === 'universal';
    /** The page the form came from, with the result above it. */
    const done = async (problems: string[], back: string, success?: string): Promise<void> => {
      await this.#show(
        res,
        problems.length === 0 ? 200 : 400,
        back,
        session,
        universal,
        problems.length === 0 ? banner('ok', success ?? 'Saved.') : banner('bad', null, problems),
      );
    };
    /** Audit first, then the change (U8); a failed change gets its own row. Shows the result. */
    const change = async (
      back: string,
      event: string,
      detail: string,
      run: () => Promise<string[] | string | null>,
      success?: string,
    ): Promise<void> => {
      await this.#audit(req, account, event, detail);
      const result = await run();
      const problems = result === null ? [] : typeof result === 'string' ? [result] : result;
      if (problems.length > 0)
        await this.#audit(req, account, `${event}_refused`, problems.join('; ').slice(0, 500));
      await done(problems, back, success);
    };
    const value = (name: string): string => body.get(name) ?? '';
    const layoutVersion = Number(body.get('version') ?? 'NaN');
    const keyPair = () => [value('cert'), value('key'), value('passphrase')] as const;
    // The CSMS, the certificate and updates need the password again (review M5).
    // Profile 3 settings too (profile 3 plan, admin page compromise).
    const certificatePath = path === '/certificate' || path.startsWith('/certificate/');
    if (
      (path === '/csms' || certificatePath) &&
      !(await auth.confirm(body.get('password') ?? '', address(req)))
    ) {
      await this.#audit(req, account, `${path.slice(1).replace(/\//g, '_')}_refused`, 'password');
      await done(['the password is wrong'], certificatePath ? '/certificate' : path);
      return;
    }
    if (path === '/certificate/rsa/remove' && body.get('confirm') !== '1') {
      await this.#audit(req, account, 'certificate_rsa_removed_refused', 'not confirmed');
      await done(['Tick the box to confirm the removal.'], '/certificate');
      return;
    }
    if (path === '/certificate/client-ca/remove' && body.get('confirm') !== '1') {
      await this.#audit(req, account, 'client_ca_removed_refused', 'not confirmed');
      await done(['Tick the box to confirm the removal.'], '/certificate');
      return;
    }
    // A removal needs its confirmation box ticked (the page's own confirmation step).
    if (
      (path === '/layout/remove' ||
        path === '/layout/node/remove' ||
        path === '/layout/station/remove') &&
      body.get('confirm') !== '1'
    ) {
      // A refused change gets its audit row like the others (the event of the change, refused).
      const event =
        path === '/layout/remove'
          ? 'layout_removed'
          : `layout_${path.slice('/layout/'.length).replace('/', '_')}`;
      await this.#audit(req, account, `${event}_refused`, 'not confirmed');
      await done(['Tick the box to confirm the removal.'], '/layout');
      return;
    }
    switch (path) {
      case '/csms': {
        const url = value('url');
        await change(
          '/csms',
          'csms_changed',
          url,
          () => actions.setCsms(url, value('ca')),
          'Saved. The CSMS applies after the controller restarts.',
        );
        return;
      }
      case '/members': {
        const list = value('list')
          .split(/\s+/)
          .filter((s) => s !== '');
        const open = body.get('open') === '1';
        const profile3 = value('profile3')
          .split(/\s+/)
          .filter((s) => s !== '');
        // A change of the profile 3 list needs the password again, like the certificates: a
        // session alone must not move a member back to a password (profile 3 plan, D2).
        // Compared with the enforced set, never the displayed one (security check finding).
        if (
          actions.profile3Changes(profile3) &&
          !(await auth.confirm(body.get('password') ?? '', address(req)))
        ) {
          await this.#audit(req, account, 'members_profile3_refused', 'password');
          await done(['the password is wrong'], '/members');
          return;
        }
        await change(
          '/members',
          'members_changed',
          `${String(list.length)} listed, open ${String(open)}, profile 3 ${profile3.join(' ').slice(0, 300)}`,
          () => actions.setMembers(list, open, profile3),
        );
        return;
      }
      case '/layout': {
        const layout = value('layout');
        await change('/layout', 'layout_changed', layout.slice(0, 500), () =>
          actions.setLayout(layout, layoutVersion),
        );
        return;
      }
      case '/layout/top':
      case '/layout/node':
      case '/layout/node/add':
      case '/layout/node/remove':
      case '/layout/station':
      case '/layout/station/remove': {
        const edit = path.slice('/layout/'.length);
        const fields = Object.fromEntries([...body.entries()].filter(([k]) => k !== 'csrf'));
        await change(
          '/layout',
          `layout_${edit.replace('/', '_')}`,
          JSON.stringify(fields).slice(0, 500),
          async () => {
            let draft: LayoutDraft;
            try {
              draft = applyLayoutEdit(actions.layoutDraft(), edit, body);
            } catch (err) {
              if (err instanceof LayoutEditError) return [err.message];
              throw err;
            }
            return actions.saveLayoutDraft(draft, layoutVersion);
          },
        );
        return;
      }
      case '/layout/remove':
        await change('/layout', 'layout_removed', '', () => actions.removeLayout(layoutVersion));
        return;
      case '/budget':
        await change('/layout', 'budget_cap_cleared', '', async () => {
          await actions.clearBudgetCap();
          return [];
        });
        return;
      case '/offline': {
        const values = Object.fromEntries([...body.entries()].filter(([k]) => k !== 'csrf'));
        await change('/offline', 'offline_changed', JSON.stringify(values).slice(0, 500), () =>
          actions.setOffline(values),
        );
        return;
      }
      case '/certificate':
        await change('/certificate', 'certificate_changed', 'changed', () =>
          actions.setServerTls(...keyPair()),
        );
        return;
      case '/certificate/client-ca':
        await change('/certificate', 'client_ca_changed', 'uploaded', () =>
          actions.setClientCa(value('ca'), value('version')),
        );
        return;
      case '/certificate/rsa':
        await change('/certificate', 'certificate_rsa_changed', 'uploaded', () =>
          actions.setServerTlsRsa(...keyPair()),
        );
        return;
      case '/certificate/rsa/remove':
        await change('/certificate', 'certificate_rsa_removed', '', () =>
          actions.removeServerTlsRsa(),
        );
        return;
      case '/certificate/client-ca/remove':
        await change('/certificate', 'client_ca_removed', '', () =>
          actions.removeClientCa(value('version')),
        );
        return;
      case '/certificate/client':
        await change('/certificate', 'controller_client_changed', 'uploaded', () =>
          actions.setControllerClient(...keyPair(), value('version')),
        );
        return;
      case '/certificate/rules': {
        const cso = value('cso');
        const denied = value('denied');
        await change(
          '/certificate',
          'member_cert_rules_changed',
          `cso ${cso.slice(0, 64)}, ${String(denied.split('\n').filter((l) => l.trim() !== '').length)} denied`,
          () => actions.setCertRules(cso, denied, value('version')),
        );
        return;
      }
      case '/held/retry': {
        const stationId = value('stationId').trim();
        await this.#audit(req, account, 'held_retry', stationId === '' ? 'all' : stationId);
        const released = await actions.retryHeld(stationId === '' ? null : stationId);
        await done([], '/held', `${String(released)} messages released for delivery.`);
        return;
      }
      case '/held/delete': {
        if (!(await auth.confirm(body.get('password') ?? '', address(req)))) {
          await this.#audit(req, account, 'held_delete_refused', 'password');
          await done(['the password is wrong'], '/held');
          return;
        }
        await this.#audit(req, account, 'held_delete', String(actions.exportedHeld()));
        const deleted = await actions.deleteExportedHeld();
        await done([], '/held', `${String(deleted)} messages deleted.`);
        return;
      }
      case '/held/export': {
        await this.#audit(req, account, 'held_export', '');
        const { file, delivered } = await actions.exportHeld();
        res.once('finish', delivered);
        res.writeHead(200, {
          ...securityHeaders(),
          'content-type': 'application/json',
          'content-disposition': 'attachment; filename="refused-messages.json"',
        });
        res.end(JSON.stringify(file, null, 2));
        return;
      }
      case '/updates': {
        const location = value('location');
        const force = body.get('force') === '1';
        if (!(await auth.confirm(body.get('password') ?? '', address(req)))) {
          await this.#audit(req, account, 'update_refused', 'password');
          await done(['the password is wrong'], '/updates');
          return;
        }
        await this.#audit(req, account, 'update_requested', `${location} force ${String(force)}`);
        const { accepted, status, problem } = await actions.requestUpdate(location, force);
        const result = `Update request: ${status}.`;
        if (accepted) {
          await done([], '/updates', result);
          return;
        }
        await this.#audit(req, account, 'update_refused', problem ?? status);
        await done(problem === null ? [result] : [result, problem], '/updates');
        return;
      }
      case '/mode': {
        const mode = body.get('mode');
        if (mode !== 'universal' && mode !== 'evtivity') {
          await done(['unknown mode'], '/mode');
          return;
        }
        if (!(await auth.confirm(body.get('password') ?? '', address(req)))) {
          await this.#audit(req, account, 'mode_switch_refused', 'password');
          await done(['the password is wrong'], '/mode');
          return;
        }
        const force = body.get('force') === '1';
        await change('/mode', 'mode_switch', `${mode} force ${String(force)}`, () =>
          actions.switchMode(mode, force),
        );
        return;
      }
      case '/account': {
        await this.#audit(req, account, 'password_change', '');
        const result = await auth.changePassword(value('current'), value('next'), address(req));
        if (result === 'ok') {
          auth.signOut(token);
          redirect(res, '/sign-in');
          return;
        }
        await this.#audit(
          req,
          account,
          'password_change_refused',
          result === 'wrong' ? 'wrong' : 'weak',
        );
        await done(
          [result === 'wrong' ? 'the current password is wrong' : result.problem],
          '/account',
        );
        return;
      }
      default:
        sendMessage(res, 404, 'Not Found', 'No such page.', this.#frame(path, session));
    }
  }
}

/** Answers with a page that only says what happened. */
function sendMessage(
  res: ServerResponse,
  status: number,
  title: string,
  text: string,
  frame: PageFrame | null = null,
): void {
  sendHtml(res, status, page(title, p(text), frame));
}

function address(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

/** A POST must come from this page: its Origin (or, without one, its Referer) names this host. */
function sameOrigin(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (host === undefined) return false;
  const origin = req.headers.origin ?? req.headers.referer;
  if (origin === undefined) return false;
  const parsed = URL.parse(origin);
  return parsed !== null && parsed.protocol === 'https:' && parsed.host === host;
}

/** The CSRF token compared in constant time (review Info). */
function sameToken(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}
