// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// What the installer scripts do on macOS and what the signing step refuses, run with stand-ins:
// nothing is installed. The Linux scripts run in packaging/linux/smoke.sh.

import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../..');
const script = (name: string): string =>
  readFileSync(join(ROOT, 'packaging/macos/scripts', name), 'utf8');
/** The part of a script from one text up to another. */
function part(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`the script does not hold ${from}`);
  return text.slice(start, end);
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-packaging-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
function command(name: string, text: string): void {
  writeFileSync(join(dir, name), `#!/bin/sh\n${text}\n`);
  chmodSync(join(dir, name), 0o755);
}
const sh = (text: string): { status: number | null; out: string } => {
  const run = spawnSync('/bin/sh', ['-ec', text], {
    encoding: 'utf8',
    env: { PATH: `${dir}:/usr/bin:/bin` },
  });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
};

describe('the macOS installation', () => {
  const load = part(script('postinstall'), 'load() {', 'if [ -f "$state/config');
  const launchctl = (ends: number): void => {
    // `print` finds the old job until it was asked `ends` times.
    command(
      'launchctl',
      `echo "$1" >> ${dir}/calls
       [ "$1" != print ] || [ "$(grep -c print ${dir}/calls)" -lt ${String(ends)} ]`,
    );
    command('sleep', ':');
  };
  const calls = (): string[] => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');

  it('M5 loads a job only after the old one has ended', () => {
    launchctl(4);
    expect(sh(`${load}\nload x`).status).toBe(0);
    expect(calls()).toEqual(['enable', 'print', 'print', 'print', 'print', 'bootstrap']);
  });

  it('M5 gives up on an old job that never ends', () => {
    launchctl(1_000);
    expect(sh(`${load}\nload x`)).toMatchObject({ status: 1 });
    expect(calls()).not.toContain('bootstrap');
    expect(calls().length).toBeLessThan(50);
  });

  const at = (text: string): string => text.replaceAll('/usr/local/evtivity-lc', dir);
  const version = (folder: string, text: string): void => {
    mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, folder, 'version'), text);
  };
  const before = (): string =>
    at(part(`${script('preinstall')}#end`, '# What an installation left', '#end'));
  const after = (): string => at(part(script('postinstall'), 'package=', '"$lc" updater'));

  it('L4 keeps the old files until all new ones are there', () => {
    version('package', 'old');
    version('package.new', 'half of an earlier try');
    expect(sh(before()).status).toBe(0);
    expect(existsSync(join(dir, 'package.new'))).toBe(false);
    expect(readFileSync(join(dir, 'package', 'version'), 'utf8')).toBe('old');
    version('package.new', 'new');
    expect(sh(after()).status).toBe(0);
    expect(readFileSync(join(dir, 'package', 'version'), 'utf8')).toBe('new');
    expect(existsSync(join(dir, 'package.old'))).toBe(false);
    // Stopped between the two renames: the next one starts from the old files.
    version('package.old', 'old');
    rmSync(join(dir, 'package'), { recursive: true });
    expect(sh(before()).status).toBe(0);
    expect(readFileSync(join(dir, 'package', 'version'), 'utf8')).toBe('old');
  });
});

