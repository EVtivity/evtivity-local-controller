// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { IncomingMessage, ServerResponse } from 'node:http';

/** Largest form body the admin page reads (a certificate chain and key fit). */
export const BODY_MAX_BYTES = 256 * 1024;
/** The session cookie: `__Host-` keeps it on this host, over HTTPS, at path /. */
export const SESSION_COOKIE = '__Host-lc-admin';

export class BodyTooLargeError extends Error {}

/** HTML text escaping for every value a page shows. */
export function esc(value: unknown): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Reads an urlencoded form body up to BODY_MAX_BYTES. */
export async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const type = req.headers['content-type'] ?? '';
  if (!type.startsWith('application/x-www-form-urlencoded')) return new URLSearchParams();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_MAX_BYTES) throw new BodyTooLargeError('body too large');
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}

/**
 * Security headers of every answer (plan 5.4). `Referrer-Policy: same-origin` sends no referrer to
 * other sites while the browser keeps sending this page's real Origin on its own form posts, which
 * the CSRF origin check needs. `no-referrer` would make Chromium send `Origin: null`, and the check
 * refuses that. Styles come only from the page's own stylesheet (`/admin.css`): no inline style.
 */
export function securityHeaders(): Record<string, string> {
  return {
    'content-security-policy':
      "default-src 'self'; style-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'cache-control': 'no-store',
    'strict-transport-security': 'max-age=31536000',
    'x-frame-options': 'DENY',
  };
}

export function sendHtml(
  res: ServerResponse,
  status: number,
  body: string,
  extra: Record<string, string | string[]> = {},
): void {
  res.writeHead(status, {
    ...securityHeaders(),
    'content-type': 'text/html; charset=utf-8',
    ...extra,
  });
  res.end(body);
}

export function redirect(
  res: ServerResponse,
  to: string,
  extra: Record<string, string | string[]> = {},
): void {
  res.writeHead(303, { ...securityHeaders(), location: to, ...extra });
  res.end();
}

/** A controller mode in plain words. */
export function modeLabel(mode: string): string {
  if (mode === 'universal') return 'Universal mode';
  if (mode === 'evtivity') return 'EVtivity mode';
  return mode;
}

/** Which stations the controller admits, in plain words. */
export function admissionLabel(kind: string): string {
  switch (kind) {
    case 'member_list':
      return 'Station list';
    case 'layout':
      return 'Stations of the panel layout';
    case 'open':
      return 'Any station the CSMS accepts';
    default:
      return kind;
  }
}

/** The page's one stylesheet, served by the admin server at this path. */
export const STYLESHEET_PATH = '/admin.css';

/** The nav links; `universal`: a settings page EVtivity mode does not show (decision D2). */
const NAV: readonly { href: string; label: string; universal: boolean }[] = [
  { href: '/', label: 'Status', universal: false },
  { href: '/csms', label: 'CSMS', universal: true },
  { href: '/members', label: 'Members', universal: true },
  { href: '/layout', label: 'Panel Layout', universal: true },
  { href: '/offline', label: 'Offline', universal: true },
  { href: '/certificate', label: 'Certificate', universal: true },
  { href: '/held', label: 'Held Messages', universal: false },
  { href: '/updates', label: 'Updates', universal: true },
  { href: '/mode', label: 'Mode', universal: false },
  { href: '/audit', label: 'Audit Log', universal: false },
  { href: '/account', label: 'Account', universal: false },
];

/** What a signed-in page shows around its body: the controller, its mode and the nav. */
export interface PageFrame {
  path: string;
  identity: string;
  /** The running mode in plain words ("Universal mode"). */
  mode: string;
  universal: boolean;
  /** The sign-out form (it carries the session's CSRF token). */
  signOut: string;
}

/** The EVtivity logo mark (assets/evtivity-logo.svg), served by the admin server at this path. */
export const LOGO_PATH = '/logo.svg';

const LOGO = (size: number): string =>
  `<img src="${LOGO_PATH}" alt="" width="${String(size)}" height="${String(size)}">`;

/**
 * One admin page: server-rendered HTML, no script, the same-origin stylesheet and logo only.
 * Without a frame (first run, sign-in, refusals) it is a centered card under the logo.
 */
