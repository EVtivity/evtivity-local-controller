// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ONE_VERSION, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import { baseReport, itemOf, mutability } from './support.js';

const VARIABLES = [
  'Enabled',
  'Functions',
  'LocalBootNotificationResponse',
  'AcceptConnectionWithoutAuthentication',
  'CredentialsCacheLifeTime',
  'OcppLcUrl',
  'OcppLcPort',
  'OcppLcTlsPort',
];

/** Section 7, Table 1: dataType and mutability of each variable (valuesList and unit apart). */
const TABLE_1: Record<string, { dataType: string; mutability: string }> = {
  Enabled: { dataType: 'boolean', mutability: 'ReadOnly' },
  Functions: { dataType: 'MemberList', mutability: 'ReadWrite' },
  LocalBootNotificationResponse: { dataType: 'OptionList', mutability: 'ReadWrite' },
  AcceptConnectionWithoutAuthentication: { dataType: 'boolean', mutability: 'ReadWrite' },
  CredentialsCacheLifeTime: { dataType: 'integer', mutability: 'ReadWrite' },
  OcppLcUrl: { dataType: 'string', mutability: 'ReadWrite' },
  OcppLcTlsPort: { dataType: 'integer', mutability: 'ReadWrite' },
};

const VALID: [string, string][] = [
  ['LocalBootNotificationResponse', 'Accepted'],
  ['AcceptConnectionWithoutAuthentication', 'true'],
  ['CredentialsCacheLifeTime', '120'],
  ['OcppLcUrl', 'wss://lc01b.test.example/ocpp'],
  ['OcppLcTlsPort', '8444'],
];

const INVALID: [string, string][] = [
  ['LocalBootNotificationResponse', 'Maybe'],
  ['AcceptConnectionWithoutAuthentication', 'yes'],
  ['CredentialsCacheLifeTime', '-1'],
  ['Functions', 'Proxy,Billing'],
];