describe('the answers a management tool leaves for the macOS package', () => {
  const answersOf = (): string => part(script('postinstall'), 'request=', 'make() {');
  it.each([
    [{}, 'setup', 'none'],
    [{ port: 9000 }, 'setup --station-port 9000', 'none'],
    [
      { csms: 'https://csms.example/api/', code: 'AB-CD' },
      'setup --csms https://csms.example/api/',
      'AB-CD',
    ],
    [
      { csms: 'https://c', code: 'AB', port: 9000 },
      'setup --station-port 9000 --csms https://c',
      'AB',
    ],
  ])('%j', (answers, wanted, code) => {
    // plutil is only on a Mac: -extract <key> raw -o - <file>
    command(
      'plutil',
      `exec "${process.execPath}" -e 'const v = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8"))[process.argv[1]]; if (v === undefined) process.exit(1); console.log(v)' "$2" "$6"`,
    );
    // No argument holds the code: every user can read those.
    command('lc', 'echo "$*"; echo "${LC_SETUP_CODE-none}"; exit 1');
    const request = join(dir, 'setup-request.json');
    writeFileSync(request, JSON.stringify(answers));
    const text = `${answersOf()}${part(script('postinstall'), 'set --\n', '# The person at the Mac')}`;
    expect(sh(`state=${dir}\nlc=${dir}/lc\n${text}\necho "\${LC_SETUP_CODE-gone}"`)).toEqual({
      status: 0,
      out: `${wanted}\n${code}\ngone\n`,
    });
    expect(existsSync(request)).toBe(false);
  });

  it('their file with the setup code goes before anything that can end the installation', () => {
    const request = join(dir, 'setup-request.json');
    writeFileSync(request, 'not JSON');
    expect(sh(`state=${dir}\n${answersOf()}`).status).toBe(0);
    expect(existsSync(request)).toBe(false);
    const before = script('postinstall').split('request="$state/setup-request.json"')[0];
    // Comments, the two paths and nothing else.
    expect(before?.split('\n').filter((line) => !/^(#|$|set -e$|state=|lc=)/.test(line))).toEqual(
      [],
    );
  });
});

describe('the setup of install.sh', () => {
  const text = readFileSync(join(ROOT, 'packaging/linux/install.sh'), 'utf8');
  const run = (args: string): string => {
    command('evtivity-lc', 'echo "$*"; echo "${LC_SETUP_CODE-none}"');
    const read = part(text, "  version=''", '  [ "$(id -u)"');
    const setup = part(text, '    # A mirror serves', '  fi\n}');
    return sh(`fail() { echo "$1"; exit 1; }\nset -- ${args}\n${read}\n${setup}`).out;
  };
  it.each([
    ['--csms https://c --code AB-CD --identity x', 'setup --csms https://c --identity x\nAB-CD\n'],
    ['--code=AB-CD --csms https://c', 'setup --csms https://c\nAB-CD\n'],
    ['--from https://m/ --version 1.2.3', 'setup --releases-from https://m\nnone\n'],
    ['--csms https://c --code', '--code needs a value.\n'],
  ])('%s', (args, wanted) => {
    expect(run(args)).toBe(wanted);
  });
});

describe('the release workflow', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');

  it('makes no release when a package job did not succeed', () => {
    const job = part(`${workflow}#end`, '  github-release:', '#end');
    const condition = part(job, '${{', '}}').slice(3);
    /** The condition with the results of the jobs before it, read as JavaScript. */
    const runs = (on: string, packages: string, publish = 'success'): unknown =>
      runInNewContext(condition, {
        cancelled: () => false,
        vars: { NATIVE_PACKAGES: on },
        needs: { publish: { result: publish }, packages: { result: packages } },
      });
    expect(runs('true', 'success')).toBe(true);
    for (const result of ['skipped', 'failure', 'cancelled'])
      expect(runs('true', result)).toBe(false);
    expect(runs('', 'skipped')).toBe(true);
    expect(runs('', 'skipped', 'failure')).toBe(false);
    // The signing waits for the installer tests and is skipped with them.
    const sign = part(workflow, '  packages:\n', '  github-release:');
    expect(sign).toContain('needs: [prepare, installers, desktop-packages]');
    expect(sign).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
  });

  it('completes a release that exists already', () => {
    const release = (exists: boolean, prerelease: string): string[] => {
      rmSync(join(dir, 'calls'), { force: true });
      command('gh', `echo "$*" >> ${dir}/calls; [ "$2" != view ] || ${exists ? 'true' : 'false'}`);
      const run = sh(`bash ${ROOT}/scripts/github-release.sh v1.2.3 notes.md ${prerelease} a b`);
      expect(run).toEqual({ status: 0, out: '' });
      return readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').slice(1);
    };
    const texts = '--title v1.2.3 --notes-file notes.md --verify-tag';
    expect(release(false, 'false')).toEqual([`release create v1.2.3 ${texts} a b`]);
    expect(release(true, 'true')).toEqual([
      'release upload v1.2.3 --clobber a b',
      `release edit v1.2.3 ${texts} --prerelease --latest=false --draft=false`,
    ]);
  });
});

describe('the signing step', () => {
  const sign = (keys: string[], key: string): { status: number | null; out: string } => {
    const file = join(dir, 'keys.json');
    writeFileSync(file, JSON.stringify({ keys }));
    mkdirSync(join(dir, 'release'), { recursive: true });
    writeFileSync(join(dir, 'release', 'evtivity-lc-1.0.0-linux-x64.tar.gz'), 'x');
    const run = spawnSync(
      process.execPath,
      [join(ROOT, 'packaging/sign-release.mjs'), 'manifest', join(dir, 'release')],
      { encoding: 'utf8', env: { LC_KEYS: file, RELEASE_MANIFEST_KEY: key } },
    );
    return { status: run.status, out: `${run.stdout}${run.stderr}` };
  };
  const pair = (): { pub: string; key: string } => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return {
      pub: publicKey.export({ type: 'spki', format: 'pem' }),
      key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    };
  };

  it('M3 signs only when controllers get the spare key too', () => {
    const [current, spare] = [pair(), pair()];
    expect(sign([current.pub, spare.pub], current.key).status).toBe(0);
    expect(sign([current.pub], current.key).out).toContain('must hold two keys');
    expect(sign([current.pub, current.pub], current.key).out).toContain('must hold two keys');
    // The spare signs once the current one is out of use.
    expect(sign([current.pub, spare.pub], spare.key).status).toBe(0);
  });
});

