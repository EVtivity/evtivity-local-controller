// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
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
  Fields,
  REQUIRED_NOTE,
  LOGO_PATH,
  SESSION_COOKIE,
  STYLESHEET_PATH,
  admissionLabel,
  card,
  cookie,
  esc,
  form,
  modeLabel,
  page,
  readForm,
  redirect,
  securityHeaders,
  sendHtml,
  table,
  badge,
  banner,
  confirmForm,
  emptyState,
  grid,
  type FieldOptions,
  type PageFrame,
} from './http.js';
import { LOGO_SVG } from './logo.js';
import { ADMIN_CSS } from './style.js';

/** What the admin page reads and changes; the controller implements it (plan 5.4). */
export interface AdminActions {
  mode(): { running: ControllerMode; next: ControllerMode; fixed: boolean };
  status(): Record<string, string>;
  /** The figures of the Status page summary. */
  overview(): {
    csmsReachable: boolean;
    admitted: number;
    connected: number;
    budgetKw: number;
    queued: number;
    /** Station certificates that expired or expire soon: the stations then cannot connect. */
    certificateWarnings: string[];
  };
  /** "on" or "off": the panel layout in Universal mode, the CSMS in EVtivity mode. */
  powerSharing(): string;
  csms(): { url: string | null; fromBootstrap: boolean };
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
  requestUpdate(location: string, force: boolean): Promise<string>;
  switchMode(mode: ControllerMode, force: boolean): Promise<string | null>;
  audit(limit: number, kind?: 'change' | 'attempt'): Promise<AuditRow[]>;
  appendAudit(
    row: { address: string; account: string; event: string; detail: string },
    kind?: 'change' | 'attempt',
  ): Promise<void>;
}

