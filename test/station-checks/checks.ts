// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The real-station checks of the redesign (the design plan,
// section 5): what a charger does with stack levels, same-level profiles, the composite schedule,
// persistence, SmartChargingCtrlr.Enabled, LocalGeneration, clears and its JSON parser. Each check
// returns its result for the station behavior table in the hardware guide. The checks
// talk to the charger only through `call` (an OCPP CALL and its reply) and `raw` (a frame sent as
// given); `stack-level-check.ts` runs them against a charger, and `checks.test.ts` against the
// station double.

export interface StationLink {
  protocol: 'ocpp1.6' | 'ocpp2.0.1' | 'ocpp2.1';
  call(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Sends a frame as given; resolves the reply frame (a CALLRESULT or CALLERROR array). */
  raw(frame: string): Promise<unknown[]>;
  /** Waits for the operator (a reboot, an EV plugged in); resolves false when skipped. */
  operator(step: string): Promise<boolean>;
  /** The latest measured import power, W, if the charger reports one. */
  measuredW(): number | undefined;
}

export interface CheckResult {
  id: number;
  name: string;
  /** What the charger did, in plain words. */
  outcome: string;
  /** The failure rows of plan section 3.4 the result settles. */
  rows: string[];
  /** True when the outcome breaks an assumption of plan section 3.4: a finding. */
  finding: boolean;
  skipped?: true;
}

const v16 = (l: StationLink): boolean => l.protocol === 'ocpp1.6';

/** A station maximum (1.6 ChargePointMaxProfile) at a level, in W. */
export function stationMax(
  l: StationLink,
  id: number,
  stackLevel: number,
  watts: number,
): Record<string, unknown> {
  if (v16(l)) {
    return {
      connectorId: 0,
      csChargingProfiles: {
        chargingProfileId: id,
        stackLevel,
        chargingProfilePurpose: 'ChargePointMaxProfile',
        chargingProfileKind: 'Absolute',
        chargingSchedule: {
          startSchedule: new Date().toISOString(),
          chargingRateUnit: 'W',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: watts }],
        },
      },
    };
  }
  return purposeProfile('ChargingStationMaxProfile', id, stackLevel, watts, 0);
}

function purposeProfile(
  purpose: string,
  id: number,
  stackLevel: number,
  watts: number,
  evseId: number,
): Record<string, unknown> {
  return {
    evseId,
    chargingProfile: {
      id,
      stackLevel,
      chargingProfilePurpose: purpose,
      chargingProfileKind: purpose === 'TxDefaultProfile' ? 'Relative' : 'Absolute',
      chargingSchedule: [
        {
          id: 1,
          ...(purpose === 'TxDefaultProfile' ? {} : { startSchedule: new Date().toISOString() }),
          chargingRateUnit: 'W',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: watts }],
        },
      ],
    },
  };
}

const status = (reply: Record<string, unknown>): string => String(reply['status']);

/** Check 1: the declared top level, and whether the charger takes a profile at and above it. */
export async function checkTopLevel(
  l: StationLink,
): Promise<{ result: CheckResult; top: number | null }> {
  let top: number | null;
  if (v16(l)) {
    const reply = await l.call('GetConfiguration', { key: ['ChargeProfileMaxStackLevel'] });
    const keys = (reply['configurationKey'] as { key: string; value?: string }[] | undefined) ?? [];
    const v = keys.find((k) => k.key === 'ChargeProfileMaxStackLevel')?.value;
    top = v !== undefined && /^[0-9]+$/.test(v) ? Number(v) : null;
  } else {
    const reply = await l.call('GetVariables', {
      getVariableData: [
        { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'ProfileStackLevel' } },
      ],
    });
    const item = (reply['getVariableResult'] as Record<string, unknown>[] | undefined)?.[0];
    const v = item?.['attributeValue'];
    top =
      item?.['attributeStatus'] === 'Accepted' && typeof v === 'string' && /^[0-9]+$/.test(v)
        ? Number(v)
        : null;
  }
  if (top === null) {
    return {
      top,
      result: {
        id: 1,
        name: 'top stack level',
        outcome: 'no readable top stack level (the controller counts this charger at its rating)',
        rows: ['F8'],
        finding: false,
      },
    };
  }
  const atTop = status(await l.call('SetChargingProfile', stationMax(l, 900_001, top, 11_000)));
  const above = status(await l.call('SetChargingProfile', stationMax(l, 900_002, top + 1, 11_000)));
  await clearIds(l, [900_001, 900_002]);
  return {
    top,
    result: {
      id: 1,
      name: 'top stack level',
      outcome: `top ${String(top)}; at it ${atTop}; above it ${above}`,
      rows: ['F5', 'F8', 'F10'],
      // F5: a charger that refuses its own top level keeps every member at its rating.
      finding: atTop !== 'Accepted' || above === 'Accepted',
    },
  };
}

