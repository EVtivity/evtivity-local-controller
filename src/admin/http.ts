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
 * refuses that.
 */
export function securityHeaders(): Record<string, string> {
  return {
    'content-security-policy':
      "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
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

/** One admin page: plain HTML, no script, inline styles only. */
export function page(title: string, body: string, nav: boolean): string {
  const links = nav
    ? `<nav><a href="/">Status</a> <a href="/csms">CSMS</a> <a href="/members">Members</a> <a href="/layout">Panel Layout</a> <a href="/offline">Offline</a> <a href="/certificate">Certificate</a> <a href="/held">Held Messages</a> <a href="/updates">Updates</a> <a href="/mode">Mode</a> <a href="/audit">Audit Log</a> <a href="/account">Account</a></nav>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} - Local Controller</title><style>body{font-family:system-ui,sans-serif;margin:16px;max-width:960px}nav a{margin-right:12px}textarea{width:100%;min-height:12em;font-family:monospace}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px;text-align:left}.error{color:#b00020}.note{color:#555}</style></head><body><h1>${esc(title)}</h1>${links}${body}</body></html>`;
}

/** A form that posts with the session's CSRF token. */
export function form(action: string, csrf: string, inner: string, submit: string): string {
  return `<form method="post" action="${esc(action)}"><input type="hidden" name="csrf" value="${esc(csrf)}">${inner}<p><button type="submit">${esc(submit)}</button></p></form>`;
}
