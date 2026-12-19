# Admin Page

The controller serves an admin page over HTTPS. In Universal mode you set the controller up there. In EVtivity mode it shows status, held messages and the audit log, and offers the switch to Universal mode.

## Listener

The bootstrap `admin` block sets it:

| Field              | Default                                  | Meaning                                                                                                                                            |
| ------------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`          | `true`                                   | `false` turns the page off                                                                                                                         |
| `host`             | `0.0.0.0`                                | The address it listens on. Name the site LAN address to keep it off the uplink. EVtivity mode without an `admin` block listens on `127.0.0.1` only |
| `port`             | `9443`                                   | Must differ from the station port and the health port                                                                                              |
| `certificateFile`  | the station-facing server certificate    | Its own certificate, with `keyFile`                                                                                                                |
| `keyFile`          |                                          | An encrypted PKCS#8 key under the key passphrase                                                                                                   |
| `firstRunCodeFile` | `admin-first-run-code` next to the store | Where the first-run code goes                                                                                                                      |

The page speaks HTTPS only, TLS 1.2 or later. Open the port in the host firewall only toward the site LAN.

## A minimal Universal mode bootstrap

[`docker/bootstrap.universal.example.json`](../../docker/bootstrap.universal.example.json) names no CSMS: the admin page sets it. Publish the station port and the admin port, mount the store volume, the key passphrase secret, the store key and the station certificate, and start the container with `LC_BOOTSTRAP_FILE` pointing at the file. The native packages' `setup --universal` comes with the native installers.

## First run

With no admin account, the controller writes a single-use first-run code to `firstRunCodeFile` (mode 0600) and logs only the path. The code expires after 24 hours and a new one comes at the next start. Open the page, enter the code and choose the admin password (at least 12 characters). The file is removed.

Lost the password: restart the controller with `LC_ADMIN_RESET` set to a value it has not seen before (for example the date). It removes the account, writes an audit row and a new first-run code. A value left in the environment does nothing on later starts. This needs access to the gateway.

## Sign-in and sessions

- One account, `admin`. The password is stored as an argon2id hash in the encrypted store.
- The session cookie is `__Host-`, `Secure`, `HttpOnly` and `SameSite=Strict`. It ends after 15 idle minutes, after 8 hours, at a password change and at a restart.
- After 5 failed sign-ins an address waits, from 1 second doubling up to 15 minutes. Many failures from all addresses slow every sign-in.
- Every change is a form POST with a per-session token, from the page's own origin.
- Every removal from the panel layout asks for a confirmation checkbox first; the controller refuses the removal without it.
- The page loads only its own stylesheet and the EVtivity logo, from the same origin. It runs no script.
- A mode switch, an update, a CSMS change and a certificate upload need the password again.

## Pages (Universal mode)

- **Status**: a summary (mode, the CSMS online or offline with its queued messages, connected of admitted stations, power sharing on or off with the zone budget) above the full detail table.
- **CSMS**: the CSMS URL (`wss://`) and its root CA. Applies after a restart. The bootstrap's CSMS, when it names one, wins.
- **Members**: the station list, or open admission (any station the CSMS accepts, up to 200 at once). With a panel layout, exactly its stations are admitted and open admission is off.
- **Panel Layout**: the electrical tree, edited node by node: a service transformer or a panel on top, sub-panels, circuits and stations. The budget is the top node's continuous capacity. Every edit is kept as a draft; a draft that forms a valid layout replaces the one in use. A stored layout turns power sharing on. **Remove Layout** (confirmed with a checkbox on the page) turns it off and holds every station at 0 kW until you store a new layout or turn on open admission; the controller never releases a station to its full rating by itself. **Use Top Node Capacity** drops a budget kept from EVtivity mode. JSON import and export are on the same page.
- **Offline**: `Functions`, `AcceptConnectionWithoutAuthentication`, `LocalBootNotificationResponse`, `CredentialsCacheLifeTime` and `OfflineTxForUnknownIdEnabled`. `Functions` is `Proxy` on a new store: the controller only relays, with no offline RFID authorization. Add `AuthorizationCache` or `LocalAuthorizationList` here. `LocalLoadBalancing` follows the panel layout: storing a layout adds it in place of `Proxy`, it stays while a removed layout holds the stations at 0 kW, and open admission after a removed layout takes it out. The page refuses to add or remove it by hand.
- **Certificate**: the station-facing server certificate and key. It must match, be valid now and name the `OcppLcUrl` host.
- **Held Messages**: transaction messages the CSMS refused. Retry or export them. They are never deleted.
- **Updates**: an image `repository@sha256:digest` for the host update helper, installed when no station charges. No CSMS hears the controller's own update in Universal mode: the controller logs each status.
- **Mode**: switch modes. The controller restarts once no station charges, or at once when you force it.
- **Audit Log**: the newest 10000 sign-ins and changes, each written before the change applies, and apart from them the newest 2000 failed sign-ins, one row per address every 10 minutes.

## Panel layout format

The JSON import and export use this form.

```json
{
  "strategy": "equal_share",
  "root": {
    "type": "transformer",
    "id": "tx",
    "name": "Service transformer",
    "ratedKva": 150,
    "powerFactor": 0.95,
    "loadingLimitPercent": 100,
    "phases": 3,
    "voltageV": 230,
    "children": [
      {
        "type": "panel",
        "id": "p1",
        "name": "Garage panel",
        "breakerRatingAmps": 125,
        "continuousLoadPercent": 80,
        "perPhaseCapacityKw": 20,
        "children": [
          {
            "type": "circuit",
            "id": "c1",
            "name": "Row A",
            "breakerRatingAmps": 63,
            "phaseConnections": "L1L2L3",
            "stations": [
              {
                "stationId": "CS01",
                "maxPowerKw": 22,
                "minPowerKw": 0,
                "loadPriority": 5,
                "rateUnit": "A",
                "evses": [{ "evseNumber": 1, "kind": "ac", "ratingA": 32 }]
              }
            ]
          }
        ]
      },
      {
        "type": "panel",
        "id": "p2",
        "name": "Office panel",
        "phases": 1,
        "phaseConnections": "L2",
        "breakerRatingAmps": 40,
        "children": []
      }
    ]
  }
}
```

- The top node is a `transformer` (service) or a `panel`. A transformer feeds panels; a panel feeds sub-panels and circuits; stations sit on circuits.
- A transformer's capacity is kVA x power factor x loading limit. A panel's or circuit's is its breaker at its `continuousLoadPercent` (50 to 100, default 80) on its phases.
- `phases`: 1 or 3. `voltageV`: phase to neutral (three-phase) or the panel voltage. A sub-panel or circuit takes its parent's when left out.
- `phaseConnections`: on a circuit, the panel phases it uses (`L1`, `L1L2`, `L1L2L3`, ...). On a single-phase sub-panel of a three-phase parent, the parent phases that feed it.
- `perPhaseCapacityKw`: a lower per-phase limit than a third of a three-phase node's capacity.
- Ids are lower-case letters, digits and hyphens, unique in the layout.