export const TC_LC_A_03: CaseDefinition = {
  id: 'TC_LC_A_03',
  name: 'LocalController variables',
  module: 'A',
  requirements: [
    { id: 'Section 7, Table 1', section: '7', page: '31 to 32' },
    { id: 'Functions values', section: '7', page: '33' },
  ],
  doc: {
    purpose: 'Each LocalController variable has the type, access and values the note defines.',
    prerequisites: ['RS-EV.'],
    configuration: { evtivity: 'RS-EV, no station.' },
    reusableStates: ['RS-EV'],
    steps: [
      {
        csms: 'GetVariablesRequest for LocalController Enabled, Functions, LocalBootNotificationResponse, AcceptConnectionWithoutAuthentication, CredentialsCacheLifeTime, OcppLcUrl, OcppLcPort, OcppLcTlsPort.',
        expected:
          'Functions and OcppLcUrl Accepted (required). Each optional variable Accepted or UnknownVariable. OcppLcPort UnknownVariable (IS-06). Enabled, when reported, is true.',
      },
      {
        csms: 'GetBaseReportRequest(FullInventory).',
        expected:
          'For each reported variable: Enabled boolean ReadOnly; Functions MemberList ReadWrite; LocalBootNotificationResponse OptionList ReadWrite with valuesList "Accepted,Pending,Rejected"; AcceptConnectionWithoutAuthentication boolean ReadWrite; CredentialsCacheLifeTime integer ReadWrite with unit seconds ("s") where reported; OcppLcUrl string ReadWrite; OcppLcTlsPort integer ReadWrite.',
      },
      {
        csms: 'SetVariablesRequest: LocalBootNotificationResponse Accepted, AcceptConnectionWithoutAuthentication true, CredentialsCacheLifeTime 120, OcppLcUrl wss://lc01b.test.example/ocpp, OcppLcTlsPort 8444. Then GetVariablesRequest for them.',
        expected: 'Accepted, or RebootRequired for OcppLcTlsPort. The read returns the new values.',
      },
      {
        csms: 'SetVariablesRequest: LocalBootNotificationResponse Maybe, AcceptConnectionWithoutAuthentication yes, CredentialsCacheLifeTime -1, Functions Proxy,Billing. Then GetVariablesRequest for them.',
        expected: 'Rejected each; the values read back unchanged.',
      },
      {
        csms: 'SetVariablesRequest: Enabled false.',
        expected: 'Rejected (ReadOnly); the value unchanged.',
      },
    ],
    notes: ['Step 2: the OCPP 2.1 Appendix unit for seconds is "s".'],
  },
  versions: ONE_VERSION,
  applicability: requiresItems(['IS-02'], QUOTES.section2Channel),
  // Start-up bound (90 s) plus one report (30 s) and the reads and writes.
  budgetMs: () => 180_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: {} });
    const own = lab.own();
    const read = async (
      names: string[],
    ): Promise<Map<string, { status: string; value?: string }>> => {
      const r = await own.call('GetVariables', {
        getVariableData: names.map((name) => ({
          component: { name: 'LocalController' },
          variable: { name },
        })),
      });
      const results = (r['getVariableResult'] ?? []) as {
        attributeStatus: string;
        attributeValue?: string;
        variable: { name: string };
      }[];
      return new Map(
        results.map((x) => [
          x.variable.name,
          {
            status: x.attributeStatus,
            ...(x.attributeValue === undefined ? {} : { value: x.attributeValue }),
          },
        ]),
      );
    };
    const set = async (pairs: [string, string][]): Promise<Map<string, string>> => {
      const r = await own.call('SetVariables', {
        setVariableData: pairs.map(([name, value]) => ({
          component: { name: 'LocalController' },
          variable: { name },
          attributeValue: value,
        })),
      });
      const results = (r['setVariableResult'] ?? []) as {
        attributeStatus: string;
        variable: { name: string };
      }[];
      return new Map(results.map((x) => [x.variable.name, x.attributeStatus]));
    };

    await ctx.step(1, 'required Accepted, optional Accepted or UnknownVariable', async () => {
      const got = await read(VARIABLES);
      const status = (n: string): string => got.get(n)?.status ?? 'missing';
      check(status('Functions') === 'Accepted', `Functions ${status('Functions')}`);
      check(status('OcppLcUrl') === 'Accepted', `OcppLcUrl ${status('OcppLcUrl')}`);
      check(status('OcppLcPort') === 'UnknownVariable', `OcppLcPort ${status('OcppLcPort')}`);
      for (const n of VARIABLES) {
        check(['Accepted', 'UnknownVariable'].includes(status(n)), `${n} ${status(n)}`);
      }
      if (status('Enabled') === 'Accepted') {
        check(got.get('Enabled')?.value === 'true', `Enabled ${String(got.get('Enabled')?.value)}`);
      }
      return VARIABLES.map((n) => `${n} ${status(n)}`).join(', ');
    });

    await ctx.step(2, 'Table 1 types and access in the FullInventory report', async () => {
      const report = await baseReport(own, 1, 'FullInventory');
      check(report.status === 'Accepted', `GetBaseReport ${report.status}`);
      const seen: string[] = [];
      for (const [name, want] of Object.entries(TABLE_1)) {
        const item = itemOf(report.items, 'LocalController', name);
        if (item === undefined) continue;
        seen.push(name);
        const ch = item.variableCharacteristics;
        check(ch?.dataType === want.dataType, `${name} dataType ${String(ch?.dataType)}`);
        check(
          mutability(item) === want.mutability,
          `${name} mutability ${String(mutability(item))}`,
        );
        if (name === 'LocalBootNotificationResponse') {
          check(
            ch.valuesList === 'Accepted,Pending,Rejected',
            `${name} valuesList ${String(ch.valuesList)}`,
          );
        }
        if (name === 'CredentialsCacheLifeTime' && ch.unit !== undefined) {
          check(ch.unit === 's', `${name} unit ${ch.unit}`);
        }
      }
      check(
        seen.includes('Functions') && seen.includes('OcppLcUrl'),
        'Functions or OcppLcUrl not reported',
      );
      return `reported and conform: ${seen.join(', ')}`;
    });

    await ctx.step(
      3,
      'valid values Accepted (OcppLcTlsPort may be RebootRequired), read back',
      async () => {
        const statuses = await set(VALID);
        for (const [name] of VALID) {
          const s = statuses.get(name);
          const ok = s === 'Accepted' || (name === 'OcppLcTlsPort' && s === 'RebootRequired');
          check(ok, `${name} ${String(s)}`);
        }
        const back = await read(VALID.map(([n]) => n));
        for (const [name, value] of VALID) {
          check(
            back.get(name)?.value === value,
            `${name} read back ${String(back.get(name)?.value)}`,
          );
        }
        return VALID.map(([n, v]) => `${n}=${v} ${String(statuses.get(n))}`).join(', ');
      },
    );

    await ctx.step(4, 'invalid values Rejected, values unchanged', async () => {
      const before = await read(INVALID.map(([n]) => n));
      const statuses = await set(INVALID);
      for (const [name] of INVALID) {
        check(statuses.get(name) === 'Rejected', `${name} ${String(statuses.get(name))}`);
      }
      const after = await read(INVALID.map(([n]) => n));
      for (const [name] of INVALID) {
        check(
          after.get(name)?.value === before.get(name)?.value,
          `${name} changed from ${String(before.get(name)?.value)} to ${String(after.get(name)?.value)}`,
        );
      }
      return INVALID.map(([n, v]) => `${n}=${v} Rejected`).join(', ');
    });

    await ctx.step(5, 'Enabled false Rejected, value unchanged', async () => {
      const before = await read(['Enabled']);
      const statuses = await set([['Enabled', 'false']]);
      check(statuses.get('Enabled') === 'Rejected', `Enabled ${String(statuses.get('Enabled'))}`);
      const after = await read(['Enabled']);
      check(
        after.get('Enabled')?.value === before.get('Enabled')?.value,
        `Enabled changed to ${String(after.get('Enabled')?.value)}`,
      );
      return `Rejected; Enabled ${String(after.get('Enabled')?.value)}`;
    });
  },
};
