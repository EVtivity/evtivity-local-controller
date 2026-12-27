// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Mutation check of the Phase 6 safety tests (safety spec 10.7: U1 images only from the pinned
// repository by digest, U2 no restart while charging, U3 rollback, U4 member pass-through, U5 exact published files): each
// mutation breaks one rule in the source, runs the tests that guard it, expects them to fail, and
// restores the file. Updater mutations run the updater's shell test.
// Prints KILLED or SURVIVED per mutation; exit 1 when one survives or no longer applies.
// Usage: npx tsx test/mutation/firmware.ts [F1 F2 ...]

import { runMutations, withModes, type Mutation } from './runner.js';

const UPDATE = ['src/firmware/update.test.ts'];
const UPDATER = 'docker/updater/evtivity-lc-updater.sh';
const SHELL = ['bash', 'docker/updater/evtivity-lc-updater.test.sh'];

const MUTATIONS: Mutation[] = [
  {
    name: 'F25 the end of an old update comes back over a new request (L01.FR.24)',
    file: 'src/firmware/update.ts',
    from: '    if (this.#newest !== undefined && this.#newest !== record.requestId) return false;',
    to: '    if (this.#record()?.requestId !== record.requestId) return false;',
    tests: UPDATE,
  },
  {
    name: 'F3 any location accepted (U1, F5)',
    file: 'src/firmware/update.ts',
    from: '    if (!this.#o.locationPattern.test(firmware.location)) {',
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
    name: 'F6 install permission before the digest is checked (U1)',
    file: 'src/firmware/update.ts',
    from: "      if (entry.status === 'Downloaded' && next.phase === 'requested') {",
    to: "      if (entry.status !== 'DownloadFailed' && next.phase === 'requested') {",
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
    from: '    if (relaying()) {\n      if (proxyStarts.size > 0 || calledCsms) {',
    to: "    if (data.toString('utf8').includes('\"UpdateFirmware\"')) {\n      toStation(Buffer.from(data.toString('utf8').replace('\"retries\": 2', '\"retries\":2')));\n      return;\n    }\n    if (relaying()) {\n      if (proxyStarts.size > 0 || calledCsms) {",
    tests: ['src/bridge/session.test.ts'],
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
  {
    name: 'F23 status file private',
    file: UPDATER,
    from: '  chmod 0640 "$tmp"',
    to: '  true',
    tests: [],
    command: SHELL,
  },
  {
    name: 'F24 status file written through a planted link',
    file: UPDATER,
    from: '  replace_path "$tmp" "$spool/status.jsonl"',
    to: '  cat "$tmp" > "$spool/status.jsonl"; chmod 0640 "$spool/status.jsonl"',
    tests: [],
    command: SHELL,
  },
  {
    name: 'F26 the clock decides about a new image (U3)',
    file: UPDATER,
    from: `    watched=$((watched + poll))
`,
    to: `    watched=$(($(now) - started))
`,
    tests: [],
    command: SHELL,
  },
  {
    name: 'F27 an image that cannot use the store is waited for (U3)',
    file: UPDATER,
    from: `    if [ -n "$why" ]; then
`,
    to: `    if [ "$why" = never ]; then
`,
    tests: [],
    command: SHELL,
  },
  {
    name: 'F28 what an earlier try said ends the next one (U3)',
    file: UPDATER,
    from: `  rm -f "$spool/store-refused.json"
`,
    to: ``,
    tests: [],
    command: SHELL,
  },
  {
    name: 'F29 a container changes the store without a copy',
    file: 'src/store/core.ts',
    from: `options.copyBeforeMigration === true && schema > 0`,
    to: `options.copyBeforeMigration === true && schema < 0`,
    tests: ['src/main.test.ts'],
  },
  {
    name: 'F30 the image of before does not bring its store back',
    file: 'src/main.ts',
    from: `      if (!(await snapshot.restoreMigrationCopy(SCHEMA_VERSION))) throw err;
`,
    to: `      throw err;
`,
    tests: ['src/main.test.ts'],
  },
  {
    name: 'F31 an old copy comes back weeks later',
    file: 'src/main.ts',
    from: `        dropMigrationCopies(dirname(storeFile));
`,
    to: ``,
    tests: ['src/main.test.ts'],
  },
  {
    name: 'F32 the host updater is not told',
    file: 'src/main.ts',
    from: `      await refused?.(why).catch(`,
    to: `      await Promise.resolve().catch(`,
    tests: ['src/main.test.ts'],
  },
];
// No mutation of the image check in write_image: install and the rollback check the same
// reference first (valid_ref), so write_image's own check is a second layer no test can tell.

// Mode-specific firmware code (MUTATION_MODE runs only these; the default run covers the rest):
// publishing (src/firmware/publish.ts) and the OnIdle reset are EVtivity mode only, since
// PublishFirmware and Reset come on the own connection. The member firmware relay, the update
// flow, the idle check and the updater shell test run the same in both modes: shared.
runMutations(
  withModes(MUTATIONS, { F7: ['evtivity'], F11: ['evtivity'], F12: ['evtivity'] }),
  process.argv,
);
