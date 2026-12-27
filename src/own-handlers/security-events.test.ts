// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { SECURITY_EVENTS_MAX, SecurityEvents } from './security-events.js';

describe('security events on the own connection (plan 11)', () => {
  it('holds events while the CSMS is away and sends them in order once it is back', async () => {
    let online = false;
    const sent: Record<string, unknown>[] = [];
    const events = new SecurityEvents(
      {
        call: (_action, payload) => {
          if (!online) return Promise.reject(new Error('offline'));
          sent.push(payload);
          return Promise.resolve({});
        },
        connect: () => undefined,
        disconnect: () => undefined,
      },
      memoryLogger().logger,
      () => '2026-12-15T12:00:00.000Z',
    );
    events.report('TransactionEventDropped', 'CS01');
    events.report('StoreQuotaHigh', 'x'.repeat(300));
    await events.flush();
    expect(events.held()).toBe(2);
    online = true;
    await events.flush();
    expect(sent.map((e) => e['type'])).toEqual(['TransactionEventDropped', 'StoreQuotaHigh']);
    expect((sent[1]?.['techInfo'] as string).length).toBe(255);
    expect(events.held()).toBe(0);
  });

  it('keeps at most the newest events', () => {
    const events = new SecurityEvents(
      {
        call: () => Promise.reject(new Error('x')),
        connect: () => undefined,
        disconnect: () => undefined,
      },
      memoryLogger().logger,
      () => '',
    );
    for (let i = 0; i < SECURITY_EVENTS_MAX + 5; i++) events.report('E', String(i));
    expect(events.held()).toBe(SECURITY_EVENTS_MAX);
  });
});
