// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { z } from 'zod';
import type { HierarchyNode, StationPowerInfo } from '@evtivity/load-rules/load-management-model';

/** DataTransfer messageId of the zone configuration on the own connection (plan 7.6). */
export const ZONE_CONFIG_MESSAGE_ID = 'ZoneConfig';
/** DataTransfer messageId of the zone status the LC reports (plan 7.6). */
export const ZONE_STATUS_MESSAGE_ID = 'ZoneStatus';
/** Zone configuration schema versions this build reads (`ZoneConfigSchemaVersions`). */
export const ZONE_CONFIG_SCHEMA_VERSIONS = [1] as const;
/** Most members one zone holds (plan F13). */
export const MAX_ZONE_STATIONS = 200;

const kw = z.number().min(0).max(1_000_000);

const station = z
  .object({
    id: z.string().min(1).max(64),
    stationId: z.string().min(1).max(128),
    circuitId: z.string().max(128).nullable(),
    maxPowerKw: kw,
    loadPriority: z.number().int().min(0).max(1000),
    minPowerKw: kw,
    rateUnit: z.enum(['A', 'W']),
    profileId: z.number().int().min(1).max(2_147_483_647),
    limitMethod: z.literal('station_max'),
    balancingMode: z.literal('station'),
    ocppProtocol: z.string().max(16).nullable().optional(),
    supportedRateUnits: z
      .array(z.enum(['A', 'W']))
      .max(2)
      .optional(),
    provenRateUnits: z
      .array(z.enum(['A', 'W']))
      .max(2)
      .optional(),
    circuitVoltageV: z.number().positive().max(1000).optional(),
    circuitPhases: z.number().int().min(1).max(3).optional(),
    circuitCapacityKw: kw.optional(),
    stationEvses: z
      .array(
        z
          .object({
            evseNumber: z.number().int().min(0).max(1000),
            unitId: z.string().max(64).nullable(),
            kind: z.enum(['ac', 'dc']),
            ratingA: z.number().min(0).max(10_000),
            ratingKw: kw.nullable(),
          })
          .loose(),
      )
      .max(100)
      .optional(),
  })
  .loose();

interface ConfigNode {
  type: 'panel' | 'circuit' | 'transformer';
  id: string;
  name: string;
  stations: z.infer<typeof station>[];
  children: ConfigNode[];
  [key: string]: unknown;
}

const node: z.ZodType<ConfigNode> = z.lazy(() =>
  z
    .object({
      type: z.enum(['panel', 'circuit', 'transformer']),
      id: z.string().min(1).max(128),
      name: z.string().max(255),
      maxContinuousKw: kw,
      safetyMarginKw: kw,
      unmanagedLoadKw: kw,
      supplyLoadKw: kw,
      supplySinglePhaseLoadKw: kw,
      localGenerationKw: kw,
      phases: z.number().int().min(1).max(3),
      breakerRatingAmps: z.number().min(0).max(100_000),
      voltageV: z.number().positive().max(100_000),
      oversubscriptionRatio: z.number().positive().max(100),
      phaseConnections: z.string().max(16).nullable(),
      perPhaseCapacityKw: kw.nullable(),
      stations: z.array(station).max(MAX_ZONE_STATIONS),
      children: z.array(node).max(500),
    })
    .loose(),
);

const zoneConfig = z.object({
  schemaVersion: z.literal(1),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  strategy: z.enum(['equal_share', 'priority_based']),
  root: node,
});

/** A validated zone configuration: the delegated panel's tree without per-cycle values. */
export interface ZoneConfig {
  hash: string;
  strategy: 'equal_share' | 'priority_based';
  root: HierarchyNode;
}

function stationsOf(
  n: ConfigNode,
  into: z.infer<typeof station>[] = [],
): z.infer<typeof station>[] {
  into.push(...n.stations);
  for (const child of n.children) stationsOf(child, into);
  return into;
}

function circuitsOnly(n: ConfigNode): boolean {
  if (n.type !== 'circuit' && n.stations.length > 0) return false;
  return n.children.every(circuitsOnly);
}

/**
 * Validates a ZoneConfig DataTransfer body (plan 7.6, safety spec 10.6). Null for anything that
 * is not a complete schema version 1 configuration: the LC keeps the last valid one (10.3).
 */
export function parseZoneConfig(data: unknown): ZoneConfig | null {
  const parsed = zoneConfig.safeParse(data);
  if (!parsed.success) return null;
  const { root } = parsed.data;
  if (root.type === 'circuit' || !circuitsOnly(root)) return null;
  const stations = stationsOf(root);
  if (stations.length > MAX_ZONE_STATIONS) return null;
  if (new Set(stations.map((s) => s.id)).size !== stations.length) return null;
  if (new Set(stations.map((s) => s.stationId)).size !== stations.length) return null;
  return {
    hash: parsed.data.hash,
    strategy: parsed.data.strategy,
    root: root as unknown as HierarchyNode,
  };
}

/** Every station of a configured tree. */
export function configStations(root: HierarchyNode): StationPowerInfo[] {
  const out: StationPowerInfo[] = [];
  const walk = (n: HierarchyNode): void => {
    out.push(...n.stations);
    n.children.forEach(walk);
  };
  walk(root);
  return out;
}
