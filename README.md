<p align="center">
  <img src="assets/evtivity-logo.svg" alt="EVtivity" width="80" height="80" />
</p>

<h1 align="center">EVtivity Local Controller</h1>

<p align="center">An OCPP Local Controller that keeps an EV charging site running when its internet connection fails.</p>

<p align="center">
  <a href="https://github.com/EVtivity/evtivity-local-controller/releases/latest"><img src="https://img.shields.io/github/v/release/EVtivity/evtivity-local-controller?label=Release&color=4ade80" alt="Release" /></a>
  <a href="https://github.com/EVtivity/evtivity-local-controller/actions/workflows/ci.yml"><img src="https://github.com/EVtivity/evtivity-local-controller/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/EVtivity/evtivity-local-controller/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-BUSL--1.1-blue.svg" alt="License: BUSL-1.1" /></a>
  <img src="https://img.shields.io/badge/TypeScript-7.x-3178C6.svg" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D26.15-339933.svg" alt="Node.js" />
  <img src="https://img.shields.io/badge/OCPP-1.6%20%7C%202.0.1%20%7C%202.1-4ade80.svg" alt="OCPP" />
</p>

<p align="center">
  <a href="https://evtivity.com"><img src="https://img.shields.io/badge/Website-evtivity.com-4ade80" alt="Website" /></a>
</p>

The EVtivity Local Controller runs as one container on a site gateway, between the charging stations of a site and the [EVtivity CSMS](https://github.com/EVtivity/evtivity-csms). It passes every OCPP 1.6, 2.0.1 and 2.1 message between each station and the CSMS unchanged. When the site loses its connection to the CSMS, the controller keeps the site running: drivers still start sessions with their RFID cards, the stations keep sharing the site's power within the last budget the CSMS sent, and every transaction message waits in the controller until the CSMS is back, so each session is billed.

Use a Local Controller when a site must keep charging and billing through internet outages, for example a bus or truck depot, a parking garage with a weak cellular connection, or a site whose panel is smaller than the sum of its stations. A site with a reliable connection and no shared panel limit does not need one: each station connects to the CSMS directly.

## Architecture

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

## Features

| Feature             | Description                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pass-through        | Every OCPP message between a station and the CSMS passes unchanged. The CSMS stays the single authority for commands, limits and billing                            |
| Mixed OCPP          | OCPP 1.6, 2.0.1 and 2.1 stations behind one controller                                                                                                              |
| Offline mode        | RFID authorization from the Local Authorization List and the Authorization Cache, and transaction messages queued and replayed in order when the connection is back |
| Local power sharing | One budget for a delegated panel, shared among the members with the CSMS load management rules, also while the CSMS is unreachable                                  |
| Firmware serving    | Station firmware downloaded once and served to the members over the controller's TLS port                                                                           |
| Updates             | Controller updates from the CSMS, installed by the host update helper when no member charges, with automatic rollback                                               |
| Certificates        | The controller requests and renews its server certificate from the CSMS, signed by the operator's Local Controller CA                                               |
| Security            | TLS on both sides, security profiles 2 and 3, rate-limited password checks, an encrypted store and keys in encrypted PKCS#8 files                                   |

A controller holds up to 200 member stations.

## Requirements

- A site gateway that runs Linux containers (`linux/amd64` or `linux/arm64`), with industrial-grade eMMC or SSD storage. SD cards are not supported.
- Docker and systemd on the gateway for the controller unit and the host update helper in [`docker/updater/`](docker/updater/).
- An EVtivity CSMS with Local Controllers turned on, on the same version line as the controller.
- A DNS name for the controller that the stations reach on the site network.

To build from source: Node.js 26.15.0 or later on the 26 line (`.nvmrc`) and npm 11.

## Running the Controller

The controller image is `ghcr.io/evtivity/evtivity-local-controller`. It reads one bootstrap file (`LC_BOOTSTRAP_FILE`) that names the CSMS, the controller's identity and security profile, the station port and the key files.

- The bootstrap file reference, the update helper install and the store sizing: [docs/operators/](docs/operators/).
- The operator guides, from turning the feature on to power sharing and updates: [Local Controllers](https://www.evtivity.com/docs/csms/local-controllers) in the EVtivity docs.

## Working with the CSMS

1. Turn on **Enable Local Controllers** in the CSMS settings. The feature is off by default.
2. Set up the **Local Controller CA**, the certificate authority that signs the controller's server certificates.
3. Register the controller in the CSMS before it connects, then start it with its bootstrap file.
4. Add stations as members. The CSMS sends the member list, and each member connects to the controller instead of the CSMS.
5. Optionally delegate a panel to the controller for local power sharing.

The [EVtivity docs](https://www.evtivity.com/docs/csms/local-controllers) cover each step.

## Development

```bash
npm ci --no-audit --no-fund --loglevel=error
npm run dev           # tsx watch src/main.ts (needs LC_BOOTSTRAP_FILE)
npm run typecheck     # TypeScript 7
npm run lint          # ESLint
npm run format:check  # Prettier
npm test              # Unit tests, source guards and the requirement list check
npm run test:integration -- test/integration/<file>.test.ts
npm run test:scripts  # Shell script tests
```

The shared packages `@evtivity/ocpp-protocol` and `@evtivity/load-rules` come from the CSMS and are bundled in `vendor/` as tarballs built from the CSMS release. `npm ci` and `docker build -f docker/Dockerfile .` need no token or registry login. See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).

## Versioning and Releases

The controller follows the CSMS version line and releases under the same tag as the CSMS release it ships with: controller `v0.1.54` ships with CSMS `v0.1.54`. The controller reports its version in its own BootNotification, and the CSMS checks that it is compatible. Stable images are tagged `X.Y.Z`, `X.Y`, `X`, `latest` and `stable`. Betas are tagged `X.Y.Z-beta.N` and `beta`. See [RELEASE.md](RELEASE.md).

## Security

Report a vulnerability privately as described in [SECURITY.md](SECURITY.md). Do not open a public issue.

## License

Copyright (c) 2026 EVtivity. All rights reserved.

Business Source License 1.1. See [LICENSE](LICENSE) for full terms. For licensing inquiries, contact evtivity@gmail.com.
