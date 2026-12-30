// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The admin page (Universal mode plan 5.4, U8, Tasks 16 to 21): first run, sign-in, sessions,
// CSRF, audit before every change, escaping, the mode switch and EVtivity mode's read-only page,
// against a whole controller in-process.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AdminClient } from '../../src/testing/admin-client.js';
import { waitFor } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { LAYOUT } from '../../src/testing/layout.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

const PASSWORD = 'a-long-admin-password-1';
let pki: TestPki;
let lc: TestController | undefined;

beforeAll(() => {
  pki = createTestPki();
});

afterAll(() => {
  rmSync(pki.dir, { recursive: true, force: true });
});

afterEach(async () => {
  await lc?.stop();
  lc = undefined;
});

async function start(
  mode: 'universal' | 'evtivity' | null = 'universal',
  seed: Record<string, string> = {},
): Promise<AdminClient> {
  lc = await startTestController({
    pki,
    mode,
    seed,
    admin: true,
    csmsUrl: 'wss://127.0.0.1:1/ocpp',
  });
  const port = lc.controller.adminPort;
  if (port === null) throw new Error('no admin page');
  return new AdminClient(port, pki.caCert);
}

function code(): string {
  return readFileSync(join(lc?.dir ?? '', 'admin-first-run-code'), 'utf8').trim();
}

/** The layout version every layout form carries now (review M3). */
async function version(client: AdminClient): Promise<string> {
  const page = await client.send('GET', '/layout');
  return /name="version" value="(\d+)"/.exec(page.body)?.[1] ?? 'missing';
}

async function setUp(client: AdminClient): Promise<void> {
  expect((await client.send('POST', '/setup', { code: code(), password: PASSWORD })).status).toBe(
    303,
  );
  const signIn = await client.send('POST', '/sign-in', { user: 'admin', password: PASSWORD });
  expect(signIn.status).toBe(303);
}

describe('admin page status', () => {
  it('says what became of the messages of a store set aside, from the first start on (I8)', async () => {
    await start();
    if (lc === undefined) throw new Error('no controller');
    const { dir, storeKey } = lc;
    await lc.controller.stop();
    const aside = join(dir, 'store-set-aside-2027-01-02T03-04-05-000Z');
    mkdirSync(aside);
    writeFileSync(join(aside, 'lc.db'), 'no store');
    lc = await startTestController({
      pki,
      mode: 'universal',
      admin: true,
      csmsUrl: 'wss://127.0.0.1:1/ocpp',
      reuse: { dir, storeKey },
    });
    const client = new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
    await setUp(client);
    const { body } = await client.send('GET', '/');
    expect(body).toContain(
      'store-set-aside-2027-01-02T03-04-05-000Z: its messages could not be read',
    );
    expect(body).not.toContain('taken over at the next start');
  });
});