export function page(title: string, body: string, frame: PageFrame | null, lead?: string): string {
  const head = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${esc(title)} - EVtivity Local Controller</title><link rel="icon" type="image/svg+xml" href="${LOGO_PATH}"><link rel="stylesheet" href="${STYLESHEET_PATH}"></head>`;
  if (frame === null) {
    return `${head}<body><main class="auth"><div class="auth-brand">${LOGO(64)}<span class="wordmark">EVtivity</span><span class="note">Local Controller</span></div><section class="card"><h1>${esc(title)}</h1>${body}</section></main></body></html>`;
  }
  const nav = `<nav aria-label="Pages"><ul>${NAV.filter((n) => frame.universal || !n.universal)
    .map(
      (n) =>
        `<li><a href="${n.href}"${n.href === frame.path ? ' aria-current="page"' : ''}>${esc(n.label)}</a></li>`,
    )
    .join('')}</ul>${frame.signOut}</nav>`;
  return `${head}<body><header class="top"><a class="brand" href="/">${LOGO(32)}<span class="wordmark">EVtivity</span><span class="product">Local Controller</span></a><p class="who"><span class="identity">${esc(frame.identity)}</span> ${badge(frame.mode, 'ok')}</p></header>${nav}<main><div class="page-head"><h1>${esc(title)}</h1>${lead === undefined ? '' : `<p class="lead">${esc(lead)}</p>`}</div>${body}</main></body></html>`;
}

export type Tone = 'ok' | 'off' | 'bad' | 'warn' | 'info';

/** A status shown as a colored badge. */
export function badge(text: string, tone: Tone): string {
  return `<span class="badge ${tone}">${esc(text)}</span>`;
}

/** The banner after a save: a success message or the problems. */
export function banner(problems: readonly string[], success = 'Saved.'): string {
  return problems.length === 0
    ? `<div class="banner ok" role="status">${esc(success)}</div>`
    : `<div class="banner bad" role="alert"><ul>${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>`;
}

/** What a page shows when it has nothing yet, and what to do next (`next` is trusted HTML). */
export function emptyState(title: string, next: string): string {
  return `<div class="empty-state"><strong>${esc(title)}</strong>${next}</div>`;
}

/** A section of a page. */
export function card(heading: string | null, inner: string): string {
  return `<section class="card">${heading === null ? '' : `<h2>${esc(heading)}</h2>`}${inner}</section>`;
}

/** A table that scrolls sideways on a narrow screen instead of the whole page. */
export function table(
  head: readonly string[],
  rows: readonly (readonly string[])[],
  empty = 'None',
): string {
  const th = head.map((h) => `<th scope="col">${esc(h)}</th>`).join('');
  const body =
    rows.length === 0
      ? `<tr><td colspan="${String(head.length)}" class="empty">${esc(empty)}</td></tr>`
      : rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('');
  return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
}

export type ButtonKind = 'primary' | 'secondary' | 'danger';

/** A form that posts with the session's CSRF token. */
export function form(
  action: string,
  csrf: string,
  inner: string,
  submit: string,
  kind: ButtonKind = 'primary',
): string {
  return `<form method="post" action="${esc(action)}"><input type="hidden" name="csrf" value="${esc(csrf)}">${inner}<div class="actions"><button type="submit" class="btn ${kind}">${esc(submit)}</button></div></form>`;
}

/**
 * A destructive action with its confirmation step built into the page (no script, no browser
 * dialog): the button opens a box that says what happens, and the form needs the box ticked
 * (`confirm=1`, checked again by the server).
 */
export function confirmForm(
  fields: Fields,
  action: string,
  csrf: string,
  inner: string,
  o: { open: string; warning: string; check?: string; submit: string },
): string {
  return `<details class="confirm"><summary>${esc(o.open)}</summary><div class="confirm-box"><p>${esc(o.warning)}</p>${form(
    action,
    csrf,
    inner + (o.check === undefined ? '' : fields.check(o.check, 'confirm', false, undefined, true)),
    o.submit,
    'danger',
  )}</div></details>`;
}

export interface FieldOptions {
  value?: unknown;
  /** The input type (default text); `number` takes any step unless `step` says otherwise. */
  type?: 'text' | 'number' | 'password' | 'url';
  required?: boolean;
  /** Shown after the label in brackets: "Breaker (A)". */
  unit?: string;
  /** A sentence under the field. */
  hint?: string;
  /** The error of this field, shown next to it. */
  error?: string | null;
  min?: number;
  max?: number;
  step?: number | 'any';
  pattern?: string;
  autocomplete?: string;
  minlength?: number;
  /** A select of these [value, label] options in place of an input. */
  options?: readonly (readonly [string, string])[];
  textarea?: boolean;
}

/**
 * The fields of one page. Each field is a label tied to its own input by `for` and `id`, stacked
 * above it, with its unit, a required mark, a hint and its error next to it. One instance per
 * rendered page keeps the ids unique.
 */
export class Fields {
  #n = 0;

  field(label: string, name: string, o: FieldOptions = {}): string {
    this.#n += 1;
    const id = `f${String(this.#n)}`;
    const described: string[] = [];
    const hint = o.hint === undefined ? '' : `<p class="hint" id="${id}-hint">${esc(o.hint)}</p>`;
    if (o.hint !== undefined) described.push(`${id}-hint`);
    const hasError = o.error !== undefined && o.error !== null && o.error !== '';
    const error = hasError ? `<p class="field-error" id="${id}-error">${esc(o.error)}</p>` : '';
    if (hasError) described.push(`${id}-error`);
    const attrs = [
      `id="${id}"`,
      `name="${esc(name)}"`,
      o.required === true ? 'required' : '',
      described.length > 0 ? `aria-describedby="${described.join(' ')}"` : '',
      hasError ? 'aria-invalid="true"' : '',
      o.autocomplete === undefined ? '' : `autocomplete="${esc(o.autocomplete)}"`,
    ]
      .filter((a) => a !== '')
      .join(' ');
    const value = typeof o.value === 'string' || typeof o.value === 'number' ? String(o.value) : '';
    let control: string;
    if (o.options !== undefined) {
      const known = o.options.some(([v]) => v === value);
      // A stored value outside the list stays selectable, so a save never changes it silently.
      const options = known || value === '' ? o.options : [...o.options, [value, value] as const];
      control = `<select ${attrs}>${options
        .map(
          ([v, l]) =>
            `<option value="${esc(v)}"${v === value ? ' selected' : ''}>${esc(l)}</option>`,
        )
        .join('')}</select>`;
    } else if (o.textarea === true) {
      control = `<textarea ${attrs}>${esc(value)}</textarea>`;
    } else {
      const type = o.type ?? 'text';
      const extra = [
        `type="${type}"`,
        type === 'number' ? `step="${String(o.step ?? 'any')}"` : '',
        o.min === undefined ? '' : `min="${String(o.min)}"`,
        o.max === undefined ? '' : `max="${String(o.max)}"`,
        o.minlength === undefined ? '' : `minlength="${String(o.minlength)}"`,
        o.pattern === undefined ? '' : `pattern="${esc(o.pattern)}"`,
        type === 'number' ? 'inputmode="decimal"' : '',
      ]
        .filter((a) => a !== '')
        .join(' ');
      control = `<input ${attrs} ${extra} value="${esc(value)}">`;
    }
    const unit = o.unit === undefined ? '' : ` <span class="unit">(${esc(o.unit)})</span>`;
    const req = o.required === true ? ' <span class="req" aria-hidden="true">*</span>' : '';
    return `<div class="field"><label for="${id}">${esc(label)}${unit}${req}</label>${control}${hint}${error}</div>`;
  }

  /** A checkbox with its label after it. */
  check(label: string, name: string, checked: boolean, hint?: string, required = false): string {
    this.#n += 1;
    const id = `f${String(this.#n)}`;
    const help = hint === undefined ? '' : `<p class="hint" id="${id}-hint">${esc(hint)}</p>`;
    return `<div class="check"><input type="checkbox" id="${id}" name="${esc(name)}" value="1"${checked ? ' checked' : ''}${required ? ' required' : ''}${hint === undefined ? '' : ` aria-describedby="${id}-hint"`}><label for="${id}">${esc(label)}</label>${help}</div>`;
  }
}

/** A grid of fields: one column on a phone, more on a wider screen. */
export const grid = (inner: string): string => `<div class="grid">${inner}</div>`;

/** The note a form with required fields carries. */
export const REQUIRED_NOTE =
  '<p class="note">Fields marked <span class="req">*</span> are required.</p>';
