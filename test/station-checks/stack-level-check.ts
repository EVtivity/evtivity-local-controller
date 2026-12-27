// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The real-station checks of the redesign (the design plan,
// section 5), run by hand against one charger at a time, never in CI:
//   node --import tsx test/station-checks/stack-level-check.ts <vendor-model-firmware> [port]
// It acts as a minimal CSMS on ws://<this host>:<port>/ocpp (default 9300). Point the charger's
// CSMS URL at it, with no EV or with a load bank. It accepts the BootNotification, runs the
// checks of `checks.ts`, asks at the prompt for each step that needs a person, prints one line
// per check and writes test/station-checks/results/<vendor-model-firmware>.json.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  checkClearAnd,
  checkEnabled,
  checkLocalGeneration,
  checkManual,
  checkParser,
  checkSameLevel,
  checkTopLevel,
  type CheckResult,
  type StationLink,
} from './checks.js';

const [name, portArg] = process.argv.slice(2);
if (name === undefined || !/^[A-Za-z0-9._-]+$/.test(name)) {
  console.error('usage: stack-level-check.ts <vendor-model-firmware> [port]');
  process.exit(2);
}
const port = Number(portArg ?? '9300');
const prompt = createInterface({ input: process.stdin, output: process.stdout });

function link(
  socket: WebSocket,
  protocol: StationLink['protocol'],
): {
  link: StationLink;
  reports: Map<number, { id: number; stackLevel: number }[]>;
} {
  const pending = new Map<string, (frame: unknown[]) => void>();
  const reports = new Map<number, { id: number; stackLevel: number }[]>();
  let measured: number | undefined;
  let seq = 0;
  socket.on('message', (data: Buffer) => {
    const frame = JSON.parse(data.toString('utf8')) as unknown[];
    if (frame[0] === 3 || frame[0] === 4) {
      pending.get(String(frame[1]))?.(frame);
      pending.delete(String(frame[1]));
      return;
    }
    const [, id, action, payload] = frame as [number, string, string, Record<string, unknown>];
    let reply: Record<string, unknown> = {};
    if (action === 'BootNotification') {
      reply = { currentTime: new Date().toISOString(), interval: 60, status: 'Accepted' };
    } else if (action === 'Heartbeat') reply = { currentTime: new Date().toISOString() };
    else if (action === 'ReportChargingProfiles') {
      const raw = payload['chargingProfile'];
      const list = Array.isArray(raw) ? (raw as { id: number; stackLevel: number }[]) : [];
      const requestId = Number(payload['requestId']);
      reports.set(requestId, [...(reports.get(requestId) ?? []), ...list]);
    } else if (action === 'MeterValues' || action === 'TransactionEvent') {
      const text = JSON.stringify(payload);
      const m =
        /"measurand":"Power.Active.Import"[^}]*?"value":([0-9.]+)|"value":([0-9.]+)[^}]*?"measurand":"Power.Active.Import"/.exec(
          text,
        );
      if (m !== null) measured = Number(m[1] ?? m[2]);
    }
    socket.send(JSON.stringify([3, id, reply]));
  });
  const send = (frame: string, id: string): Promise<unknown[]> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`no reply to ${id}`));
      }, 60_000);
      pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      socket.send(frame);
    });
  return {
    reports,
    link: {
      protocol,
      async call(action, payload) {
        const id = `chk-${String(++seq)}`;
        const reply = await send(JSON.stringify([2, id, action, payload]), id);
        if (reply[0] !== 3) throw new Error(`${action}: CALLERROR ${String(reply[2])}`);
        return reply[2] as Record<string, unknown>;
      },
      raw(frame) {
        const id = String((JSON.parse(frame) as unknown[])[1]);
        return send(frame, id);
      },
      async operator(step) {
        const answer = await prompt.question(`${step}. Enter to go on, s to skip: `);
        return answer.trim().toLowerCase() !== 's';
      },
      measuredW: () => measured,
    },
  };
}

const server = new WebSocketServer({
  port,
  path: '/ocpp',
  handleProtocols: (protocols) =>
    ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'].find((p) => protocols.has(p)) ?? false,
});
console.log(`waiting for the charger on ws://<this host>:${String(port)}/ocpp/<identity>`);
server.on('connection', (socket) => {
  void (async () => {
    const protocol = socket.protocol as StationLink['protocol'];
    const { link: l, reports } = link(socket, protocol);
    // Give the charger its boot first.
    await new Promise((r) => setTimeout(r, 5_000));
    const results: CheckResult[] = [];
    const { result, top } = await checkTopLevel(l);
    results.push(result);
    if (top !== null) {
      let requestId = 0;
      const readMaxes = async () => {
        const id = ++requestId;
        await l.call('GetChargingProfiles', {
          requestId: id,
          chargingProfile: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
        });
        await new Promise((r) => setTimeout(r, 3_000));
        return reports.get(id) ?? [];
      };
      results.push(await checkSameLevel(l, top, readMaxes));
      results.push(await checkEnabled(l));
      results.push(await checkLocalGeneration(l, top));
      results.push(await checkClearAnd(l, top));
      results.push(await checkParser(l, top));
      results.push(...(await checkManual(l, top)));
    }
    for (const r of results.sort((a, b) => a.id - b.id)) {
      console.log(
        `${String(r.id).padStart(2)} ${r.finding ? 'FINDING' : 'ok     '} ${r.name}: ${r.outcome}`,
      );
    }
    const file = join(import.meta.dirname, 'results', `${name}.json`);
    writeFileSync(file, `${JSON.stringify({ name, protocol, top, results }, null, 2)}\n`);
    console.log(`written ${file}`);
    prompt.close();
    server.close();
    socket.close();
  })().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
    server.close();
  });
});