describe('admin page first run and sign-in (plan 5.4, Task 17)', () => {
  it('takes the first-run code once, refuses a wrong code and a weak password, removes the file', async () => {
    const client = await start();
    expect((await client.send('GET', '/')).body).toContain('First-run code');
    expect(
      (await client.send('POST', '/setup', { code: 'wrong', password: PASSWORD })).status,
    ).toBe(400);
    expect((await client.send('POST', '/setup', { code: code(), password: 'short' })).status).toBe(
      400,
    );
    const good = code();
    expect((await client.send('POST', '/setup', { code: good, password: PASSWORD })).status).toBe(
      303,
    );
    expect(existsSync(join(lc?.dir ?? '', 'admin-first-run-code'))).toBe(false);
    // The account exists: the setup form is gone and the code is used up.
    client.cookie = undefined;
    expect((await client.send('GET', '/')).status).toBe(303);
    expect((await client.send('POST', '/setup', { code: good, password: PASSWORD })).status).toBe(
      403,
    );
  });

  it('sets a __Host- session cookie that is Secure, HttpOnly and SameSite=Strict, with security headers', async () => {
    const client = await start();
    await client.send('POST', '/setup', { code: code(), password: PASSWORD });
    const signIn = await client.send('POST', '/sign-in', { user: 'admin', password: PASSWORD });
    const cookie = String(signIn.headers['set-cookie']?.[0]);
    expect(cookie).toMatch(/^__Host-lc-admin=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
    const status = await client.send('GET', '/');
    expect(status.status).toBe(200);
    expect(status.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(status.headers['cache-control']).toBe('no-store');
    expect(status.headers['x-content-type-options']).toBe('nosniff');
    // no-referrer makes browsers post forms with `Origin: null`, which the CSRF check refuses.
    expect(status.headers['referrer-policy']).toBe('same-origin');
    // Styles come from the same-origin stylesheet only: the CSP allows no inline style.
    expect(status.headers['content-security-policy']).toContain("style-src 'self';");
    expect(status.headers['content-security-policy']).not.toContain('unsafe-inline');
    expect(status.body).toContain('<link rel="stylesheet" href="/admin.css">');
    expect(status.body).not.toMatch(/<style|style=/);
  });

  it('answers an unknown name and a wrong password alike, and makes an address wait after 5 failures', async () => {
    const client = await start();
    await client.send('POST', '/setup', { code: code(), password: PASSWORD });
    const wrongUser = await client.send('POST', '/sign-in', { user: 'root', password: PASSWORD });
    const wrongPassword = await client.send('POST', '/sign-in', {
      user: 'admin',
      password: 'nope',
    });
    expect([wrongUser.status, wrongPassword.status]).toEqual([401, 401]);
    expect(wrongUser.body).toBe(wrongPassword.body);
    for (let i = 0; i < 3; i++)
      await client.send('POST', '/sign-in', { user: 'admin', password: 'x' });
    const locked = await client.send('POST', '/sign-in', { user: 'admin', password: PASSWORD });
    expect(locked.status).toBe(429);
  });
});

describe('admin page stylesheet (owner decision 2026-12-19)', () => {
  it('serves the stylesheet same-origin under the CSP, before the first run and signed out', async () => {
    const client = await start();
    for (const signedIn of [false, true]) {
      if (signedIn) await setUp(client);
      const css = await client.send('GET', '/admin.css');
      expect(css.status).toBe(200);
      expect(css.headers['content-type']).toBe('text/css; charset=utf-8');
      expect(css.headers['x-content-type-options']).toBe('nosniff');
      expect(css.headers['content-security-policy']).toContain("style-src 'self';");
      expect(css.body).toContain('prefers-color-scheme:dark');
      const logo = await client.send('GET', '/logo.svg');
      expect(logo.status).toBe(200);
      expect(logo.headers['content-type']).toBe('image/svg+xml');
      // The real EVtivity mark, byte for byte (assets/evtivity-logo.svg), never a redrawn one.
      expect(logo.body).toBe(
        readFileSync(join(import.meta.dirname, '../../assets/evtivity-logo.svg'), 'utf8'),
      );
    }
    // It answers GET only: a POST to it is not a way around the origin and CSRF checks.
    expect(
      (await client.send('POST', '/admin.css', {}, { origin: 'https://evil.test' })).status,
    ).toBe(403);
  });
});

describe('the CSMS on the admin page', () => {
  it('shows a saved CSMS address, and that it applies after a restart', async () => {
    lc = await startTestController({ pki, mode: 'universal', admin: true });
    const client = new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
    await setUp(client);
    expect((await client.send('GET', '/csms')).body).toContain('No CSMS set up yet.');
    const url = 'wss://csms.example.test/ocpp';
    const saved = await client.send('POST', '/csms', {
      csrf: await client.csrf('/csms'),
      url,
      ca: pki.caCert,
      password: PASSWORD,
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toContain('Saved. The CSMS applies after the controller restarts.');
    for (const path of ['/csms', '/']) {
      const page = (await client.send('GET', path)).body;
      expect(page).toContain(url);
      expect(page).toContain('Applies after a restart');
      expect(page).not.toContain('No CSMS set up yet');
    }
  });

  it('waits for a station after a start, then shows why the CSMS connection failed', async () => {
    const client = await start('universal', { 'lc:memberList': JSON.stringify(['CS01']) });
    await setUp(client);
    const before = (await client.send('GET', '/')).body;
    expect(before).toContain('Waiting for a station');
    expect(before).toContain('The connection opens with the first station that connects.');
    expect(before).not.toContain('Offline</span>');
    const station = await connectStation({
      port: lc?.controller.stationPort ?? 0,
      id: 'CS01',
      password: 'pw',
      ca: pki.caCert,
    });
    expect(station.ok).toBe(false);
    const after = (await client.send('GET', '/')).body;
    expect(after).toContain('Offline</span>');
    expect(after).toContain('ECONNREFUSED');
    expect(after).not.toContain('Waiting for a station');
  });
});

describe('admin page changes (plan 5.4, U2, U8, Tasks 18 and 19)', () => {
  it('refuses a change without the CSRF token, from another origin, or without a session', async () => {
    const client = await start();
    await setUp(client);
    const csrf = await client.csrf('/members');
    expect((await client.send('POST', '/members', { list: 'CS01' })).status).toBe(403);
    expect(
      (
        await client.send(
          'POST',
          '/members',
          { csrf, list: 'CS01' },
          { origin: 'https://evil.test' },
        )
      ).status,
    ).toBe(403);
    // An opaque origin (what a no-referrer page or a sandboxed frame sends) is never this page.
    expect(
      (await client.send('POST', '/members', { csrf, list: 'CS01' }, { origin: 'null' })).status,
    ).toBe(403);
    const anonymous = new AdminClient(lc?.controller.adminPort ?? 0, pki.caCert);
    expect((await anonymous.send('POST', '/members', { csrf, list: 'CS01' })).status).toBe(403);
    expect(lc?.controller.memberList.list()).toEqual([]);
    expect((await client.send('POST', '/members', { csrf, list: 'CS01\nCS02' })).status).toBe(200);
    expect(lc?.controller.memberList.list()).toEqual(['CS01', 'CS02']);
  });

  it('writes the audit row before the change, and shows stored text escaped', async () => {
    const client = await start();
    await setUp(client);
    const csrf = await client.csrf('/layout');
    const refused = await client.send('POST', '/layout', {
      csrf,
      layout: '<script>alert(1)</script>',
    });
    expect(refused.status).toBe(400);
    const audit = await client.send('GET', '/audit');
    expect(audit.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(audit.body).not.toContain('<script>alert(1)');
    expect(audit.body).toContain('layout_changed_refused');
    const rows = await lc?.controller.store.listAudit(20);
    const events = (rows ?? []).map((r) => r.event);
    expect(events.indexOf('layout_changed_refused')).toBeLessThan(events.indexOf('layout_changed'));
  });

  it('security review L4: an incomplete import is refused and the layout page still opens', async () => {
    const client = await start();
    await setUp(client);
    for (const layout of ['{}', '{"root":{"type":"panel"}}', '[]', 'null']) {
      const reply = await client.send('POST', '/layout', {
        csrf: await client.csrf('/layout'),
        version: await version(client),
        layout,
      });
      expect(reply.status).toBe(400);
      expect((await client.send('GET', '/layout')).status).toBe(200);
    }
    // Fields with a default may be missing: they are stored filled in.
    const { children: _children, ...root } = LAYOUT.root;
    await client.send('POST', '/layout', {
      csrf: await client.csrf('/layout'),
      version: await version(client),
      layout: JSON.stringify({ ...LAYOUT, root }),
    });
    expect((await client.send('GET', '/layout')).status).toBe(200);
  });

  it('stores a panel layout, and refuses open admission beside it (U2)', async () => {
    const client = await start();
    await setUp(client);
    const csrf = await client.csrf('/layout');
    const opened = await version(client);
    const stored = await client.send('POST', '/layout', {
      csrf,
      version: opened,
      layout: JSON.stringify(LAYOUT),
    });
    expect(stored.status).toBe(200);
    // A form opened before that change is refused (review M3).
    const stale = await client.send('POST', '/layout', {
      csrf,
      version: opened,
      layout: JSON.stringify(LAYOUT),
    });
    expect(stale.status).toBe(400);
    expect(stale.body).toContain('changed since you opened it');
    const open = await client.send('POST', '/members', { csrf, list: '', open: '1' });
    expect(open.status).toBe(400);
    expect(open.body).toContain('open admission is off while a panel layout is stored');
    expect((await client.send('GET', '/')).body).toContain('CS01, CS02');
  });

  it('builds a layout with the editor forms, and its removal holds every station (U2 to U4)', async () => {
    const client = await start();
    await setUp(client);
    const csrf = await client.csrf('/layout');
    const post = async (path: string, form: Record<string, string>) =>
      client.send('POST', path, { csrf, version: await version(client), ...form });
    expect(
      (
        await post('/layout/top', {
          type: 'transformer',
          id: 'tx',
          name: 'Service',
          ratedKva: '150',
          phases: '3',
          voltageV: '230',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post('/layout/node/add', {
          parent: 'tx',
          type: 'panel',
          id: 'p1',
          name: 'Garage',
          breakerRatingAmps: '125',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post('/layout/node/add', {
          parent: 'p1',
          type: 'circuit',
          id: 'c1',
          name: 'Row <A>',
          breakerRatingAmps: '63',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post('/layout/station', {
          stationId: 'CS01',
          circuitId: 'c1',
          maxPowerKw: '22',
          evses: '1:ac:31',
        })
      ).status,
    ).toBe(200);
    const page = await client.send('GET', '/layout');
    expect(page.body).toContain('Row &lt;A&gt;');
    expect(page.body).toContain('Layout in use: <span class="badge ok">Yes</span>');
    expect((await client.send('GET', '/')).body).toContain(
      'Admission</th><td>Stations of the panel layout',
    );
    expect(lc?.controller.zoneBudgetKw()).toBeCloseTo(142.5, 6);
    // A removal needs its confirmation box: without it nothing changes.
    expect((await post('/layout/remove', {})).status).toBe(400);
    expect(lc?.controller.zoneBudgetKw()).toBeCloseTo(142.5, 6);
    const refused = (await lc?.controller.store.listAudit(50)) ?? [];
    expect(
      refused.some((r) => r.event === 'layout_removed_refused' && r.detail === 'not confirmed'),
    ).toBe(true);
    expect(refused.some((r) => r.event === 'layout_removed')).toBe(false);
    expect((await post('/layout/remove', { confirm: '1' })).status).toBe(200);
    // Power sharing holds every station at 0 kW: the budget counts as 0, no station is admitted
    // by the removed layout.
    expect(lc?.controller.zoneBudgetKw()).toBe(0);
    expect((await client.send('GET', '/')).body).toContain('Admission</th><td>Station list');
    const rows = await lc?.controller.store.listAudit(50);
    expect((rows ?? []).some((r) => r.event === 'layout_removed')).toBe(true);
  });

  it('a stored layout turns power sharing on and its removal off with the hold (owner decision 2026-12-19)', async () => {
    const client = await start();
    await setUp(client);
    expect((await client.send('GET', '/')).body).toContain('Power sharing</th><td>Off');
    const csrf = await client.csrf('/layout');
    const stored = await client.send('POST', '/layout', {
      csrf,
      version: await version(client),
      layout: JSON.stringify(LAYOUT),
    });
    expect(stored.status).toBe(200);
    expect(lc?.controller.deviceModel.functions()).toEqual([
      'LocalLoadBalancing',
      'AuthorizationCache',
    ]);
    expect((await client.send('GET', '/')).body).toContain('Power sharing</th><td>On');
    expect((await client.send('GET', '/layout')).body).toContain(
      'Power sharing: <span class="badge ok">On</span>',
    );
    // The Offline page cannot take power sharing out while the layout is stored.
    const off = await client.send('POST', '/offline', {
      csrf,
      'LocalController.Functions': 'AuthorizationCache',
    });
    expect(off.status).toBe(400);
    expect(off.body).toContain('the panel layout turns power sharing');
    // The other functions it still sets.
    const without = await client.send('POST', '/offline', {
      csrf,
      'LocalController.Functions': 'LocalLoadBalancing',
    });
    expect(without.status).toBe(200);
    expect(lc?.controller.deviceModel.functions()).toEqual(['LocalLoadBalancing']);
    expect(
      (
        await client.send('POST', '/layout/remove', {
          csrf,
          version: await version(client),
          confirm: '1',
        })
      ).status,
    ).toBe(200);
    // Off, with every station held at 0 kW: LocalLoadBalancing stays while the hold runs.
    expect((await client.send('GET', '/')).body).toContain(
      'Power sharing</th><td>Off (every station held at 0 kW until a panel layout is stored)',
    );
    expect(lc?.controller.zoneBudgetKw()).toBe(0);
    expect(lc?.controller.deviceModel.functions()).toEqual(['LocalLoadBalancing']);
  });

  it('needs the password for the certificate and writes one attempt row per address and window (M4, M5)', async () => {
    const client = await start();
    await setUp(client);
    const csrf = await client.csrf('/certificate');
    const noPassword = await client.send('POST', '/certificate', { csrf, cert: 'x', key: 'y' });
    expect(noPassword.status).toBe(400);
    expect(noPassword.body).toContain('the password is wrong');
    const other = new AdminClient(lc?.controller.adminPort ?? 0, pki.caCert);
    for (let i = 0; i < 4; i++)
      await other.send('POST', '/sign-in', { user: 'admin', password: 'x' });
    const attempts = (await lc?.controller.store.listAudit(50, 'attempt')) ?? [];
    expect(attempts.filter((r) => r.event === 'sign_in_failed')).toHaveLength(1);
    const changes = (await lc?.controller.store.listAudit(50)) ?? [];
    expect(changes.some((r) => r.event === 'sign_in_failed')).toBe(false);
  });

  it('H1 an RSA certificate in the first slot replaces the EC bootstrap pair: only RSA is served', async () => {
    const client = await start();
    await setUp(client);
    const port = lc?.controller.stationPort ?? 0;
    const probe = (options: { ciphers?: string; maxVersion?: 'TLSv1.2' }): Promise<string> =>
      new Promise((resolve) => {
        const socket = tlsConnect({ port, host: '127.0.0.1', ca: pki.caCert, ...options }, () => {
          resolve(socket.getPeerX509Certificate()?.publicKey.asymmetricKeyType ?? '');
          socket.end();
        });
        socket.on('error', () => {
          resolve('refused');
        });
      });
    const csrf = await client.csrf('/certificate');
    const uploaded = await client.send('POST', '/certificate', {
      csrf,
      cert: pki.lcServerRsaCert,
      key: pki.lcServerRsaKey,
      password: PASSWORD,
    });
    expect(uploaded.status).toBe(200);
    expect(await probe({})).toBe('rsa');
    expect(await probe({ ciphers: 'ECDHE-ECDSA-AES128-GCM-SHA256', maxVersion: 'TLSv1.2' })).toBe(
      'refused',
    );
  });

  it('A00.FR.421 uploads an RSA server certificate beside the EC one, with the password, and removes it', async () => {
    const client = await start();
    await setUp(client);
    const port = lc?.controller.stationPort ?? 0;
    const probe = (ciphers: string): Promise<string> =>
      new Promise((resolve) => {
        const socket = tlsConnect(
          { port, host: '127.0.0.1', ca: pki.caCert, ciphers, maxVersion: 'TLSv1.2' },
          () => {
            resolve(socket.getPeerX509Certificate()?.publicKey.asymmetricKeyType ?? '');
            socket.end();
          },
        );
        socket.on('error', () => {
          resolve('refused');
        });
      });
    expect(await probe('AES128-GCM-SHA256')).toBe('refused');
    const csrf = await client.csrf('/certificate');
    const form = { csrf, cert: pki.lcServerRsaCert, key: pki.lcServerRsaKey };
    const noPassword = await client.send('POST', '/certificate/rsa', form);
    expect(noPassword.status).toBe(400);
    const ecKey = await client.send('POST', '/certificate/rsa', {
      ...form,
      cert: pki.lcServerCert,
      key: pki.lcServerKey,
      password: PASSWORD,
    });
    expect(ecKey.body).toContain('the key must be RSA of at least 2048 bits');
    expect(await probe('AES128-GCM-SHA256')).toBe('refused');
    const ok = await client.send('POST', '/certificate/rsa', { ...form, password: PASSWORD });
    expect(ok.status).toBe(200);
    expect(await probe('AES128-GCM-SHA256')).toBe('rsa');
    // An RSA slot upload serves beside the EC bootstrap pair: newer stations still get EC.
    expect(await probe('ECDHE-ECDSA-AES128-GCM-SHA256')).toBe('ec');
    const page = (await client.send('GET', '/certificate')).body;
    expect(page).toContain('Served Server Certificates');
    expect(page).toContain('<td>RSA</td>');
    expect(page).not.toContain(pki.lcServerRsaKey.split('\n')[1] ?? 'no key line');
    const audit = (await lc?.controller.store.listAudit(50)) ?? [];
    expect(audit.some((r) => r.event === 'certificate_rsa_changed')).toBe(true);
    expect(audit.some((r) => r.event === 'certificate_rsa_changed_refused')).toBe(true);
    const unconfirmed = await client.send('POST', '/certificate/rsa/remove', {
      csrf,
      password: PASSWORD,
    });
    expect(unconfirmed.status).toBe(400);
    expect(await probe('AES128-GCM-SHA256')).toBe('rsa');
    const removed = await client.send('POST', '/certificate/rsa/remove', {
      csrf,
      password: PASSWORD,
      confirm: '1',
    });
    expect(removed.status).toBe(200);
    expect(await probe('AES128-GCM-SHA256')).toBe('refused');
    expect(await probe('ECDHE-ECDSA-AES128-GCM-SHA256')).toBe('ec');
  });

  it('a removed layout lets open admission in again (review L3)', async () => {
    const client = await start();
    await setUp(client);
    const csrf = await client.csrf('/layout');
    await client.send('POST', '/layout', {
      csrf,
      version: await version(client),
      layout: JSON.stringify(LAYOUT),
    });
    await client.send('POST', '/layout/remove', {
      csrf,
      version: await version(client),
      confirm: '1',
    });
    const open = await client.send('POST', '/members', { csrf, list: '', open: '1' });
    expect(open.status).toBe(200);
    expect((await client.send('GET', '/')).body).toContain(
      'Admission</th><td>Any station the CSMS accepts',
    );
  });

  it('switches the mode only with the password, and restarts', async () => {
    // The mode stored by the page (no bootstrap mode): the page may switch it.
    const client = await start(null, { 'lc:mode': 'universal' });
    await setUp(client);
    const csrf = await client.csrf('/mode');
    const refused = await client.send('POST', '/mode', {
      csrf,
      mode: 'evtivity',
      password: 'wrong',
      force: '1',
    });
    expect(refused.status).toBe(400);
    expect(lc?.controller.mode.nextMode()).toBe('universal');
    const switched = await client.send('POST', '/mode', {
      csrf,
      mode: 'evtivity',
      password: PASSWORD,
      force: '1',
    });
    expect(switched.status).toBe(200);
    expect(lc?.controller.mode.nextMode()).toBe('evtivity');
    await waitFor(() => lc?.stops.some((s) => s.startsWith('reset')) === true, 'the restart');
  });
});

describe('functions of a store at its first start', () => {
  const functions = (): string[] | undefined => lc?.controller.deviceModel.functions();

  it('a new Universal mode store starts with AuthorizationCache, so known cards work in an outage', async () => {
    await start('universal');
    expect(functions()).toEqual(['AuthorizationCache']);
  });

  it('a new EVtivity mode store waits for the CSMS (Proxy, LC.014)', async () => {
    await start('evtivity');
    expect(functions()).toEqual(['Proxy']);
  });

  it('an existing store keeps its functions, a never-set value included', async () => {
    await start('universal', { 'lc:admission': 'open' });
    expect(functions()).toEqual(['Proxy']);
    await lc?.stop();
    await start('universal', { 'dm:LocalController.Functions': 'LocalAuthorizationList' });
    expect(functions()).toEqual(['LocalAuthorizationList']);
  });
});

describe.each(['universal', 'evtivity'] as const)('refused messages in %s mode', (mode) => {
  it('G4 and G7 export the refused messages and delete exactly the exported ones, with the password', async () => {
    const client = await start(mode);
    await setUp(client);
    const store = lc?.controller.store;
    if (store === undefined) throw new Error('no controller');
    for (const payload of ['{"seqNo":0}', '{"seqNo":1}', '{"seqNo":2}']) {
      await store.enqueue('CS01', 'TransactionEvent', payload);
    }
    await store.holdQueued('CS01', 1);
    const csrf = await client.csrf('/held');
    expect((await client.send('GET', '/held')).body).not.toContain('Delete Exported Messages');
    const exported = await client.send('POST', '/held/export', { csrf });
    const file = JSON.parse(exported.body) as {
      stations: { stationId: string; messages: { payload: string }[] }[];
    };
    expect(file.stations.map((s) => [s.stationId, s.messages.map((m) => m.payload)])).toEqual([
      ['CS01', ['{"seqNo":0}']],
    ]);
    // Refused after the export: it is not in the file, so it stays.
    await store.holdQueued('CS01', 2);
    expect((await client.send('GET', '/held')).body).toContain('Delete Exported Messages');
    expect((await client.send('POST', '/held/delete', { csrf, password: 'wrong' })).status).toBe(
      400,
    );
    expect(await store.peekHeld('CS01', 10)).toHaveLength(2);
    const deleted = await client.send('POST', '/held/delete', { csrf, password: PASSWORD });
    expect(deleted.body).toContain('1 messages deleted');
    expect((await store.peekHeld('CS01', 10)).map((m) => m.seq)).toEqual([2]);
    expect((await store.peekQueue('CS01', 10)).map((m) => m.seq)).toEqual([3]);
    // Exported, sent again and delivered; then a newer event is refused. It was never exported.
    const deliverAll = async (): Promise<void> => {
      await store.releaseHeld('CS01');
      for (const m of await store.peekQueue('CS01', 10)) await store.deleteQueued('CS01', m.seq);
    };
    await deliverAll();
    await store.holdQueued('CS01', await store.enqueue('CS01', 'TransactionEvent', '{"seqNo":8}'));
    expect((await client.send('POST', '/held/export', { csrf })).body).toContain('seqNo');
    await deliverAll();
    await store.holdQueued('CS01', await store.enqueue('CS01', 'TransactionEvent', '{"seqNo":9}'));
    const none = await client.send('POST', '/held/delete', { csrf, password: PASSWORD });
    expect(none.body).toContain('0 messages deleted');
    expect((await store.peekHeld('CS01', 10)).map((m) => m.payload)).toEqual(['{"seqNo":9}']);
    const events = (await store.listAudit(20)).map((r) => r.event);
    expect(events).toEqual(
      expect.arrayContaining(['held_export', 'held_delete_refused', 'held_delete']),
    );
  });
});

describe('refused messages export that never reaches the browser', () => {
  it('G4 offers no delete when the connection broke during the download', async () => {
    const client = await start();
    await setUp(client);
    const store = lc?.controller.store;
    if (store === undefined) throw new Error('no controller');
    // Far more than the socket buffers hold, so the response cannot finish.
    await store.enqueue('CS01', 'TransactionEvent', 'x'.repeat(32 * 1024 * 1024));
    await store.holdQueued('CS01', 1);
    const csrf = await client.csrf('/held');
    await new Promise<void>((resolve) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: lc?.controller.adminPort ?? 0,
          path: '/held/export',
          method: 'POST',
          ca: pki.caCert,
          headers: {
            origin: client.origin,
            cookie: client.cookie,
            'content-type': 'application/x-www-form-urlencoded',
          },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          res.on('error', () => undefined);
          req.destroy();
        },
      );
      req.on('error', () => undefined);
      req.once('close', resolve);
      req.end(new URLSearchParams({ csrf }).toString());
    });
    expect((await client.send('GET', '/held')).body).not.toContain('Delete Exported Messages');
  });
});

describe('admin page in EVtivity mode (decision D2, Task 21)', () => {
  it('hides every setting and keeps status, refused messages and the audit log', async () => {
    const client = await start('evtivity');
    await setUp(client);
    for (const path of ['/csms', '/members', '/layout', '/offline', '/certificate', '/updates']) {
      expect((await client.send('GET', path)).status).toBe(404);
    }
    for (const path of ['/', '/held', '/audit', '/mode']) {
      expect((await client.send('GET', path)).status).toBe(200);
    }
    // The CSMS asks for refused messages again, not the page (review L4).
    const csrf = await client.csrf('/held');
    expect((await client.send('POST', '/held/retry', { csrf, stationId: '' })).status).toBe(404);
  });

  it('sends the messages of a former CSMS on request, one CSMS at a time', async () => {
    const client = await start('evtivity');
    await setUp(client);
    if (lc === undefined) throw new Error('no controller');
    const { store, deviceModel } = lc.controller;
    const present = deviceModel.internal('lc:learnedFrom') ?? '';
    for (const host of ['old', 'older']) {
      await store.ownQueue(`universal LC-OLD wss://${host}.example/ocpp`, 'LC-OLD');
      await store.enqueue('CS01', 'TransactionEvent', `"${host}"`);
    }
    await store.ownQueue(present, 'LC01');
    const page = (await client.send('GET', '/held')).body;
    // Apart from the refused ones, with the CSMS they waited for and the one they go to.
    expect(page).toContain('No refused messages.');
    for (const text of ['wss://old.example/ocpp', 'wss://older.example/ocpp', 'Universal mode'])
      expect(page).toContain(text);
    expect(present).toMatch(/^evtivity \S+ wss:/);
    expect(page).toContain(`They go to ${present.split(' ')[2] ?? ''}`);
    const csrf = await client.csrf('/held');
    const send = (fields: Record<string, string>) =>
      client.send('POST', '/held/former', { csrf, ...fields });
    const waiting = async () => (await store.formerSummary()).map((f) => f.owner.split(' ')[2]);
    // Never without a choice or the confirmation.
    const owner = 'universal LC-OLD wss://old.example/ocpp';
    const target = present.split(' ')[2] ?? '';
    expect(page).toContain(`name="target" value="${target}"`);
    for (const wrong of [
      { target, confirm: '1' },
      { owner: '', target, confirm: '1' },
      { owner: present, target, confirm: '1' },
      { owner: 'universal LC-OLD wss://nobody.example/ocpp', target, confirm: '1' },
      { owner, target },
      // The page was made for another CSMS.
      { owner, target: 'wss://before.example/ocpp', confirm: '1' },
      { owner, confirm: '1' },
    ])
      expect((await send(wrong as Record<string, string>)).status).toBe(400);
    expect(await waiting()).toHaveLength(2);
    const rows = async () =>
      (await store.listAudit(50))
        .filter((a) => a.event.startsWith('held_former'))
        .map((a) => a.event);
    expect(await rows()).toEqual(Array.from({ length: 7 }, () => 'held_former_sent_refused'));

    // No record, no message.
    const { appendAudit } = store;
    store.appendAudit = () => Promise.reject(new Error('disk full'));
    for (const [path, fields] of [
      ['/held/former', { owner, target, confirm: '1' }],
      ['/held/export', {}],
      ['/held/delete', { password: PASSWORD }],
    ] as const) {
      const answer = await client.send('POST', path, { csrf, ...fields });
      expect([answer.status, answer.body.includes('audit log could not be written')], path).toEqual(
        [400, true],
      );
    }
    store.appendAudit = appendAudit;
    expect(await waiting()).toHaveLength(2);

    // All of them are still there to go out now.
    const done = await send({ owner, target, confirm: '1' });
    expect([done.status, done.body.includes('1 messages released')]).toEqual([200, true]);
    expect(await waiting()).toEqual(['wss://older.example/ocpp']);
    const [sent] = await store.listAudit(1);
    expect(sent).toMatchObject({
      event: 'held_former_sent',
      detail: `1 messages for ${owner} to ${target}`,
    });
  });
});

describe('before the sign-in', () => {
  it.each(['universal', 'evtivity'] as const)(
    'names the controller, and nothing else about it (%s)',
    async (mode) => {
      const client = await start(mode);
      const first = await client.send('GET', '/setup');
      await setUp(client);
      client.cookie = undefined;
      const signIn = await client.send('GET', '/sign-in');
      for (const { body } of [first, signIn]) {
        expect(body).toContain('<span class="identity">LC01</span>');
        expect(body).toContain('<title>LC01 - ');
        expect(body).not.toContain('0.0.0-test');
        expect(body).not.toMatch(/wss:|Universal|EVtivity mode/);
      }
      expect(signIn.body).toContain('Forgot your password?');
      expect(signIn.body).not.toContain('value="admin"');
      expect(signIn.body).toContain('docker restart local-controller');
    },
  );
});

describe('a lost password', () => {
  it('a request beside the store removes the account once; stations and settings stay', async () => {
    const client = await start('universal');
    await setUp(client);
    expect((await client.send('GET', '/account')).status).toBe(200);
    const { dir, storeKey, controller } = lc as TestController;
    await controller.memberList.replace(['CS01']);
    const again = async (): Promise<AdminClient> => {
      await lc?.stopKeepingStore();
      lc = await startTestController({
        pki,
        mode: 'universal',
        admin: true,
        csmsUrl: 'wss://127.0.0.1:1/ocpp',
        reuse: { dir, storeKey },
      });
      return new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
    };

    writeFileSync(join(dir, 'admin-reset'), '');
    let next = await again();
    expect(existsSync(join(dir, 'admin-reset'))).toBe(false);
    // The old session and the old password both end at the first run.
    next.cookie = client.cookie;
    expect((await next.send('GET', '/account')).body).toContain('First-run code');
    next.cookie = undefined;
    const old = await next.send('POST', '/sign-in', { user: 'admin', password: PASSWORD });
    expect(old.headers['set-cookie']).toBeUndefined();
    expect(lc?.controller.memberList.list()).toEqual(['CS01']);

    // The new account outlives the next start: the request was taken once.
    await setUp(next);
    expect((await next.send('GET', '/audit')).body).toContain('admin_reset');
    const stale = new AdminClient(lc?.controller.adminPort ?? 0, pki.caCert);
    stale.cookie = client.cookie;
    expect((await stale.send('GET', '/account')).headers['location']).toBe('/sign-in');
    // A setup must not take this controller for one nobody has used.
    expect(existsSync(join(dir, 'admin-was-set-up'))).toBe(true);
    next = await again();
    await next.send('POST', '/sign-in', { user: 'admin', password: PASSWORD });
    expect((await next.send('GET', '/account')).status).toBe(200);
  });

  it('goes on with the account when the request cannot be removed', async () => {
    const client = await start('universal');
    await setUp(client);
    const { dir, storeKey } = lc as TestController;
    mkdirSync(join(dir, 'admin-reset'));
    await lc?.stopKeepingStore();
    lc = await startTestController({
      pki,
      mode: 'universal',
      admin: true,
      csmsUrl: 'wss://127.0.0.1:1/ocpp',
      reuse: { dir, storeKey },
    });
    const next = new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
    await next.send('POST', '/sign-in', { user: 'admin', password: PASSWORD });
    expect((await next.send('GET', '/account')).status).toBe(200);
  });
});
