// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The admin page in a real browser (headless Chromium): first-run setup and sign-in must pass the
// CSRF origin check with the Origin header the browser itself sends. The other admin tests set the
// Origin by hand, so they cannot see a header that makes the browser send `Origin: null`
// (`Referrer-Policy: no-referrer` did, and every setup and sign-in from a browser got a 403).
// Needs the Chromium headless shell of playwright-core: `npx playwright-core install
// chromium-headless-shell`.

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';

const PASSWORD = 'a-long-admin-password-1';
let pki: TestPki;
let browser: Browser;
let lc: TestController | undefined;

beforeAll(async () => {
  pki = createTestPki();
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
  rmSync(pki.dir, { recursive: true, force: true });
});

afterEach(async () => {
  await lc?.stop();
  lc = undefined;
});

describe('admin page in a real browser', () => {
  it('completes first-run setup and signs in with the Origin the browser sends', async () => {
    lc = await startTestController({
      pki,
      mode: 'universal',
      admin: true,
      csmsUrl: 'wss://127.0.0.1:1/ocpp',
    });
    const port = lc.controller.adminPort;
    if (port === null) throw new Error('no admin page');
    const origin = `https://127.0.0.1:${String(port)}`;
    const code = readFileSync(join(lc.dir, 'admin-first-run-code'), 'utf8').trim();

    // The test CA is not in the browser's trust store; the page is still served over HTTPS.
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const page = await context.newPage();
      const posted: { path: string; origin: string | undefined }[] = [];
      page.on('request', (req) => {
        if (req.method() !== 'POST') return;
        void req.allHeaders().then((headers) => {
          posted.push({ path: new URL(req.url()).pathname, origin: headers.origin });
        });
      });

      await page.goto(`${origin}/`);
      await page.getByLabel('First-run code').fill(code);
      await page.getByLabel('Admin password').fill(PASSWORD);
      const [setup] = await Promise.all([
        page.waitForResponse((r) => r.url() === `${origin}/setup`),
        page.getByRole('button', { name: 'Set Up' }).click(),
      ]);
      expect(setup.status()).toBe(303);
      await page.waitForURL(`${origin}/sign-in`);

      await page.getByLabel('Password').fill(PASSWORD);
      const [signIn] = await Promise.all([
        page.waitForResponse(
          (r) => r.url() === `${origin}/sign-in` && r.request().method() === 'POST',
        ),
        page.getByRole('button', { name: 'Sign In' }).click(),
      ]);
      expect(signIn.status()).toBe(303);
      await page.waitForURL(`${origin}/`);
      expect(await page.locator('body').innerText()).not.toContain('another site');
      expect(await page.locator('h1').first().innerText()).toBe('Status');

      expect(posted).toEqual([
        { path: '/setup', origin },
        { path: '/sign-in', origin },
      ]);
    } finally {
      await context.close();
    }
  });
});
