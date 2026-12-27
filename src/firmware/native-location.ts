// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Where a native install (a package on the host, not the container image) takes its releases from.
 * The controller and the native updater both check a requested location with this one rule: only
 * the archive of this platform, of the version its folder names, below the configured base URL.
 */
export const DEFAULT_RELEASE_BASE_URL =
  'https://github.com/EVtivity/evtivity-local-controller/releases/download';

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?`;

export function isReleaseVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && new RegExp(`^${VERSION}$`).test(value);
}

/** `linux-x64`, `linux-arm64`, `win-x64`, `win-arm64` or `darwin-arm64`: the archive names. */
export function platformId(platform: string = process.platform, arch: string = process.arch) {
  return `${platform === 'win32' ? 'win' : platform}-${arch}`;
}

/** Why a release base URL is refused, or null. */
export function releaseBaseUrlProblem(value: string): string | null {
  const url = URL.parse(value);
  if (url === null) return 'must be a URL';
  if (url.protocol !== 'https:') return 'must use https://';
  if (url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    return 'must be a plain address without a query, a fragment or credentials';
  }
  return value.endsWith('/') ? 'must not end with a slash' : null;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Matches `<base>/v<version>/evtivity-lc-<version>-<platform>.tar.gz`; group 1 is the version. */
export function nativeLocationPattern(baseUrl: string, platform: string): RegExp {
  return new RegExp(
    `^${escapeRegExp(baseUrl)}/v(${VERSION})/${escapeRegExp('evtivity-lc-')}\\1-${escapeRegExp(platform)}\\.tar\\.gz$`,
  );
}

export function archiveName(version: string, platform: string): string {
  return `evtivity-lc-${version}-${platform}.tar.gz`;
}

const PRERELEASE = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/;

/** Semantic version order (semver.org 11): negative when `a` is older than `b`. */
export function compareVersions(a: string, b: string): number {
  const x = PRERELEASE.exec(a);
  const y = PRERELEASE.exec(b);
  if (x === null || y === null) throw new Error(`not a version: ${x === null ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const order = Number(x[i]) - Number(y[i]);
    if (order !== 0) return order;
  }
  const [p, q] = [x[4], y[4]];
  if (p === q) return 0;
  if (p === undefined) return 1;
  if (q === undefined) return -1;
  const [left, right] = [p.split('.'), q.split('.')];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const [l, r] = [left[i], right[i]];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const [ln, rn] = [/^\d+$/.test(l), /^\d+$/.test(r)];
    if (ln && rn) return Number(l) - Number(r);
    if (ln !== rn) return ln ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}
