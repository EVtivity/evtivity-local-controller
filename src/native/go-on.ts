// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createInterface } from 'node:readline/promises';
import { SetupError } from './setup.js';

/** Asks before something ends every session; `--yes` answers it, and a script must say so. */
export async function goOn(
  yes: boolean,
  input: NodeJS.ReadableStream & { isTTY?: boolean },
  output: NodeJS.WritableStream,
): Promise<boolean> {
  if (yes) return true;
  if (input.isTTY !== true) throw new SetupError('Say --yes to go on without a question.');
  const terminal = createInterface({ input, output });
  const answer = await terminal.question('Go on? [y/N] ');
  terminal.close();
  return /^y(es)?$/i.test(answer.trim());
}
