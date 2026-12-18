# Universal Mode Implementation Plan

**Goal:** The Local Controller runs in Universal mode by default and works with any OCPP CSMS. The EVtivity integration (EVtivity mode) is an option the operator turns on.

**Architecture:** One controller build with two modes. The mode decides only where configuration comes from and whether the controller keeps its own CSMS connection. The relay, the offline queue, offline authorization and the zone cycle (`@evtivity/load-rules`) stay the same in both modes. In Universal mode, a local admin web page on the controller sets the members, the panel layout and fixed budget, the CSMS connection and the certificates, and stores them in the encrypted store. A member command guard checks every CSMS call to a member, so no CSMS can remove or raise the controller's limit.

**Tech Stack:** TypeScript 7 (strict, ESM), Node.js 26 (`node:http`, `node:https`, `node:crypto` argon2id), `ws`, `zod`, `better-sqlite3-multiple-ciphers`, Vitest. No new runtime dependency. The controller stays a headless Node 26 service: the Docker image and the native packages of the approved native installer plan (MSI, `.deb`, `.rpm`, a system service). No desktop app and no Electron. The controller serves the admin page itself, and the operator opens it in any browser on the site network.

**Status:** plan only, no code. Owner request and decisions of 2026-12-18 (section 1). It touches load management, station access and the controller's sign-in, so the safety spec (section 6) and an independent review before the merge apply.

**Execution:** task by task, test first, one commit per task, in the order of section 9. Every task lists its files, its tests and its done check. The plan gives no code; the task text names the behavior and the rule each test checks.

---

## 1. Decisions recorded

- 2026-12-18, owner: the controller runs in a CSMS-agnostic mode by default. The EVtivity integration features are an option.
- 2026-12-18, owner: the two modes are named **Universal mode** (default, works with any OCPP CSMS) and **EVtivity mode** (the EVtivity integration). Configuration value: `mode: "universal" | "evtivity"`.
- 2026-12-18, owner: Universal mode is set up on a local web page on the controller (the admin page), not only through a bigger bootstrap file. Section 5.3 compares both. The page configures members or admission, the budget and panel layout, the CSMS URL and station credentials, certificate upload, the mode switch, and the status and held messages view.
- 2026-12-18, owner: no Electron. The controller stays the headless Node 26 service of the native installer plan (2026-12-17, `docs/plans/2026-12-17-lc-native-installers.md` in the CSMS repository) plus the Docker image. The controller serves the admin page, and any browser on the site network opens it (section 5.6).
- 2026-12-18, owner: the hardware minimum and reference specs and the platform priority of section 5.7.

- 2026-12-18, owner, the recommended answers to the plan's decisions:
  - D1: the controller rejects CSMS station max profiles (`ChargingStationMaxProfile`, 1.6 `ChargePointMaxProfile`) to members locally. It never absorbs or forwards them.
  - D2: in EVtivity mode the admin page is read-only (status, held messages, audit log), and the switch to Universal mode sits behind password re-entry.
  - D3: held messages in Universal mode offer only retry and export. Nothing is removed.
  - D4: this version has no opt-in own connection to a third-party CSMS.
  - D5: Universal mode uses the Authorization Cache only. There is no Local Authorization List import.
  - D6: on upgrade, an install whose store holds an EVtivity member list or zone configuration starts in EVtivity mode.
- 2026-12-18, owner: the plan stays public on branch `generic-mode-plan`. The build runs on its own branch, after the F1 fix merges.
- 2026-12-18, owner: F1 (section 3) ships now as its own fix (branch `fix-zone-config-fail-closed`), ahead of Universal mode. Task 9 then covers only the Universal mode parts.

- 2026-12-18, owner: Universal mode's local layout supports the full tree with phases (5.2).
- 2026-12-18, owner: a call the guard inspects and allows to a member the controller limits goes to the station as the canonical JSON of the message the guard read (SetChargingProfile, ClearChargingProfile, a SetVariables touching SmartChargingCtrlr, and the OCPP 1.6 equivalents). It closes parser differentials (key case, Unicode, number forms) at the cause. Every other message still relays byte for byte (LC03.FR.020); this is the one exception. Frames that cannot be parsed, keys repeated in any ASCII letter case, non-ASCII keys, and integer fields with a fraction or exponent or outside the schema or int32 range are still refused.

Accepted deviations from this plan (build of 2026-12-18):

- The member command guard runs only on members the controller limits (power sharing on and the member in the zone, or the zone held at 0 kW). Calls to other members pass unchanged, as the existing pass-through rule (LCD-39) requires.
- A clear that finds no room is answered with an OCPP error (CALLERROR): ClearChargingProfile has no Rejected status.
- Admin sessions live in memory: a restart signs everyone out. Account recovery is a restart with `LC_ADMIN_RESET=1`, not a separate command.
- A change of the CSMS URL on the admin page applies after a restart.
- The room check before a clear counts kW per node; the cycle that pins the member at its rating keeps each phase within its limits.
- Task 24: the native `setup --universal` waits for the native installer build (deferred). The Docker minimal bootstrap example is done (`docker/bootstrap.universal.example.json`).

Decisions this plan takes (engineering, recorded here so the build does not stop for them):

- The mode never switches by itself. Only the operator switches it, on the admin page or through the bootstrap file. The controller never detects EVtivity from CSMS replies (section 4.4).
- With power sharing on, only stations placed in the panel layout are admitted. Open admission works only with power sharing off (section 5.1).
- The member command guard runs in both modes (section 7).
- An unreadable or invalid stored zone configuration holds the members at 0 kW in both modes. Today an unreadable configuration counts as none and the cycle sends no limits (finding F1, section 3).

## 2. Terms

- **Universal mode**: the default. The controller relays every member to any OCPP CSMS and takes its configuration from the admin page. It has no own CSMS connection.
- **EVtivity mode**: today's behavior. The controller keeps its own connection to an EVtivity CSMS. It takes the member list, the zone configuration and budget, its server certificate and its updates from that CSMS.
- **Member**: a station the controller admits and relays.
- **Own connection**: the controller's own OCPP 2.1 WebSocket to the CSMS under its own identity (`src/csms-link/own-connection.ts`).
- **Local layout**: the panel, circuit and station tree an operator enters on the admin page.
- **Effective zone**: the zone configuration and budget the zone cycle uses. It comes from the local layout in Universal mode and from the CSMS in EVtivity mode.

## 3. What is EVtivity-specific today (verified in the code, `origin/main`)

