// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { parentGone } from './parent-gone.js';

it('waits while the process runs and resolves when it was killed', async () => {
  const parent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  await once(parent, 'spawn');
  let gone = false;
  const wait = parentGone(parent.pid, 10).then(() => {
    gone = true;
  });
  await sleep(100);
  expect(gone).toBe(false);
  parent.kill('SIGKILL');
  await wait;
  expect(gone).toBe(true);
});
