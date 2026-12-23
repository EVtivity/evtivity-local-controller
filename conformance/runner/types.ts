// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { ImplementationStatement } from '../is/types.js';

/** The controller mode a run tests. */
export type Mode = 'evtivity' | 'universal';
export const MODES: readonly Mode[] = ['evtivity', 'universal'];

/** The OCPP version a station of the run speaks. 1.6 runs are extension results. */
export type OcppVersion = '2.1' | '2.0.1' | '1.6';
export const VERSIONS: readonly OcppVersion[] = ['2.1', '2.0.1', '1.6'];

/** Station security profile of a run (D_07 to D_10 run both). */
export type SecurityProfile = 2 | 3;

/** Case modules A to I. */
export type ModuleId = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I';

export const MODULE_NAMES: Record<ModuleId, string> = {
  A: 'Own connection, device model and management',
  B: 'Station connection while the CSMS is online, and relay',
  C: 'Offline admission without cached credentials',
  D: 'Cached credentials and security profile 3',
  E: 'Offline',
  F: 'Restoring the CSMS connection',
  G: 'LC01 local load balancing',
  H: 'LC02 local authorization',
  I: 'LC03 Proxy',
};

/** Case statuses. A requirement can also be PartlyMet (requirements/partly.ts). */
export type Status = 'Passed' | 'NotApplicable' | 'Pending' | 'Failed';

/** A requirement a case covers, with the note's section and printed page. */
export interface RequirementRef {
  id: string;
  section: string;
  page: string;
}

/** One scenario row in the OCTT layout: what each actor does and the expected result. */
export interface StepDoc {
  csms?: string;
  lc?: string;
  station?: string;
  expected: string;
}

/** The case document: the source of the test case documents. */
export interface CaseDoc {
  purpose: string;
  prerequisites: string[];
  /** Configuration per mode, or one text for both. */
  configuration?: string | Partial<Record<Mode, string>>;
  /** Reusable states the case starts from. */
  reusableStates?: string[];
  steps: StepDoc[];
  /** Post scenario validations (OCTT layout). */
  validations?: string[];
  /** Notes: interpretation items, untestable branches, arithmetic of time windows. */
  notes?: string[];
}

/** Why a case does not apply in a mode: an IS item, or a requirement kind with no LC duty. */
export type Applicability =
  { applies: true } | { applies: false; item: string; reason: string; quote: string };

/** One run of a case: a mode, a station version and a security profile. */
export interface RunVariant {
  mode: Mode;
  version: OcppVersion;
  profile: SecurityProfile;
}

/** The context a case body runs in. */
export interface CaseContext extends RunVariant {
  readonly is: ImplementationStatement;
  /** Records a numbered step; throws (fails the run) when `check` throws. */
  step(n: number, expected: string, check: () => string | Promise<string>): Promise<void>;
  /** Registers a cleanup, run in reverse order after the case. */
  defer(cleanup: () => Promise<void> | void): void;
  /**
   * Records a step that does not apply to this run (a sub-step outside v1.0 that the note does
   * not cover), with its reason. It counts neither as passed nor as failed.
   */
  notApplicableStep(n: number, expected: string, reason: string): void;
  /** Stops the run as Pending with the reason (a part that cannot run black-box). */
  pending(reason: string): never;
  /** A short trace line for the run's log (never decides a step). */
  log(line: string): void;
  /** Aborts when the run exceeds its time budget. */
  readonly signal: AbortSignal;
  /** Schema violations seen on every connection of the run (filled by the actors). */
  readonly violations: SchemaViolation[];
}

export interface SchemaViolation {
  connection: string;
  direction: 'toLc' | 'fromLc';
  frame: string;
  problem: string;
}

/** A test case. Its id never changes once published. */
export interface CaseDefinition {
  id: string;
  name: string;
  module: ModuleId;
  requirements: RequirementRef[];
  doc: CaseDoc;
  /** Station versions it runs for. Cases that do not depend on a station version name one. */
  versions: readonly OcppVersion[];
  /** Station security profiles it runs for; profile 2 when unset. */
  profiles?: readonly SecurityProfile[];
  /** The whole case is outside v1.0 (TC_LC_F_05). */
  extension?: boolean;
  /** Applicability per mode from the IS. */
  applicability(mode: Mode, is: ImplementationStatement): Applicability;
  /** Time budget of one run with its timer arithmetic. */
  budgetMs(variant: RunVariant): number;
  run(ctx: CaseContext): Promise<void>;
}

/** The result of one step. */
export interface StepResult {
  n: number;
  expected: string;
  actual: string;
  status: 'Passed' | 'Failed' | 'NotApplicable';
}

/** The result of one run. */
export interface RunResult extends RunVariant {
  platform: string;
  status: Status;
  extension: boolean;
  durationMs: number;
  steps: StepResult[];
  violations: SchemaViolation[];
  message?: string;
  notApplicable?: { item: string; reason: string; quote: string };
}

/** Thrown by `ctx.step` and the assertion helpers. */
export class StepFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepFailure';
  }
}

/** Thrown by `ctx.pending`. */
export class PendingSignal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PendingSignal';
  }
}

/** Fails the current step with the message unless the condition holds. */
export function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new StepFailure(message);
}
