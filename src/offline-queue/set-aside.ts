// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { STORE_SET_ASIDE } from '../lib/launcher-protocol.js';
import type { Logger } from '../lib/logger.js';
import type { Store } from '../store/index.js';

/** What became of the messages of a store set aside: written beside it, for `evtivity-lc status`. */
const RESULT = 'messages.json';
const resultSchema = z.union([
  z.object({ taken: z.int().nonnegative(), held: z.boolean() }),
  z.object({ problem: z.string() }),
]);
export type SetAsideResult = z.infer<typeof resultSchema>;

/** The store of a version that was taken back, and what became of its waiting messages. */
export interface SetAsideStore {
  folder: string;
  /** Null until a controller started after the way back. */
  result: SetAsideResult | null;
}

/** Every store set aside beside the store, oldest first. A folder without one is none. */
export async function setAsideStores(storeFile: string): Promise<SetAsideStore[]> {
  const dataDir = dirname(storeFile);
  const names = await readdir(dataDir).catch(() => []);
  return Promise.all(
    names
      .filter((name) => name.startsWith(STORE_SET_ASIDE))
      .filter((name) => existsSync(join(dataDir, name, basename(storeFile))))
      .sort()
      .map(async (name) => {
        const folder = join(dataDir, name);
        const text = await readFile(join(folder, RESULT), 'utf8').catch(() => 'null');
        let result: SetAsideResult | null = null;
        try {
          result = resultSchema.nullable().catch(null).parse(JSON.parse(text));
        } catch {
          // Cut by a power loss: the next start writes it again.
        }
        return { folder, result };
      }),
  );
}

/** One line about a store set aside, for the status command, the admin page and the CSMS. */
export function setAsideText({ folder, result }: SetAsideStore): string {
  if (result === null) return `${folder}: its messages are taken over at the next start`;
  if ('problem' in result) return `${folder}: its messages could not be read (${result.problem})`;
  const count = `${String(result.taken)} waiting ${result.taken === 1 ? 'message' : 'messages'}`;
  return result.held
    ? `${folder}: ${count} taken over. The ones of another CSMS are kept as refused messages. The folder can be deleted.`
    : `${folder}: ${count} taken over. The folder can be deleted.`;
}

/**
 * Before anything reads the queue: takes over the waiting messages of the stores that were set aside
 * when an update went back (safety spec I8). A store that cannot be read stays as it is and is tried
 * again at every start, so a later version that can read it finds it.
 */
export async function takeOverMessages(o: {
  store: Pick<Store, 'adoptQueue'>;
  storeFile: string;
  /** The present CSMS (`csmsOwner`) and the identity of the controller there. */
  owner: string;
  identity: string;
  /** The CSMS hears about a store whose messages were taken over now, or cannot be. */
  report: (text: string) => void;
  logger: Logger;
}): Promise<void> {
  for (const aside of await setAsideStores(o.storeFile)) {
    let result: SetAsideResult;
    let now = true;
    try {
      const { now: fresh, ...adopted } = await o.store.adoptQueue(
        join(aside.folder, basename(o.storeFile)),
        {
          name: basename(aside.folder),
          owner: o.owner,
          identity: o.identity,
          // The first try runs before this store took a message of its own.
          later: aside.result !== null,
        },
      );
      now = fresh;
      result = adopted;
    } catch (err) {
      o.logger.error({ err, folder: aside.folder }, 'messages of the newer store not taken over');
      result = { problem: err instanceof Error ? err.message : String(err) };
    }
    if (JSON.stringify(result) === JSON.stringify(aside.result) && !now) continue;
    await writeFile(join(aside.folder, RESULT), JSON.stringify(result), { mode: 0o640 }).catch(
      (err: unknown) => {
        o.logger.error({ err }, 'result of the takeover not written');
      },
    );
    if (now) o.report(setAsideText({ folder: aside.folder, result }));
  }
}