| Feature                     | Where                                                                                                                                                                           | How it reaches the controller                                                                                                                                                                                                              | Third-party CSMS support                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Member list                 | `src/bridge/member-list.ts`, `src/controller.ts` `onDataTransfer`                                                                                                               | DataTransfer `com.evtivity.lc` / `MemberList` on the own connection                                                                                                                                                                        | None. Without a list, no station is admitted                                                                                                                        |
| Zone configuration          | `src/zone/config.ts`, `src/load-balancer/index.ts`                                                                                                                              | DataTransfer `com.evtivity.lc` / `ZoneConfig`                                                                                                                                                                                              | None                                                                                                                                                                |
| Zone status                 | `src/controller.ts` `reportStatus`                                                                                                                                              | DataTransfer `com.evtivity.lc` / `ZoneStatus`, controller to CSMS                                                                                                                                                                          | None                                                                                                                                                                |
| Zone budget                 | `src/load-balancer/zone-budget.ts`, `onBudget`                                                                                                                                  | Standard SetChargingProfile on evse 0, `ChargingStationMaxProfile`, id `1000000000`, stack level 1 (OCPP 2.1 K03 pattern)                                                                                                                  | Standard message, but only a CSMS that knows the controller sends it                                                                                                |
| Server certificate          | `src/own-handlers/lc-certificate.ts`                                                                                                                                            | SignCertificate with customData vendor `org.openchargealliance.othercertificate`, `LCCertificate` (the OCA Local Controller whitepaper). An earlier review listed it under `com.evtivity.lc`. That is not correct: it is the OCA vendor id | Rare. Needs the OCA whitepaper extension on the CSMS                                                                                                                |
| Held messages               | `src/offline-queue/held-messages.ts`                                                                                                                                            | DataTransfer `com.evtivity.lc` / `HeldMessages` and `RetryHeldMessages`                                                                                                                                                                    | None                                                                                                                                                                |
| Updates                     | `src/firmware/update.ts`                                                                                                                                                        | Standard UpdateFirmware on the own connection with `location` `<repository>@sha256:<digest>`. Only the forced install while members charge uses customData `com.evtivity.lc`                                                               | Standard message, but needs the own connection and a digest location                                                                                                |
| Station firmware publishing | `src/firmware/publish.ts`                                                                                                                                                       | Standard PublishFirmware and UnpublishFirmware (L03, L04) on the own connection                                                                                                                                                            | Standard, needs the own connection                                                                                                                                  |
| Local Authorization List    | `src/own-handlers/index.ts` `SendLocalList`                                                                                                                                     | Standard SendLocalList on the own connection                                                                                                                                                                                               | Standard, needs the own connection. An earlier review counted it as already generic. The Authorization Cache is generic, the list is not without the own connection |
| Device model settings       | `src/device-model/variables.ts` (`LocalController.*`, `EVtivityLocalController.*`, `OCPPCommCtrlr.*`, `AuthCtrlr.*`)                                                            | GetVariables and SetVariables on the own connection                                                                                                                                                                                        | Standard, needs the own connection                                                                                                                                  |
| Version check               | The CSMS checks the controller version from the own BootNotification (`LOCAL_CONTROLLER_COMPATIBLE_RANGE` in the CSMS `packages/lib/src/local-controller.ts`, `>=0.0.0 <0.2.0`) | Own BootNotification                                                                                                                                                                                                                       | Not applicable                                                                                                                                                      |

Already generic, verified: per-station pass-through with the station's own Basic credentials (`src/bridge/members.ts` `#authFor`), the offline queue and its replay, the Authorization Cache (filled from relayed Authorize and transaction replies, `src/bridge/session.ts` `authCacheEntry`), the credentials cache (argon2id), OCPP 1.6, 2.0.1 and 2.1 on member sockets (`src/csms-link/connect.ts` `SUBPROTOCOLS`).

Couplings to the own connection that Universal mode must replace (verified):

- **F2, member gate**: `OwnBootFlow` blocks every member connection while its own boot is Rejected (`gate.setBlocked`, LC.015). Without an own connection the gate must start and stay open.
- **F3, CSMS reachability**: `linkUp = own.isOpen()` drives the 1.6 cut-off procedure (`src/ocpp16/index.ts`) and the budget wait for new sessions (`awaitsBudget`). `members.csmsReachable()` runs only when the own connection opens. Universal mode needs another reachability signal (Task 6).
- **F1, fail-open configuration read**: `loadConfig` in `src/load-balancer/index.ts` treats an unreadable stored zone configuration as none, and `cycle` then returns without sending limits. Members then charge at their own rating. That breaks the AGENTS.md rule "an unreadable limit or budget counts as the safest value". Owner decision 2026-12-18: F1 ships as its own fix ahead of Universal mode, and Task 9 builds on it.
- **F4, the own connection speaks only OCPP 2.1** (`protocols: ['ocpp2.1']`). A third-party CSMS on 1.6 or 2.0.1 cannot take it.

## 4. Mode design

### 4.1 The switch

- Bootstrap field `mode`, optional, `"universal"` or `"evtivity"`.
  - Present: it fixes the mode. The admin page shows the mode read-only with "set by the bootstrap file". Fleet installs and automated provisioning use this.
  - Absent: the stored mode (`lc:mode` in the encrypted store) decides, and the admin page switches it. A new install with no stored mode starts in Universal mode.
- One reader: `controllerMode()` in `src/mode/index.ts`. Every mode decision goes through it, and a source guard fails on any other read of `lc:mode` or `bootstrap.mode`.
- A switch is a stored change followed by a controlled restart of the controller process (the same path as a Reset, `onStop`), under the U2 rule of the update safety spec: the restart waits until no member charges, unless the operator confirms a forced switch. A restart keeps every module in one mode for its whole life, so no module mixes the two.

### 4.2 What each mode runs

| Part                                                                                                                                                            | Universal mode                                                  | EVtivity mode                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Own connection, own boot flow                                                                                                                                   | Off                                                             | On (OCPP 2.1)                                                                                                |
| Member list                                                                                                                                                     | Admin page                                                      | CSMS `MemberList`                                                                                            |
| Admission                                                                                                                                                       | Allow list, or open admission with power sharing off            | Member list                                                                                                  |
| Zone configuration and budget                                                                                                                                   | Local layout. The budget is the root node's continuous capacity | CSMS `ZoneConfig` and CSMS budget profile                                                                    |
| Zone status                                                                                                                                                     | Admin page                                                      | Admin page (read-only) and CSMS `ZoneStatus`                                                                 |
| Server certificate                                                                                                                                              | Bootstrap file or upload on the admin page                      | Bootstrap file until the CSMS signs an LCCertificate                                                         |
| Held messages                                                                                                                                                   | Admin page: view, retry, export                                 | CSMS `HeldMessages`, admin page read-only                                                                    |
| Controller updates                                                                                                                                              | Admin page: image digest, same spool, updater and rollback      | CSMS UpdateFirmware                                                                                          |
| Station firmware publishing                                                                                                                                     | Off (no CSMS call reaches the controller)                       | CSMS PublishFirmware                                                                                         |
| Local Authorization List                                                                                                                                        | Off. The Authorization Cache works                              | CSMS SendLocalList                                                                                           |
| Offline settings (`AcceptConnectionWithoutAuthentication`, `LocalBootNotificationResponse`, `CredentialsCacheLifeTime`, `OfflineTxForUnknownIdEnabled`, timers) | Admin page                                                      | CSMS SetVariables                                                                                            |
| CSMS reachability                                                                                                                                               | Member sockets (Task 6)                                         | Own connection                                                                                               |
| Member command guard                                                                                                                                            | On                                                              | On                                                                                                           |
| Admin page                                                                                                                                                      | Full                                                            | Status, held messages and audit log read-only. Settings hidden. The mode switch stays (Task 21, decision D2) |

### 4.3 Own connection in Universal mode

