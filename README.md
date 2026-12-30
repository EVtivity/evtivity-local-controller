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
| Profile 3 stations        | Station client CA, rules and controller certificate uploaded on the admin page, or from the bootstrap file | From the CSMS, and from the bootstrap file            |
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

The controller is released as a container image. Packages that run it without Docker are in preparation: [`packaging/`](packaging/) holds their sources, and no release carries them yet.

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

Everything the CSMS gave the controller (passwords, certificates, root certificates, the authorities of the stations) belongs to that CSMS. When you change the address of the CSMS or the identity of the controller, or switch to Universal mode, the controller signs in with the bootstrap file at the next start and holds back the messages that wait for the CSMS before. If the change was an error, correct it: at the next start the controller uses that data again and sends the messages. Only the list of station authorities is not used again: until the CSMS sends the new one, stations with a certificate wait. Stations with a password do not. The controller keeps the sign-in of one other CSMS it was connected to and gives it to nobody else. A new setup code deletes the passwords and certificates. The messages stay under **Refused Messages** on the admin page. When you change only the CSMS root CA file, the controller keeps its password and its certificate and forgets the root certificates and authorities, which the CSMS sends again.

### Prepare the Files

Run these commands on the gateway. They need OpenSSL. The full guide, with the certificate of the CSMS and troubleshooting: [Prepare the Gateway](https://www.evtivity.com/docs/csms/local-controller-gateway).

1. Create the folders. Only you can open them:

```bash
mkdir -p ~/local-controller/config ~/local-controller/secrets ~/local-controller/data
chmod 700 ~/local-controller ~/local-controller/*
cd ~/local-controller
```

2. Create the passphrase that opens every key file, and the store key that encrypts the store. Keep a copy of both in a safe place: without them the store cannot be opened.

```bash
openssl rand -base64 32 > secrets/lc_key_passphrase
chmod 600 secrets/lc_key_passphrase
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 \
  -aes256 -pass file:secrets/lc_key_passphrase -out config/store.p8
```

3. Create a certificate authority (CA) for the site, unless you have one. OpenSSL asks you to choose a passphrase for its key. Keep `site-ca.key` off the gateway afterwards.

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
  -keyout site-ca.key -out site-ca.crt -days 3650 \
  -subj "/O=Example CPO/CN=Example Site CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
```

4. Create the server certificate with the DNS name of the controller. The stations check it, so they must trust the CA that signed it.

```bash
LC_NAME=lc01.site.example
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 \
  -aes256 -pass file:secrets/lc_key_passphrase -out config/lc-server.p8
openssl req -new -key config/lc-server.p8 -passin file:secrets/lc_key_passphrase \
  -subj "/CN=$LC_NAME" -out lc-server.csr
printf "subjectAltName=DNS:$LC_NAME\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n" > lc-server.ext
openssl x509 -req -in lc-server.csr -CA site-ca.crt -CAkey site-ca.key \
  -CAcreateserial -days 365 -sha256 -extfile lc-server.ext -out config/lc-server.crt
```

5. Write `config/bootstrap.json`. For Universal mode, take the example file, set `identity` and `publicUrl`, and remove `updates` when you do not install the update helper. For EVtivity mode, use this file. Save the certificate of the CA that signed the CSMS server certificate as `config/csms-root-ca.crt`:

```json
{
  "identity": "LC-DEPOT-01",
  "mode": "evtivity",
  "csmsUrl": "wss://csms.example.com:8443",
  "csmsRootCaFile": "/config/csms-root-ca.crt",
  "security": { "profile": 2, "password": "<commissioning password>" },
  "stationListen": {
    "host": "0.0.0.0",
    "port": 8443,
    "publicUrl": "wss://lc01.site.example:8443/ocpp"
  },
  "stationTls": { "certificateFile": "/config/lc-server.crt", "keyFile": "/config/lc-server.p8" },
  "storeFile": "/data/lc.db",
  "keys": {
    "provider": "file",
    "passphraseFile": "/run/secrets/lc_key_passphrase",
    "storeKeyFile": "/config/store.p8"
  }
}
```

### Start the Container

The container runs as uid 1000. That user must be able to read `config` and `secrets` and write to `data`, so the first command hands the folders to it. In EVtivity mode, leave out `-p 9443:9443`: the admin page is closed there unless the bootstrap file has an `admin` part.

```bash
sudo chown -R 1000:1000 config secrets data
docker run -d --name local-controller --restart unless-stopped \
  -p 8443:8443 -p 9443:9443 \
  -v "$PWD/config:/config:ro" -v "$PWD/data:/data" -v "$PWD/secrets:/run/secrets:ro" \
  -e LC_BOOTSTRAP_FILE=/config/bootstrap.json \
  ghcr.io/evtivity/evtivity-local-controller:latest
```

Read the log with `docker logs --tail 50 local-controller`. Restart with `docker restart local-controller`.

To install controller updates from the CSMS or the admin page, set up the host update helper instead of `docker run`: [docker/updater/README.md](docker/updater/README.md). Its [example systemd unit](docker/updater/evtivity-lc.service) starts the same container.

To try the controller without a charger, see [Try It Without a Charger](https://www.evtivity.com/docs/csms/local-controller-try).

## Setting Up

Universal mode:

1. Start the controller with a bootstrap file that names no CSMS.
2. Open `https://<gateway>:9443/` in a browser on the site network. Use the name the stations use, since a container does not know the name of its host.
3. Read the first-run code with `sudo cat data/admin-first-run-code`, enter it, and choose the admin password.
4. The page guides you through the rest: the CSMS, the certificate for the stations and the stations. Then set the panel layout on its own page to share the power.
5. A new controller starts with `AuthorizationCache`: an RFID card the CSMS accepted at the site also works while the CSMS is offline. Change `Functions` on the Offline page.
6. Point the stations at the controller. They keep their identity and password at the CSMS.

EVtivity mode:

1. Turn on **Enable Local Controllers** in the CSMS settings and set up the **Local Controller CA**.
2. Register the controller in the CSMS. Create a setup code on its page, start the controller with a bootstrap file that names no `mode` and no CSMS, open its admin page and enter the code. Or start it with a complete bootstrap file (`mode: "evtivity"`).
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

The controller ships with a black-box conformance suite for the OCA Application Note "Local Controllers in OCPP 2.x" v1.0, in the style of the OCA OCTT: 64 test cases covering every item of the note, run against a released image in EVtivity mode and in Universal mode. The results of a run are attached to its GitHub release. The test cases, the results and how to run it: [Conformance](https://www.evtivity.com/docs/conformance/local-controller-overview).

These results are self-run by EVtivity, not an OCA certification.

## Versioning and Releases

The controller follows the CSMS version line and releases under the same tag as the CSMS release it ships with: controller `v0.1.55` ships with CSMS `v0.1.55`. In EVtivity mode, the controller reports its version in its own BootNotification, and the CSMS checks that it is compatible. Stable images are tagged `X.Y.Z`, `X.Y`, `X`, `latest` and `stable`. A beta image is tagged `X.Y.Z-beta.N`, and `beta` names the newest one. Without a published beta the `beta` tag does not exist: use `latest`.

## Security

Report a vulnerability privately as described in [SECURITY.md](SECURITY.md). Do not open a public issue.

## License

Copyright (c) 2026-2027 EVtivity. All rights reserved.

Business Source License 1.1. See [LICENSE](LICENSE) for full terms. For licensing inquiries, contact evtivity@gmail.com.
