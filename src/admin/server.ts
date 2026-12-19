// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logger } from '../lib/logger.js';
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
  };
  /** "on" or "off": the panel layout in Universal mode, the CSMS in EVtivity mode. */
  powerSharing(): string;
  csms(): { url: string | null; fromBootstrap: boolean };
  setCsms(url: string, caPem: string): Promise<string | null>;
  members(): { admission: string; list: string[]; open: boolean };
  setMembers(list: string[], open: boolean): Promise<string | null>;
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
  offline(): Record<string, string>;
  setOffline(values: Record<string, string>): Promise<string[]>;
  held(): Promise<HeldSummary[]>;
  retryHeld(stationId: string | null): Promise<number>;
  exportHeld(): Promise<unknown>;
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
          body: `<div class="tiles">${tiles}</div>${card('Details', `<div class="table-wrap"><table>${rows}</table></div>`)}`,
        };
      }
      case '/csms': {
        const c = actions.csms();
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
              `<p class="note">A change applies after the controller restarts.</p>${REQUIRED_NOTE}${form(
                '/csms',
                csrf,
                grid(
                  fields.field('CSMS URL', 'url', {
                    type: 'url',
                    required: true,
                    pattern: 'wss://.+',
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
                ),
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
      case '/certificate':
        return {
          title: 'Certificate',
          lead: 'The server certificate the stations see.',
          body: card(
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
          ),
        };
      case '/held': {
        const held = await actions.held();
        const rows = held
          .map(
            (h) =>
              `<tr><td>${esc(h.stationId)}</td><td>${badge(`${String(h.count)} held`, 'warn')}</td><td>${esc(new Date(h.oldestAt).toISOString())}</td></tr>`,
          )
          .join('');
        return {
          title: 'Held Messages',
          lead: 'Transaction messages the CSMS refused. They are kept, never dropped.',
          body:
            card(
              null,
              held.length === 0
                ? emptyState(
                    'No held messages.',
                    '<p>A transaction message the CSMS refuses appears here, to retry or export.</p>',
                  )
                : `<div class="table-wrap"><table><thead><tr><th scope="col">Station</th><th scope="col">Held</th><th scope="col">Oldest</th></tr></thead><tbody>${rows}</tbody></table></div>`,
            ) +
            (universal
              ? card(
                  'Retry or Export',
                  form(
                    '/held/retry',
                    csrf,
                    fields.field('Station', 'stationId', { hint: 'Empty: every station.' }),
                    'Retry',
                  ) +
                    `<div class="btn-row">${form('/held/export', csrf, '', 'Export JSON', 'secondary')}</div>`,
                )
              : ''),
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
    if (
      (path === '/csms' || path === '/certificate') &&
      !(await auth.confirm(body.get('password') ?? '', address(req)))
    ) {
      await this.#audit(req, account, `${path.slice(1)}_refused`, 'password');
      await done(path === '/csms' ? 'CSMS' : 'Certificate', ['the password is wrong'], path);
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
        await done(
          'Members',
          await change(
            'members_changed',
            `${String(list.length)} listed, open ${String(open)}`,
            async () => one(await actions.setMembers(list, open)),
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
      case '/held/retry': {
        const stationId = (body.get('stationId') ?? '').trim();
        await this.#audit(req, account, 'held_retry', stationId === '' ? 'all' : stationId);
        const released = await actions.retryHeld(stationId === '' ? null : stationId);
        await done(
          'Held Messages',
          [],
          '/held',
          `${String(released)} messages released for delivery.`,
        );
        return;
      }
      case '/held/export': {
        await this.#audit(req, account, 'held_export', '');
        res.writeHead(200, {
          ...securityHeaders(),
          'content-type': 'application/json',
          'content-disposition': 'attachment; filename="held-messages.json"',
        });
        res.end(JSON.stringify(await actions.exportHeld(), null, 2));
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
