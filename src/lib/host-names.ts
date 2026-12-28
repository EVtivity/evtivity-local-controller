// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isIP } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';

/** The host of an address, an IPv6 one without its brackets, as certificates and DNS name it. */
export const urlHost = (url: string): string | null =>
  URL.parse(url)?.hostname.replace(/^\[|\]$/g, '') ?? null;

/** A name or IP address as an address carries it: IPv6 in brackets. */
export const inUrl = (host: string): string => (isIP(host) === 6 ? `[${host}]` : host);

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DNS_NAME = new RegExp(`^(?=.{1,253}$)(?:${LABEL}\\.)*${LABEL}$`);

/**
 * A typed DNS name, IPv4 or IPv6 address in the one form every address and certificate uses; null
 * for anything else, a port or a malformed address among them.
 */
export function canonicalHost(typed: string): string | null {
  const name = typed
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  // A name whose last part is a number is meant as an IPv4 address.
  if (isIP(name) === 0 && (!DNS_NAME.test(name) || /(^|\.)\d+$/.test(name))) return null;
  return urlHost(`https://${inUrl(name)}/`);
}

/** A name that means "this computer" on every computer, so nobody else reaches it. */
export const loopbackName = (name: string): boolean =>
  /^(localhost(\.localdomain)?|.+\.localhost|127\..+|\[?::1\]?|0\.0\.0\.0|\[?::\]?)$/i.test(name);

/** A name without a dot is known only where somebody set it up. */
export const shortName = (name: string): boolean => !/[.:]/.test(name);

/** Networks of virtual machines and containers. Last, not left out: one can be bridged to the site. */
const VIRTUAL = /^(vEthernet|docker|br-|virbr)/;

/**
 * What stations may reach this controller under, best first: the name the browser used, then the
 * name and the IPv4 addresses of this computer. A container knows only its own inner ones. A name
 * the setup would refuse is left out.
 */
export function stationHosts(o: {
  /** The Host header of the page. */
  browser: string | undefined;
  container: boolean;
  /** Test doubles. */
  name?: string;
  interfaces?: ReturnType<typeof networkInterfaces>;
}): string[] {
  const own = o.container
    ? []
    : [
        (o.name ?? hostname()).toLowerCase(),
        ...Object.entries(o.interfaces ?? networkInterfaces())
          .sort(([a], [b]) => Number(VIRTUAL.test(a)) - Number(VIRTUAL.test(b)))
          .flatMap(([, list]) => list ?? [])
          .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
          .map((a) => a.address),
      ];
  const browser = o.browser === undefined ? null : urlHost(`https://${o.browser}`);
  const all = [...(browser === null ? [] : [browser]), ...own];
  return [...new Set(all)]
    .filter((name) => canonicalHost(name) !== null && !loopbackName(name))
    .slice(0, 6);
}
