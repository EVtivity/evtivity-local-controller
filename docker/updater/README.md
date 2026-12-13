# Updater (skeleton)

The updater is a host service outside the LC container (plan 7.1, D7, F2). It receives the
`UpdateFirmware` request from the LC over a local socket, verifies the image signature with
cosign against the pinned identity and issuer (F26), pulls the image by digest, swaps the
running container and rolls back when the new image does not reach an Accepted
BootNotification within 10 minutes (F6). It reports each step as a `FirmwareStatusNotification`.

The update itself arrives with plan task 6.2. Until then the service (no arguments) refuses to run and the
systemd unit is not installed anywhere.

- `evtivity-lc-updater.service`: systemd unit.
- `evtivity-lc-updater.sh`: the service entry point.
- `evtivity-lc-updater.test.sh`: checks the service refuses to run and the `health` check.

`evtivity-lc-updater.sh health <container>` is real now: the rollback check of F6 reads the container runtime's health status, which the image HEALTHCHECK sets from the loopback-only `GET /healthz` (own BootNotification Accepted, station port listening).