None. A third-party CSMS would see an extra station with no EVSEs (OCPP 2.1 Part 1, 8.3: "From the point of view from OCPP, the Local Controller will just be a Charging Station (without any EVSEs/Connectors)"). Many CSMSs bill or list per station and would show an empty station. The own connection also speaks only 2.1 (F4). Part 1, 8.3 NOTE describes the topology Universal mode uses: "the Local Controller must open a websocket connection with the same address to the CSMS ... CSMS does not require any modification". A later version may add an opt-in "report the controller as a station" option for CSMSs that support Part 1, 8.3 and K03 (a `ChargingStationMaxProfile` budget on the controller). Section 12 lists it.

### 4.4 Switching after install

Universal to EVtivity (an operator moves the site to an EVtivity CSMS):

1. The operator registers the controller in the EVtivity CSMS, sets the CSMS URL and the own credentials on the admin page, and switches the mode.
2. After the restart, the controller keeps the local member list and the local layout as the effective configuration until the CSMS sends its `MemberList` and an accepted `ZoneConfig`. The budget during that time is the lower of the local root capacity and any CSMS budget (invariant U3).
3. Once both arrive, the CSMS configuration takes over. The local settings stay stored, unused, for a switch back.
4. If the own BootNotification is Rejected (wrong version, controller not registered), LC.015 applies as today: member connections close. The admin page shows the reason and offers the switch back.

EVtivity to Universal (the operator leaves the EVtivity CSMS):

1. The operator switches on the admin page. The page warns that the CSMS no longer controls the members, budget or updates.
2. The stored CSMS member list and zone configuration are copied into the local settings as the starting point. The stored CSMS budget stays a cap: the fixed budget is the lower of that budget and the root capacity, until the operator confirms a budget on the page. The controller never raises the budget without an operator change (invariant U3).
3. The own connection closes. Members keep their sockets to the same CSMS URL. Held messages stay held.

A Universal install that connects to an EVtivity CSMS without switching works as a plain relay: the EVtivity CSMS sees ordinary stations and no controller. An EVtivity install pointed at a third-party CSMS fails at the own BootNotification (2.1 only, or the CSMS rejects an unknown station). Member connections then stay blocked (LC.015) and the admin page names the cause.

### 4.5 OCPP versions a third-party CSMS may use

- Member sockets: OCPP 1.6J, 2.0.1 and 2.1, the highest version both sides offer (LC.020, `SUBPROTOCOLS`). A 1.6-only CSMS works with 1.6 stations only. A 2.x station behind a 1.6-only CSMS cannot be relayed, because the controller does not translate versions (pass-through, P2). The admin page shows the negotiated version per member and the refusal reason.
- Security profiles: profile 2 relays the station's own Basic header (works with any CSMS). Profile 3 relays with the controller's client certificate (LC.082). A third-party CSMS must accept that one certificate for every member identity, which most do not. Universal mode therefore recommends profile 2 for members, and the admin page warns when a profile 3 member is refused.
- The member command guard reads 1.6 and 2.x frames (Task 15).

## 5. Universal mode configuration

### 5.1 Members and admission

- Allow list: station identities (OCPP identifierString, at most 200, `MAX_MEMBERS`). Stored under the same `lc:memberList` key through `MemberList.replace`. A removed member is disconnected and its cached credentials are dropped, as today (I-11).
- Open admission: any station that presents credentials is relayed. The CSMS decides with its own credential check, and the controller caches credentials only after the CSMS accepted them. The 200 limit, the per-address rate limits (`src/station-server/rate-limit.ts`) and the unknown-station limits apply. Open admission is allowed only while power sharing is off, because a station that is not in the layout would draw power the zone does not count (invariant U1).
- Offline admission is unchanged: cached credentials, a certificate, or `AcceptConnectionWithoutAuthentication` (default false).

### 5.2 Panel layout and fixed budget

