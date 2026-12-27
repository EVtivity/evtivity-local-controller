// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RELEASE_BASE_URL as BASE,
  compareVersions,
  isReleaseVersion,
  nativeLocationPattern,
  platformId,
  releaseBaseUrlProblem,
} from './native-location.js';

describe('native release locations (I1)', () => {
  const pattern = nativeLocationPattern(BASE, 'linux-arm64');

  it('takes the archive of this platform and names its version', () => {
    for (const v of ['0.1.57', '0.1.57-beta.1']) {
      expect(pattern.exec(`${BASE}/v${v}/evtivity-lc-${v}-linux-arm64.tar.gz`)?.[1]).toBe(v);
    }
    expect(
      nativeLocationPattern('https://mirror.example/lc', 'darwin-arm64').test(
        'https://mirror.example/lc/v1.2.3/evtivity-lc-1.2.3-darwin-arm64.tar.gz',
      ),
    ).toBe(true);
  });

  it.each([
    ['another platform', `${BASE}/v0.1.57/evtivity-lc-0.1.57-linux-x64.tar.gz`],
    ['two versions', `${BASE}/v0.1.57/evtivity-lc-0.1.56-linux-arm64.tar.gz`],
    ['another base', `https://evil.example/v0.1.57/evtivity-lc-0.1.57-linux-arm64.tar.gz`],
    ['a query', `${BASE}/v0.1.57/evtivity-lc-0.1.57-linux-arm64.tar.gz?x=1`],
    ['a parent folder', `${BASE}/v../evtivity-lc-..-linux-arm64.tar.gz`],
    ['an image', `ghcr.io/evtivity/evtivity-local-controller@sha256:${'a'.repeat(64)}`],
    [
      'a host that only looks alike',
      BASE.replace('github.com', 'githubXcom') + '/v1.2.3/evtivity-lc-1.2.3-linux-arm64.tar.gz',
    ],
  ])('refuses %s', (_what, location) => {
    expect(pattern.test(location)).toBe(false);
  });

  it('base URLs are https only and plain', () => {
    expect(releaseBaseUrlProblem(BASE)).toBeNull();
    for (const bad of [
      'http://a.example/x',
      'x',
      'https://a.example/x/',
      'https://u:p@a.example/x',
      'https://a.example/x?y=1',
    ]) {
      expect(releaseBaseUrlProblem(bad)).not.toBeNull();
    }
  });

  it('names platforms like the archives', () => {
    expect(platformId('win32', 'x64')).toBe('win-x64');
    expect(platformId('linux', 'arm64')).toBe('linux-arm64');
    expect(platformId('darwin', 'arm64')).toBe('darwin-arm64');
  });

  it('orders versions, prereleases before their release', () => {
    const sorted = [
      '0.1.56',
      '0.1.57-beta.1',
      '0.1.57-beta.2',
      '0.1.57-beta.10',
      '0.1.57',
      '0.2.0',
      '1.0.0',
    ];
    for (let i = 1; i < sorted.length; i++) {
      expect(compareVersions(sorted[i - 1] ?? '', sorted[i] ?? '')).toBeLessThan(0);
      expect(compareVersions(sorted[i] ?? '', sorted[i - 1] ?? '')).toBeGreaterThan(0);
    }
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(isReleaseVersion('1.2')).toBe(false);
    expect(isReleaseVersion('../1.2.3')).toBe(false);
    expect(isReleaseVersion('1.2.3/..')).toBe(false);
  });
});
