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
  SESSION_COOKIE,
  cookie,
  esc,
  form,
  page,
  readForm,
  redirect,
  securityHeaders,
  sendHtml,
} from './http.js';

/** What the admin page reads and changes; the controller implements it (plan 5.4). */
export interface AdminActions {
  mode(): { running: ControllerMode; next: ControllerMode; fixed: boolean };
  status(): Record<string, string>;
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
            sendHtml(res, 413, page('Too Large', '<p>The form is too large.</p>', false));
            return;
          }
          this.#o.logger.error({ err }, 'admin page request failed');
          if (!res.headersSent)
            sendHtml(res, 500, page('Error', '<p>The request failed.</p>', false));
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
    if (req.method === 'POST' && !sameOrigin(req)) {
      sendHtml(res, 403, page('Refused', '<p>The request came from another site.</p>', false));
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
        sendHtml(res, 403, page('Signed Out', '<p>Sign in again.</p>', false));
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
          page('Refused', '<p>The form is out of date. Open the page again.</p>', false),
        );
        return;
      }
    }
    const universal = actions.mode().running === 'universal';
    if (!universal && UNIVERSAL_ONLY.has(path)) {
      sendHtml(res, 404, page('Not Found', '<p>The CSMS sets this in EVtivity mode.</p>', true));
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
      const message =
        typeof result === 'string'
          ? 'The first-run code is not valid.'
          : `Password: ${result.problem}.`;
      sendHtml(res, 400, this.#setupPage(message));
      return;
    }
    sendHtml(res, 200, this.#setupPage(null));
  }

  #setupPage(error: string | null): string {
    return page(
      'Set Up the Local Controller',
      `${error === null ? '' : `<p class="error">${esc(error)}</p>`}<p>Enter the first-run code from the file the controller wrote on the gateway (admin-first-run-code next to its store) and choose the admin password.</p><form method="post" action="/setup"><p><label>First-run code <input name="code" autocomplete="off" required></label></p><p><label>Admin password <input type="password" name="password" autocomplete="new-password" minlength="12" required></label></p><p><button type="submit">Set Up</button></p></form>`,
      false,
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
    return page(
      'Sign In',
      `${error === null ? '' : `<p class="error">${esc(error)}</p>`}<form method="post" action="/sign-in"><p><label>Name <input name="user" value="admin" autocomplete="username" required></label></p><p><label>Password <input type="password" name="password" autocomplete="current-password" required></label></p><p><button type="submit">Sign In</button></p></form>`,
      false,
    );
  }

  async #get(
    res: ServerResponse,
    path: string,
    session: AdminSession,
    universal: boolean,
  ): Promise<void> {
    const { actions } = this.#o;
    const csrf = session.csrf;
    const signOut = form('/sign-out', csrf, '', 'Sign Out');
    const ok = (title: string, body: string): void => {
      sendHtml(res, 200, page(title, `${body}${signOut}`, true));
    };
    switch (path) {
      case '/': {
        const rows = Object.entries(actions.status())
          .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`)
          .join('');
        ok('Status', `<table>${rows}</table>`);
        return;
      }
      case '/csms': {
        const c = actions.csms();
        ok(
          'CSMS',
          `<p>CSMS: ${esc(c.url ?? 'not set up')}${c.fromBootstrap ? ' (set by the bootstrap file)' : ''}</p><p class="note">A change applies after the controller restarts.</p>${form('/csms', csrf, '<p><label>CSMS URL (wss://) <input name="url" required></label></p><p><label>CSMS root CA (PEM)<textarea name="ca" required></textarea></label></p><p><label>Admin password <input type="password" name="password" autocomplete="current-password" required></label></p>', 'Save')}`,
        );
        return;
      }
      case '/members': {
        const m = actions.members();
        ok(
          'Members',
          `<p>Admission now: ${esc(m.admission)}. With a panel layout, exactly its stations are admitted.</p>${form('/members', csrf, `<p><label>Station identities, one per line<textarea name="list">${esc(m.list.join('\n'))}</textarea></label></p><p><label><input type="checkbox" name="open" value="1"${m.open ? ' checked' : ''}> Admit any station the CSMS accepts (only without a panel layout)</label></p>`, 'Save')}`,
        );
        return;
      }
      case '/layout':
        ok(
          'Panel Layout',
          `<p>Power sharing: ${esc(actions.powerSharing())}</p>` +
            renderLayoutEditor(
              actions.layoutDraft(),
              csrf,
              actions.layoutStatus(),
              actions.layoutVersion(),
            ),
        );
        return;
      case '/layout.json':
        res.writeHead(200, {
          ...securityHeaders(),
          'content-type': 'application/json',
          'content-disposition': 'attachment; filename="layout.json"',
        });
        res.end(JSON.stringify(actions.layoutDraft(), null, 2));
        return;
      case '/offline': {
        const values = actions.offline();
        const inputs = Object.entries(values)
          .map(
            ([k, v]) =>
              `<p><label>${esc(k)} <input name="${esc(k)}" value="${esc(v)}"></label></p>`,
          )
          .join('');
        ok(
          'Offline',
          `${universal ? '<p class="note">LocalLoadBalancing follows the panel layout: storing a layout adds it, and it stays while a removed layout holds the stations at 0 kW. Open admission after a removed layout takes it out.</p>' : ''}${form('/offline', csrf, inputs, 'Save')}`,
        );
        return;
      }
      case '/certificate':
        ok(
          'Certificate',
          form(
            '/certificate',
            csrf,
            '<p><label>Server certificate chain (PEM, leaf first)<textarea name="cert" required></textarea></label></p><p><label>Private key (PEM)<textarea name="key" required></textarea></label></p><p><label>Key passphrase, when the key is encrypted <input type="password" name="passphrase" autocomplete="off"></label></p><p><label>Admin password <input type="password" name="password" autocomplete="current-password" required></label></p>',
            'Upload',
          ),
        );
        return;
      case '/held': {
        const held = await actions.held();
        const rows = held
          .map(
            (h) =>
              `<tr><td>${esc(h.stationId)}</td><td>${esc(h.count)}</td><td>${esc(new Date(h.oldestAt).toISOString())}</td></tr>`,
          )
          .join('');
        ok(
          'Held Messages',
          `<p>Transaction messages the CSMS refused. They are kept, never dropped.</p><table><tr><th>Station</th><th>Held</th><th>Oldest</th></tr>${rows}</table>${universal ? `${form('/held/retry', csrf, '<p><label>Station (empty: all) <input name="stationId"></label></p>', 'Retry')}${form('/held/export', csrf, '', 'Export JSON')}` : ''}`,
        );
        return;
      }
      case '/updates':
        ok(
          'Updates',
          form(
            '/updates',
            csrf,
            '<p><label>Image (repository@sha256:digest) <input name="location" required></label></p><p><label><input type="checkbox" name="force" value="1"> Install while members charge</label></p><p><label>Admin password <input type="password" name="password" autocomplete="current-password" required></label></p>',
            'Request Update',
          ),
        );
        return;
      case '/mode': {
        const m = actions.mode();
        const other: ControllerMode = m.running === 'universal' ? 'evtivity' : 'universal';
        ok(
          'Mode',
          `<p>Running: ${esc(m.running)} mode. Next start: ${esc(m.next)} mode.</p>${m.fixed ? '<p>The bootstrap file sets the mode.</p>' : form('/mode', csrf, `<input type="hidden" name="mode" value="${other}"><p>Switch to ${esc(other)} mode. The controller restarts once no member charges.</p><p><label><input type="checkbox" name="force" value="1"> Restart now, even while members charge</label></p><p><label>Password <input type="password" name="password" autocomplete="current-password" required></label></p>`, `Switch to ${other === 'universal' ? 'Universal' : 'EVtivity'} Mode`)}`,
        );
        return;
      }
      case '/audit': {
        const table = (rows: AuditRow[]): string =>
          `<table><tr><th>Time</th><th>Address</th><th>Account</th><th>Event</th><th>Detail</th></tr>${rows
            .map(
              (r) =>
                `<tr><td>${esc(new Date(r.at).toISOString())}</td><td>${esc(r.address)}</td><td>${esc(r.account)}</td><td>${esc(r.event)}</td><td>${esc(r.detail)}</td></tr>`,
            )
            .join('')}</table>`;
        ok(
          'Audit Log',
          `<h2>Changes</h2>${table(await actions.audit(500))}<h2>Failed sign-ins</h2>${table(await actions.audit(200, 'attempt'))}`,
        );
        return;
      }
      case '/account':
        ok(
          'Account',
          form(
            '/account',
            csrf,
            '<p><label>Current password <input type="password" name="current" autocomplete="current-password" required></label></p><p><label>New password <input type="password" name="next" autocomplete="new-password" minlength="12" required></label></p>',
            'Change Password',
          ),
        );
        return;
      default:
        sendHtml(res, 404, page('Not Found', '<p>No such page.</p>', true));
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
    const done = (title: string, problems: string[], back: string): void => {
      sendHtml(
        res,
        problems.length === 0 ? 200 : 400,
        page(
          title,
          problems.length === 0
            ? `<p>Saved.</p><p><a href="${esc(back)}">Back</a></p>`
            : `<ul class="error">${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul><p><a href="${esc(back)}">Back</a></p>`,
          true,
        ),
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
      done(path === '/csms' ? 'CSMS' : 'Certificate', ['the password is wrong'], path);
      return;
    }
    switch (path) {
      case '/csms': {
        const url = body.get('url') ?? '';
        done(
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
        done(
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
        done(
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
        done(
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
        done(
          'Panel Layout',
          await change('layout_removed', '', () =>
            actions.removeLayout(Number(body.get('version') ?? 'NaN')),
          ),
          '/layout',
        );
        return;
      case '/budget':
        done(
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
        done(
          'Offline',
          await change('offline_changed', JSON.stringify(values).slice(0, 500), () =>
            actions.setOffline(values),
          ),
          '/offline',
        );
        return;
      }
      case '/certificate':
        done(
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
        sendHtml(
          res,
          200,
          page(
            'Held Messages',
            `<p>${esc(released)} messages released for delivery.</p><p><a href="/held">Back</a></p>`,
            true,
          ),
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
          done('Updates', ['the password is wrong'], '/updates');
          return;
        }
        await this.#audit(req, account, 'update_requested', `${location} force ${String(force)}`);
        const status = await actions.requestUpdate(location, force);
        sendHtml(
          res,
          200,
          page(
            'Updates',
            `<p>Update request: ${esc(status)}.</p><p><a href="/updates">Back</a></p>`,
            true,
          ),
        );
        return;
      }
      case '/mode': {
        const mode = body.get('mode');
        if (mode !== 'universal' && mode !== 'evtivity') {
          done('Mode', ['unknown mode'], '/mode');
          return;
        }
        if (!(await auth.confirm(body.get('password') ?? '', address(req)))) {
          await this.#audit(req, account, 'mode_switch_refused', 'password');
          done('Mode', ['the password is wrong'], '/mode');
          return;
        }
        const force = body.get('force') === '1';
        done(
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
        done(
          'Account',
          [result === 'wrong' ? 'the current password is wrong' : result.problem],
          '/account',
        );
        return;
      }
      default:
        sendHtml(res, 404, page('Not Found', '<p>No such page.</p>', true));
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
