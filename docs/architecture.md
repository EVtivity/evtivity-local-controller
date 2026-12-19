# Architecture

The README shows the controller at a high level. This page keeps the module view.

## Modes

The controller runs in one of two modes. The mode is fixed for the life of the process: a switch is stored and applies at the next start.

- **Universal mode** (default): works with any OCPP CSMS. Each member gets its own connection to the CSMS, so the CSMS sees ordinary stations. The controller has no connection of its own. The admin page sets the CSMS, the members, the panel layout, the offline settings and the server certificate.
- **EVtivity mode**: the controller also keeps its own OCPP 2.1 connection to an EVtivity CSMS. The CSMS sends the member list, the zone configuration and budget, the server certificate and controller updates on it.

A bootstrap file `mode` fixes the mode. Without it, the stored mode decides. A new install starts in Universal mode. An install upgraded from a version before Universal mode, with an EVtivity member list, zone configuration or own credentials, starts in EVtivity mode.

## EVtivity mode modules

```mermaid
graph TB
    subgraph Site
        Stations[Charging Stations]
    end

    subgraph Controller[Local Controller container]
        Server[Station Server]
        Bridge[Bridge]
        Auth[Offline Authorization]
        Queue[Offline Queue]
        Zone[Zone Power Sharing]
        Store[(Encrypted SQLite Store)]
        Link[CSMS Link]
    end

    subgraph Host[Gateway Host]
        Spool[Update Spool Folder]
        Updater[Update Helper]
    end

    CSMS[EVtivity CSMS]
    Registry[(GHCR Registry)]

    Stations -->|OCPP over TLS, profile 2 or 3| Server
    Server -->|station frames| Bridge
    Bridge -->|one connection per member| Link
    Link <-->|OCPP over TLS, plus its own connection| CSMS
    Link -->|member list, server certificate| Server
    Bridge -->|offline: Authorize| Auth
    Bridge -->|offline: TransactionEvents| Queue
    Queue -->|replay when back| Link
    Link -->|budget| Zone
    Zone -->|charging limits| Bridge
    Zone -->|zone status| Link
    Auth --> Store
    Queue --> Store
    Zone --> Store
    Link -->|update request| Spool
    Spool -->|request| Updater
    Updater -->|pull by digest| Registry
    Updater -->|restart or roll back| Controller
```

- **Station Server**: the TLS WebSocket server the stations connect to. It admits only the stations on the member list the CSMS sends, with security profile 2 (password) or 3 (client certificate).
- **Bridge and CSMS Link**: each member gets its own connection to the CSMS, so the CSMS sees every member as an ordinary station. The controller also keeps its own connection, where the CSMS sends the power budget, the member list and the controller's server certificate.
- **Offline Authorization**: the Local Authorization List and the Authorization Cache answer `Authorize` while the CSMS is unreachable.
- **Offline Queue**: transaction messages are stored and replayed in order, per station, when the CSMS is back. A message the CSMS refuses is held, never dropped, and reported to the CSMS.
- **Zone Power Sharing**: divides the budget of the delegated panel among the members with the same load management rules the CSMS runs (`@evtivity/load-rules`), online and offline.
- **Encrypted SQLite Store**: limits, the offline queue and the credentials cache, encrypted at rest on the gateway's persistent volume.
- **Update Helper**: a host service outside the container. It pulls the image the CSMS names by digest from the configured registry, waits until no member charges, restarts the controller and rolls back when the new controller is not healthy within 10 minutes.

## Universal mode additions

- **Admin page**: an HTTPS page served by the controller (default port 9443). See [operators/admin-page.md](operators/admin-page.md).
- **Admission**: with a panel layout, exactly the layout's stations are admitted. Without one, the member list, or any station the CSMS accepts (open admission, at most 200 at once).
- **Fixed budget**: the top node's continuous capacity is the zone budget. The local layout is a full tree (a service transformer or a panel, sub-panels, circuits, phases and per-phase capacity) compiled to the same zone configuration the CSMS sends in EVtivity mode. A stored layout turns power sharing on (`powerSharingActive` in `src/zone/power-sharing.ts`); a removed layout keeps every station at 0 kW. In EVtivity mode the CSMS turns it on with `LocalLoadBalancing`. Power sharing works the same online and offline.
- **Member command guard**: on every member the controller limits, in both modes, the controller refuses CSMS calls that would lift its limit: a station maximum profile, a LocalGeneration profile, a profile with the controller's id, and a SetVariables item that turns smart charging off. A clear that could remove the controller's limit waits until the other members leave room for that member at its rating. OCPP 1.6 ChangeConfiguration reaches a limited member only for reporting and timing keys, and the metering keys only with values that keep the power reading the zone cycle uses (`MeterValuesSampledData` lists `Power.Active.Import`, `MeterValueSampleInterval` from 1 to 60 s).
- **One limit path**: every clear that can remove or lift the controller's limit on a member, from the CSMS or from the controller itself, goes out only once the other members leave room for that member at its rating on every node and phase, and never while the zone is held at 0 kW. What a clear removes follows OCPP 2.1 K10: a clear with an id the controller does not hold counts by its criteria too.
- **Takeover of a newly limited member**: the controller reads the member's station maximum profiles (and on OCPP 2.1 its LocalGeneration profiles), clears each foreign station maximum by its id through the one limit path, sets its own 0 kW LocalGeneration profile above any foreign one, and turns smart charging on. The member counts at its rating until a second read shows nothing left that can lift the limit. OCPP 1.6 stations have no profile read: their charge point maximum is cleared by purpose through the same path.
- **Stale readings**: a charging session whose latest power reading is older than 180 s, or that has none 180 s after it started, counts its station at its ceiling until a reading comes.
- **Re-serialized guarded calls** (owner decision 2026-12-18): a call the guard inspects and allows (SetChargingProfile, ClearChargingProfile, a SetVariables that touches SmartChargingCtrlr, and the OCPP 1.6 equivalents) goes to the station as the canonical JSON of the message the guard read, not as the original bytes. The station then cannot read a different key, letter case or number form than the guard did. Calls the guard cannot read safely are refused: unparseable frames, a key repeated in any ASCII letter case, a non-ASCII key, and an integer field with a fraction or exponent or outside its schema or int32 range. Every other message still relays byte for byte (LC03.FR.020); this is the one exception.
- **CSMS reachability**: with no own connection, a member's open CSMS socket shows the CSMS is reachable, and the 1.6 cut-off procedure reads that.
