// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { rmSync } from 'node:fs';
import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { always, ONE_VERSION, PW_A } from '../common.js';
import { check } from '../helpers.js';
import {
  addedRows,
  copyDirOut,
  differingParts,
  exportSecrets,
  filesUnder,
  findSecrets,
  readStore,
  rowsOf,
  secretForms,
  sharedSequence,
  storeKey,
  type StoreDump,
} from './support.js';

/** A column value at least this long can hold a salted hash (a 16-byte salt alone is 16). */
const HASH_MIN = 32;

/** True when the dump holds a row for the station with a hash-sized column value. */
function hasCredentialRow(added: StoreDump, stationId: string): boolean {
  return rowsOf(added, stationId).some((r) => r.row.some((v) => v.length >= HASH_MIN));
}

export const TC_LC_B_04: CaseDefinition = {
  id: 'TC_LC_B_04',
  name: 'Credentials cache holds only a salted hash',
  module: 'B',
  requirements: [
    { id: 'LC.053', section: '4.1', page: '22' },
    { id: '3.3.1', section: '3.3.1', page: '6' },
  ],
  doc: {
    purpose:
      'The station password is never persisted: the credentials cache holds a salted hash (LC.053).',
    prerequisites: [
      'RS-EV or RS-UN with members S1 and S2, both known to the CSMS with the same password pwA.',
      'The runner opens the encrypted store with its own key material (the store key file it wrote to /config and the passphrase it chose), as an attacker with physical access and the key would.',
    ],
    configuration:
      'Defaults (Functions: Proxy in EVtivity mode, AuthorizationCache in Universal mode): the cache does not depend on the function.',
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON'],
    steps: [
      {
        station: 'S1 connects with pwA and boots (RS-ON); then S2 does the same with pwA.',
        csms: 'Accepts /S1 and /S2 and both boots.',
        expected:
          'After each admission the decrypted store (lc.db with its WAL, copied out of the running container) holds a new row for that station with a hash-sized value: the dump after S1 and the dump after S2 are recorded.',
      },
      {
        lc: 'The container is stopped (docker stop).',
        expected:
          'Neither the dumps, the files of /data (store and WAL), the container filesystem (docker diff and docker export) nor the container output contain pwA, the base64 of S1:pwA or S2:pwA, or the hex or base64 of the MD5, SHA-1, SHA-256 or SHA-512 of pwA, S1:pwA or S2:pwA.',
      },
      {
        expected:
          "The values S2's admission added share no 16-byte sequence with the values S1's admission added (the same password stores differently, so a salt is used).",
      },
    ],
    validations: [
      'The final store dump, read after the stop, holds the credential rows of both stations.',
    ],
    notes: [
      'Store reading: key = HKDF-SHA256(DER of the decrypted store key file, salt "evtivity-lc-store-key-v1", info "LC01", 32 bytes), SQLCipher 4 scheme with a raw key; SECURITY.md documents the SQLCipher store and the encrypted key files.',
      'Interpretation of step 3: "the bytes added" are the column values of the rows each admission added for its station, compared table by table. The prefix and suffix two compared values share are removed first: a hash format header (algorithm and parameters) is the same by design and holds no secret. At least one compared value pair must keep 16 bytes or more after that, or the step fails (no salted value found).',
      'The container runs with a read-only root filesystem and a tmpfs /tmp; docker diff lists every changed path of the container layer, and docker export streams the whole filesystem. The tmpfs is gone after the stop and cannot be read black-box.',
      'Versions: 2.1 only, the cache does not depend on the station version.',
    ],
  },
  versions: ONE_VERSION,
  applicability: always,
  // Start (up to 90 s), two admissions with store copies (up to 15 s each), the stop (20 s
  // grace) and the scans (docker export of the image, about 0.5 GB).
  budgetMs: () => 220_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A, S2: PW_A } });
    const key = storeKey(lab);
    const dumps: StoreDump[] = [await readStore(lab, key)];
    const added: Record<string, StoreDump> = {};
    await ctx.step(1, 'each admission adds a hash-sized row for its station', async () => {
      for (const id of ['S1', 'S2']) {
        await lab.online(id);
        const before = dumps.at(-1) ?? {};
        let last: StoreDump = {};
        await waitUntil(
          async () => {
            try {
              last = await readStore(lab, key);
            } catch {
              return false;
            }
            return hasCredentialRow(addedRows(before, last), id);
          },
          `a credential row of ${id} in the store`,
          15_000,
        );
        dumps.push(last);
        added[id] = addedRows(before, last);
      }
      return `rows added: S1 ${String(rowsOf(added['S1'] ?? {}, 'S1').length)}, S2 ${String(rowsOf(added['S2'] ?? {}, 'S2').length)}`;
    });
    await lab.container.stop();
    const final = await readStore(lab, key);
    dumps.push(final);
    await ctx.step(2, 'no password or password-derived digest anywhere', async () => {
      const forms = secretForms([PW_A, `S1:${PW_A}`, `S2:${PW_A}`], [`S1:${PW_A}`, `S2:${PW_A}`]);
      const hits: string[] = [];
      for (const [i, d] of dumps.entries()) {
        for (const f of findSecrets(Buffer.from(JSON.stringify(d)), forms))
          hits.push(`dump ${String(i)}: ${f}`);
      }
      const dataDir = await copyDirOut(lab, '/data');
      try {
        for (const file of filesUnder(dataDir)) {
          for (const f of findSecrets(file.bytes, forms)) hits.push(`/data ${file.path}: ${f}`);
        }
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
      const diff = await lab.container.diff();
      for (const f of findSecrets(Buffer.from(diff), forms)) hits.push(`docker diff: ${f}`);
      const exported = await exportSecrets(lab, forms);
      for (const f of exported.found) hits.push(`docker export: ${f}`);
      const logs = await lab.container.logs();
      for (const f of findSecrets(Buffer.from(logs), forms)) hits.push(`container output: ${f}`);
      check(hits.length === 0, `found ${hits.join('; ')}`);
      const changed = diff.trim() === '' ? 0 : diff.trim().split('\n').length;
      return `${String(forms.length)} forms absent from ${String(dumps.length)} dumps, /data, docker diff (${String(changed)} paths), docker export (${String(Math.round(exported.bytes / 1e6))} MB) and ${String(logs.split('\n').length)} output lines`;
    });
    await ctx.step(3, "S2's added values share no 16-byte sequence with S1's", () => {
      check(
        rowsOf(final, 'S1').length > 0 && rowsOf(final, 'S2').length > 0,
        'the final store lacks a row of S1 or S2',
      );
      const a = added['S1'] ?? {};
      const b = added['S2'] ?? {};
      let salted = 0;
      const shared: string[] = [];
      for (const table of Object.keys(a)) {
        const rowsA = rowsOf({ [table]: a[table] ?? [] }, 'S1');
        const rowsB = rowsOf({ [table]: b[table] ?? [] }, 'S2');
        for (const ra of rowsA) {
          for (const rb of rowsB) {
            for (const [k, va] of ra.row.entries()) {
              const vb = rb.row[k] ?? '';
              if (va === vb) {
                if (va.length >= HASH_MIN)
                  shared.push(`${table}: identical value ${va.slice(0, 24)}...`);
                continue;
              }
              const [da, db] = differingParts(va, vb);
              if (da.length >= 16 && db.length >= 16) salted++;
              const s = sharedSequence(da, db, 16);
              if (s !== undefined) shared.push(`${table}: shares "${s}"`);
            }
          }
        }
      }
      check(shared.length === 0, shared.join('; '));
      check(salted > 0, 'no stored value pair differs in 16 bytes or more (no salted value found)');
      return `${String(salted)} value pair(s) differ in 16 bytes or more with no shared 16-byte sequence`;
    });
  },
};
