// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger } from '../testing/fakes.js';
import { MemberTakeover, TAKEOVER_RETRY_MS } from './takeover.js';

/** A station with a foreign station maximum at stack 3 and smart charging off. */
function station(protocol = 'ocpp2.1') {
  const limited = { value: true };
  const state = {
    limited,
    foreignMax: true,
    enabled: 'false',
    refuseClear: false,
    timeout: false,
    calls: [] as string[],
    gates: [] as Promise<void>[],
    pinned: new Set<string>(),
  };
  const scheduler = new ManualScheduler(0);
  const takeover = new MemberTakeover({
    limits: () => limited.value,
    connected: () => true,
    protocolOf: () => protocol,
    call: async (_id, action, payload) => {
      state.calls.push(`${action} ${JSON.stringify(payload)}`);
      const gate = state.gates.shift();
      if (gate !== undefined) await gate;
      if (state.timeout) return Promise.reject(new Error('timeout'));
      if (action === 'ClearChargingProfile') {
        if (state.refuseClear) return Promise.resolve({ status: 'Rejected' });
        const had = state.foreignMax;
        state.foreignMax = false;
        return Promise.resolve({ status: had ? 'Accepted' : 'Unknown' });
      }
      if (action === 'GetVariables') {
        return Promise.resolve({
          getVariableResult: [{ attributeStatus: 'Accepted', attributeValue: state.enabled }],
        });
      }
      state.enabled = 'true';
      return Promise.resolve({ setVariableResult: [{ attributeStatus: 'Accepted' }] });
    },
    pin: (id) => {
      state.pinned.add(id);
      return `t-${id}`;
    },
    release: (id) => {
      state.pinned.delete(id);
    },
    scheduler,
    logger: memoryLogger().logger,
  });
  return { state, scheduler, takeover };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

describe('member takeover (review H1)', () => {
  it('clears a foreign station maximum and turns smart charging on before the member counts below its rating', async () => {
    const { state, takeover } = station();
    takeover.check('CS1');
    expect(state.pinned.has('CS1')).toBe(true);
    await settle();
    expect(state.foreignMax).toBe(false);
    expect(state.enabled).toBe('true');
    expect(state.calls[0]).toBe(
      'ClearChargingProfile {"chargingProfileCriteria":{"chargingProfilePurpose":"ChargingStationMaxProfile"}}',
    );
    expect(state.pinned.has('CS1')).toBe(false);
    expect(takeover.confirmed('CS1')).toBe(true);
  });

  it('OCPP 1.6: clears the charge point maximum by purpose', async () => {
    const { state, takeover } = station('ocpp1.6');
    takeover.check('CS1');
    await settle();
    expect(state.calls).toEqual([
      'ClearChargingProfile {"chargingProfilePurpose":"ChargePointMaxProfile"}',
    ]);
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('a refusal or a timeout keeps the member at its rating and tries again', async () => {
    const { state, scheduler, takeover } = station();
    state.refuseClear = true;
    takeover.check('CS1');
    await settle();
    expect(state.pinned.has('CS1')).toBe(true);
    state.refuseClear = false;
    state.timeout = true;
    scheduler.advance(TAKEOVER_RETRY_MS);
    await settle();
    expect(state.pinned.has('CS1')).toBe(true);
    state.timeout = false;
    scheduler.advance(TAKEOVER_RETRY_MS);
    await settle();
    expect(state.pinned.has('CS1')).toBe(false);
    expect(state.enabled).toBe('true');
  });

  it('a station that will not turn smart charging on stays at its rating', async () => {
    const { state, takeover } = station();
    state.enabled = 'false';
    const original = state.calls;
    takeover.check('CS1');
    await settle();
    expect(original.some((c) => c.startsWith('SetVariables'))).toBe(true);
  });

  it('takes a member over again after it reconnects', async () => {
    const { state, takeover } = station();
    takeover.check('CS1');
    await settle();
    takeover.disconnected('CS1');
    state.foreignMax = true;
    takeover.check('CS1');
    await settle();
    expect(state.foreignMax).toBe(false);
  });

  it('takes a member over again in each limited period (review High)', async () => {
    const { state, takeover } = station();
    takeover.check('CS1');
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    // No longer limited: a CSMS may now set a station maximum and turn smart charging off.
    state.limited.value = false;
    takeover.sweep(['CS1']);
    expect(takeover.confirmed('CS1')).toBe(false);
    state.foreignMax = true;
    state.enabled = 'false';
    // Limited again: counted at its rating until both are confirmed again.
    state.limited.value = true;
    takeover.sweep(['CS1']);
    expect(state.pinned.has('CS1')).toBe(true);
    await settle();
    expect(state.foreignMax).toBe(false);
    expect(state.enabled).toBe('true');
    expect(state.pinned.has('CS1')).toBe(false);
  });

  it('a run from an earlier limited period never marks the new one done (review race)', async () => {
    const { state, takeover } = station();
    const gate = (): [Promise<void>, () => void] => {
      let open: () => void = () => undefined;
      const p = new Promise<void>((resolve) => {
        open = resolve;
      });
      return [p, open];
    };
    // The first period's run waits on its clear.
    // Each run's first call (its clear) takes the next gate.
    const [first, openFirst] = gate();
    const [second, openSecond] = gate();
    state.gates.push(first, second);
    takeover.check('CS1');
    // The member stops being limited, then is limited again: a new period with its own run.
    state.limited.value = false;
    takeover.sweep(['CS1']);
    state.limited.value = true;
    takeover.sweep(['CS1']);
    // The old run finishes first: the new period has had no clear confirmed yet.
    openFirst();
    await settle();
    expect(takeover.confirmed('CS1')).toBe(false);
    expect(state.pinned.has('CS1')).toBe(true);
    // The new period's own run completes it.
    openSecond();
    await settle();
    expect(takeover.confirmed('CS1')).toBe(true);
    expect(state.pinned.has('CS1')).toBe(false);
  });
});
