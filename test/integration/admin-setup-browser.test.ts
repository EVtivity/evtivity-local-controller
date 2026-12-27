// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The guided first setup in a real browser (plan section 19), in both ways, on a phone and on a
// desktop: the first-run code from the address, every step, the restart in the middle with the same
// session, and one picture per screen in test-results/admin-setup/<variant>/. The test plays the
// service manager: it starts the controller again when it asks for a restart.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSelfSigned } from '../../src/lib/self-signed.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import type { CsmsStub } from '../../src/testing/csms-stub.js';
import { EVTIVITY, OWN_ID, UNIVERSAL } from '../../src/testing/modes.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation, freePort } from '../../src/testing/station.js';

const SHOTS = resolve(import.meta.dirname, '../../test-results/admin-setup');
const VARIANTS = [
  { name: 'desktop', viewport: { width: 1280, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 } },
] as const;
const PASSWORD = 'a-long-admin-password-1';
const CODE = 'ABCDE-FGHJK-MNPQR-STVWX-YZ2345';
const OWN_PASSWORD = 'made-at-redemption-1';

let pki: TestPki;
let browser: Browser;
let csms: CsmsStub | undefined;
let lc: TestController;
let origin: string;
let running = false;
let service: Promise<void> | undefined;
let logs: string[];

beforeAll(async () => {
  pki = createTestPki();
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
  rmSync(pki.dir, { recursive: true, force: true });
});

