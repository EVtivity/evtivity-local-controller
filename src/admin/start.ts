// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { PlainProblem } from '../csms-link/connect.js';
import { loopbackName, shortName } from '../lib/host-names.js';
import type { SetupCodeProblem } from '../setup/setup-code.js';
import type { AdminActions } from './server.js';
import type { SetupFrame } from './ui.js';
import {
  Forms,
  REQUIRED_NOTE,
  banner,
  choices,
  copyable,
  nextStep,
  picks,
  technical,
  unlessPublic,
  hint,
  link,
  note,
  p,
  table,
  waiting,
  type Content,
} from './ui.js';

/** The guided first setup (plan section 19): the same actions as the pages, one step at a time. */
export const START = '/start';
export const START_PAGES = [
  '/start',
  '/start/evtivity',
  '/start/connecting',
  '/start/csms',
  '/start/certificate',
  '/start/certificate/create',
  '/start/certificate/upload',
  '/start/stations',
  '/start/summary',
  '/start/restarting',
] as const;
/** The steps EVtivity mode has: the CSMS does the others. */
export const START_EVTIVITY = new Set<string>(['/start/evtivity', '/start/connecting']);
export type StartPage = (typeof START_PAGES)[number];

export const isStartPage = (path: string): path is StartPage =>
  (START_PAGES as readonly string[]).includes(path);

const EVTIVITY_STEPS = ['Password', 'CSMS', 'Connect'];
const OTHER_STEPS = ['Password', 'CSMS', 'Certificate', 'Stations', 'Summary'];

/** What one form shows again after a refused try, and the messages at its fields. Never a secret. */
export interface StartResult {
  values?: Record<string, string>;
  errors?: Record<string, string>;
  /** Not about one field. */
  problem?: string;
  /** The technical words of a problem, shown small. */
  detail?: string;
  /** The connection test failed: the person may save anyway. */
  testFailed?: true;
}

export interface StartView {
  title: string;
  lead?: string;
  body: Content;
  frame: SetupFrame;
}

/** Why the EVtivity CSMS did not set the controller up, as the messages of the form. */
export const connectResult = (
  address: string,
  ca: string,
  problem: { about: SetupCodeProblem; message: string; detail: string },
): StartResult => ({
  values: { address, ca },
  detail: problem.detail,
  ...(problem.about === 'other'
    ? { problem: problem.message }
    : { errors: { [problem.about === 'certificate' ? 'ca' : problem.about]: problem.message } }),
});

/** What the waiting page asks: the controller restarted, and in EVtivity mode the CSMS took it. */
export async function startState(actions: AdminActions): Promise<{
  done: boolean;
  problem: PlainProblem | null;
  /** What the restart waits for; empty when for nothing. */
  waits: string;
}> {
  const mode = actions.mode();
  if (actions.restartNeeded()) {
    const charging = await actions.charging();
    const waits =
      charging === 0
        ? ''
        : `${String(charging)} ${charging === 1 ? 'station charges' : 'stations charge'} now. The controller restarts by itself when ${charging === 1 ? 'it is' : 'they are'} done. You can close this page.`;
    return { done: false, problem: null, waits };
  }
  if (mode.running === 'universal') return { done: true, problem: null, waits: '' };
  const own = actions.ownState();
  return { done: own.accepted, problem: own.problem, waits: '' };
}

export interface OpenItem {
  text: string;
  href: string;
  /** The button that leads there. */
  action: string;
}

/**
 * What the open guide still needs before stations can charge through the controller. Nothing once
 * the guide is finished, and nothing on a controller that was set up without it: an update or a
 * restart never leads anybody back here.
 */
