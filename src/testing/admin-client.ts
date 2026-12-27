// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { request } from 'node:https';

export interface AdminReply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** A small HTTPS client for the admin page in tests: forms, a cookie jar of one, an Origin. */
export class AdminClient {
  readonly #port: number;
  readonly #ca: string;
  cookie: string | undefined;
  /** Accepts any certificate, as a person does who clicks through the warning. */
  insecure = false;

  readonly #servername: string | undefined;

  /** `servername`: the name the certificate carries when it does not name 127.0.0.1. */
  constructor(port: number, ca: string, servername?: string) {
    this.#servername = servername;
    this.#port = port;
    this.#ca = ca;
  }

  get origin(): string {
    return `https://127.0.0.1:${String(this.#port)}`;
  }

  send(
    method: 'GET' | 'POST',
    path: string,
    form?: Record<string, string>,
    headers: Record<string, string> = {},
  ): Promise<AdminReply> {
    const body = form === undefined ? undefined : new URLSearchParams(form).toString();
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: this.#port,
          path,
          method,
          ca: this.#ca,
          rejectUnauthorized: !this.insecure,
          ...(this.#servername === undefined ? {} : { servername: this.#servername }),
          headers: {
            ...(method === 'POST' ? { origin: this.origin } : {}),
            ...(body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
            ...(this.cookie === undefined ? {} : { cookie: this.cookie }),
            ...headers,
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
              headers: res.headers,
              body: Buffer.concat(chunks).toString(),
            });
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  /** The CSRF token of a signed-in page. */
  async csrf(path = '/'): Promise<string> {
    const page = await this.send('GET', path);
    const match = /name="csrf" value="([^"]+)"/.exec(page.body);
    if (match?.[1] === undefined)
      throw new Error(`no CSRF token on ${path} (${String(page.status)})`);
    return match[1];
  }
}
