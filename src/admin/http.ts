// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Html } from './ui.js';

/** Largest form body the admin page reads (a certificate chain and key fit). */
export const BODY_MAX_BYTES = 256 * 1024;
/** The session cookie: `__Host-` keeps it on this host, over HTTPS, at path /. */
export const SESSION_COOKIE = '__Host-lc-admin';
/** The admin server serves the page's one stylesheet and the logo mark at these paths. */
export const STYLESHEET_PATH = '/admin.css';
export const LOGO_PATH = '/logo.svg';
export const SCRIPT_PATH = '/admin.js';

export class BodyTooLargeError extends Error {}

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
 * refuses that. Styles and the script come only from the page's own files (`/admin.css`,
 * `/admin.js`): nothing inline runs.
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
  body: Html,
  extra: Record<string, string | string[]> = {},
): void {
  res.writeHead(status, {
    ...securityHeaders(),
    'content-type': 'text/html; charset=utf-8',
    ...extra,
  });
  res.end(body.toString());
}

export function redirect(
  res: ServerResponse,
  to: string,
  extra: Record<string, string | string[]> = {},
): void {
  res.writeHead(303, { ...securityHeaders(), location: to, ...extra });
  res.end();
}
