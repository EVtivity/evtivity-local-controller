// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

function capture(): { lines: string[]; stream: Writable } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString('utf8'));
      callback();
    },
  });
  return { lines, stream };
}

describe('createLogger', () => {
  it('writes JSON lines with the service name', () => {
    const { lines, stream } = capture();
    createLogger({ destination: stream }).info({ identity: 'LC01' }, 'hello');
    const line = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect(line).toMatchObject({
      name: 'evtivity-local-controller',
      identity: 'LC01',
      msg: 'hello',
    });
  });

  it('redacts credentials at the top level and one level down', () => {
    const { lines, stream } = capture();
    createLogger({ destination: stream }).info(
      {
        password: 'top-secret',
        security: { password: 'nested-secret' },
        headers: { authorization: 'Basic abc' },
      },
      'credentials',
    );
    const text = lines.join('');
    expect(text).not.toContain('top-secret');
    expect(text).not.toContain('nested-secret');
    expect(text).not.toContain('Basic abc');
    expect(text).toContain('[redacted]');
  });
});
