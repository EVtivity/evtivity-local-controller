// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { evtivitySources, universalSources, type ModeSources } from '../mode/sources.js';
import { CsmsStub, acceptingCsms } from './csms-stub.js';
import { startTestController, type TestController } from './controller.js';
import type { TestPki } from './pki.js';
import { thirdPartyCsms } from './third-party-csms.js';

/** The controller's own identity at the EVtivity CSMS double. */
export const OWN_ID = 'LC01';

export interface ModeCsmsOptions {
  pki: TestPki;
  /** Station identity to Basic password. */
  stations: Record<string, string>;
  protocols?: string[];
  /** Overrides an upgrade decision: a status refuses, null admits, undefined takes the default. */
  authorize?: (
    identity: string,
    authorization: string | undefined,
    certCn: string | undefined,
    memberCertificate?: string,
  ) => number | null | undefined;
  /** Overrides an answer: undefined takes the mode's default answer, null leaves it unanswered. */
  answer?: (
    identity: string,
    action: string,
    payload: Record<string, unknown>,
    messageId: string,
  ) => Record<string, unknown> | null | undefined;
}

type StartOptions = Omit<Parameters<typeof startTestController>[0], 'mode' | 'csmsUrl'>;

/**
 * One controller mode for a test that runs in both (owner requirement): the CSMS double the mode
 * meets and how a controller starts in it. Universal mode meets a third-party CSMS that knows only
 * the stations; EVtivity mode meets the EVtivity CSMS double, which also accepts the own
 * connection, and a start waits for that connection.
 */
export interface TestMode {
  readonly name: 'universal' | 'evtivity';
  readonly sources: ModeSources;
  csms(o: ModeCsmsOptions): CsmsStub;
  /** Starts a controller; EVtivity mode waits for the own connection unless `waitForOwn` is false. */
  start(csms: CsmsStub, o: StartOptions, waitForOwn?: boolean): Promise<TestController>;
}

function passwordOk(o: ModeCsmsOptions, identity: string, authorization?: string): number | null {
  const password = o.stations[identity];
  if (password === undefined) return 404;
  const expected = `Basic ${Buffer.from(`${identity}:${password}`).toString('base64')}`;
  return authorization === expected ? null : 401;
}

export const UNIVERSAL: TestMode = {
  name: 'universal',
  sources: universalSources,
  csms: (o) =>
    thirdPartyCsms({
      pki: o.pki,
      stations: o.stations,
      ...(o.protocols === undefined ? {} : { protocols: o.protocols }),
      ...(o.authorize === undefined ? {} : { authorize: o.authorize }),
      ...(o.answer === undefined ? {} : { answer: o.answer }),
    }),
  start: (csms, o) => startTestController({ ...o, csmsUrl: csms.url, mode: 'universal' }),
};

export const EVTIVITY: TestMode = {
  name: 'evtivity',
  sources: evtivitySources,
  csms: (o) =>
    new CsmsStub({
      pki: o.pki,
      ...(o.protocols === undefined ? {} : { protocols: o.protocols }),
      authorize: (identity, authorization, certCn, named) => {
        const decided = o.authorize?.(identity, authorization, certCn, named);
        if (decided !== undefined) return decided;
        return identity === OWN_ID ? null : passwordOk(o, identity, authorization);
      },
      answer: (identity, action, payload, messageId) => {
        const custom = o.answer?.(identity, action, payload, messageId);
        if (custom === null) return undefined;
        return custom ?? acceptingCsms(OWN_ID)(identity, action);
      },
    }),
  start: async (csms, o, waitForOwn = true) => {
    const lc = await startTestController({ ...o, csmsUrl: csms.url, mode: 'evtivity' });
    if (waitForOwn) await csms.waitForConnection(OWN_ID);
    return lc;
  },
};

/** Both modes, for `describe.each`. */
export const MODES: readonly TestMode[] = [UNIVERSAL, EVTIVITY];