/** The offline settings in plain words (component.variable, as the actions name them). */
const OFFLINE_FIELDS: Record<string, { label: string } & FieldOptions> = {
  'LocalController.Functions': {
    label: 'Controller functions',
    hint: 'Comma separated: Proxy, AuthorizationCache, LocalAuthorizationList, LocalLoadBalancing.',
  },
  'LocalController.AcceptConnectionWithoutAuthentication': {
    label: 'Accept stations without authentication',
    options: [
      ['false', 'No'],
      ['true', 'Yes'],
    ],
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
    options: [
      ['false', 'No'],
      ['true', 'Yes'],
    ],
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
            sendHtml(res, 413, page('Too Large', '<p>The form is too large.</p>', null));
            return;
          }
          this.#o.logger.error({ err }, 'admin page request failed');
          if (!res.headersSent)
            sendHtml(res, 500, page('Error', '<p>The request failed.</p>', null));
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
      sendHtml(res, 403, page('Refused', '<p>The request came from another site.</p>', null));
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
        sendHtml(res, 403, page('Signed Out', '<p>Sign in again.</p>', null));
        return;
      }
      redirect(res, '/sign-in');
      return;
    }
    let body: URLSearchParams = new URLSearchParams();
    if (req.method === 'POST') {
      body = await readForm(req);
      if (!sameToken(body.get('csrf') ?? '', session.csrf)) {
        sendHtml(
          res,
          403,
          page('Refused', '<p>The form is out of date. Open the page again.</p>', null),
        );
        return;
      }
    }
    const universal = actions.mode().running === 'universal';
    if (!universal && UNIVERSAL_ONLY.has(path)) {
      sendHtml(
        res,
        404,
        page(
          'Not Found',
          '<p>The CSMS sets this in EVtivity mode.</p>',
          this.#frame(path, session),
        ),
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

  #setupPage(error: { field: 'code' | 'password'; message: string } | null): string {
    const fields = new Fields();
    const at = (field: 'code' | 'password'): string | null =>
      error?.field === field ? error.message : null;
    return page(
      'Set Up the Local Controller',
      `<p>Enter the first-run code from the file the controller wrote on the gateway (admin-first-run-code next to its store) and choose the admin password.</p>${REQUIRED_NOTE}<form method="post" action="/setup">${fields.field(
        'First-run code',
        'code',
        { required: true, autocomplete: 'off', error: at('code') },
      )}${fields.field('Admin password', 'password', {
        type: 'password',
        required: true,
        autocomplete: 'new-password',
        minlength: 12,
        hint: 'At least 12 characters.',
        error: at('password'),
      })}<div class="actions"><button type="submit" class="btn primary">Set Up</button></div></form>`,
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

  #signInPage(error: string | null): string {
    const fields = new Fields();
    // One message for a wrong name and a wrong password alike: it belongs to the whole form.
    return page(
      'Sign In',
      `${error === null ? '' : `<div class="banner bad" role="alert">${esc(error)}</div>`}<form method="post" action="/sign-in">${fields.field(
        'Name',
        'user',
        { value: 'admin', required: true, autocomplete: 'username' },
      )}${fields.field('Password', 'password', {
        type: 'password',
        required: true,
        autocomplete: 'current-password',
      })}<div class="actions"><button type="submit" class="btn primary">Sign In</button></div></form>`,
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
      signOut: form('/sign-out', session.csrf, '', 'Sign Out', 'secondary'),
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
    await this.#show(res, 200, path, session, universal, '');
  }

  /** Sends one page, with a banner above it (the result of a save) when there is one. */
  async #show(
    res: ServerResponse,
    status: number,
    path: string,
    session: AdminSession,
    universal: boolean,
    notice: string,
  ): Promise<void> {
    const view = await this.#view(path, session, universal);
    if (view === null) {
      sendHtml(res, 404, page('Not Found', '<p>No such page.</p>', this.#frame(path, session)));
      return;
    }
    sendHtml(
      res,
      status,
      page(view.title, `${notice}${view.body}`, this.#frame(path, session), view.lead),
    );
  }

  async #view(
    path: string,
    session: AdminSession,
    universal: boolean,
  ): Promise<{ title: string; lead?: string; body: string } | null> {
    const { actions } = this.#o;
    const csrf = session.csrf;
    const fields = new Fields();
    const password = (label = 'Admin password'): string =>
      fields.field(label, 'password', {
        type: 'password',
        required: true,
        autocomplete: 'current-password',
        hint: 'This change needs the password again.',
      });
    switch (path) {
      case '/': {
        const o = actions.overview();
        const m = actions.mode();
        const c = actions.csms();
        const sharing = actions.powerSharing();
        const admission = actions.members().admission;
        const tile = (label: string, value: string, extra = ''): string =>
          `<div class="tile"><p class="tile-label">${esc(label)}</p>${value}${extra}</div>`;
        const tiles = [
          tile(
            'Mode',
            `<p class="tile-value">${esc(modeLabel(m.running))}</p>`,
            m.next === m.running
              ? ''
              : `<p class="hint">${esc(modeLabel(m.next))} at the next start.</p>`,
          ),
          tile(
            'CSMS',
            c.url === null
              ? `<p>${badge('Not set up', 'warn')}</p>`
              : `<p>${o.csmsReachable ? badge('Online', 'ok') : badge('Offline', 'bad')}</p><p class="tile-value small">${esc(c.url)}</p><p class="hint">${String(o.queued)} ${o.queued === 1 ? 'message' : 'messages'} queued for it.</p>`,
            c.url === null
              ? `<p class="hint">No CSMS set up yet. ${universal ? 'Set the CSMS address on the <a href="/csms">CSMS</a> page.' : 'The bootstrap file names it.'}</p>`
              : '',
          ),
          tile(
            'Stations',
            `<p class="tile-value">${String(o.connected)} of ${String(o.admitted)} connected</p>`,
            `<p class="hint">${esc(admissionLabel(admission))}.</p>`,
          ),
          tile(
            'Power sharing',
            `<p>${sharing === 'on' ? badge('On', 'ok') : badge('Off', 'off')}</p><p class="tile-value">${esc(o.budgetKw.toFixed(1))} kW</p>`,
            `<p class="hint">${sharing === 'on' || sharing === 'off' ? 'Zone budget.' : esc(sharing.replace(/^off \(|\)$/g, ''))}</p>`,
          ),
        ].join('');
        const rows = Object.entries(actions.status())
          .map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(v)}</td></tr>`)
          .join('');
        return {
          title: 'Status',
          lead: 'How the controller runs now.',
          body: `<div class="tiles">${tiles}</div>${
            o.certificateWarnings.length === 0
              ? ''
              : card(
                  'Station Certificate',
                  `${o.certificateWarnings.map((w) => `<div class="banner warn">${esc(w)}</div>`).join('')}<p class="hint">Stations cannot connect with an expired certificate. ${universal ? 'Upload a new one on the <a href="/certificate">Certificate</a> page.' : 'The CSMS renews it, or the bootstrap file names a new one.'}</p>`,
                )
          }${card('Details', `<div class="table-wrap"><table>${rows}</table></div>`)}`,
        };
      }
      case '/csms': {
        const c = actions.csms();
        const queued = c.url === null ? 0 : actions.overview().queued;
        return {
          title: 'CSMS',
          lead: 'The central system the controller connects to.',
          body:
            card(
              'Current CSMS',
              c.url === null
                ? emptyState('No CSMS set up yet.', '<p>Set its address and root CA below.</p>')
                : `<p class="mono">${esc(c.url)}</p>${c.fromBootstrap ? `<p>${badge('Set by the bootstrap file', 'info')}</p>` : ''}`,
            ) +
            card(
              'Change the CSMS',
              `<p class="note">A change applies after the controller restarts.</p>${
                c.url === null
                  ? ''
                  : `<p class="note">With a new address the controller forgets the RFID cards, station passwords and charging limits of the current CSMS. Messages still waiting for it are kept on the <a href="/held">Refused Messages</a> page and are not sent to the new CSMS on their own. Limits stored on the stations themselves stay until they are cleared there.${queued === 0 ? '' : ` ${badge(`${String(queued)} waiting now`, 'warn')}`}</p>`
              }${REQUIRED_NOTE}${form(
                '/csms',
                csrf,
                grid(
                  fields.field('CSMS URL', 'url', {
                    type: 'url',
                    required: true,
                    pattern: 'wss://.+',
                    ...(c.url === null ? {} : { value: c.url }),
                    hint: 'Starts with wss://.',
                  }) + password(),
                ) +
                  fields.field('CSMS root CA', 'ca', {
                    textarea: true,
                    required: true,
                    hint: 'The PEM certificate of the CA that signed the CSMS certificate.',
                  }),
                'Save',
              )}`,
            ),
        };
      }
      case '/members': {
        const m = actions.members();
        return {
          title: 'Members',
          lead: 'The stations the controller admits.',
          body: card(
            null,
            `<p>Admission now: ${badge(admissionLabel(m.admission), 'info')}</p><p class="note">With a panel layout, exactly its stations are admitted.</p>${form(
              '/members',
              csrf,
              fields.field('Station identities', 'list', {
                value: m.list.join('\n'),
                textarea: true,
                hint:
                  m.list.length === 0
                    ? 'No stations listed yet. Enter one station identity per line, at most 200.'
                    : 'One per line, at most 200.',
              }) +
                fields.check(
                  'Admit any station the CSMS accepts',
                  'open',
                  m.open,
                  'Only without a panel layout.',
                ) +
                fields.field('Profile 3 stations', 'profile3', {
                  value: m.profile3.join('\n'),
                  textarea: true,
                  hint: 'Stations that sign in only with a client certificate (security profile 3), one per line. Such a station with a valid certificate is accepted and any password it sends is ignored; one that offers only a password is refused. Every other station signs in with a password (profile 2) or a client certificate. Set up the station client CA on the Certificate page.',
                }) +
                fields.field('Admin password', 'password', {
                  type: 'password',
                  autocomplete: 'current-password',
                  hint: 'Needed only when the profile 3 stations change.',
                }),
              'Save',
            )}`,
          ),
        };
      }
      case '/layout': {
        const sharing = actions.powerSharing();
        return {
          title: 'Panel Layout',
          lead: 'The electrical tree that bounds what the stations may draw.',
          body:
            `<p>Power sharing: ${sharing === 'on' ? badge('On', 'ok') : badge(sharing === 'off' ? 'Off' : sharing, 'off')}</p>` +
            renderLayoutEditor(
              actions.layoutDraft(),
              csrf,
              actions.layoutStatus(),
              actions.layoutVersion(),
            ),
        };
      }
      case '/offline': {
        const values = actions.offline();
        const inputs = Object.entries(values)
          .map(([k, v]) => {
            const o = OFFLINE_FIELDS[k];
            return o === undefined
              ? fields.field(k, k, { value: v })
              : fields.field(o.label, k, {
                  ...o,
                  value: v,
                  hint: `${o.hint ?? ''} OCPP variable ${k}.`.trim(),
                });
          })
          .join('');
        return {
          title: 'Offline',
          lead: 'How stations are served while the CSMS cannot be reached.',
          body: card(
            null,
            `${universal ? '<p class="note">LocalLoadBalancing follows the panel layout: storing a layout adds it, and it stays while a removed layout holds the stations at 0 kW. Open admission after a removed layout takes it out.</p>' : ''}${form('/offline', csrf, grid(inputs), 'Save')}`,
          ),
        };
      }
      case '/certificate': {
        const sec = actions.stationSecurity();
        const version = `<input type="hidden" name="version" value="${esc(sec.version)}">`;
        const caRows = sec.cas.map((c) => [
          c.subject.replace(/\n/g, ', '),
          c.fingerprint256,
          c.validTo,
        ]);
        const caCard = card(
          'Station Client CA',
          `<p class="note">Member client certificates (security profile 3) must be issued by one of these CAs. A change applies to new connections at once and closes the open ones it no longer admits.</p>${
            sec.problems.length === 0 ? '' : `<p>${badge(sec.problems.join('; '), 'bad')}</p>`
          }${
            sec.caSource === 'bootstrap'
              ? `<p>${badge('Set by the bootstrap file', 'info')}</p>`
              : ''
          }${table(['Subject', 'SHA-256 fingerprint', 'Valid until'], caRows, 'No station client CA set up: no client certificate counts, and stations sign in with a password.')}${
            sec.caSource === 'bootstrap'
              ? ''
              : REQUIRED_NOTE +
                form(
                  '/certificate/client-ca',
                  csrf,
                  version +
                    fields.field('CA certificates', 'ca', {
                      textarea: true,
                      required: true,
                      hint: 'PEM, 1 to 4 CA certificates, at most 64 KiB. Upload the root or issuing CA of the member certificates (stations may send their intermediates, up to 3), and the next one during a CA change. Each must be a CA certificate valid now.',
                    }) +
                    password(),
                  'Upload',
                ) +
                (sec.cas.length === 0
                  ? ''
                  : confirmForm(
                      fields,
                      '/certificate/client-ca/remove',
                      csrf,
                      version + password(),
                      {
                        open: 'Remove the station client CA',
                        warning:
                          'Profile 3 stations are disconnected and refused until a CA is uploaded again.',
                        check: 'I want to remove the station client CA.',
                        submit: 'Remove',
                      },
                    ))
          }`,
        );
        const rulesCard = card(
          'Member Certificate Rules',
          REQUIRED_NOTE +
            form(
              '/certificate/rules',
              csrf,
              version +
                fields.field('CSO name', 'cso', {
                  value: sec.rules.csoName,
                  hint: 'When set, a member certificate must name it as its organization (O), as OCPP A00.FR.404 asks. Leave empty for no check.',
                }) +
                fields.field('Denied certificates', 'denied', {
                  value: sec.rules.denied.join('\n'),
                  textarea: true,
                  hint: 'SHA-256 fingerprints of revoked member certificates, one per line, at most 500. A denied certificate is refused and its open connection closed.',
                }) +
                password(),
              'Save',
            ),
        );
        const clientCard = card(
          'Controller Client Certificate',
          `<p class="note">The controller presents this certificate to the CSMS for every profile 3 station (OCA LC.082). The CSMS must accept it for each station identity. Without a valid one, profile 3 stations wait.</p>${
            sec.client === null
              ? `<p>${badge('Not set up', 'warn')}</p>`
              : `<p class="mono">${esc(sec.client.subject.replace(/\n/g, ', '))}</p><p class="hint">Valid until ${esc(sec.client.validTo)}.</p>`
          }${
            sec.clientFromBootstrap
              ? `<p>${badge('Set by the bootstrap file', 'info')}</p>`
              : REQUIRED_NOTE +
                form(
                  '/certificate/client',
                  csrf,
                  version +
                    grid(
                      fields.field('Client certificate chain', 'cert', {
                        textarea: true,
                        required: true,
                        hint: 'PEM, the leaf certificate first.',
                      }) +
                        fields.field('Private key', 'key', {
                          textarea: true,
                          required: true,
                          hint: 'PEM.',
                        }) +
                        fields.field('Key passphrase', 'passphrase', {
                          type: 'password',
                          autocomplete: 'off',
                          hint: 'Only when the key is encrypted.',
                        }) +
                        password(),
                    ),
                  'Upload',
                )
          }`,
        );
        const served = actions.servedServerPairs();
        const servedTable = table(
          ['Key type', 'Subject', 'Valid until'],
          served.map((p) => [p.type.toUpperCase(), p.subject.replace(/\n/g, ', '), p.validTo]),
          'No server certificate is served.',
        );
        const rsaCard = card(
          'Station-Facing RSA Server Certificate',
          `<p class="note">Stations that offer only the TLS_RSA cipher suites (OCPP 2.1 A00.FR.421) get this certificate. The certificate above keeps serving every other station.</p>${
            REQUIRED_NOTE +
            form(
              '/certificate/rsa',
              csrf,
              grid(
                fields.field('RSA certificate chain', 'cert', {
                  textarea: true,
                  required: true,
                  hint: 'PEM, the leaf certificate first. It must name the controller host. Give it the keyEncipherment key usage, which the TLS_RSA suites need.',
                }) +
                  fields.field('RSA private key', 'key', {
                    textarea: true,
                    required: true,
                    hint: 'PEM, an RSA key of at least 2048 bits.',
                  }) +
                  fields.field('Key passphrase', 'passphrase', {
                    type: 'password',
                    autocomplete: 'off',
                    hint: 'Only when the key is encrypted.',
                  }) +
                  password(),
              ),
              'Upload',
            ) +
            (actions.hasServerTlsRsa()
              ? confirmForm(fields, '/certificate/rsa/remove', csrf, password(), {
                  open: 'Remove the RSA server certificate',
                  warning:
                    'Stations that offer only the TLS_RSA cipher suites can no longer connect.',
                  check: 'I want to remove the RSA server certificate.',
                  submit: 'Remove',
                })
              : '')
          }`,
        );
        return {
          title: 'Certificate',
          lead: 'The server certificates the stations see, and the client certificates of profile 3 stations.',
          body:
            card('Served Server Certificates', servedTable) +
            card(
              'Station-Facing Server Certificate',
              REQUIRED_NOTE +
                form(
                  '/certificate',
                  csrf,
                  grid(
                    fields.field('Server certificate chain', 'cert', {
                      textarea: true,
                      required: true,
                      hint: 'PEM, the leaf certificate first.',
                    }) +
                      fields.field('Private key', 'key', {
                        textarea: true,
                        required: true,
                        hint: 'PEM.',
                      }) +
                      fields.field('Key passphrase', 'passphrase', {
                        type: 'password',
                        autocomplete: 'off',
                        hint: 'Only when the key is encrypted.',
                      }) +
                      password(),
                  ),
                  'Upload',
                ),
            ) +
            rsaCard +
            caCard +
            rulesCard +
            clientCard,
        };
      }
      case '/held': {
        const held = await actions.held();
        const rows = held
          .map(
            (h) =>
              `<tr><td>${esc(h.stationId)}</td><td>${badge(`${String(h.count)} refused`, 'warn')}</td><td>${esc(new Date(h.oldestAt).toISOString())}</td></tr>`,
          )
          .join('');
        return {
          title: 'Refused Messages',
          lead: 'Transaction messages the CSMS refused after every attempt, and messages that waited for an earlier CSMS. The controller sends them only on request.',
          body:
            card(
              null,
              held.length === 0
                ? emptyState(
                    'No refused messages.',
                    '<p>A transaction message the CSMS refuses appears here, to export or send again.</p>',
                  )
                : `<div class="table-wrap"><table><thead><tr><th scope="col">Station</th><th scope="col">Refused</th><th scope="col">Oldest</th></tr></thead><tbody>${rows}</tbody></table></div>`,
            ) +
            // EVtivity mode: the CSMS asks for the messages again.
            (universal
              ? card(
                  'Send Again',
                  form(
                    '/held/retry',
                    csrf,
                    fields.field('Station', 'stationId', {
                      hint: 'Empty: every station. The messages go to the CSMS set up now.',
                    }),
                    'Send Again',
                  ),
                )
              : '') +
            card(
              'Export',
              `<div class="btn-row">${form('/held/export', csrf, '', 'Export JSON', 'secondary')}</div>` +
                (actions.exportedHeld() === 0
                  ? '<p class="hint">After an export you can delete the exported messages here.</p>'
                  : confirmForm(fields, '/held/delete', csrf, password(), {
                      open: 'Delete Exported Messages',
                      warning: `Deletes the ${String(actions.exportedHeld())} messages of the last export from the controller. They cannot be sent to the CSMS any more.`,
                      submit: 'Delete',
                    })),
            ),
        };
      }
      case '/updates':
        return {
          title: 'Updates',
          lead: 'Install a new controller image through the host update helper.',
          body: card(
            'Request an Update',
            REQUIRED_NOTE +
              form(
                '/updates',
                csrf,
                grid(
                  fields.field('Image', 'location', {
                    required: true,
                    hint: 'repository@sha256:digest',
                  }) + password(),
                ) + fields.check('Install while members charge', 'force', false),
                'Request Update',
              ),
          ),
        };
      case '/mode': {
        const m = actions.mode();
        const other: ControllerMode = m.running === 'universal' ? 'evtivity' : 'universal';
        return {
          title: 'Mode',
          lead: 'Universal mode works with any CSMS. EVtivity mode is run by the EVtivity CSMS.',
          body:
            card(
              null,
              `<p>Running: ${badge(modeLabel(m.running), 'ok')}</p><p>Next start: ${badge(modeLabel(m.next), m.next === m.running ? 'info' : 'warn')}</p>`,
            ) +
            (m.fixed
              ? card(null, '<p>The bootstrap file sets the mode.</p>')
              : card(
                  `Switch to ${modeLabel(other)}`,
                  confirmForm(
                    fields,
                    '/mode',
                    csrf,
                    `<input type="hidden" name="mode" value="${other}">${fields.check(
                      'Restart now, even while members charge',
                      'force',
                      false,
                    )}${password('Password')}`,
                    {
                      open: `Switch to ${modeLabel(other)}`,
                      warning:
                        'The controller restarts once no member charges, and then runs in the other mode.',
                      submit: `Switch to ${modeLabel(other)}`,
                    },
                  ),
                )),
        };
      }
      case '/audit': {
        const rows = (list: AuditRow[]): string[][] =>
          list.map((r) => [new Date(r.at).toISOString(), r.address, r.account, r.event, r.detail]);
        const head = ['Time', 'Address', 'Account', 'Event', 'Detail'];
        return {
          title: 'Audit Log',
          lead: 'Every sign-in and change, written before the change applies.',
          body:
            card('Changes', table(head, rows(await actions.audit(500)), 'No changes yet.')) +
            card(
              'Failed Sign-Ins',
              table(head, rows(await actions.audit(200, 'attempt')), 'No failed sign-ins.'),
            ),
        };
      }
      case '/account':
        return {
          title: 'Account',
          lead: 'The admin account of this page.',
          body: card(
            'Change the Password',
            REQUIRED_NOTE +
              form(
                '/account',
                csrf,
                grid(
                  fields.field('Current password', 'current', {
                    type: 'password',
                    required: true,
                    autocomplete: 'current-password',
                  }) +
                    fields.field('New password', 'next', {
                      type: 'password',
                      required: true,
                      autocomplete: 'new-password',
                      minlength: 12,
                      hint: 'At least 12 characters. Every session ends after the change.',
                    }),
                ),
                'Change Password',
              ),
          ),
        };
      default:
        return null;
    }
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
    const done = async (
      _title: string,
      problems: string[],
      back: string,
      success?: string,
    ): Promise<void> => {
      await this.#show(
        res,
        problems.length === 0 ? 200 : 400,
        back,
        session,
        universal,
        banner(problems, success),
      );
    };
    /** Audit first, then the change (U8); a failed change gets its own row. */
    const change = async (
      event: string,
      detail: string,
      run: () => Promise<string[]>,
    ): Promise<string[]> => {
      await this.#audit(req, account, event, detail);
      const problems = await run();
      if (problems.length > 0)
        await this.#audit(req, account, `${event}_refused`, problems.join('; ').slice(0, 500));
      return problems;
    };
    const one = (p: string | null): string[] => (p === null ? [] : [p]);
    // The CSMS, the certificate and updates need the password again (review M5).
    // Profile 3 settings too (profile 3 plan, admin page compromise).
    const certificatePath = path === '/certificate' || path.startsWith('/certificate/');
    if (
      (path === '/csms' || certificatePath) &&
      !(await auth.confirm(body.get('password') ?? '', address(req)))
    ) {
      await this.#audit(req, account, `${path.slice(1).replace(/\//g, '_')}_refused`, 'password');
      await done(
        path === '/csms' ? 'CSMS' : 'Certificate',
        ['the password is wrong'],
        certificatePath ? '/certificate' : path,
      );
      return;
    }
    if (path === '/certificate/rsa/remove' && body.get('confirm') !== '1') {
      await this.#audit(req, account, 'certificate_rsa_removed_refused', 'not confirmed');
      await done('Certificate', ['Tick the box to confirm the removal.'], '/certificate');
      return;
    }
    if (path === '/certificate/client-ca/remove' && body.get('confirm') !== '1') {
      await this.#audit(req, account, 'client_ca_removed_refused', 'not confirmed');
      await done('Certificate', ['Tick the box to confirm the removal.'], '/certificate');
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
      await done('Panel Layout', ['Tick the box to confirm the removal.'], '/layout');
      return;
    }
    switch (path) {
      case '/csms': {
        const url = body.get('url') ?? '';
        await done(
          'CSMS',
          await change('csms_changed', url, async () =>
            one(await actions.setCsms(url, body.get('ca') ?? '')),
          ),
          '/csms',
        );
        return;
      }
      case '/members': {
        const list = (body.get('list') ?? '').split(/\s+/).filter((s) => s !== '');
        const open = body.get('open') === '1';
        const profile3 = (body.get('profile3') ?? '').split(/\s+/).filter((s) => s !== '');
        // A change of the profile 3 list needs the password again, like the certificates: a
        // session alone must not move a member back to a password (profile 3 plan, D2).
        // Compared with the enforced set, never the displayed one (security check finding).
        if (
          actions.profile3Changes(profile3) &&
          !(await auth.confirm(body.get('password') ?? '', address(req)))
        ) {
          await this.#audit(req, account, 'members_profile3_refused', 'password');
          await done('Members', ['the password is wrong'], '/members');
          return;
        }
        await done(
          'Members',
          await change(
            'members_changed',
            `${String(list.length)} listed, open ${String(open)}, profile 3 ${profile3.join(' ').slice(0, 300)}`,
            async () => one(await actions.setMembers(list, open, profile3)),
          ),
          '/members',
        );
        return;
      }
      case '/layout': {
        const layout = body.get('layout') ?? '';
        await done(
          'Panel Layout',
          await change('layout_changed', layout.slice(0, 500), () =>
            actions.setLayout(layout, Number(body.get('version') ?? 'NaN')),
          ),
          '/layout',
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
        await done(
          'Panel Layout',
          await change(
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
              return actions.saveLayoutDraft(draft, Number(body.get('version') ?? 'NaN'));
            },
          ),
          '/layout',
        );
        return;
      }
      case '/layout/remove':
        await done(
          'Panel Layout',
          await change('layout_removed', '', () =>
            actions.removeLayout(Number(body.get('version') ?? 'NaN')),
          ),
          '/layout',
        );
        return;
      case '/budget':
        await done(
          'Panel Layout',
          await change('budget_cap_cleared', '', async () => {
            await actions.clearBudgetCap();
            return [];
          }),
          '/layout',
        );
        return;
      case '/offline': {
        const values = Object.fromEntries([...body.entries()].filter(([k]) => k !== 'csrf'));
        await done(
          'Offline',
          await change('offline_changed', JSON.stringify(values).slice(0, 500), () =>
            actions.setOffline(values),
          ),
          '/offline',
        );
        return;
      }
      case '/certificate':
        await done(
          'Certificate',
          await change('certificate_changed', 'changed', async () =>
            one(
              await actions.setServerTls(
                body.get('cert') ?? '',
                body.get('key') ?? '',
                body.get('passphrase') ?? '',
              ),
            ),
          ),
          '/certificate',
        );
        return;
      case '/certificate/client-ca':
        await done(
          'Certificate',
          await change('client_ca_changed', 'uploaded', async () =>
            one(await actions.setClientCa(body.get('ca') ?? '', body.get('version') ?? '')),
          ),
          '/certificate',
        );
        return;
      case '/certificate/rsa':
        await done(
          'Certificate',
          await change('certificate_rsa_changed', 'uploaded', async () =>
            one(
              await actions.setServerTlsRsa(
                body.get('cert') ?? '',
                body.get('key') ?? '',
                body.get('passphrase') ?? '',
              ),
            ),
          ),
          '/certificate',
        );
        return;
      case '/certificate/rsa/remove':
        await done(
          'Certificate',
          await change('certificate_rsa_removed', '', async () =>
            one(await actions.removeServerTlsRsa()),
          ),
          '/certificate',
        );
        return;
      case '/certificate/client-ca/remove':
        await done(
          'Certificate',
          await change('client_ca_removed', '', async () =>
            one(await actions.removeClientCa(body.get('version') ?? '')),
          ),
          '/certificate',
        );
        return;
      case '/certificate/client':
        await done(
          'Certificate',
          await change('controller_client_changed', 'uploaded', async () =>
            one(
              await actions.setControllerClient(
                body.get('cert') ?? '',
                body.get('key') ?? '',
                body.get('passphrase') ?? '',
                body.get('version') ?? '',
              ),
            ),
          ),
          '/certificate',
        );
        return;
      case '/certificate/rules': {
        const cso = body.get('cso') ?? '';
        const denied = body.get('denied') ?? '';
        await done(
          'Certificate',
          await change(
            'member_cert_rules_changed',
            `cso ${cso.slice(0, 64)}, ${String(denied.split('\n').filter((l) => l.trim() !== '').length)} denied`,
            async () => one(await actions.setCertRules(cso, denied, body.get('version') ?? '')),
          ),
          '/certificate',
        );
        return;
      }
      case '/held/retry': {
        const stationId = (body.get('stationId') ?? '').trim();
        await this.#audit(req, account, 'held_retry', stationId === '' ? 'all' : stationId);
        const released = await actions.retryHeld(stationId === '' ? null : stationId);
        await done(
          'Refused Messages',
          [],
          '/held',
          `${String(released)} messages released for delivery.`,
        );
        return;
      }
      case '/held/delete': {
        if (!(await auth.confirm(body.get('password') ?? '', address(req)))) {
          await this.#audit(req, account, 'held_delete_refused', 'password');
          await done('Refused Messages', ['the password is wrong'], '/held');
          return;
        }
        await this.#audit(req, account, 'held_delete', String(actions.exportedHeld()));
        const deleted = await actions.deleteExportedHeld();
        await done('Refused Messages', [], '/held', `${String(deleted)} messages deleted.`);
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
        const location = body.get('location') ?? '';
        const force = body.get('force') === '1';
        if (!(await auth.confirm(body.get('password') ?? '', address(req)))) {
          await this.#audit(req, account, 'update_refused', 'password');
          await done('Updates', ['the password is wrong'], '/updates');
          return;
        }
        await this.#audit(req, account, 'update_requested', `${location} force ${String(force)}`);
        const status = await actions.requestUpdate(location, force);
        await done('Updates', [], '/updates', `Update request: ${status}.`);
        return;
      }
      case '/mode': {
        const mode = body.get('mode');
        if (mode !== 'universal' && mode !== 'evtivity') {
          await done('Mode', ['unknown mode'], '/mode');
          return;
        }
        if (!(await auth.confirm(body.get('password') ?? '', address(req)))) {
          await this.#audit(req, account, 'mode_switch_refused', 'password');
          await done('Mode', ['the password is wrong'], '/mode');
          return;
        }
        const force = body.get('force') === '1';
        await done(
          'Mode',
          await change('mode_switch', `${mode} force ${String(force)}`, async () =>
            one(await actions.switchMode(mode, force)),
          ),
          '/mode',
        );
        return;
      }
      case '/account': {
        await this.#audit(req, account, 'password_change', '');
        const result = await auth.changePassword(
          body.get('current') ?? '',
          body.get('next') ?? '',
          address(req),
        );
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
          'Account',
          [result === 'wrong' ? 'the current password is wrong' : result.problem],
          '/account',
        );
        return;
      }
      default:
        sendHtml(res, 404, page('Not Found', '<p>No such page.</p>', this.#frame(path, session)));
    }
  }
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
