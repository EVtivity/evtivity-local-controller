// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import {
  parseStackLevel,
  StackLevels,
  stackLevelFromReply,
  stackLevelRequest,
} from './stack-levels.js';

const reply2x = (item: Record<string, unknown>) => ({
  getVariableResult: [
    {
      component: { name: 'SmartChargingCtrlr' },
      variable: { name: 'ProfileStackLevel' },
      ...item,
    },
  ],
});

describe('the station top stack level (redesign Task 2, U13, F8)', () => {
  it('parses only plain decimal digits from 0 to the int32 maximum', () => {
    expect(parseStackLevel('0')).toBe(0);
    expect(parseStackLevel('7')).toBe(7);
    expect(parseStackLevel('2147483647')).toBe(2147483647);
    for (const bad of ['2147483648', '-1', '1.0', '1e2', ' 3', '3 ', '', '0x3', '٣', 3, null]) {
      expect(parseStackLevel(bad)).toBeNull();
    }
  });

  it('reads SmartChargingCtrlr.ProfileStackLevel on OCPP 2.x and ChargeProfileMaxStackLevel on 1.6', () => {
    expect(stackLevelRequest('ocpp2.1')).toEqual({
      action: 'GetVariables',
      payload: {
        getVariableData: [
          { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'ProfileStackLevel' } },
        ],
      },
    });
    expect(stackLevelRequest('ocpp1.6')).toEqual({
      action: 'GetConfiguration',
      payload: { key: ['ChargeProfileMaxStackLevel'] },
    });
  });

  it('takes the level only from an Accepted item that names the variable', () => {
    expect(
      stackLevelFromReply('ocpp2.1', reply2x({ attributeStatus: 'Accepted', attributeValue: '5' })),
    ).toBe(5);
    expect(stackLevelFromReply('ocpp2.1', reply2x({ attributeStatus: 'UnknownVariable' }))).toBe(
      null,
    );
    expect(
      stackLevelFromReply('ocpp2.1', reply2x({ attributeStatus: 'Rejected', attributeValue: '5' })),
    ).toBeNull();
    // An item for another variable is not the level.
    expect(
      stackLevelFromReply('ocpp2.1', {
        getVariableResult: [
          {
            attributeStatus: 'Accepted',
            attributeValue: '5',
            component: { name: 'SmartChargingCtrlr' },
            variable: { name: 'Enabled' },
          },
        ],
      }),
    ).toBeNull();
    expect(
      stackLevelFromReply('ocpp1.6', {
        configurationKey: [{ key: 'ChargeProfileMaxStackLevel', readonly: true, value: '3' }],
      }),
    ).toBe(3);
    expect(
      stackLevelFromReply('ocpp1.6', { unknownKey: ['ChargeProfileMaxStackLevel'] }),
    ).toBeNull();
  });

  it('records a read per member until the connection ends', async () => {
    const levels = new StackLevels();
    expect(levels.viewLevel('CS1')).toBeUndefined();
    const level = await levels.read('CS1', 'ocpp2.1', () =>
      Promise.resolve(reply2x({ attributeStatus: 'Accepted', attributeValue: '4' })),
    );
    expect(level).toBe(4);
    expect(levels.viewLevel('CS1')).toBe(4);
    levels.forget('CS1');
    expect(levels.viewLevel('CS1')).toBeUndefined();
  });

  it('records an unreadable level (a timeout or an error) as null', async () => {
    const levels = new StackLevels();
    expect(await levels.read('CS1', 'ocpp2.1', () => Promise.reject(new Error('timeout')))).toBe(
      null,
    );
    expect(levels.viewLevel('CS1')).toBeNull();
  });

  it('security: a read still in flight when the connection ends never records its level', async () => {
    const levels = new StackLevels();
    let answer: (reply: Record<string, unknown>) => void = () => undefined;
    const pending = levels.read(
      'CS1',
      'ocpp2.1',
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    levels.forget('CS1');
    answer(reply2x({ attributeStatus: 'Accepted', attributeValue: '4' }));
    expect(await pending).toBeNull();
    expect(levels.viewLevel('CS1')).toBeUndefined();
  });
});