- The admin page edits the full electrical tree (owner decision 2026-12-18): a service transformer or a panel on top, sub-panels at any depth the zone allows, circuits under panels and stations on circuits. Fields per transformer: name, rated kVA, power factor, loading limit, phases, voltage, optional per-phase capacity. Per panel: name, breaker A, continuous load percent, safety margin kW, unmanaged load kW, phases and voltage (a sub-panel takes its parent's when empty), the parent phases of a single-phase sub-panel (phase connections), optional per-phase capacity. Per circuit: the same electrical fields and the panel phases it uses. Per station: identity, circuit, max and min kW, load priority, rate unit and each EVSE as AC or DC with its rating. The form adds, edits and removes nodes at each level and stations; JSON import and export stay as extras. Every edit is stored as a draft, and a draft that compiles becomes the zone; a half-built draft never replaces a working layout. Removing the layout stores a removed marker that reads as an unreadable zone: with power sharing on every station is held at 0 kW (U4) and admission falls back to the member list (U2), and no station is released to its full rating. Unit boxes stay EVtivity mode only. No live grid meter (a later feature).
- `compileLocalLayout()` (`src/zone/local-layout.ts`) turns the layout into the existing `ZoneConfig` shape. Then `parseZoneConfig` validates it (same strict schema, depth, station and id rules), and the hash is the SHA-256 of the canonical JSON. One validator serves both modes.
- Fields the EVtivity CSMS derives from station reports get fixed local defaults: `profileId` is `LOAD_MANAGEMENT_PROFILE_ID`, `limitMethod` is `station_max`, `balancingMode` is `station`, `ocppProtocol` is the negotiated version, and `maxStackLevel` is null. The existing rejected-unit handling (`rejectedUnits`) covers a station that refuses the unit.
- The budget is the root node's continuous capacity (`rootKw`, which already applies breaker, voltage, phases, continuous load and margins). No CSMS budget exists, so `ZoneBudget.zoneBudgetKw` returns the root capacity. That path exists today for a cleared budget.
- Power sharing works the same online and offline: the budget is local, so a CSMS outage changes nothing for the zone. The 1.6 cut-off procedure keeps its rule and reads the new reachability signal (Task 6).
- The `awaitsBudget` wait (a new session waits up to 30 s for a CSMS budget that knows it) is off in Universal mode, because no CSMS budget comes.

### 5.3 Bootstrap file or admin page (owner decided: admin page)

|                | Bigger bootstrap file                                | Admin page (chosen)                                                                                                              |
| -------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Setup          | Edit JSON on the gateway host, restart the container | Browser on the site LAN, no restart for most settings                                                                            |
| Changes        | Host shell access and a restart for every change     | Signed-in admin, applied after storing                                                                                           |
| Validation     | At start only. A typo stops the controller           | On submit, field by field, before anything is stored                                                                             |
| Secrets        | Plain file on the host, unless mounted as a secret   | Encrypted store, never shown again after entry                                                                                   |
| Attack surface | None added                                           | A new HTTPS listener: needs sign-in, CSRF, rate limits, audit (5.4)                                                              |
| Audit          | None                                                 | Audit log of every change                                                                                                        |
| Automation     | Simple (config management)                           | Bootstrap still carries `mode` and the listen settings. A later import or export of the settings file covers fleets (section 12) |

### 5.4 Admin page

Scope: status (mode, CSMS reachability, members with connection state and negotiated version, zone status with each member's counted kW, queue depth, store use), members and admission, panel layout and budget, CSMS connection (URL, CSMS root CA upload, the controller's client certificate and key for profile 3 relays, the station client CA), the server certificate upload, offline settings, held messages, controller updates, the mode switch, and the audit log.

Security:

- **Listener**: its own HTTPS server (`src/admin/server.ts`), separate from the station port and the loopback health port. Bootstrap `admin: { host, port }`. Default host `0.0.0.0` and port 9443, so any browser on the site network opens the page (owner decision 2026-12-18). `admin.host` narrows it to one interface, for example the site LAN port of a gateway with two Ethernet ports, so the page never listens on the uplink. `admin.enabled: false` turns the page off completely. Until an admin account exists, the page shows only the first-run form, which needs the first-run code from the host.
- **TLS**: the station-facing server certificate by default (same name, already trusted on site), or its own `admin.certificateFile` and `admin.keyFile`. TLS 1.2 minimum. No plain HTTP listener, no redirect port.
- **First-run setup**: with no admin account stored, the controller writes a random single-use first-run code (128 bits, base32) to `admin.firstRunCodeFile` (default `admin-first-run-code` next to the store file, mode 0600). It is a different code from the CSMS setup code of the native installer plan, which only EVtivity mode uses and logs only the file path. Anyone who can read the gateway's volume can set up the controller, nobody else can. The first page takes the code and a new admin password (at least 12 characters, checked against a short list of common passwords), then deletes the file. The code expires after 24 hours and is replaced on the next start.
- **Accounts**: one local admin account in the first version (section 12). Password hashed with argon2id (`node:crypto`, the same parameters as the credentials cache). Password change needs the current password. Recovery: a new first-run code. The operator deletes the admin row with a command run in the container (`lc-admin reset`), which needs host access.
- **Sessions**: a random 256-bit token in a cookie (`__Host-` prefix, `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`). Only its SHA-256 is stored. Idle timeout 15 minutes, absolute timeout 8 hours. A password change or reset ends every session.
- **CSRF**: every state-changing request is a POST with a per-session token in a hidden field (synchronizer token), and the `Origin` header must match the page origin. No state change on GET.
- **Brute force**: per-address and global sign-in limits, reusing the `AddressLimiter` pattern. After 5 failures, the address waits with exponential backoff, capped at 15 minutes. The global cap slows a distributed guess without locking the owner out, because the first-run code reset stays available. Unknown user and wrong password reply the same, in the same time.
- **Headers**: `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; form-action 'self'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and HSTS. Server-rendered HTML with contextual output escaping, no inline script, no third-party asset.
- **Audit**: every sign-in (success and failure), sign-out, setting change (before and after values, secrets shown as "changed"), mode switch, update request, held message retry or export, and first-run code use goes to an `audit_log` table in the encrypted store, with time, address and account. 10000 rows kept, oldest removed first. A read-only view and a JSON export are on the page. The process log gets one line per event without values.
- **Store-before-apply**: a change takes effect only after its store commit. A layout or budget change runs through the effective zone (Task 9), so a lower budget lowers limits before anything is raised (R8 is unchanged).
- **Uploads**: PEM only, at most 64 KiB. Checks: the chain parses, the key matches the leaf, the leaf is valid now, and for the server certificate the SAN holds the `OcppLcUrl` host. Key files must be encrypted PKCS#8 under the bootstrap passphrase or are encrypted on upload. No private key is ever shown or exported.

Settings persist in the encrypted SQLite store: the device model internal values (`lc:` keys) for members, layout and mode, and new tables `admin_account`, `admin_session` and `audit_log` (store schema migration, Task 3). Nothing leaves the gateway.

EVtivity mode: the page shows status, held messages and the audit log read-only, and hides every setting the CSMS owns. The mode switch to Universal mode stays, behind password re-entry, so a site can leave the CSMS without host access (decision D2, section 1).

### 5.5 Held messages and updates in Universal mode

- Held messages: a TransactionEvent the CSMS refuses stays held, never dropped (offline queue rule). The page lists held messages per member with the refusal. It offers Retry (the same `HeldMessages.retry` path the CSMS triggers in EVtivity mode) and Export (a JSON download for the operator to settle with the CSMS by hand). There is no Discard in the first version (decision D3, section 1).
- Controller updates: the page takes an image reference `<repository>@sha256:<digest>`. The same check runs as for UpdateFirmware: the repository is pinned by the bootstrap and the digest is required. The request goes through the same spool, host updater, wait-until-idle (U2) and rollback. The page shows the updater status lines that the CSMS gets in EVtivity mode. The page also links the release notes of the running and the latest release (a static link, no outbound check by default).
- Station firmware publishing (L03, L04) is off in Universal mode: stations take firmware from their CSMS directly.
- Native installs: the native installer plan adds a second update kind (`updates.kind` `native`, a release archive URL under the pinned release base and the host's platform). The update page takes a release version for that kind and builds the same location the CSMS would send. The same native updater, idle rule and switch-back apply. The page offers only the kind the install reports.

### 5.6 Runtime, install and first run

- The controller stays a headless Node 26 service (owner decision 2026-12-18, no Electron). It ships as the Docker image and as the native packages of the native installer plan (Windows MSI x64 and arm64, Linux `.deb` and `.rpm` x64 and arm64, a system service each). The admin page is part of the controller process. No browser or desktop shell runs on the gateway.
- EVtivity mode first run stays as that plan defines it: the operator creates a setup code on the controller's CSMS page, and `evtivity-lc setup --csms <address> --code <code>` (or the MSI dialog) writes the bootstrap file with `mode: "evtivity"`.
- Universal mode first run goes through the admin page. `evtivity-lc setup --universal` (the MSI dialog: a choice between "EVtivity CSMS" with address and code, and "Any OCPP CSMS" with no values) writes a minimal bootstrap: `mode: "universal"`, the station and admin listen settings, the store and key files (a generated store key under a generated passphrase, as the installer plan does for EVtivity mode) and a self-signed placeholder station certificate for the host's DNS name. It then starts the service and prints the admin page URL and the path of the first-run code file. The Docker image does the same through a documented minimal bootstrap example.
- The operator opens `https://<gateway>:9443/` in any browser on the site network. The browser warns once about the placeholder certificate until the operator uploads the site certificate on the page. The operator enters the first-run code from the host, sets the admin password, then sets the CSMS URL and CSMS root CA, the members, the layout and the certificate.
- Firewall: the MSI already adds an inbound rule for the station port (installer plan, open decision 7 there). It adds a second rule for the admin port with its own checkbox. On Linux, `setup` prints the `firewall-cmd` or `ufw` command for both ports, and the operator decides.
- Without a CSMS URL stored, the controller runs the admin page and the station port refuses every station with 503 until setup is done.

### 5.7 Hardware

Owner decision 2026-12-18. The same specs apply to the Docker image and the native packages.

Minimum:

- 64-bit CPU, arm64 or x64.
- 2 GB RAM.
- 16 GB industrial-grade eMMC or SSD. No SD card.
- glibc 2.34 or newer: Debian 12, Ubuntu 22.04, RHEL 9 or newer.
- Ethernet.

Reference:

- 4 cores, 4 GB RAM, 32 GB eMMC.
- Two Ethernet ports (site LAN for stations and the admin page, uplink to the CSMS).
- DIN rail mount, -20 to 60 C operating range, 24 V DC input.
- LTE built in or through a router.
- Examples: Revolution Pi Connect 5 ([DigiKey product highlight](https://www.digikey.com/en/product-highlight/k/kunbus/revpi-connect-5)) and Moxa UC-3400A ([datasheet v1.3](https://www.moxa.com/getmedia/8dd92a8f-a20f-489c-9066-28fd3c8116d4/moxa-uc-3400a-series-datasheet-v1.3.pdf)).

Platform priority for builds, tests and support: Linux arm64, then Linux x64, then Windows x64, then Windows on ARM. 32-bit armv7 gateways are not supported.

## 6. Safety spec

Scope: load management, station access, the controller's admin sign-in and station control (restarts for a mode switch and updates).

### 6.1 Invariants

- **U1**: No node of the effective zone (root, circuit, each phase) exceeds its limit, counting each member at the highest limit it might still enforce (`mightEnforceKw`). This holds in both modes, online and offline, whatever the CSMS sends to members.
- **U2**: With power sharing on, a member the zone does not count is never admitted. Open admission and power sharing are never on together.
- **U3**: The effective budget never rises without an explicit source: a CSMS budget in EVtivity mode, or an operator's stored change in Universal mode. A mode switch, a restart or a lost CSMS never raises it. During a switch, the lower of the old and new budget applies.
- **U4**: An unreadable, invalid or missing effective zone configuration, while power sharing is on, holds every member at 0 kW. It never means no limit (fixes F1).
- **U5**: No CSMS call to a member removes, replaces or overrules the controller's limit profile, unless the zone already counts that member at its rating within the budget.
- **U6**: A transaction message is never dropped in either mode, by a switch, an update or the admin page.
- **U7**: Only the operator changes the mode, through the admin page or the bootstrap file. No OCPP message changes it.
- **U8**: No configuration change and no mode switch takes effect without an authenticated admin session, a valid CSRF token and an audit row, written before the change applies.

### 6.2 State model

- `controllerMode()` (`src/mode/index.ts`): the one reader of the mode. It is known, never believed.
- `effectiveZone()` (`src/zone/effective.ts`): the one reader of the zone configuration and the budget for the zone cycle, the zone status, admission (U2) and the member command guard. It returns `{ config, budgetKw, source: 'local' | 'csms' | 'hold' }`. `hold` means U4: config null, budget 0. It reads the local layout, the CSMS configuration and the budget record. Nothing else reads `lc:zoneConfig`, the local layout key or the budget row (source guard).
- Limit records (`ZoneRecords`, `mightEnforceKw`): unchanged. They hold what the controller knows (accepted limits) and what it only believes (sent, no reply, refused). A member command guard event moves a record with `limitTransition`, like a reboot (R7).
- `memberGuard(stationId, protocol, action, payload, records)` (`src/zone/member-guard.ts`): the one decision for a CSMS call to a member. It returns `forward`, `answer(reply)` or `forwardAfterRoom`. The bridge never decides a CSMS call itself.
- CSMS reachability: `csmsReachable()` (`src/csms-link/reachability.ts`). In EVtivity mode it means the own connection is open. In Universal mode it means at least one member's CSMS socket opened within `OfflineThreshold`. The cut-off procedure and the reconnect trigger read only this function.

### 6.3 Failure model and safe outcome

| Failure                                                                                                                                                                                                                                                                                 | Safe outcome                                                                                                                                                                                                                                                                                                                | Fails toward |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| CSMS sends a member a `ChargingStationMaxProfile` (2.x) or `ChargePointMaxProfile` (1.6), any stack level                                                                                                                                                                               | Answered locally with Rejected, reasonCode `LocalControllerLimit`, never forwarded. Logged and counted on the admin page                                                                                                                                                                                                    | U1/U5        |
| CSMS sends a member a profile whose id equals the controller's profile id (K01.FR.05 would replace it)                                                                                                                                                                                  | Answered locally with Rejected                                                                                                                                                                                                                                                                                              | U5           |
| CSMS sends a 2.1 `LocalGeneration` profile (adds capacity above the composite, Part 2, 3.6)                                                                                                                                                                                             | Answered locally with Rejected                                                                                                                                                                                                                                                                                              | U1           |
| CSMS sends `ClearChargingProfile` that matches the controller's profile (by id, by purpose `ChargingStationMaxProfile`/`ChargePointMaxProfile`, by its stack level, or with no criteria; `clearRemovesLoadManagementProfile` of `@evtivity/load-rules` for 2.x and its 1.6 counterpart) | `forwardAfterRoom`: the member's record moves to unknown, so it counts at its rating. The cycle lowers the others first, and the clear goes out only when the counted sum fits. Then the controller sends its profile again. If room does not come within the CSMS message timeout, the controller answers Rejected locally | U1           |
| CSMS sends `TxProfile`, `TxDefaultProfile` or `PriorityCharging`                                                                                                                                                                                                                        | Forwarded. The station takes the lowest limit across purposes (Part 2, 3.6), so the controller's `ChargingStationMaxProfile` still bounds it                                                                                                                                                                                | none needed  |
| CSMS sets `SmartChargingCtrlr.Enabled` false (SetVariables) or 1.6 `ChangeConfiguration` of a smart charging key                                                                                                                                                                        | The item is answered Rejected locally, the other items are forwarded, and the replies are merged in request order                                                                                                                                                                                                           | U1           |
| CSMS sends `RequestStartTransaction` with a charging profile                                                                                                                                                                                                                            | Forwarded (it is a TxProfile)                                                                                                                                                                                                                                                                                               | none needed  |
| CSMS resets a member, or the member reboots                                                                                                                                                                                                                                             | Unchanged R7: after the boot the record counts at the rating until the limit is accepted again                                                                                                                                                                                                                              | U1           |
| A limit reply is lost, late, duplicated, refused or times out                                                                                                                                                                                                                           | Unchanged load management rules (`limitTransition`, backoff, `mightEnforceKw`)                                                                                                                                                                                                                                              | U1           |
| CSMS unreachable                                                                                                                                                                                                                                                                        | Zone unchanged (local budget). Offline admission, queue and authorization as today. The 1.6 cut-off reads `csmsReachable()`                                                                                                                                                                                                 | U1, U6       |
| Every member socket is down while the CSMS is up                                                                                                                                                                                                                                        | Universal mode counts the CSMS as unreachable until a member socket opens. The cut-off procedure then holds 1.6 members at the reserve, which is the safe side                                                                                                                                                              | U1           |
| Stored local layout unreadable, or it fails `parseZoneConfig` after an upgrade                                                                                                                                                                                                          | `hold`: every member at 0 kW. The admin page shows the error                                                                                                                                                                                                                                                                | U4           |
| Budget record unreadable                                                                                                                                                                                                                                                                | Budget 0 (existing L14)                                                                                                                                                                                                                                                                                                     | U1           |
| Store write fails during a settings change                                                                                                                                                                                                                                              | Change refused, old settings stay, audit row "failed"                                                                                                                                                                                                                                                                       | U8           |
| Crash between the store commit and the apply                                                                                                                                                                                                                                            | At start, the stored settings apply. Store-before-apply makes the stored value the truth                                                                                                                                                                                                                                    | U3           |
| Two admin sessions change the layout at once                                                                                                                                                                                                                                            | The layout row has a version fence. The second submit fails with "changed since you opened it"                                                                                                                                                                                                                              | U3           |
| Mode switch while members charge                                                                                                                                                                                                                                                        | Restart waits until idle (U2 rule). A forced switch needs password re-entry. After the restart, R7 counts each member at its rating until its limit is accepted                                                                                                                                                             | U1           |
| Switch Universal to EVtivity, CSMS slow or rejecting                                                                                                                                                                                                                                    | Local configuration and the lower budget stay until the CSMS configuration is accepted. On Rejected, LC.015 applies and the page offers the switch back                                                                                                                                                                     | U3           |
| Switch EVtivity to Universal                                                                                                                                                                                                                                                            | The CSMS budget stays as a cap until an operator change                                                                                                                                                                                                                                                                     | U3           |
| A station not in the layout connects with power sharing on                                                                                                                                                                                                                              | Refused with 404 (not a member)                                                                                                                                                                                                                                                                                             | U2           |
| Third-party CSMS on 1.6 only, 2.x station                                                                                                                                                                                                                                               | Relay refused, station gets 503, the admin page names the version mismatch. No version translation                                                                                                                                                                                                                          | P2           |
| Admin page brute force, CSRF, session theft                                                                                                                                                                                                                                             | Section 5.4 controls. A stolen session cannot switch the mode or force a switch without the password                                                                                                                                                                                                                        | U8           |
| Setup-code file left on disk                                                                                                                                                                                                                                                            | Single use, 24-hour expiry, deleted on use. Reading it already needs the volume, which holds the store                                                                                                                                                                                                                      | U8           |
| Two controller processes on one store                                                                                                                                                                                                                                                   | Unchanged: the store lock refuses the second                                                                                                                                                                                                                                                                                | U1           |

## 7. Member command guard details

- Hook point: `fromCsms` in `src/bridge/session.ts`, for CALL frames from the CSMS only. CALLRESULT and CALLERROR frames pass as today. The frame bytes stay unchanged when the decision is `forward` (pass-through, P2).
- `answer(reply)`: the controller sends a CALLRESULT with the CSMS's message id on the CSMS socket and never sends the call to the station. OCPP-J allows one open CALL per direction, so a locally answered call does not block the station side.
- `forwardAfterRoom`: the session holds the CSMS call, and the balancer runs `makeRoom(stationId)`. That marks the record unknown, runs a cycle, and resolves when the counted sum with this member at its rating fits, or rejects at the deadline. Then the session forwards the call and asks the balancer to resend the member's limit. The deadline is the CSMS `MessageTimeout` minus a margin.
- The controller's own SetChargingProfile to a member is already queued behind an open CSMS call by the session's correlator. The guard adds no second queue.
- Rejected reasonCode values fit the 20-character `statusInfo.reasonCode` limit. 1.6 has no statusInfo, so a plain `Rejected` goes back.
- This follows TMH ChargePilot's documented behavior (section 10) and keeps OCPP 2.1 K14.FR.06: the controller never uses `ChargingStationExternalConstraints` (K01.FR.22 forbids the CSMS that purpose, and the station sees the controller's frames on the CSMS socket).

## 8. Testing

- A third-party CSMS test double, `src/testing/third-party-csms.ts`, beside the existing CSMS stub. It speaks 1.6, 2.0.1 and 2.1 on member sockets. It rejects an unknown own identity, or accepts it as a plain station, depending on the scenario. It has no `com.evtivity.lc` vendor, and it sends the conflicting calls of section 6.3 on demand.
- Both modes in every safety integration file: `test/integration/universal.test.ts` (new), with `zone.test.ts`, `offline.test.ts` and `relay.test.ts` taking a mode parameter. EVtivity mode keeps running against the existing CSMS stub, and `csms.test.ts` against the real CSMS.
- Every row of the failure table (6.3) has a named test, with its requirement id in `test/requirements.ts` (new ids `UM.001` onward). `requirements.test.ts` fails on a missing test.
- The property test of the zone cycle (`test/property/`) gains random CSMS calls from the guard table, interleaved with sessions, replies and reboots. After every step it asserts U1.
- Mutation checks: `test/mutation/universal.ts` breaks each guard rule, the U2 admission rule, the U3 min rule, the U4 hold and the admin CSRF and session checks. Each break must fail a test.
- Source guards: `controllerMode()`, `effectiveZone()`, `memberGuard()` and `csmsReachable()` are the only readers of their state (`test/guards/state-model-guard.ts`).
- The admin page runs through the adversarial checklist for sign-in, sessions and account changes that the CSMS uses (sections 1, 2, 4, 5, 6 and 7 of that checklist apply). The automatable attacks become integration tests in `test/integration/admin.test.ts`.
- No fixed sleeps. The clock is injected. Each integration file runs alone. Only the touched packages and files run per task. The full suite runs only in the release cycle.

## 9. Tasks

Each task: write the failing tests, run them and see them fail, implement, run them, run typecheck, changed-file lint and format check, then commit. Commit subjects are Conventional Commits.

### Phase A: mode foundation

**Task 1: Mode reader and bootstrap field.** Create `src/mode/index.ts` and its test. Modify `src/lib/bootstrap.ts` (optional `mode`), `test/guards/state-model-guard.ts`. Includes D6: on the first start of this version, a store with no stored mode that holds an EVtivity member list or zone configuration is stamped EVtivity mode. Tests: default Universal mode on a new store, D6 stamping on an existing EVtivity store, the bootstrap value wins over the stored one, the stored value is used without a bootstrap value, the guard fails on a direct read. Done: `npm test -- src/mode src/lib test/guards` passes.

**Task 2: Bootstrap per mode.** Modify `src/lib/bootstrap.ts` and its test, `test/fixtures/`. In Universal mode `security` (own credentials) is optional and `csmsUrl` may come from the store. New `admin` block (`enabled`, `host` default `0.0.0.0`, `port` default 9443, optional `certificateFile`, `keyFile`, `firstRunCodeFile`). The admin port must differ from the station port and the health port. EVtivity mode keeps today's required fields. Tests: each mode's required and optional fields, and a clear error per missing field.

**Task 3: Store schema for admin and settings.** Modify `src/store/schema.ts` (next `user_version`, idempotent `CREATE TABLE IF NOT EXISTS` for `admin_account`, `admin_session`, `audit_log`), `src/store/core.ts`, `src/store/protocol.ts`, `src/store/worker.ts`. Tests: migration from the current version, a rerun after a crash before the version bump, the audit cap of 10000 rows. Run `npm run test:load` once in the image to confirm the store sizing in `docs/operators/store-load.md` still holds.

**Task 4: Controller wiring per mode.** Modify `src/controller.ts`, `src/main.ts`. In Universal mode, no `OwnConnection`, `OwnBootFlow`, `LcCertificate`, `SecurityEvents` to the CSMS, `FirmwarePublisher` or ZoneStatus DataTransfer. The member gate starts open. Security events go to the process log and the admin page. Tests: `src/testing/controller.ts` starts both modes; in Universal mode no socket opens under the controller's own identity.

**Task 5: Settings formerly set by the CSMS.** Modify `src/device-model/index.ts` so the admin page sets the ReadWrite variables Universal mode needs (`AcceptConnectionWithoutAuthentication`, `LocalBootNotificationResponse`, `CredentialsCacheLifeTime`, `OfflineTxForUnknownIdEnabled`, `HeartbeatInterval`, `OfflineThreshold`, `StoreQuotaMB`, `Functions`) through the existing `DeviceModel.set` validation. Tests: each value's limits are refused the same way as over OCPP.

**Task 6: CSMS reachability.** Create `src/csms-link/reachability.ts`. Modify `src/controller.ts`, `src/ocpp16/index.ts`, `src/bridge/members.ts` (a member's CSMS socket opening calls `csmsReachable()` on the others in Universal mode). Tests: the cut-off engages when every member socket is down past `OfflineThreshold`, and releases when one opens. Mutation-check the threshold.

### Phase B: local configuration and the effective zone

**Task 7: Local layout compiler.** Create `src/zone/local-layout.ts` and its test. The page's layout model compiles to `ZoneConfig`, `parseZoneConfig` validates it, and the hash is canonical. Tests: valid trees, every refusal of `parseZoneConfig` reached from the layout model, the defaults of 5.2, the hash stable across key order.

**Task 8: Admission per mode.** Modify `src/bridge/member-list.ts`, `src/station-server/index.ts`, `src/controller.ts`. Universal mode takes the allow list from the page, or open admission. U2: with power sharing on, admission is the layout's station set, and open admission cannot be stored. Tests: U2 both ways, removal disconnects and drops credentials, the 200 limit in open admission. Mutation-check U2.

**Task 9: Effective zone.** Create `src/zone/effective.ts`. Modify `src/load-balancer/index.ts` (replace `loadConfig` and the direct budget reads), `src/load-balancer/zone-budget.ts`, `test/guards/state-model-guard.ts`. The EVtivity mode hold for an unreadable stored configuration ships first as the separate F1 fix. This task carries that representation into `effectiveZone()`, adds the U4 hold for the local layout, and adds the U3 min rule during a switch. Tests: an invalid local layout in Universal mode sends 0 kW to every connected member (the F1 tests cover EVtivity mode), the budget never rises across a switch, and the guard rejects other readers. Mutation-check U3 and U4. Run `test/integration/zone.test.ts` in both modes.

**Task 10: Server certificate upload.** Create `src/lib/server-certificate.ts` and its test. Modify `src/controller.ts` (the station server's `setTls` takes the uploaded certificate). Tests: key match, validity, SAN for the `OcppLcUrl` host, encrypted key storage, size limit, the station server serving the new certificate without a restart.

### Phase C: member command guard

**Task 11: Guard decision function.** Create `src/zone/member-guard.ts` and its test with a table test of every row of 6.3 for 1.6, 2.0.1 and 2.1 (purpose names, clear criteria, profile id, stack level, `LocalGeneration`, SetVariables and ChangeConfiguration items).

**Task 12: Guard in the bridge.** Modify `src/bridge/session.ts`, `src/controller.ts`. `answer` sends the local CALLRESULT, `forward` keeps the bytes. SetVariables and ChangeConfiguration replies are merged. Tests: frames byte-identical on `forward`, local replies carry the CSMS message id, and a station never sees a guarded call.

**Task 13: Make room before a clear.** Modify `src/load-balancer/index.ts` (`makeRoom`), `src/bridge/session.ts`. Tests with the injected clock: the clear waits until others are lowered and accepted, the controller's profile is resent after the clear, and the deadline answers Rejected. Lost, late and refused replies during the wait keep U1. Mutation-check the wait and the resend.

**Task 14: Guard in EVtivity mode.** Read-only check of the EVtivity CSMS: it already skips load management sends to members of a delegated panel (`packages/services/src/local-controller-zone.ts` and `load-management.service.ts` in the CSMS repo, "A member of a delegated panel takes no clear from the CSMS"). Test that operator-made station profiles the CSMS may still send to a member (its smart charging UI) get the guard's Rejected, and that the CSMS shows that reply. If the CSMS shows it badly, a CSMS change goes first in the cross-repo order (section 11).

**Task 15: Property test.** Modify `test/property/` to add the random CSMS calls of 6.3. Assert U1 after every step.

### Phase D: admin page

**Task 16: Admin HTTPS server.** Create `src/admin/server.ts`, `src/admin/http.ts` (routing, body size limit, security headers), and tests. Listener per 5.4, TLS options, `admin.enabled`. Tests: binds only to the configured host, headers present, no HTTP listener, refuses bodies over the limit.

**Task 17: Setup, sign-in and sessions.** Create `src/admin/auth.ts`, `src/admin/first-run-code.ts`, `src/admin/cli.ts` (`lc-admin reset`). Tests: the first-run code is single use, expires and its file is removed. Also argon2id hashes, the same reply for an unknown user and a wrong password, backoff per address and the global cap, cookie flags, idle and absolute timeouts, all sessions ending on a password change.

**Task 18: CSRF and audit.** Create `src/admin/csrf.ts`, `src/admin/audit.ts`. Tests: a POST without a token, with a wrong token or a foreign `Origin` is refused, a GET never changes state, every change writes its audit row before it applies (U8), secrets are masked. Mutation-check the token and origin checks.

**Task 19: Pages.** Create `src/admin/pages/` (status, members, layout, csms, certificates, offline, held, updates, mode, audit) as server-rendered HTML with escaping helpers. Tests: each form validates and stores through the same functions as Tasks 5, 7, 8, 9 and 10. Escaping tests for station ids and names. The layout version fence.

**Task 20: `test/integration/admin.test.ts`.** The automatable attacks of 5.4 against a running controller: brute force, CSRF, session fixation, a cookie without `Secure`, XSS through a station id, a mode switch without the password.

**Task 21: Admin page in EVtivity mode.** Modify `src/admin/pages/`. Status, held messages and audit are read-only, settings hidden, and the mode switch needs the password. Tests: no settings route answers in EVtivity mode (404), and the switch still works.

### Phase E: held messages, updates, mode switch

**Task 22: Held messages and updates on the page.** Modify `src/offline-queue/held-messages.ts` (a local report target besides the CSMS DataTransfer), `src/firmware/update.ts` (a local request source with the same location check and the same record). Tests: retry resumes the drain, export contains every held message, nothing is removed (U6). The update follows the same phases, idle wait, deadline and rollback status as an UpdateFirmware. Run `test/integration/firmware.test.ts` in both modes.

**Task 23: Mode switch flows.** Create `src/mode/switch.ts`. Modify `src/controller.ts`. Both directions as in 4.4: store, idle wait or forced with the password, restart, keep the configuration until the CSMS configuration is accepted, copy the CSMS configuration on leaving, budget min. Tests: each row of 6.3 for switches, held messages kept across a switch (U6), no OCPP message reaches the switch (U7). Mutation-check U3 across a switch.

**Task 24: Native install first run for Universal mode.** Applies when the native installer plan is built. Whichever of the two plans lands second carries this task. Modify the `evtivity-lc setup` command and the MSI dialog of that plan: add `--universal` and the "Any OCPP CSMS" choice (5.6), and the admin port firewall rule. Add a Universal mode first-run case to that plan's install tests on Linux arm64 and x64 and Windows x64. Also add a documented minimal Universal bootstrap example for the Docker image in `docker/`. Tests: `setup --universal` writes a bootstrap that `loadBootstrap` accepts, starts the service, and the first-run code file exists with mode 0600.

### Phase F: test double, matrix and docs

**Task 25: Third-party CSMS test double and the both-modes matrix.** Create `src/testing/third-party-csms.ts`, `test/integration/universal.test.ts`. Modify `relay.test.ts`, `offline.test.ts`, `zone.test.ts`, `test/requirements.ts`, `test/mutation/universal.ts`, `test/README.md`. Done: every 6.3 row has a named, mutation-checked test in each mode where it applies.

**Task 26: Docs in this repository.** Modify `README.md` (Universal mode as the default, EVtivity mode as the option, the Requirements and Working with the CSMS sections per mode, the architecture diagram with the admin page and without the own connection in Universal mode), `AGENTS.md` (layout: `src/mode`, `src/admin`, the guard, the test double), `docs/operators/index.md` (bootstrap `mode` and `admin`), a new `docs/operators/admin-page.md` (first-run code, sign-in, binding to one interface, every page, recovery), and a new `docs/operators/hardware.md` with the minimum and reference specs and the platform priority of 5.7. The README Requirements section states the minimum spec and links the reference spec, replacing today's storage-only line. `CHANGELOG.md` comes from the commit subjects.

## 10. How comparable products configure CSMS-agnostic local controllers

- **TMH ChargePilot (The Mobility House)**: an OCPP 1.6J proxy that opens one WebSocket per station to a third-party CSMS. The CSMS "will not see any difference" from a direct connection, and the controller has no identity of its own. The budget and the multi-fuse topology are set in TMH's cloud portal. A local meter and an optional Modbus grid limit input feed it. Fallback values are set at commissioning. A SetChargingProfile from the third-party CSMS is answered Rejected. Start and stop messages queue while the CSMS is down, and previously authorized RFID cards keep working. Sources: [ChargePilot OCPP proxy](https://tmh-help.freshdesk.com/en/support/solutions/articles/203000054911-chargepilot-ocpp-proxy), [system architecture](https://tmh-help.freshdesk.com/en/support/solutions/articles/203000040346-chargepilot-system-architecture), [Modbus interface](https://tmh-help.freshdesk.com/en/support/solutions/articles/203000046016-chargepilot-modbus-interface), [fallback mechanism](https://tmh-help.freshdesk.com/en/support/solutions/articles/203000061121-chargepilot-fallback-mechanism).
- **gridX (XENON, gridBox)**: local dynamic load management and multi-fuse protection on the gridBox. Setup is through an installation wizard, the operator dashboard and the XENON API. Offline, it keeps the last valid limits and falls back to a configured safe power level. A proxy between stations and a customer CSMS is described for one customer case, not as a documented product feature. How it handles CSMS profiles is not public. Sources: [OCPP blog](https://gridx.ai/blog/communication-is-key-the-importance-of-ocpp), [XENON Charge](https://gridx.ai/xenon-charge), [gridBox](https://gridx.ai/gridbox).
- **Solidstudio OCPP Proxy**: a transparent proxy for OCPP 1.6 and 2.0.1 that routes, duplicates or splits traffic across backends without version conversion. Load management, admission and offline behavior are not public. Sources: [OCPP Proxy](https://solidstudio.io/products/ocpp-proxy/), [routing OCPP traffic](https://solidstudio.io/resources/routing-ocpp-traffic/).
- **OCPP 2.1 (OCA), neutral reference**: Part 1, 8.3 describes both models (controller as a station without EVSEs, and one WebSocket per station with an unchanged CSMS). Part 2, K03 says the limits "can either be pre-configured in the Local Controller in one way or another, or they can be set by the CSMS". K14.FR.06 forbids the controller `ChargingStationExternalConstraints`. Part 2, 3.6: the station takes the lowest limit across purposes, and within one purpose the highest stack level wins.

Patterns: one socket per station is the norm. The budget and topology are set on the vendor side (portal or commissioning), not by the CSMS. The one vendor that documents it rejects CSMS profiles. This plan follows the same patterns, with the admin page as the local equivalent of a portal.

## 11. Cross-repo work (workspace order)

1. CSMS: no protocol change for EVtivity mode. Changes: the Local Controllers page and its help text say the controller must run in EVtivity mode. The registration flow shows the bootstrap `mode: "evtivity"` line. `LOCAL_CONTROLLER_COMPATIBLE_RANGE` is reviewed for the controller minor version that ships Universal mode. If Task 14 finds the CSMS shows a guarded Rejected badly, that fix goes here first. Five locales for any UI text.
2. Local Controller: this plan.
3. Helm chart: none (the controller does not run in Kubernetes).
4. Website docs: the Local Controllers section gets a Universal mode page (setup with the admin page, any CSMS, limits, versions, security profiles, conflicting CSMS profiles) and a hardware section with the minimum and reference specs and the platform priority of 5.7. The existing pages say they describe EVtivity mode. Screenshots of the admin page follow the release screenshot rules.
5. Skills repo: regenerate the references from the website. Update the skill that covers Local Controllers (description and workflow for Universal mode setup) and `evtivity-troubleshoot` (version mismatch, profile 3 refused by a third-party CSMS, a guarded Rejected). Run the skills coverage and leak checks.
6. Public CSMS: synced from the development repository as usual.

## 12. Not in this version

- The opt-in own connection to a third-party CSMS ("report the controller as a station", Part 1, 8.3, K03 budget profile). Decision D4, section 1.
- Unit boxes in the local layout (phase connections and per-phase capacity moved into this build, owner decision 2026-12-18).
- A live grid meter as a dynamic budget input.
- Several admin accounts and roles, and an import and export of the settings file.
- A Local Authorization List import on the admin page. The Authorization Cache covers returning drivers. Decision D5, section 1.
- Telling the CSMS about the controller's limits through NotifyChargingLimit on member sockets. The controller would send it under the station's identity, which the CSMS cannot tell apart from the station.
- A meter or Modbus input for a dynamic budget.

## 13. Licensing note (facts only)

- The controller is under the Business Source License 1.1 (`LICENSE`). Universal mode does not change the license. Each version converts to Apache 2.0 four years after its first release.
- The Additional Use Grant permits production use for a single operator, a single-vendor deployment for one end customer, internal use, non-profit, educational, development, test and demonstration use. It does not name the EVtivity CSMS as a condition. A Universal mode controller with a third-party CSMS is therefore inside the grant under the same conditions as with the EVtivity CSMS.
- The grant prohibits multi-tenant SaaS, resale as a managed service to several customers, and Charging-as-a-Service platforms that onboard several independent operators.
- The grant does not address a hardware vendor shipping the controller pre-installed on gateways sold to many customers. The grant points such cases to the licensor contact. Contributions go through the CLA, which assigns copyright to EVtivity and allows relicensing.
- Business questions (pricing, a commercial license for vendors, whether Universal mode changes the grant) are the owner's to decide.

## 14. Open decisions for the owner

None. The owner accepted the recommended option of D1 to D6 on 2026-12-18 (section 1).