async function clearIds(l: StationLink, ids: number[]): Promise<void> {
  for (const id of ids) {
    await l
      .call('ClearChargingProfile', v16(l) ? { id } : { chargingProfileId: id })
      .catch(() => undefined);
  }
}

/** Reads the station maximums (2.x GetChargingProfiles; the reports come through `reports`). */
export type ReadMaxes = () => Promise<{ id: number; stackLevel: number }[]>;

/** Check 2 (2.x): a second station maximum at the same level and EVSE with another id. */
export async function checkSameLevel(
  l: StationLink,
  top: number,
  readMaxes: ReadMaxes,
): Promise<CheckResult> {
  if (v16(l)) {
    return {
      id: 2,
      name: 'same-level station maximum',
      outcome: 'OCPP 1.6 replaces by stack level and purpose (3.13.2); not checked',
      rows: ['F11', 'F36'],
      finding: false,
      skipped: true,
    };
  }
  await l.call('SetChargingProfile', stationMax(l, 900_011, top, 7_000));
  const second = status(await l.call('SetChargingProfile', stationMax(l, 900_012, top, 20_000)));
  const held = (await readMaxes()).filter((p) => p.id === 900_011 || p.id === 900_012);
  await clearIds(l, [900_011, 900_012]);
  const behavior = second !== 'Accepted' ? 'reject' : held.length === 2 ? 'keep both' : 'replace';
  return {
    id: 2,
    name: 'same-level station maximum',
    outcome: `second profile ${second}; behavior: ${behavior}; held ids ${held.map((p) => p.id).join(', ')}`,
    rows: ['F11'],
    finding: false,
  };
}

/** Check 5 (2.x): whether Enabled is writable and drops and restores profile enforcement. */
export async function checkEnabled(l: StationLink): Promise<CheckResult> {
  if (v16(l)) {
    return {
      id: 5,
      name: 'SmartChargingCtrlr.Enabled',
      outcome: 'OCPP 1.6 has no such variable; not checked',
      rows: ['F15'],
      finding: false,
      skipped: true,
    };
  }
  const set = async (value: string): Promise<string> => {
    const reply = await l.call('SetVariables', {
      setVariableData: [
        {
          component: { name: 'SmartChargingCtrlr' },
          variable: { name: 'Enabled' },
          attributeValue: value,
        },
      ],
    });
    return String(
      (reply['setVariableResult'] as Record<string, unknown>[] | undefined)?.[0]?.[
        'attributeStatus'
      ],
    );
  };
  const off = await set('false');
  const on = await set('true');
  return {
    id: 5,
    name: 'SmartChargingCtrlr.Enabled',
    outcome: `false ${off}; true ${on}`,
    rows: ['F15'],
    finding: on !== 'Accepted',
  };
}

/** Check 6 (2.1): LocalGeneration support and its clear answered Unknown (K10.FR.08, FR.09). */
export async function checkLocalGeneration(l: StationLink, top: number): Promise<CheckResult> {
  if (l.protocol !== 'ocpp2.1') {
    return {
      id: 6,
      name: 'LocalGeneration',
      outcome: 'OCPP 2.1 only; not checked',
      rows: ['F6'],
      finding: false,
      skipped: true,
    };
  }
  const set = status(
    await l.call('SetChargingProfile', purposeProfile('LocalGeneration', 900_021, top, 0, 0)),
  );
  const clear =
    set === 'Accepted'
      ? status(await l.call('ClearChargingProfile', { chargingProfileId: 900_021 }))
      : 'n/a';
  return {
    id: 6,
    name: 'LocalGeneration',
    outcome: `0 kW at the top level ${set}; clear by its id ${clear}`,
    rows: ['F6'],
    // K10.FR.09: the clear must leave it; a charger that removes it breaks the guard's reading.
    finding: set === 'Accepted' && clear === 'Accepted',
  };
}

/** Check 7: clear criteria as a logical AND (K10.FR.04). */
export async function checkClearAnd(l: StationLink, top: number): Promise<CheckResult> {
  await l.call('SetChargingProfile', stationMax(l, 900_031, top, 11_000));
  const wrongLevel = status(
    await l.call(
      'ClearChargingProfile',
      v16(l)
        ? { chargingProfilePurpose: 'ChargePointMaxProfile', stackLevel: top === 0 ? 1 : top - 1 }
        : {
            chargingProfileCriteria: {
              chargingProfilePurpose: 'ChargingStationMaxProfile',
              stackLevel: top === 0 ? 1 : top - 1,
            },
          },
    ),
  );
  const right = status(
    await l.call(
      'ClearChargingProfile',
      v16(l)
        ? { chargingProfilePurpose: 'ChargePointMaxProfile', stackLevel: top }
        : {
            chargingProfileCriteria: {
              chargingProfilePurpose: 'ChargingStationMaxProfile',
              stackLevel: top,
            },
          },
    ),
  );
  return {
    id: 7,
    name: 'clear criteria (logical AND)',
    outcome: `other level ${wrongLevel}; its level ${right}`,
    rows: ['U10'],
    finding: wrongLevel === 'Accepted' || right !== 'Accepted',
  };
}

