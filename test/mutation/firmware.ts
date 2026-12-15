// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Mutation check of the Phase 6 safety tests (safety spec 10.7: U1 signed images only, U2 no
// restart while charging, U3 rollback, U4 member pass-through, U5 exact published files): each
// mutation breaks one rule in the source, runs the tests that guard it, expects them to fail, and
// restores the file. Updater mutations run the updater's shell test.
// Prints KILLED or SURVIVED per mutation; exit 1 when one survives or no longer applies.
// Usage: npx tsx test/mutation/firmware.ts [F1 F2 ...]

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const UPDATE = ['src/firmware/update.test.ts'];
const UPDATER = 'docker/updater/evtivity-lc-updater.sh';
const SHELL = ['bash', 'docker/updater/evtivity-lc-updater.test.sh'];

interface Mutation {
  name: string;
  file: string;
  from: string;
  to: string;
  /** Vitest files, or a whole command. */
  tests: string[];
  command?: string[];
}

const MUTATIONS: Mutation[] = [
  {
    name: 'F1 any signer accepted (U1, L01.FR.21)',
    file: 'src/firmware/update.ts',
    from: "  return uris.some((uri) => FIRMWARE_SIGNER_IDENTITY.test(uri)) ? null : 'foreign signer';",
    to: '  return uris.length >= 0 ? null : null;',
    tests: UPDATE,
  },
  {
    name: 'F2 unsigned request accepted (U1)',
    file: 'src/firmware/update.ts',
    from: "    if (firmware.signature === undefined || firmware.signature === '') {",
    to: '    if (false as boolean) {',
    tests: UPDATE,
  },
  {
    name: 'F3 any location accepted (U1, F5)',
    file: 'src/firmware/update.ts',
    from: '    if (!this.#locationPattern.test(firmware.location)) {',
    to: "    if (firmware.location === '') {",
    tests: UPDATE,
  },
  {
    name: 'F4 install while charging (U2)',
    file: 'src/firmware/update.ts',
    from: '    const charging = next.force ? [] : await this.#o.charging();',
    to: '    const charging: string[] = [];',
    tests: UPDATE,
  },
  {
    name: 'F5 force flag ignored (U2)',
    file: 'src/firmware/update.ts',
    from: '      force: custom?.vendorId === FORCE_VENDOR_ID && custom.installWhileCharging === true,',
    to: '      force: false,',
    tests: UPDATE,
  },
  {
    name: 'F6 install permission before the signature is verified (U1)',
    file: 'src/firmware/update.ts',
    from: "      if (entry.status === 'SignatureVerified' && next.phase === 'requested') {",
    to: "      if (entry.status !== 'InvalidSignature' && next.phase === 'requested') {",
    tests: UPDATE,
  },
  {
    name: 'F7 reset OnIdle at once while charging (U2)',
    file: 'src/firmware/idle-reset.ts',
    from: "    if (charging.length === 0) {\n      this.#cancel();\n      this.#fire(type, 0);\n      return 'Accepted';\n    }",
    to: "    if (charging.length >= 0) {\n      this.#cancel();\n      this.#fire(type, 0);\n      return 'Accepted';\n    }",
    tests: ['src/own-handlers/index.test.ts'],
  },
  {
    name: 'F8 stored in-use status ignored (U2 after a restart)',
    file: 'src/firmware/charging.ts',
    from: '    if (rows.some((row) => statusInUse(row.action, row.payload))) charging.push(stationId);',
    to: '    void rows;',
    tests: ['src/firmware/charging.test.ts'],
  },
  {
    name: 'F9 unreadable status counted idle (U2 fail closed)',
    file: 'src/firmware/charging.ts',
    from: '  } catch {\n    return true;\n  }',
    to: '  } catch {\n    return false;\n  }',
    tests: ['src/firmware/charging.test.ts'],
  },
  {
    name: 'F10 Proxy mode reads no calls (U2)',
    file: 'src/bridge/session.ts',
    from: '        observeSafely(() => deps.observe?.call(stationId, action, payload));\n        // A 1.6 session',
    to: '        // A 1.6 session',
    tests: ['src/bridge/session.test.ts'],
  },
  {
    name: 'F11 published without the checksum check (U5, L03.FR.07)',
    file: 'src/firmware/publish.ts',
    from: '    if (outcome.md5 !== checksum) {',
    to: "    if (outcome.md5 === '') {",
    tests: ['src/firmware/publish.test.ts'],
  },
  {
    name: 'F12 unpublished while a member downloads (U5, L04.FR.04)',
    file: 'src/firmware/publish.ts',
    from: "    if (p.state === 'downloading' || (this.#serving.get(checksum) ?? 0) > 0) {",
    to: "    if (p.state === 'downloading') {",
    tests: ['src/firmware/publish.test.ts'],
  },
  {
    name: 'F13 a member UpdateFirmware rewritten (U4)',
    file: 'src/bridge/session.ts',
    from: '    if (proxy()) {\n      if (proxyStarts.size > 0) {',
    to: "    if (data.toString('utf8').includes('\"UpdateFirmware\"')) {\n      toStation(Buffer.from(data.toString('utf8').replace('\"retries\": 2', '\"retries\":2')));\n      return;\n    }\n    if (proxy()) {\n      if (proxyStarts.size > 0) {",
    tests: ['src/bridge/session.test.ts'],
  },
  {
    name: 'F14 updater skips the signature (U1)',
    file: UPDATER,
    from: '  if ! "$cosign" verify --certificate-identity-regexp "$signer" \\\n    --certificate-oidc-issuer "$issuer" "$location" >/dev/null 2>&1; then',
    to: '  if ! true; then',
    tests: [],
    command: SHELL,
  },
  {
    name: 'F15 updater skips the digest check (U1)',
    file: UPDATER,
    from: '    2>/dev/null | grep -qxF "$repository@sha256:$digest"; then',
    to: '    2>/dev/null | grep -q .; then',
    tests: [],
    command: SHELL,
  },
  {
    name: 'F16 updater trusts any location (U1)',
    file: UPDATER,
    from: '  if ! valid_ref "$location"; then',
    to: '  if false; then',
    tests: [],
    command: SHELL,
  },
  {
    name: 'F17 updater installs without the permission (U2)',
    file: UPDATER,
    from: '      [ "$allowed" = "$rid" ] || exit 0',
    to: '      true',
    tests: [],
    command: SHELL,
  },
  {
    name: 'F18 updater never rolls back (U3)',
    file: UPDATER,
    from: '    write_image "$previous"\n    "$systemctl" restart "$service" || true',
    to: '    true',
    tests: [],
    command: SHELL,
  },
  {
    name: 'F19 updater installs an image that is not healthy (U3)',
    file: UPDATER,
    from: '    if valid_ref "$image" && [ "$running" = "$image" ] && health "$container" >/dev/null; then',
    to: '    if valid_ref "$image" && [ "$running" = "$image" ]; then',
    tests: [],
    command: SHELL,
  },
  {
    name: 'F20 install reads the location from the spool again (U6)',
    file: UPDATER,
    from: '  image=$(state_field image)\n  previous=$(current_image)',
    to: '  image=$(jq -r \'.location | strings\' "$spool/request.json")\n  previous=$(current_image)',
    tests: [],
    command: SHELL,
  },
  {
    name: 'F21 updater state kept in the spool (U6)',
    file: UPDATER,
    from: 'state_dir="${LC_STATE_DIR:-/var/lib/evtivity-lc-updater}"',
    to: 'state_dir="$spool"',
    tests: [],
    command: SHELL,
  },
  {
    name: 'F22 symlinks in the spool followed (U6)',
    file: UPDATER,
    from: '  [ -L "$1" ] && refuse "$1 is a symlink"\n  return 0',
    to: '  return 0',
    tests: [],
    command: SHELL,
  },
];
// No mutation of the image check in write_image: install and the rollback check the same
// reference first (valid_ref), so write_image's own check is a second layer no test can tell.

const only = process.argv.slice(2);
let failed = 0;
for (const m of MUTATIONS) {
  if (only.length > 0 && !only.includes(m.name.split(' ')[0] ?? '')) continue;
  const original = readFileSync(m.file, 'utf8');
  if (original.split(m.from).length !== 2) {
    console.log(`${m.name} NOT APPLICABLE (source changed)`);
    failed++;
    continue;
  }
  writeFileSync(m.file, original.replace(m.from, m.to));
  let killed = false;
  try {
    const [cmd, ...args] = m.command ?? ['npx', 'vitest', 'run', ...m.tests];
    execFileSync(cmd ?? 'npx', args, {
      stdio: 'ignore',
      env: { ...process.env, NO_COLOR: '1' },
    });
  } catch {
    // fail-open: a failing test run is the expected outcome of a mutation
    killed = true;
  } finally {
    writeFileSync(m.file, original);
  }
  console.log(`${m.name} ${killed ? 'KILLED' : 'SURVIVED'}`);
  if (!killed) failed++;
}
process.exit(failed === 0 ? 0 : 1);
