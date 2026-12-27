// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { compileLocalLayout } from '../zone/local-layout.js';
import { LAYOUT } from '../testing/layout.js';
import { Admission } from './admission.js';
import { MAX_MEMBERS, MemberList } from './member-list.js';

function setup(mode: 'universal' | 'evtivity', values: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(values));
  const internal = (key: `lc:${string}`) => store.get(key);
  const memberList = new MemberList({ internal, setInternal: () => Promise.resolve() });
  const connected: string[] = [];
  const admission = new Admission({
    source: mode === 'universal' ? 'local' : 'member_list',
    store: { internal },
    memberList,
    connected: () => connected,
  });
  return { admission, connected };
}

const compiled = compileLocalLayout(LAYOUT);
if (!compiled.ok) throw new Error('layout did not compile');
const LOCAL_ZONE = JSON.stringify(compiled.body);

describe('station admission (Universal mode plan 5.1, U2, Task 8)', () => {
  it('EVtivity mode admits the CSMS member list only, whatever the local settings say', () => {
    const { admission } = setup('evtivity', {
      'lc:memberList': '["CS09"]',
      'lc:admission': 'open',
      'lc:localZone': LOCAL_ZONE,
    });
    expect(admission.kind()).toBe('member_list');
    expect(admission.has('CS09')).toBe(true);
    expect(admission.has('CS01')).toBe(false);
  });

  it('U2: with a layout, exactly its stations are admitted, even with open admission stored', () => {
    const { admission } = setup('universal', {
      'lc:memberList': '["CS09"]',
      'lc:admission': 'open',
      'lc:localZone': LOCAL_ZONE,
    });
    expect(admission.kind()).toBe('layout');
    expect(admission.has('CS01')).toBe(true);
    expect(admission.has('CS09')).toBe(false);
    expect(admission.has('CS77')).toBe(false);
    expect(admission.list()).toEqual(['CS01', 'CS02']);
  });

  it('an unreadable layout admits the member list only', () => {
    const { admission } = setup('universal', {
      'lc:memberList': '["CS09"]',
      'lc:admission': 'open',
      'lc:localZone': '{"schemaVersion":1,',
    });
    expect(admission.kind()).toBe('member_list');
    expect(admission.has('CS09')).toBe(true);
    expect(admission.has('CS01')).toBe(false);
  });

  it('a removed layout admits the member list only, never open admission (U2)', () => {
    const { admission } = setup('universal', {
      'lc:memberList': '["CS09"]',
      'lc:admission': 'open',
      'lc:localZone': '"removed"',
    });
    expect(admission.kind()).toBe('member_list');
    expect(admission.has('CS01')).toBe(false);
  });

  it('an emptied layout (open admission after a removal) is no layout (review L3)', () => {
    const { admission } = setup('universal', { 'lc:admission': 'open', 'lc:localZone': '' });
    expect(admission.kind()).toBe('open');
  });

  it('open admission without a layout: any station up to MAX_MEMBERS connected at once', () => {
    const { admission, connected } = setup('universal', { 'lc:admission': 'open' });
    expect(admission.has('ANY1')).toBe(true);
    for (let i = 0; i < MAX_MEMBERS; i++) connected.push(`S${String(i)}`);
    expect(admission.has('ANY1')).toBe(false);
    expect(admission.has('S3')).toBe(true);
  });

  it('without a layout or open admission, the member list', () => {
    const { admission } = setup('universal', { 'lc:memberList': '["CS09"]' });
    expect(admission.kind()).toBe('member_list');
    expect(admission.has('CS09')).toBe(true);
    expect(admission.has('CS01')).toBe(false);
  });
});
