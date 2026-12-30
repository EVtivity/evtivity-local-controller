// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The admin page in a real browser (headless Chromium): first-run setup and sign-in must pass the
// CSRF origin check with the Origin header the browser itself sends. The other admin tests set the
// Origin by hand, so they cannot see a header that makes the browser send `Origin: null`
// (`Referrer-Policy: no-referrer` did, and every setup and sign-in from a browser got a 403).
// It also opens every page, checks that each field has its own label, that the stylesheet applies
// under the CSP and that no page scrolls sideways, and saves one screenshot per page at desktop
// and phone width, light and dark, to test-results/admin-pages/<variant>/ for a person to look at.
// Needs the Chromium headless shell of playwright-core: `npx playwright-core install
// chromium-headless-shell`.

import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { LAYOUT } from '../../src/testing/layout.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';

/** Where the page screenshots go (git ignores it). */
const SHOTS = resolve(import.meta.dirname, '../../test-results/admin-pages');
const PAGES = [
  ['status', '/'],
  ['csms', '/csms'],
  ['members', '/members'],
  ['panel-layout', '/layout'],
  ['offline', '/offline'],
  ['certificate', '/certificate'],
  ['refused-messages', '/held'],
  ['updates', '/updates'],
  ['mode', '/mode'],
  ['audit-log', '/audit'],
  ['account', '/account'],
] as const;
const VARIANTS = [
  { name: 'desktop-light', scheme: 'light', viewport: { width: 1280, height: 800 } },
  { name: 'desktop-dark', scheme: 'dark', viewport: { width: 1280, height: 800 } },
  { name: 'phone-light', scheme: 'light', viewport: { width: 390, height: 844 } },
  { name: 'phone-dark', scheme: 'dark', viewport: { width: 390, height: 844 } },
] as const;

/** The visible form controls without a label of their own (the browser's own association). */
function unlabelled(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('input:not([type="hidden"]), select, textarea')]
      .filter((e) => (e as HTMLInputElement).labels?.length !== 1)
      .map((e) => (e as HTMLInputElement).name),
  );
}

/** True when the page's stylesheet applied (a card has the stylesheet's corner radius). */
function styled(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const el = document.querySelector('.card');
    return el !== null && getComputedStyle(el).borderTopLeftRadius === '8px';
  });
}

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
    // Below the limit of the test, so a step that waits for nothing is named.
    context.setDefaultTimeout(10_000);
    try {
      mkdirSync(SHOTS, { recursive: true });
      const page = await context.newPage();
      const blocked: string[] = [];
      page.on('console', (m) => {
        if (m.text().includes('Content Security Policy')) blocked.push(m.text());
      });
      const posted: { path: string; origin: string | undefined }[] = [];
      page.on('request', (req) => {
        if (req.method() !== 'POST') return;
        void req.allHeaders().then((headers) => {
          posted.push({ path: new URL(req.url()).pathname, origin: headers.origin });
        });
      });

      await page.goto(`${origin}/`);
      expect(await styled(page)).toBe(true);
      expect(await unlabelled(page)).toEqual([]);
      for (const variant of VARIANTS) {
        const view = await browser.newContext({
          ignoreHTTPSErrors: true,
          colorScheme: variant.scheme,
          viewport: variant.viewport,
        });
        const shot = await view.newPage();
        await shot.goto(`${origin}/`);
        mkdirSync(join(SHOTS, variant.name), { recursive: true });
        await shot.screenshot({ path: join(SHOTS, variant.name, 'first-run.png'), fullPage: true });
        await view.close();
      }
      await page.getByLabel('First-run code').fill(code);
      await page.getByLabel('Admin password').fill(PASSWORD);
      await page.getByLabel('Repeat the password').fill(PASSWORD);
      const [setup] = await Promise.all([
        page.waitForResponse((r) => r.url() === `${origin}/setup`),
        page.getByRole('button', { name: 'Set Up' }).click(),
      ]);
      expect(setup.status()).toBe(303);
      // This controller has its CSMS: no guided setup, and the person is signed in already.
      await page.waitForURL(`${origin}/`);
      expect(await page.content()).not.toContain('Finish the Setup');
      await page.getByRole('button', { name: 'Sign Out' }).click();
      await page.waitForURL(`${origin}/sign-in`);

      // The name stays empty for the person to enter.
      expect(await page.getByLabel(/^Name/).inputValue()).toBe('');
      await page.getByLabel(/^Name/).fill('admin');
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
        { path: '/sign-out', origin },
        { path: '/sign-in', origin },
      ]);

      // A layout through its own form, so the Panel Layout page shows a whole tree.
      await page.goto(`${origin}/layout`);
      await page.getByLabel('Layout JSON').fill(JSON.stringify(LAYOUT));
      await page.getByRole('button', { name: 'Import JSON' }).click();
      await expect.poll(() => page.locator('.banner.ok').count()).toBe(1);

      // The minimum power is for DC charging only: hidden until the EVSEs name a DC one.
      await page.goto(`${origin}/layout`);
      const evses = page.locator('input[name="evses"]').first();
      const minimum = page.locator('form', { has: evses }).locator('input[name="minPowerKw"]');
      for (const [value, visible] of [
        ['1:ac:32', false],
        ['1:ac:32, 2:DC:200', true],
        ['1:ac:32', false],
      ] as const) {
        await evses.evaluate((e, v) => {
          (e as HTMLInputElement).value = v;
          e.dispatchEvent(new Event('input'));
        }, value);
        expect(
          await minimum.first().evaluate((e) => e.closest<HTMLElement>('.field')?.hidden),
          value,
        ).toBe(!visible);
      }

      for (const [, path] of PAGES) {
        await page.goto(`${origin}${path}`);
        expect(await styled(page), path).toBe(true);
        expect(await unlabelled(page), path).toEqual([]);
      }

      // One screenshot per page at desktop and phone width, light and dark, signed in.
      const state = await context.storageState();
      for (const variant of VARIANTS) {
        const view = await browser.newContext({
          ignoreHTTPSErrors: true,
          storageState: state,
          colorScheme: variant.scheme,
          viewport: variant.viewport,
        });
        try {
          const shot = await view.newPage();
          shot.on('console', (m) => {
            if (m.text().includes('Content Security Policy')) blocked.push(m.text());
          });
          mkdirSync(join(SHOTS, variant.name), { recursive: true });
          for (const [name, path] of [['sign-in', '/sign-in'], ...PAGES] as const) {
            await shot.goto(`${origin}${path}`);
            expect(await styled(shot), `${variant.name} ${path}`).toBe(true);
            expect(
              await shot.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
              `${variant.name} ${path} scrolls sideways`,
            ).toBe(true);
            await shot.screenshot({
              path: join(SHOTS, variant.name, `${name}.png`),
              fullPage: true,
            });
          }
        } finally {
          await view.close();
        }
      }
      // A removal through its confirmation step: the button stays off until the box is ticked.
      await page.goto(`${origin}/layout`);
      await page.locator('summary', { hasText: 'Remove Layout' }).click();
      const remove = page.getByRole('button', { name: 'Remove Layout' });
      await remove.click();
      expect(page.url()).toBe(`${origin}/layout`);
      expect(lc.controller.zoneBudgetKw()).toBeGreaterThan(0);
      await page.getByLabel('Hold every station at 0 kW and remove the layout').check();
      await remove.click();
      await expect.poll(() => page.locator('.banner.ok').count()).toBe(1);
      expect(lc.controller.zoneBudgetKw()).toBe(0);
      expect(blocked).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