export function openItems(actions: AdminActions): OpenItem[] {
  if (!actions.guide() || actions.mode().next !== 'universal') return [];
  const items: OpenItem[] = [];
  const csms = actions.csms();
  const stations = actions.stations();
  if (csms.url === null && csms.next === null) {
    items.push({
      text: 'No CSMS is set up. Stations are refused until then.',
      href: START,
      action: 'Set Up the CSMS',
    });
  }
  if (stations.certificate === 'none') {
    items.push({
      text: 'The controller has no certificate that stations trust.',
      href: '/start/certificate',
      action: 'Set Up the Certificate',
    });
  } else if (loopbackName(stations.host)) {
    items.push({
      text: `The address for the stations names ${stations.host}. No station can reach it.`,
      href: '/start/certificate/create',
      action: 'Set the Name',
    });
  }
  const members = actions.members();
  if (members.list.length === 0 && members.admission === 'member_list') {
    items.push({
      text: 'No station is listed. Stations that are not listed are refused.',
      href: '/start/stations',
      action: 'List the Stations',
    });
  }
  if (items.length === 0 && csms.next !== null) {
    items.push({
      text: 'The controller uses the new CSMS after a restart.',
      href: '/start/summary',
      action: 'Finish and Restart',
    });
  }
  return items;
}

/** The fields of a CSMS with its trust, for the setup and the CSMS page alike. */
export function csmsFields(
  f: Forms,
  o: {
    url: string | null;
    ca?: string | undefined;
    trust?: string | undefined;
    errors?: Record<string, string> | undefined;
  },
): Content {
  return [
    f.field('CSMS address', 'url', {
      type: 'url',
      required: true,
      pattern: 'wss://.+',
      value: o.url,
      placeholder: 'wss://csms.example/ocpp',
      hint: 'The OCPP address without a station identity. It starts with wss://.',
      error: o.errors?.['url'] ?? null,
    }),
    f.field('Who signed the certificate of the CSMS?', 'trust', {
      options: [
        ['ca', 'The CA below'],
        ['public', 'A public authority, as for a website'],
      ],
      value: o.trust ?? 'ca',
    }),
    unlessPublic(
      f.field('CA of the CSMS', 'ca', {
        textarea: true,
        file: '.pem,.crt,.cer,.txt',
        value: o.ca,
        hint: 'Choose its certificate file (PEM) or paste the text.',
        error: o.errors?.['ca'] ?? null,
      }),
    ),
  ];
}

/** The CA of the CSMS web address, which a setup code goes to. */
export const setupCaField = (f: Forms, value?: string, error?: string): Content =>
  f.field('CA of the CSMS', 'ca', {
    textarea: true,
    file: '.pem,.crt,.cer,.txt',
    value,
    hint: 'The certificate of the CA that signed the web address of the CSMS (PEM). It is used only for the setup code.',
    error: error ?? null,
  });

/** The chain, key and passphrase of an own certificate. The key and passphrase are never shown again. */
export function ownCertificateFields(f: Forms, chain?: string): Content {
  return [
    f.field('Certificate chain', 'cert', {
      textarea: true,
      required: true,
      file: '.pem,.crt,.cer,.txt',
      value: chain,
      hint: 'PEM, the certificate of the controller first.',
    }),
    f.field('Private key', 'key', {
      textarea: true,
      required: true,
      file: '.pem,.key,.p8,.txt',
      hint: 'PEM. The controller stores it encrypted.',
    }),
    f.password('Key passphrase', 'passphrase', {
      required: false,
      autocomplete: 'off',
      hint: 'Only when the key is encrypted.',
    }),
  ];
}

