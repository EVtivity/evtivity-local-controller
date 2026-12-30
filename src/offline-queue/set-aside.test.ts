// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { setAsideStores, setAsideText, takeOverMessages } from './set-aside.js';

const NAME = 'store-set-aside-2027-01-02T03-04-05-000Z';
let dir: string;
let asked: { file: string; later: boolean }[];
let answer: () => { taken: number; held: boolean; now: boolean };
let reports: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-aside-'));
  mkdirSync(join(dir, NAME));
  writeFileSync(join(dir, NAME, 'lc.db'), 'store');
  asked = [];
  reports = [];
  answer = () => ({ taken: 2, held: false, now: true });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const start = (): Promise<void> =>
  takeOverMessages({
    store: {
      adoptQueue: (file, { later }) => {
        asked.push({ file, later });
        return Promise.resolve().then(answer);
      },
    },
    storeFile: join(dir, 'lc.db'),
    owner: 'csms',
    identity: 'LC01',
    report: (text) => reports.push(text),
    logger: memoryLogger().logger,
  });
const texts = async (): Promise<string[]> =>
  (await setAsideStores(join(dir, 'lc.db'))).map(setAsideText);

describe('a store set aside (I8)', () => {
  it('is named with what became of its messages, and reported once', async () => {
    expect(await texts()).toEqual([
      `${join(dir, NAME)}: its messages are taken over at the next start`,
    ]);
    await start();
    const text = `${join(dir, NAME)}: 2 waiting messages taken over. The folder can be deleted.`;
    expect(await texts()).toEqual([text]);
    expect(reports).toEqual([text]);
    answer = () => ({ taken: 2, held: false, now: false });
    await start();
    expect(reports).toHaveLength(1);
    expect(asked.map((a) => a.later)).toEqual([false, true]);
  });

  it('that cannot be read is reported and tried at every start', async () => {
    answer = () => {
      throw new Error('no such column: held');
    };
    await start();
    await start();
    expect(reports).toHaveLength(2);
    expect(reports[0]).toContain('could not be read (no such column: held)');
    answer = () => ({ taken: 1, held: true, now: true });
    await start();
    expect(await texts()).toEqual([
      `${join(dir, NAME)}: 1 waiting message taken over. The ones of another CSMS are kept as refused messages. The folder can be deleted.`,
    ]);
  });

  it('R1 a folder without a store is none', async () => {
    mkdirSync(join(dir, `${NAME}-2`));
    expect(await texts()).toHaveLength(1);
    await start();
    expect(asked).toHaveLength(1);
  });

  it('reads a note cut by a power loss as none', async () => {
    writeFileSync(join(dir, NAME, 'messages.json'), '{"ta');
    expect((await setAsideStores(join(dir, 'lc.db')))[0]?.result).toBeNull();
    expect(await setAsideStores(join(dir, 'none', 'lc.db'))).toEqual([]);
  });
});
