// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { request } from 'node:https';
import { StepFailure } from '../runner/types.js';

export interface AdminReply {
  status: number;
  location: string | undefined;
  body: string;
}

/**
 * The admin page client (Universal mode configuration, the "separate channel" of note section 2,
 * p. 3): HTTPS forms with the page's own CSRF token and Origin, one session cookie. It reads only
 * what a browser sees.
 */
export class AdminClient {
  cookie: string | undefined;

  constructor(
    public port: number,
    readonly ca: string,
  ) {}

  get origin(): string {
    return `https://localhost:${String(this.port)}`;
  }

  send(method: 'GET' | 'POST', path: string, form?: Record<string, string>): Promise<AdminReply> {
    const body = form === undefined ? undefined : new URLSearchParams(form).toString();
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          servername: 'localhost',
          port: this.port,
          path,
          method,
          ca: this.ca,
          headers: {
            host: `localhost:${String(this.port)}`,
            ...(method === 'POST' ? { origin: this.origin } : {}),
            ...(body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
            ...(this.cookie === undefined ? {} : { cookie: this.cookie }),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const set = res.headers['set-cookie']?.[0];
            if (set !== undefined) this.cookie = set.split(';')[0];
            resolve({
              status: res.statusCode ?? 0,
              location: res.headers.location,
              body: Buffer.concat(chunks).toString(),
            });
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  async csrf(path = '/'): Promise<string> {
    const page = await this.send('GET', path);
    const match = /name="csrf" value="([^"]+)"/.exec(page.body);
    if (match?.[1] === undefined) {
      throw new StepFailure(`admin page: no form token on ${path} (HTTP ${String(page.status)})`);
    }
    return match[1];
  }

  /** First run: the code from the controller's file and the admin password. */
  async setup(code: string, password: string): Promise<void> {
    const r = await this.send('POST', '/setup', { code, password });
    if (r.status !== 302 && r.status !== 303)
      throw new StepFailure(`admin setup refused (HTTP ${String(r.status)})`);
  }

  async signIn(password: string, user = 'admin'): Promise<AdminReply> {
    this.cookie = undefined;
    return this.send('POST', '/sign-in', { user, password });
  }

  /** Posts a form of a signed-in page with its CSRF token; returns the problems the page shows. */
  async post(path: string, form: Record<string, string>, page = path): Promise<string[]> {
    const csrf = await this.csrf(page);
    const r = await this.send('POST', path, { ...form, csrf });
    if (r.status === 302 && r.location !== undefined) {
      const next = await this.send('GET', r.location);
      return problems(next.body);
    }
    if (r.status >= 400) return [`HTTP ${String(r.status)}`, ...problems(r.body)];
    return problems(r.body);
  }

  /** Posts and fails the step when the page shows a problem. */
  async postOk(path: string, form: Record<string, string>, page = path): Promise<void> {
    const found = await this.post(path, form, page);
    if (found.length > 0) throw new StepFailure(`admin page ${path}: ${found.join('; ')}`);
  }

  /** The layout version the Panel Layout form carries. */
  async layoutVersion(): Promise<number> {
    const page = await this.send('GET', '/layout');
    const match = /name="version" value="(\d+)"/.exec(page.body);
    if (match?.[1] === undefined) throw new StepFailure('admin page: no layout version');
    return Number(match[1]);
  }

  /** The form version of the Certificate page (profile 3 forms). */
  async certificateVersion(): Promise<string> {
    const page = await this.send('GET', '/certificate');
    const match = /name="version" value="([^"]*)"/.exec(page.body);
    return match?.[1] ?? '';
  }
}

/** Problems the page shows: field errors and alert banners. */
export function problems(html: string): string[] {
  const found: string[] = [];
  for (const m of html.matchAll(/<div class="banner bad"[^>]*>([\s\S]*?)<\/div>/g)) {
    found.push(strip(m[1] ?? ''));
  }
  for (const m of html.matchAll(/class="field-error"[^>]*>([\s\S]*?)<\//g))
    found.push(strip(m[1] ?? ''));
  for (const m of html.matchAll(/<li class="problem"[^>]*>([\s\S]*?)<\/li>/g))
    found.push(strip(m[1] ?? ''));
  return found.filter((s) => s !== '');
}

function strip(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
