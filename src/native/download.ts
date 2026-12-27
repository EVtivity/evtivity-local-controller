// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { get } from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAX_REDIRECTS = 5;
/** No byte for this long ends the attempt. */
const IDLE_MS = 60_000;

/** More bytes than the signed manifest names. */
export class TooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`the download is larger than ${String(maxBytes)} bytes`);
    this.name = 'TooLargeError';
  }
}

export interface DownloadOptions {
  maxBytes: number;
  /** Extra trusted CA certificates (the tests). */
  ca?: string;
}

async function request(url: string, ca: string | undefined, hops = 0): Promise<IncomingMessage> {
  if (new URL(url).protocol !== 'https:') throw new Error('refused: the address is not https');
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = get(
      url,
      {
        timeout: IDLE_MS,
        ...(ca === undefined ? {} : { ca }),
        headers: { 'user-agent': 'evtivity-lc' },
      },
      resolve,
    );
    req.once('timeout', () => req.destroy(new Error('the download stopped')));
    req.once('error', reject);
  });
  const status = res.statusCode ?? 0;
  if (status >= 300 && status < 400 && res.headers.location !== undefined) {
    res.resume();
    if (hops >= MAX_REDIRECTS) throw new Error('too many redirects');
    return request(new URL(res.headers.location, url).href, ca, hops + 1);
  }
  if (status !== 200) {
    res.resume();
    throw new Error(`the server answered ${String(status)}`);
  }
  return res;
}

/** Passes at most `maxBytes` on and hashes them. */
function meter(maxBytes: number): { stream: Transform; sha256: () => string } {
  const hash = createHash('sha256');
  let bytes = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        callback(new TooLargeError(maxBytes));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  return { stream, sha256: () => hash.digest('hex') };
}

/** Downloads a small file (https only, also after redirects). */
export async function downloadBytes(url: string, o: DownloadOptions): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const { stream } = meter(o.maxBytes);
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  await pipeline(await request(url, o.ca), stream);
  return Buffer.concat(chunks);
}

/** Downloads to a new file and resolves with its SHA-256; a failed download leaves no file. */
export async function downloadFile(url: string, file: string, o: DownloadOptions): Promise<string> {
  const { stream, sha256 } = meter(o.maxBytes);
  try {
    await pipeline(
      await request(url, o.ca),
      stream,
      createWriteStream(file, { flags: 'wx', mode: 0o600, flush: true }),
    );
  } catch (err) {
    await rm(file, { force: true });
    throw err;
  }
  return sha256();
}