export function startView(
  path: StartPage,
  actions: AdminActions,
  session: { csrf: string; guided: boolean },
  result: StartResult = {},
  /** Names and addresses stations may reach this controller under. */
  hosts: readonly string[] = [],
): StartView {
  const f = new Forms(session.csrf);
  const { errors = {}, values = {} } = result;
  const evtivity = path === '/start/evtivity' || path === '/start/connecting';
  const steps = evtivity ? EVTIVITY_STEPS : OTHER_STEPS;
  const at = (step: string): SetupFrame => ({
    steps,
    at: steps.indexOf(step),
    csrf: session.csrf,
  });
  /** Only the session of the first-run code goes through without it. */
  const password =
    !session.guided &&
    f.password('Admin password', 'password', {
      hint: 'This change needs the password again.',
      error: errors['password'] ?? null,
    });
  const detail = (result.detail ?? '') !== '' && technical(result.detail ?? '');
  const problem = [
    result.problem !== undefined && banner('bad', result.problem),
    result.problem !== undefined && detail,
  ];
  const locks = actions.locks();
  const locked = (what: boolean): Content =>
    what &&
    banner(
      'warn',
      'The bootstrap file sets the CSMS or the mode. Remove mode, csmsUrl, csmsRootCaFile and security from it and restart the controller to set them here.',
    );

  switch (path) {
    case '/start':
      return {
        title: 'Which CSMS do you use?',
        lead: 'The CSMS is the system that manages your charging stations.',
        frame: at('CSMS'),
        body: choices([
          {
            href: '/start/evtivity',
            title: 'EVtivity CSMS',
            text: 'The CSMS sets this controller up and manages its stations. You need a setup code from its controller page.',
          },
          {
            href: '/start/csms',
            title: 'Another CSMS',
            text: 'Any CSMS that speaks OCPP. You set up the stations and the power sharing on this page.',
          },
        ]),
      };
    case '/start/evtivity':
      return {
        title: 'Connect to the EVtivity CSMS',
        lead: 'Open the controller in the CSMS and choose Create Setup Code. It shows both values.',
        frame: at('Connect'),
        body: [
          locked(locks.own || locks.mode),
          problem,
          f.form('/start/evtivity', 'Connect', [
            f.field('CSMS address', 'address', {
              required: true,
              value: values['address'],
              placeholder: 'https://csms.example',
              hint: 'The web address of the CSMS.',
              error: errors['address'] ?? null,
            }),
            f.field('Setup code', 'code', {
              required: true,
              autocomplete: 'off',
              placeholder: 'XXXXX-XXXXX-XXXXX-XXXXX-XXXXXX',
              hint: 'It works once, within 24 hours.',
              error: errors['code'] ?? null,
            }),
            // Asked for only when this computer does not trust the CSMS.
            errors['ca'] !== undefined || (values['ca'] ?? '') !== ''
              ? setupCaField(f, values['ca'], errors['ca'])
              : note('The certificates come from the CSMS. There is nothing to upload.'),
            password,
          ]),
          // Of a problem at a field.
          result.problem === undefined && detail,
        ],
      };
    case '/start/connecting': {
      const own = actions.ownState();
      return own.accepted
        ? {
            title: 'The controller is connected',
            lead: 'The CSMS accepted it. Its stations, certificates and power sharing are set there from now on.',
            frame: { ...at('Connect'), end: true },
            body: [
              p('Stations connect to:'),
              copyable(actions.stations().url),
              hint(
                'Add the identity of the station at the end where the station asks for one address.',
              ),
              nextStep('/', 'Go to the Status Page'),
            ],
          }
        : {
            title: 'Connecting to the CSMS',
            lead: 'The CSMS took the code. The controller restarts with its new settings and connects.',
            frame: at('Connect'),
            body: [
              waiting('/start/connecting', 'This takes a few seconds.'),
              hint('It does not connect? ', link('/start/evtivity', 'Enter another code'), '.'),
            ],
          };
    }
    case '/start/csms': {
      const c = actions.csms();
      return {
        title: 'Connect to your CSMS',
        frame: at('CSMS'),
        body: [
          locked(locks.csms),
          problem,
          REQUIRED_NOTE,
          f.form('/start/csms', 'Test and Continue', [
            csmsFields(f, {
              url: values['url'] ?? c.next ?? c.url,
              ca: values['ca'],
              trust: values['trust'],
              errors,
            }),
            password,
            result.testFailed !== undefined &&
              f.check('Save it although the test failed', 'anyway', {
                hint: 'For a CSMS that is not running yet.',
              }),
          ]),
        ],
      };
    }
    case '/start/certificate': {
      const { certificate } = actions.stations();
      const ca = actions.stationCa();
      const title = 'Certificate for the stations';
      const frame = at('Certificate');
      if (certificate === 'own' && ca !== null) {
        return {
          title,
          lead: `The controller has a certificate for ${actions.stations().host} and renews it by itself.`,
          frame,
          body: [
            p(
              'Install the CA certificate once on every station. It tells them to trust the controller.',
            ),
            p(link('/certificate/station-ca.pem', 'Download the CA certificate')),
            nextStep('/start/stations', 'Continue'),
          ],
        };
      }
      if (certificate !== 'none') {
        return {
          title,
          lead: 'The controller uses your certificate.',
          frame,
          body: nextStep('/start/stations', 'Continue'),
        };
      }
      return {
        title,
        lead: 'Stations check with it that they talk to your controller.',
        frame,
        body: [
          choices([
            {
              href: '/start/certificate/create',
              title: 'Create one for me',
              tag: 'Recommended',
              text: 'The controller makes it and renews it by itself. You install one CA certificate on each station.',
            },
            {
              href: '/start/certificate/upload',
              title: 'Use my own',
              text: 'A certificate for this controller from a CA your stations trust already.',
            },
          ]),
          p(link('/start/stations', 'Skip')),
        ],
      };
    }
    case '/start/certificate/create':
    case '/start/certificate/upload': {
      const own = path === '/start/certificate/upload';
      const current = actions.stations().host;
      const host =
        values['host'] ?? (loopbackName(current) && hosts.length > 0 ? (hosts[0] ?? '') : current);
      const name = f.field('Name the stations connect to', 'host', {
        required: true,
        value: host,
        hint: 'The DNS name or IP address of this controller in your network.',
        error: errors['host'] ?? null,
      });
      const others = hosts.filter((h) => h !== host);
      const warning = loopbackName(host)
        ? `No station can reach ${host}: it means "this computer" on every computer.`
        : shortName(host)
          ? `Stations find ${host} only when the DNS server of your network knows this name. The network address always works, as long as it does not change.`
          : null;
      return {
        title: own ? 'Use my own certificate' : 'Create a certificate',
        lead: own
          ? 'It must name the controller as the stations connect to it.'
          : 'The controller makes a CA and a certificate for the name the stations connect to.',
        frame: at('Certificate'),
        body: [
          problem,
          warning !== null && errors['host'] === undefined && banner('warn', warning),
          others.length > 0 &&
            picks(
              'Or use:',
              others.map((h) => ({ href: `${path}?host=${encodeURIComponent(h)}`, text: h })),
            ),
          own && REQUIRED_NOTE,
          f.form(path, own ? 'Upload' : 'Create', [
            name,
            own && ownCertificateFields(f, values['cert']),
            password,
          ]),
          p(link('/start/certificate', 'Back')),
        ],
      };
    }
    case '/start/stations': {
      const m = actions.members();
      return {
        title: 'Stations',
        lead: 'Only the stations you list here may connect.',
        frame: at('Stations'),
        body: [
          problem,
          f.form('/start/stations', 'Save and Continue', [
            f.field('Station identities', 'list', {
              textarea: true,
              value: values['list'] ?? m.list.join('\n'),
              hint: 'One per line, as set on the station and in your CSMS.',
              error: errors['list'] ?? null,
            }),
          ]),
          p(link('/start/summary', 'Skip')),
        ],
      };
    }
    case '/start/restarting':
      return {
        title: 'The controller restarts',
        frame: { ...at('Summary'), end: true },
        body: waiting('/', 'This takes a few seconds.'),
      };
    case '/start/summary': {
      const s = actions.stations();
      const c = actions.csms();
      // The restart is what this page's button does.
      const open = openItems(actions).filter((o) => o.href !== '/start/summary');
      const ca = actions.stationCa();
      return {
        title: open.length === 0 ? 'Ready' : 'Almost ready',
        lead: 'Stations connect to this address:',
        frame: at('Summary'),
        body: [
          problem,
          copyable(s.url),
          hint(
            'Add the identity of the station at the end where the station asks for one address.',
          ),
          open.length > 0 && [
            banner(
              'warn',
              'Still open:',
              open.map((o) => o.text),
            ),
            open.map((o) => p(link(o.href, o.action))),
          ],
          table(null, [
            ['CSMS', c.next ?? c.url ?? 'Not set up'],
            ['Certificate', CERTIFICATES[s.certificate]],
            ['Stations', String(actions.members().list.length)],
          ]),
          ca !== null &&
            s.certificate === 'own' &&
            p(link('/certificate/station-ca.pem', 'Download the CA certificate for the stations')),
          c.next !== null && note('The controller restarts once with the new CSMS.'),
          f.form('/start/finish', c.next !== null ? 'Finish and Restart' : 'Finish'),
        ],
      };
    }
  }
}

export type StationCertificateKind = 'none' | 'own' | 'uploaded' | 'csms';
const CERTIFICATES: Record<StationCertificateKind, string> = {
  none: 'Not set up',
  own: 'Made by the controller',
  uploaded: 'Your own',
  csms: 'From the CSMS',
};