describe('the NSIS that makes the Windows installers', () => {
  const file = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

  it('is one without the known hole, CVE-2026-42171', () => {
    const { nsis } = JSON.parse(file('packaging/tools.json')) as {
      nsis: { version: string; package: string };
    };
    const [major = 0, minor = 0] = nsis.version.split('.').map(Number);
    expect(major > 3 || (major === 3 && minor >= 12), nsis.version).toBe(true);
    expect(nsis.package.replace(/-[^-]*$/, '')).toBe(nsis.version);
  });

  it.each([
    ['v3.13', 0],
    ['v3.13-1', 0],
    ['v3.14', 0],
    ['v4.0', 0],
    ['v3.11-1', 1],
    ['v3.09-4', 1],
    ['v2.51', 1],
    ['', 1],
  ])('%s ends with %i', (version, status) => {
    command('makensis', `echo '${version}'`);
    command('node', `exec "${process.execPath}" "$@"`);
    const check = part(file('packaging/windows/build.sh'), "node -e '", '# WinSW runs');
    expect(sh(check).status).toBe(status);
  });

  it('is the pinned one in the workflows', () => {
    for (const name of ['installers', 'release']) {
      const workflow = file(`.github/workflows/${name}.yml`);
      expect(workflow).toContain('packaging/windows/install-nsis.sh');
      expect(workflow).not.toMatch(/apt-get install[^\n]*nsis/);
    }
  });
});

describe('the Windows installer', () => {
  const nsi = readFileSync(join(ROOT, 'packaging/windows/installer.nsi'), 'utf8');

  it('gives a service its account whether it was there or not, and before a start', () => {
    const service = part(nsi, '!macro Service ID', '!macroend');
    const made = part(service, '${If} $1 != 0', '${EndIf}');
    expect(made).toContain('" install');
    expect(made).not.toContain('Account');
    expect(service.split(made)[1]).toMatch(/^\$\{EndIf\}\s+!insertmacro Account \$\{ID\}\n/);
    const fail = part(nsi, 'Function Fail', 'FunctionEnd');
    expect(fail).toMatch(
      /Account EvtivityLcUpdater\s+\$\{If\} \$Result == 0\s+!insertmacro Run '[^']* start EvtivityLcUpdater'/,
    );
    const section = part(nsi, 'Section Install', 'SectionEnd');
    for (const id of ['EvtivityLc', 'EvtivityLcUpdater']) {
      const account = section.indexOf(`!insertmacro Service ${id}\n`);
      expect(account).toBeGreaterThan(0);
      expect(section.indexOf(`start ${id}'`)).toBeGreaterThan(account);
    }
  });

  it('gives no program the setup code as an argument', () => {
    expect(nsi.split('\n').filter((line) => /Run '.*\$Code/.test(line))).toEqual([]);
    expect(nsi).toMatch(/StrCpy \$1 \$Code\s+System::Call '[^']*\(t "LC_SETUP_CODE", t r1\)'/);
  });
});

describe('what the installers say about themselves', () => {
  const file = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
  const plain = (text: string): string => text.replace(/\s+/g, ' ');
  const installSh = file('packaging/linux/install.sh');
  const nsi = file('packaging/windows/installer.nsi');
  const page = plain(file('packaging/macos/resources/welcome.html'));
  const cli = file('src/native/cli.ts');

  it('the same words about data in the three installers', () => {
    const text = plain(part(installSh, 'The controller collects', '\n\nEOF'));
    expect(text).toContain('IP address.');
    for (const place of [plain(nsi), page]) expect(place).toContain(text);
  });

  it('the years, the name and the license of LICENSE', () => {
    const license = file('LICENSE');
    const years = /^The Licensed Work is \(c\) (.+)$/m.exec(license)?.[1] ?? 'missing';
    const line = `${years} ${/^# (.+)$/m.exec(license)?.[1] ?? 'missing'}`;
    expect(installSh).toContain(`(c) ${line}\n`);
    expect(cli).toContain(`'(c) ${line}'`);
    expect(page).toContain(`&copy; ${line}`);
    expect(nsi).toContain(`"\${U+00A9} ${line}"`);
    expect(nsi).toContain(`"(c) ${line}"`);
  });

  it('no more on the Windows page than it shows', () => {
    // 16 lines, measured in the font of the page with a tenth to spare; the rest would be cut.
    const text = /MUI_WELCOMEPAGE_TEXT "(.+)"/.exec(nsi)?.[1] ?? '';
    expect(text.replaceAll('$\\r$\\n', '').length).toBeLessThanOrEqual(560);
    expect(text.split('$\\r$\\n$\\r$\\n')).toHaveLength(3);
  });

  it.each([
    ['evtivity-lc_1.2.3-rc.4_amd64.deb', '1.2.3-rc.4'],
    ['evtivity-lc-1.2.3-1.x86_64.rpm', '1.2.3'],
    ['evtivity-lc-1.2.3-rc.4-1.aarch64.rpm', '1.2.3-rc.4'],
  ])('the version of %s is %s', (name, version) => {
    const run = sh(`${part(installSh, 'about() {', 'fetch() {')}\nabout ${name}`);
    expect(run.out.split('\n')[0]).toBe(`EVtivity Local Controller ${version}`);
  });
});