let setupServer: Server;
/** What the CSMS answers to a setup code. */
let codeAnswer: () => { status: number; body: unknown };
let received: string[];
beforeEach(async () => {
  received = [];
  logs = [];
  // A CSMS with a certificate of a private CA, as own installations have.
  setupServer = createServer({ cert: pki.csmsCert, key: pki.csmsKey }, (req, res) => {
    let text = '';
    req.on('data', (c: Buffer) => (text += c.toString('utf8')));
    req.on('end', () => {
      received.push(text);
      const { status, body } = codeAnswer();
      res.writeHead(status).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((done) => setupServer.listen(0, '127.0.0.1', done));
});
afterEach(async () => {
  running = false;
  await service;
  await lc.stop();
  await csms?.stop();
  csms = undefined;
  setupServer.close();
});

/** A controller as `evtivity-lc setup` leaves it, started again whenever it stops. */
async function controller(): Promise<string> {
  const options = {
    pki,
    setup: { id: 'one', mode: 'universal' as const },
    admin: true,
    adminPort: await freePort(),
    stationPort: await freePort(),
    publicUrl: 'wss://gateway.site.example:8443/ocpp',
    stationTls: createSelfSigned({
      names: ['gateway.site.example', 'localhost'],
      passphrase: 'test-key-passphrase',
      nowMs: Date.now(),
    }),
  };
  lc = await startTestController(options);
  origin = `https://localhost:${String(options.adminPort)}`;
  running = true;
  service = (async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set by the test
    while (running) {
      if (lc.stops.length > 0) {
        const { dir, storeKey } = lc;
        logs.push(JSON.stringify(lc.logLines()));
        await lc.stopKeepingStore();
        lc = await startTestController({ ...options, reuse: { dir, storeKey } });
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    logs.push(JSON.stringify(lc.logLines()));
  })();
  return readFileSync(join(lc.dir, 'admin-first-run-code'), 'utf8').trim();
}

/** Opens the page as the installers do and chooses the password. */
async function open(
  variant: (typeof VARIANTS)[number],
  code: string,
): Promise<{
  context: BrowserContext;
  page: Page;
  shot: (name: string) => Promise<void>;
  urls: string[];
}> {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: variant.viewport,
    colorScheme: 'light',
  });
  const page = await context.newPage();
  const urls: string[] = [];
  page.on('request', (req) => urls.push(req.url()));
  page.on('console', (m) => {
    if (m.text().includes('Content Security Policy')) throw new Error(m.text());
  });
  const folder = join(SHOTS, variant.name);
  mkdirSync(folder, { recursive: true });
  const shot = async (name: string): Promise<void> => {
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `${name} scrolls sideways`,
    ).toBe(true);
    await page.screenshot({ path: join(folder, `${name}.png`), fullPage: true });
  };
  await page.goto(`${origin}/#code=${code}`);
  // The code came with the address: the page asks only for a password.
  await expect.poll(() => page.locator('input[name="code"]').inputValue()).toBe(code);
  expect(await page.locator('input[name="code"]').isVisible()).toBe(false);
  // Out of the address, and never in a request.
  expect(page.url()).toBe(`${origin}/`);
  await shot('01-first-run');
  await page.getByLabel('Admin password').fill(PASSWORD);
  await page.getByLabel('Repeat the password').fill('another-password-1');
  await page.getByRole('button', { name: 'Set Up' }).click();
  expect(page.url()).toBe(`${origin}/`);
  await page.getByLabel('Repeat the password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Set Up' }).click();
  await page.waitForURL(`${origin}/start`);
  expect(urls.filter((u) => u.includes(code))).toEqual([]);
  await shot('02-which-csms');
  return { context, page, shot, urls };
}

describe.each(VARIANTS)('the guided first setup, $name', (variant) => {
  it('with another CSMS, up to a station that charges through the controller', async () => {
    csms = UNIVERSAL.csms({ pki, stations: { CS01: 'station-password-1' } });
    await csms.start();
    const { context, page, shot } = await open(variant, await controller());
    try {
      // Left halfway: the Status page leads back.
      await page.getByRole('link', { name: 'Continue later' }).click();
      await expect.poll(() => page.locator('h1').first().innerText()).toBe('Status');
      await shot('09-left-halfway');
      await page.getByRole('link', { name: 'Continue the Setup' }).click();
      await page.getByRole('link', { name: 'Another CSMS' }).click();
      await shot('03-another-csms');
      const url = csms.url;
      await page.getByLabel('CSMS address').fill('wss://127.0.0.1:1/ocpp');
      const file = join(lc.dir, 'csms-ca.pem');
      writeFileSync(file, pki.caCert);
      const text = page.getByLabel('CA of the CSMS as text');
      expect(await text.isVisible()).toBe(false);
      await page.getByLabel('CA of the CSMS', { exact: true }).setInputFiles(file);
      await expect.poll(() => text.inputValue()).toBe(pki.caCert);
      await page.getByRole('button', { name: 'Test and Continue' }).click();
      await expect.poll(() => page.locator('.banner.bad').innerText()).toContain('Nothing answers');
      expect(await page.locator('.technical').innerText()).toContain('ECONNREFUSED');
      await shot('04-another-csms-test-failed');
      await page.getByLabel('CSMS address').fill(url);
      await page.getByRole('button', { name: 'Test and Continue' }).click();
      await page.waitForURL(`${origin}/start/certificate`);
      await shot('05-certificate');
      await page.getByRole('link', { name: 'Use my own' }).click();
      await shot('05b-certificate-own');
      await page.getByRole('link', { name: 'Back' }).click();
      await page.getByRole('link', { name: 'Create one for me' }).click();
      await shot('06-certificate-create');
      await page.getByLabel('Name the stations connect to').fill('localhost');
      await page.getByRole('button', { name: 'Create' }).click();
      await expect.poll(() => page.locator('.field-error').innerText()).toContain('No station can');
      await shot('07-certificate-localhost');
      await page.getByLabel('Name the stations connect to').fill('gateway.site.example');
      await page.getByRole('button', { name: 'Create' }).click();
      await page.waitForURL(`${origin}/start/certificate`);
      await shot('08-certificate-created');
      const ca = await (await context.request.get(`${origin}/certificate/station-ca.pem`)).text();
      expect(ca).toContain('BEGIN CERTIFICATE');
      expect(ca).not.toContain('PRIVATE KEY');
      await page.getByRole('link', { name: 'Continue', exact: true }).click();
      await shot('10-stations');
      await page.getByLabel('Station identities').fill('CS01\nCS02');
      await page.getByRole('button', { name: 'Save and Continue' }).click();
      await page.waitForURL(`${origin}/start/summary`);
      await shot('11-summary');
      expect(await page.locator('.copy .mono').innerText()).toContain(
        'wss://gateway.site.example:',
      );
      await page.getByRole('button', { name: 'Finish and Restart' }).click();
      await page.waitForURL(`${origin}/start/restarting`);
      await shot('12-restarting');
      // The same session, after the restart.
      await page.waitForURL(`${origin}/`, { timeout: 20_000 });
      await expect.poll(() => page.locator('h1').first().innerText()).toBe('Status');
      expect(await page.content()).not.toContain('Finish the Setup');
      await shot('13-status');
      const station = await connectStation({
        port: lc.controller.stationPort,
        id: 'CS01',
        ca,
        servername: 'gateway.site.example',
        password: 'station-password-1',
      });
      expect(station.ok).toBe(true);
      if (station.ok) station.socket.terminate();
    } finally {
      await context.close();
    }
  }, 60_000);

  it('with an EVtivity CSMS and its setup code', async () => {
    csms = EVTIVITY.csms({
      pki,
      stations: {},
      authorize: (identity, authorization) =>
        identity === OWN_ID &&
        authorization === `Basic ${Buffer.from(`${OWN_ID}:${OWN_PASSWORD}`).toString('base64')}`
          ? null
          : 401,
    });
    await csms.start();
    codeAnswer = () => ({ status: 404, body: { code: 'SETUP_CODE_INVALID' } });
    const { context, page, shot, urls } = await open(variant, await controller());
    try {
      await page.getByRole('link', { name: 'EVtivity CSMS' }).click();
      await shot('14-evtivity');
      const address = `https://localhost:${String((setupServer.address() as AddressInfo).port)}`;
      await page.getByLabel('CSMS address').fill(address);
      expect(await page.getByLabel('CA of the CSMS').count()).toBe(0);
      await page.getByLabel('Setup code').fill(CODE);
      await page.getByRole('button', { name: 'Connect' }).click();
      await expect
        .poll(() => page.locator('.field-error').innerText(), { timeout: 5_000 })
        .toContain('does not know');
      expect(received).toEqual([]);
      await shot('14b-evtivity-private-ca');
      const file = join(lc.dir, 'csms-web-ca.pem');
      writeFileSync(file, pki.caCert);
      await page.getByLabel('CA of the CSMS', { exact: true }).setInputFiles(file);
      await page.getByLabel('Setup code').fill(CODE);
      await page.getByRole('button', { name: 'Connect' }).click();
      await expect
        .poll(() => page.locator('.field-error').innerText())
        .toContain('used or expired');
      // The address stays, the code does not come back into the page.
      expect(await page.getByLabel('CSMS address').inputValue()).toBe(address);
      expect(await page.content()).not.toContain(CODE);
      await shot('15-evtivity-code-refused');
      codeAnswer = () => ({
        status: 200,
        body: {
          identity: OWN_ID,
          csmsUrl: csms?.url,
          csmsRootCaPem: pki.caCert,
          securityProfile: 2,
          password: OWN_PASSWORD,
          dnsName: 'lc01.site.example',
          stationPort: lc.controller.stationPort,
        },
      });
      await page.getByLabel('Setup code').fill(CODE);
      await page.getByRole('button', { name: 'Connect' }).click();
      await page.waitForURL(`${origin}/start/connecting`);
      await shot('16-connecting');
      await expect
        .poll(() => page.locator('h1').innerText(), { timeout: 20_000 })
        .toBe('The controller is connected');
      await shot('17-connected');
      expect(lc.controller.mode.controllerMode()).toBe('evtivity');
      expect(received).toHaveLength(2);
      const secrets = [CODE, OWN_PASSWORD, PASSWORD];
      const audit = await (await context.request.get(`${origin}/audit`)).text();
      for (const secret of secrets) {
        expect(audit).not.toContain(secret);
        expect(urls.join('\n')).not.toContain(secret);
      }
      running = false;
      await service;
      for (const secret of secrets) expect(logs.join('\n')).not.toContain(secret);
    } finally {
      await context.close();
    }
  }, 60_000);
});
