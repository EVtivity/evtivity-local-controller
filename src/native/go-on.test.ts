// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { goOn } from './go-on.js';

const keyboard = (isTTY: boolean) => Object.assign(new PassThrough(), { isTTY });

describe('the question before a restart', () => {
  it.each([
    ['yes', true],
    ['Y', true],
    [' y ', true],
    ['no', false],
    ['', false],
    ['yes please', false],
  ])('"%s" is %s', async (answer, wanted) => {
    const [input, output] = [keyboard(true), new PassThrough()];
    const reply = goOn(false, input, output);
    // As Windows sends the Enter key.
    input.write(`${answer}\r\n`);
    expect(await reply).toBe(wanted);
    expect(String(output.read())).toContain('Go on? [y/N] ');
  });

  it('asks nothing with --yes, and nobody without a terminal', async () => {
    const output = new PassThrough();
    expect(await goOn(true, keyboard(false), output)).toBe(true);
    await expect(goOn(false, keyboard(false), output)).rejects.toThrow('--yes');
    expect(output.read()).toBeNull();
  });
});
