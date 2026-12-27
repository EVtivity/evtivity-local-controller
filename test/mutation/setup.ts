// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Mutation check of the guided first setup (native installers plan, section 19): each mutation
// breaks one guard, runs the tests that hold it, expects them to fail, and restores the file.
// Usage: npx tsx test/mutation/setup.ts [G1 G2 ...]

import { integration, runMutations, type Mutation } from './runner.js';

const AUTH = ['src/admin/auth.test.ts'];
const UNIT = ['src/setup/setup.test.ts'];
const HTTP = integration('admin-setup');

const MUTATIONS: Mutation[] = [
  {
    name: 'G1 the setup exemption survives the restart',
    file: 'src/admin/auth.ts',
    from: '    delete session.firstRun;\n',
    to: '',
    tests: AUTH,
  },
  {
    name: 'G2 the carried session works for every start',
    file: 'src/admin/auth.ts',
    from: "    await this.#store.setInternal({ [CARRIED_SESSION_KEY]: '' });\n    const {",
    to: '    const {',
    tests: AUTH,
  },
  {
    name: 'G3 the carried session works for ever',
    file: 'src/admin/auth.ts',
    from: 'age >= 0 && age < CARRIED_SESSION_MS',
    to: 'age >= 0',
    tests: AUTH,
  },
  {
    name: 'G4 a password change leaves the carried session',
    file: 'src/admin/auth.ts',
    from: "hash: await hashPassword(next) }),\n      [CARRIED_SESSION_KEY]: '',",
    to: 'hash: await hashPassword(next) }),',
    tests: AUTH,
  },
  {
    name: 'G5 any session goes through the steps without the password',
    file: 'src/admin/server.ts',
    from: "path !== '/start/stations' && !this.#guided(session)) {",
    to: "path !== '/start/stations' && session.account === '') {",
    tests: [],
    command: HTTP,
  },
  {
    name: 'G6 the exemption goes on without an open guide',
    file: 'src/admin/server.ts',
    from: '    return session.firstRun === true && this.#o.actions.guide();',
    to: '    return session.firstRun === true;',
    tests: [],
    command: HTTP,
  },
  {
    name: 'G7 a controller that is set up lands in the guide',
    file: 'src/admin/actions.ts',
    from: 'const open = universal() && d.csmsUrl === undefined && actions.csms().next === null;',
    to: 'const open = true;',
    tests: [],
    command: HTTP,
  },
  {
    name: 'G8 a setup code changes a bootstrap file written by hand',
    file: 'src/admin/actions.ts',
    from: '      if (d.locks.own || d.mode.fixedByBootstrap()) {',
    to: '      if (d.locks.own && d.identity === "") {',
    tests: [],
    command: HTTP,
  },
  {
    name: 'G9 messages of the old CSMS go to the new one',
    file: 'src/admin/actions.ts',
    from: "        [CSMS_CHANGED_KEY]: same ? '' : CSMS_IS_ANOTHER,",
    to: "        [CSMS_CHANGED_KEY]: '',",
    tests: [],
    command: HTTP,
  },
  {
    name: 'G10 a new code for the same CSMS forgets everything',
    file: 'src/admin/actions.ts',
    from: "        [CSMS_CHANGED_KEY]: same ? '' : CSMS_IS_ANOTHER,",
    to: '        [CSMS_CHANGED_KEY]: CSMS_IS_ANOTHER,',
    tests: [],
    command: HTTP,
  },
  {
    name: 'G11 the page keeps winning over a new setup',
    file: 'src/setup/settings.ts',
    from: 'const own = fresh || locks.own ? null',
    to: 'const own = locks.own ? null',
    tests: UNIT,
  },
  {
    name: 'G12 a new CSMS is offered the password of the old one',
    file: 'src/setup/settings.ts',
    from: "          [OWN_PASSWORDS_KEY]: '',\n",
    to: '',
    tests: UNIT,
  },
  {
    name: 'G13 the page wins over a file written by hand',
    file: 'src/setup/settings.ts',
    from: 'byHand && (bootstrap.csmsUrl !== undefined || mode !== undefined)',
    to: 'byHand && bootstrap.identity === ""',
    tests: UNIT,
  },
  {
    name: 'G14 a certificate of the operator is replaced',
    file: 'src/setup/station-ca.ts',
    from: '  if (!leaf.checkIssued(new X509Certificate(o.ca.cert))) return false;\n',
    to: '',
    tests: UNIT,
  },
  {
    name: 'G15 any CA is trusted for the CSMS',
    file: 'src/csms-link/connect.ts',
    from: '(ca === PUBLIC_CA ? {} : { ca })',
    to: '(ca !== PUBLIC_CA ? {} : { ca })',
    tests: UNIT,
  },
  {
    name: 'G16 stations are sent to localhost',
    file: 'src/lib/host-names.ts',
    from: ".filter((name) => name !== '' && !loopbackName(name))",
    to: ".filter((name) => name !== '')",
    tests: UNIT,
  },
  {
    name: 'G17 a power cut after a new setup loses the cleanup',
    file: 'src/setup/settings.ts',
    from: "          [CSMS_CHANGED_KEY]: mark === '' ? CSMS_COMPARE : mark,\n",
    to: '',
    tests: UNIT,
  },
  {
    name: 'G18 the mark goes before the cleanup is done',
    file: 'src/admin/csms-change.ts',
    from: "  const mark = deviceModel.internal(CSMS_CHANGED_KEY) ?? '';\n",
    to: "  const mark = deviceModel.internal(CSMS_CHANGED_KEY) ?? '';\n  await deviceModel.setInternal({ [CSMS_CHANGED_KEY]: '' });\n",
    tests: ['src/admin/csms-change.test.ts'],
  },
  {
    name: 'G19 a failed renewal stops the start (G1)',
    file: 'src/controller.ts',
    from: `    } catch (err) {
      failed(err);
    }`,
    to: `    } catch (err) {
      throw err;
    }`,
    tests: [],
    command: HTTP,
  },
  {
    name: 'G20 an IPv6 name keeps its brackets (G1)',
    file: 'src/lib/host-names.ts',
    from: `.hostname.replace(/^\\[|\\]$/g, '') ?? null`,
    to: `.hostname ?? null`,
    tests: UNIT,
  },
  {
    name: 'G21 a page that does not start stops the stations (G1)',
    file: 'src/controller.ts',
    from: `      logger.error({ err }, 'the admin page did not start');`,
    to: `      throw err;`,
    tests: [],
    command: HTTP,
  },
  {
    name: 'G22 a corrected CA never applies (G2)',
    file: 'src/admin/actions.ts',
    from: `d.deviceModel.internal(CSMS_CA_KEY) === d.csmsCa`,
    to: `d.csmsCa !== null`,
    tests: [],
    command: HTTP,
  },
  {
    name: 'G23 a name with a port is taken (G3)',
    file: 'src/lib/host-names.ts',
    from: `  if (isIP(name) === 0 && (!DNS_NAME.test(name) || /(^|\\.)\\d+$/.test(name))) return null;
`,
    to: ``,
    tests: UNIT,
  },
  {
    name: 'G24 the guide ends only with Finish (G5)',
    file: 'src/admin/server.ts',
    from: `    if (actions.guide() && openItems(actions).length === 0) await actions.endGuide();`,
    to: `    void actions;`,
    tests: [],
    command: HTTP,
  },
  {
    name: 'G25 nobody hears what the restart waits for (G6)',
    file: 'src/admin/start.ts',
    from: `    const charging = await actions.charging();`,
    to: `    const charging = await Promise.resolve(0);`,
    tests: [],
    command: HTTP,
  },
  {
    name: 'G26 a setup code goes to a CSMS nobody trusts',
    file: 'src/setup/setup-code.ts',
    from: `        signal: AbortSignal.timeout(TIMEOUT_MS),
`,
    to: `        signal: AbortSignal.timeout(TIMEOUT_MS),
        rejectUnauthorized: false,
`,
    tests: UNIT,
  },
];

runMutations(MUTATIONS, process.argv);
