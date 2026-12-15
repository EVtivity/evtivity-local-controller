# Proposal: table 7.4 and section 8.4 extension (review M1)

Status: draft for owner review. Not implemented. Plan: `docs/plans/2026-12-12-evtivity-local-controller.md` on CSMS branch `plan/local-controller`.

## Problem

With `LocalLoadBalancing` on, the bridge intercepts only `SetChargingProfile` with TxProfile, TxDefaultProfile, or a station limit at or above the LC stack level (`src/bridge/session.ts`). Other CSMS messages can still set or clear a member's limit, and a malformed `SetChargingProfile` is forwarded. Latent today: LCD-08 keeps `LocalLoadBalancing` off until Phase 5.

## Rows to add to table 7.4 (online column; offline is n/a for all)

| Message                                                                                                                                       | Online (CSMS link up), `LocalLoadBalancing` on                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CSMS `RequestStartTransaction` (2.x) or `RemoteStartTransaction` (1.6) with a `chargingProfile`                                               | Forwarded without the `chargingProfile` field; the profile is folded into the member's caps like a TxProfile (stored before forwarding). Without the field: forwarded unchanged.                                                      |
| CSMS `SetChargingProfile` with purpose `PriorityCharging` or `LocalGeneration`                                                                | Not forwarded; answered `Rejected` with `reasonCode` `NotSupported` (the zone cycle decides priority and local generation, I4).                                                                                                       |
| CSMS `UsePriorityCharging`                                                                                                                    | Not forwarded; answered `Rejected` (same reason).                                                                                                                                                                                     |
| CSMS `ClearChargingProfile` that matches the LC's own profiles (its station limit or its 0 A TxDefaultProfile, by id, purpose or stack level) | Not forwarded; the matching CSMS-intercepted profiles are removed from the store and the answer is `Accepted`, or `Unknown` when none matched. A `ClearChargingProfile` that can only match profiles the LC did not set is forwarded. |
| CSMS `SetChargingProfile` whose `evseId`/`connectorId`, `chargingProfilePurpose`, `stackLevel` or `id` is missing or of the wrong type        | Not forwarded; CALLERROR `FormatViolation` (1.6: `FormationViolation`).                                                                                                                                                               |

## Text to add to section 8.4

> Double control refused at the CSMS (P11 layer 1) also covers the generic command route: a `RequestStartTransaction` or `RemoteStartTransaction` for a member carries no `chargingProfile`, and `PriorityCharging`, `LocalGeneration`, `UsePriorityCharging` and a `ClearChargingProfile` that could reach the load management stack level are refused for members with 400 `CHARGING_PROFILE_LOAD_MANAGED`. Layer 2 is the LC interception of table 7.4; it fails closed: a CSMS call that carries or clears a member limit is folded in, stripped or refused, never forwarded as is.

## Invariant (I4, extended)

> I4 One authority (section 9): a member never receives a station limit, TxProfile, priority or local generation profile, or a profile clear that removes an LC limit, from the CSMS, in any message, whatever its shape. A CSMS call the LC cannot read with certainty is refused, never forwarded.

## Tests that would cover it

- Bridge unit tests, one per row, each asserting the frame never reaches the station and the CSMS answer: start with a profile (2.1 and 1.6, profile stored and stripped, rest of the payload byte-identical), start without one (forwarded byte-identical), `PriorityCharging`, `LocalGeneration`, `UsePriorityCharging`, `ClearChargingProfile` matching and not matching the LC's profiles, and four malformed `SetChargingProfile` payloads.
- The same cases with `LocalLoadBalancing` off: everything forwarded unchanged.
- Each branch mutation-checked by removing it.
- CSMS side (layer 1): one route test per refused shape for a member, and the same shapes accepted for a direct station.
- Phase 5 property test: the fault set gains "CSMS sends a limit through any of these messages"; I1 and I4 hold.

## Open points for the owner

- Strip and fold the start profile (recommended) or refuse the whole start.
- `ClearChargingProfile`: answer for the LC's own profiles (recommended) or refuse every clear for members.
