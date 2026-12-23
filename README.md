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

The EVtivity Local Controller runs on a site gateway, between the charging stations of a site and a CSMS. It passes every OCPP 1.6, 2.0.1 and 2.1 message between each station and the CSMS unchanged. When the site loses its connection to the CSMS, the controller keeps the site running. Drivers still start sessions with their RFID cards. The stations keep sharing the site's power. Every transaction message waits in the controller until the CSMS is back, so each session is billed.

Use a Local Controller when a site must keep charging and billing through internet outages, or when its panel is smaller than the sum of its stations. Examples: a bus or truck depot, or a parking garage with a weak cellular connection.

## Modes

- **Universal mode** is the default. It works with any OCPP CSMS. You set the controller up on its admin page: the CSMS, the stations, the panel layout and the certificate.
- **EVtivity mode** is the option for the [EVtivity CSMS](https://github.com/EVtivity/evtivity-csms). The CSMS sets the controller up and sends its budget and updates.

|                           | Universal mode                                                                                             | EVtivity mode                                         |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| CSMS                      | Any OCPP CSMS                                                                                              | EVtivity CSMS with Local Controllers turned on        |
| Setup                     | Admin page                                                                                                 | The CSMS registers the controller and sends its setup |
| Stations allowed          | The layout's stations, else the station list or open admission                                             | The CSMS member list                                  |
| Panel tree                | Entered on the admin page: the full tree with phases                                                       | The delegated panel's subtree, sent by the CSMS       |
| Site budget               | Fixed: the capacity of the top of the local tree                                                           | Sent by the CSMS, following the rest of the site      |
| Controller updates        | Started on the admin page                                                                                  | Sent by the CSMS                                      |
| Server certificate        | From the bootstrap file, or uploaded on the admin page                                                     | From the bootstrap file until the CSMS signs one      |
| Profile 3 stations        | Station client CA, rules and controller certificate uploaded on the admin page, or from the bootstrap file | From the bootstrap file                               |
| Messages the CSMS refuses | Kept; retry and export on the admin page                                                                   | Kept; reported to the CSMS and retried from there     |
| Visible to the CSMS       | Only the stations                                                                                          | The stations and the controller                       |

In both modes, an update installs only when no station charges, with automatic rollback.

## Architecture

### Universal mode

```mermaid
graph LR
    Stations[Charging Stations]
    subgraph LC[Local Controller]
        direction TB
        Relay[Relay]
        Queue[Offline Queue]
        Power[Power Sharing]
        Admin[Admin Page]
    end
    CSMS[Any OCPP CSMS]

    Stations <-->|OCPP| LC
    LC <-->|OCPP, one connection per station| CSMS
```

The controller relays each station on its own connection, so the CSMS sees only the stations. You set the controller up on its admin page.

### EVtivity mode

```mermaid
graph LR
    Stations[Charging Stations]
    subgraph LC[Local Controller]
        direction TB
        Relay[Relay]
        Queue[Offline Queue]
        Power[Power Sharing]
    end
    Links["One connection per station"]
    Own["Own connection:<br/>members, zone and budget,<br/>certificates, updates"]
    EV[EVtivity CSMS]

    Stations <-->|OCPP| LC
    LC <--> Links <--> EV
    LC <--> Own <--> EV
```

The stations are relayed the same way. The controller also keeps its own connection, where the EVtivity CSMS sets it up.

More on the modes, the relay and the safety rules: [How It Works](https://www.evtivity.com/docs/csms/local-controller-how-it-works).

## Features

| Feature             | Description                                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pass-through        | Messages pass between a station and the CSMS unchanged, except CSMS commands that could lift the controller's limit on a station: those are refused, or forwarded rewritten in plain form when allowed |
| Any CSMS            | Universal mode works with any OCPP CSMS. The CSMS sees each station as an ordinary station                                                                                                             |
| Mixed OCPP          | OCPP 1.6, 2.0.1 and 2.1 stations behind one controller                                                                                                                                                 |
| Offline mode        | RFID authorization from the Authorization Cache, and transaction messages queued and replayed in order                                                                                                 |
| Local power sharing | The panel's budget shared among the stations with the EVtivity load management rules, online and offline                                                                                               |
| Limit protection    | CSMS calls that would lift the controller's limit on a station are refused or wait until there is room                                                                                                 |
| Admin page          | Setup, status, refused messages, updates and an audit log in any browser on the site network                                                                                                           |
| Updates             | Controller updates installed when no station charges, with automatic rollback                                                                                                                          |
| Security            | TLS on both sides, security profiles 2 and 3, an encrypted store and keys in encrypted PKCS#8 files                                                                                                    |

A controller holds up to 200 stations.

## Requirements

- A 64-bit gateway (arm64 or x64) with 2 GB RAM and 16 GB industrial-grade eMMC or SSD. SD cards are not supported.
- Linux with glibc 2.34 or newer (Debian 12, Ubuntu 22.04, RHEL 9 or newer), and Ethernet.
- Docker and systemd on the gateway, for the controller and the host update helper in [`docker/updater/`](docker/updater/).
- A DNS name for the controller that the stations reach on the site network.
- Universal mode: any OCPP CSMS. EVtivity mode: an EVtivity CSMS with Local Controllers turned on, on the same version line.

Environment:

- Indoors in the electrical room or charger cabinet, or outdoors only inside an IP54 or higher (NEMA 3R or 4X) enclosure, out of direct sun where possible.
- A gateway rated for the site's temperature inside its enclosure, which runs warmer than the air outside.
- Non-condensing humidity: a heater with a hygrostat and a drain vent in an outdoor enclosure.
- A stable 24 V DC or mains supply.
- The LTE antenna outside a metal enclosure.

The reference gateway: [Hardware](https://www.evtivity.com/docs/csms/local-controller-hardware).

To build from source: Node.js 26.15.0 or later on the 26 line (`.nvmrc`) and npm 11.

## Running the Controller

The controller image is `ghcr.io/evtivity/evtivity-local-controller`. It reads one JSON bootstrap file, named by `LC_BOOTSTRAP_FILE`. Start from [`docker/bootstrap.universal.example.json`](docker/bootstrap.universal.example.json).

| Field           | Description                                                                                                                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity`      | The identity of the controller                                                                                                                                                                                                         |
| `mode`          | `universal` or `evtivity`. Absent: the stored mode, Universal mode on a new store                                                                                                                                                      |
| `csmsUrl`       | The CSMS address, `wss://` only, with `csmsRootCaFile`. EVtivity mode needs it. In Universal mode the admin page can set it                                                                                                            |
| `security`      | EVtivity mode only: profile 2 with the commissioning `password`, or profile 3 with `clientCertificateFile` and `clientKeyFile`                                                                                                         |
| `admin`         | The admin page listener: `host` and `port`                                                                                                                                                                                             |
| `stationListen` | The station port: `host`, `port`, `path` (default `/ocpp`) and optional `publicUrl`                                                                                                                                                    |
| `stationTls`    | `certificateFile` and `keyFile`, optional `clientCaFile`, and an optional RSA pair (`rsaCertificateFile`, `rsaKeyFile`) for stations that offer only the TLS_RSA cipher suites. Give the RSA certificate the keyEncipherment key usage |
| `storeFile`     | The encrypted store (default `/data/lc.db`)                                                                                                                                                                                            |
| `firmwareDir`   | Published firmware files (default `firmware` next to the store file)                                                                                                                                                                   |
| `updates`       | `spoolDir`, the folder shared with the host updater, and `imageRepository` (default `ghcr.io/evtivity/evtivity-local-controller`). Without `updates` the controller refuses every update                                               |
| `keys`          | `provider: "file"` with `passphraseFile`, a container runtime secret, and `storeKeyFile`. Every key file must be encrypted PKCS#8 under that passphrase                                                                                |

With security profile 2 the CSMS can change the password of the controller's own connection (`SetVariables` `SecurityCtrlr.BasicAuthPassword`; **Rotate Credentials** on the controller page of the EVtivity CSMS). The controller keeps the new password in its encrypted store and offers it from the next connection on. It also keeps the last one that worked and the one of the bootstrap file, and tries the next of them when the CSMS refuses one. After a change the bootstrap password no longer works at the CSMS: when the store is lost, set a new password in the CSMS and in the bootstrap file.

Publish the station port and the admin port, and mount the store volume, the key passphrase, the store key and the station certificate. To install controller updates from the CSMS, set up the host update helper: [docker/updater/README.md](docker/updater/README.md).

## Setting Up

Universal mode:

1. Start the controller with a bootstrap file that names no CSMS.
2. Open `https://<gateway>:9443/` in a browser on the site network.
3. Enter the first-run code from the file the controller wrote next to its store, and choose the admin password.
4. Set the CSMS, the stations or the panel layout, and upload the server certificate. A stored panel layout turns power sharing on.
5. A new controller starts with `AuthorizationCache`: an RFID card the CSMS accepted at the site also works while the CSMS is offline. Change `Functions` on the Offline page.
6. Point the stations at the controller. They keep their identity and password at the CSMS.

EVtivity mode:

1. Turn on **Enable Local Controllers** in the CSMS settings and set up the **Local Controller CA**.
2. Register the controller in the CSMS, then start it with its bootstrap file (`mode: "evtivity"`).
3. Add stations as members. Optionally delegate a panel for local power sharing.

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

## Conformance

The controller ships with a black-box conformance suite for the OCA Application Note "Local Controllers in OCPP 2.x" v1.0, in the style of the OCA OCTT: 64 test cases covering every item of the note, run against the released image in EVtivity mode and in Universal mode. Every release publishes the results per mode with its GitHub release. The test cases, the results and how to run it: [Conformance](https://www.evtivity.com/docs/conformance/local-controller-overview).

These results are self-run by EVtivity, not an OCA certification.

## Versioning and Releases

The controller follows the CSMS version line and releases under the same tag as the CSMS release it ships with: controller `v0.1.54` ships with CSMS `v0.1.54`. In EVtivity mode, the controller reports its version in its own BootNotification, and the CSMS checks that it is compatible. Stable images are tagged `X.Y.Z`, `X.Y`, `X`, `latest` and `stable`. Betas are tagged `X.Y.Z-beta.N` and `beta`.

## Security

Report a vulnerability privately as described in [SECURITY.md](SECURITY.md). Do not open a public issue.

## License

Copyright (c) 2026 EVtivity. All rights reserved.

Business Source License 1.1. See [LICENSE](LICENSE) for full terms. For licensing inquiries, contact evtivity@gmail.com.
