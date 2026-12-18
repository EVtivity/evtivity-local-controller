# Admin Page

The controller serves an admin page over HTTPS. In Universal mode you set the controller up there. In EVtivity mode it shows status, held messages and the audit log, and offers the switch to Universal mode.

## Listener

The bootstrap `admin` block sets it:

| Field              | Default                                  | Meaning                                                                        |
| ------------------ | ---------------------------------------- | ------------------------------------------------------------------------------ |
| `enabled`          | `true`                                   | `false` turns the page off                                                     |
| `host`             | `0.0.0.0`                                | The address it listens on. Name the site LAN address to keep it off the uplink |
| `port`             | `9443`                                   | Must differ from the station port and the health port                          |
| `certificateFile`  | the station-facing server certificate    | Its own certificate, with `keyFile`                                            |
| `keyFile`          |                                          | An encrypted PKCS#8 key under the key passphrase                               |
| `firstRunCodeFile` | `admin-first-run-code` next to the store | Where the first-run code goes                                                  |

The page speaks HTTPS only, TLS 1.2 or later. Open the port in the host firewall only toward the site LAN.

## First run

With no admin account, the controller writes a single-use first-run code to `firstRunCodeFile` (mode 0600) and logs only the path. The code expires after 24 hours and a new one comes at the next start. Open the page, enter the code and choose the admin password (at least 12 characters). The file is removed.

Lost the password: restart the controller once with `LC_ADMIN_RESET=1`. It removes the account and writes a new first-run code. This needs access to the gateway.

## Sign-in and sessions

- One account, `admin`. The password is stored as an argon2id hash in the encrypted store.
- The session cookie is `__Host-`, `Secure`, `HttpOnly` and `SameSite=Strict`. It ends after 15 idle minutes, after 8 hours, at a password change and at a restart.
- After 5 failed sign-ins an address waits, from 1 second doubling up to 15 minutes. Many failures from all addresses slow every sign-in.
- Every change is a form POST with a per-session token, from the page's own origin.
- A mode switch and a forced update need the password again.

## Pages (Universal mode)

- **Status**: mode, CSMS, reachability, admitted and connected stations, the zone budget and queued messages.
- **CSMS**: the CSMS URL (`wss://`) and its root CA. Applies after a restart. The bootstrap's CSMS, when it names one, wins.
- **Members**: the station list, or open admission (any station the CSMS accepts, up to 200 at once). With a panel layout, exactly its stations are admitted and open admission is off.
- **Panel Layout**: the panel, its circuits and stations as JSON. The budget is the panel's continuous capacity. **Use Panel Capacity** drops a budget kept from EVtivity mode.
- **Offline**: `AcceptConnectionWithoutAuthentication`, `LocalBootNotificationResponse`, `CredentialsCacheLifeTime` and `OfflineTxForUnknownIdEnabled`.
- **Certificate**: the station-facing server certificate and key. It must match, be valid now and name the `OcppLcUrl` host.
- **Held Messages**: transaction messages the CSMS refused. Retry or export them. They are never deleted.
- **Updates**: an image `repository@sha256:digest` for the host update helper, installed when no station charges.
- **Mode**: switch modes. The controller restarts once no station charges, or at once when you force it.
- **Audit Log**: the newest 10000 sign-ins and changes. The row is written before the change applies.

## Panel layout format

```json
{
  "strategy": "equal_share",
  "root": {
    "name": "Main panel",
    "phases": 3,
    "voltageV": 230,
    "breakerRatingAmps": 100,
    "continuousLoadPercent": 80,
    "safetyMarginKw": 0,
    "unmanagedLoadKw": 0,
    "circuits": [
      {
        "id": "c1",
        "name": "Circuit 1",
        "breakerRatingAmps": 63,
        "stations": [
          {
            "stationId": "CS01",
            "maxPowerKw": 22,
            "minPowerKw": 0,
            "loadPriority": 5,
            "rateUnit": "A",
            "evses": [{ "evseNumber": 1, "kind": "ac", "ratingA": 32 }]
          }
        ],
        "circuits": []
      }
    ]
  }
}
```

- `strategy`: `equal_share` or `priority_based`.
- `phases`: 1 or 3. `voltageV`: the phase to neutral voltage (three-phase) or the panel voltage.
- `continuousLoadPercent`: 50 to 100, default 80. A capacity is the breaker at this share.
- Circuits take the panel's voltage and phases and may nest. A station sits on one circuit.
- A stored layout cannot be removed from the page in this version.