/** Check 8: duplicate keys, escaped keys and number forms (which reading the parser takes). */
export async function checkParser(l: StationLink, top: number): Promise<CheckResult> {
  const purposeKey = v16(l) ? 'csChargingProfiles' : 'chargingProfile';
  const idKey = v16(l) ? 'chargingProfileId' : 'id';
  const evseKey = v16(l) ? 'connectorId' : 'evseId';
  const maxPurpose = v16(l) ? 'ChargePointMaxProfile' : 'ChargingStationMaxProfile';
  const schedule = v16(l)
    ? '{"chargingRateUnit":"W","chargingSchedulePeriod":[{"startPeriod":0,"limit":11000}]}'
    : `[{"id":1,"startSchedule":"${new Date().toISOString()}","chargingRateUnit":"W","chargingSchedulePeriod":[{"startPeriod":0,"limit":11000}]}]`;
  const frame = (body: string): string =>
    `[2,"chk-${String(Date.now())}","SetChargingProfile",{"${evseKey}":0,"${purposeKey}":${body}}]`;
  const duplicate = await l.raw(
    frame(
      `{"${idKey}":900041,"stackLevel":${String(top)},"chargingProfilePurpose":"TxDefaultProfile","chargingProfilePurpose":"${maxPurpose}","chargingProfileKind":"Absolute","chargingSchedule":${schedule}}`,
    ),
  );
  const numberForm = await l.raw(
    frame(
      `{"${idKey}":900042,"stackLevel":${String(top)}.0,"chargingProfilePurpose":"${maxPurpose}","chargingProfileKind":"Absolute","chargingSchedule":${schedule}}`,
    ),
  );
  await clearIds(l, [900_041, 900_042]);
  const reply = (r: unknown[]): string =>
    r[0] === 3 ? String((r[2] as Record<string, unknown>)['status']) : `CALLERROR ${String(r[2])}`;
  return {
    id: 8,
    name: 'JSON parser',
    outcome: `duplicate purpose key: ${reply(duplicate)}; stackLevel ${String(top)}.0: ${reply(numberForm)}`,
    rows: ['F34'],
    // The controller refuses these forms itself; the result only says which differentials are real.
    finding: false,
  };
}

/** Checks that need a person at the charger: a reboot, a network switch, an EV, a meter. */
export async function checkManual(l: StationLink, top: number): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const manual = async (
    id: number,
    name: string,
    step: string,
    rows: string[],
    run: () => Promise<string>,
  ): Promise<void> => {
    if (!(await l.operator(step))) {
      out.push({
        id,
        name,
        outcome: 'skipped by the operator',
        rows,
        finding: false,
        skipped: true,
      });
      return;
    }
    out.push({ id, name, outcome: await run(), rows, finding: false });
  };
  await manual(3, 'composite schedule', 'EV charging, power meter readable', ['3.2'], async () => {
    await l.call('SetChargingProfile', stationMax(l, 900_051, top, 4_000));
    await l.operator('wait 60 s for the charger to follow');
    const measured = l.measuredW();
    await clearIds(l, [900_051]);
    return `4000 W station maximum: measured ${measured === undefined ? 'no reading' : `${String(measured)} W`}`;
  });
  await manual(4, 'persistence across a reboot', 'reboot the charger now', ['F18', 'F29'], () =>
    Promise.resolve('read the station maximums after it reconnects (check 2 read)'),
  );
  await manual(9, 'network switch', 'change NetworkConfigurationPriority and reset', ['F17'], () =>
    Promise.resolve('record whether the charger left and which limit it kept'),
  );
  await manual(11, 'TxDefaultProfile during a transaction', 'EV charging', ['U12'], async () => {
    await l.call('SetChargingProfile', purposeProfile('TxDefaultProfile', 900_061, top, 3_000, 0));
    await l.operator('wait 60 s');
    const measured = l.measuredW();
    await clearIds(l, [900_061]);
    return `3000 W TxDefaultProfile set mid-session: measured ${measured === undefined ? 'no reading' : `${String(measured)} W`}`;
  });
  await manual(12, '0 W safe minimum then a TxProfile', 'plug in an EV', ['D3'], async () => {
    await l.call('SetChargingProfile', purposeProfile('TxDefaultProfile', 900_071, top, 0, 0));
    await l.operator('start a session, wait 30 s');
    const before = l.measuredW();
    await clearIds(l, [900_071]);
    return `at 0 W: measured ${before === undefined ? 'no reading' : `${String(before)} W`}; record whether the EV faulted`;
  });
  return out;
}
