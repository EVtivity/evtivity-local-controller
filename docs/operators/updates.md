# Updates, resets and published firmware

## Updating the Local Controller

The CSMS sends `UpdateFirmware` on the controller's own connection. The location names the image by digest (`ghcr.io/evtivity/evtivity-local-controller@sha256:<digest>`), and the request carries the signing certificate and signature from the release's cosign bundle.

- The controller refuses a request without a signature, with a signing certificate that is not the release workflow's (`InvalidCertificate`), or with a location outside the configured repository.
- The host updater (`docker/updater/`) pulls the image, checks that its digest matches and verifies the cosign signature against the release workflow identity and the GitHub Actions issuer. It never installs an image that fails a check.
- The install waits while any member charges (`InstallScheduled`). A member counts as charging when the controller saw a session start that has not ended, or when its last reported connector status is in use. To install anyway, the operator forces the update in the CSMS (Install Even While Sessions Run).
- The updater restarts the controller with the new image. When the new controller is not healthy within 10 minutes (its own BootNotification Accepted and its station port listening), the updater starts the previous image again and reports `InstallVerificationFailed`.

Install on the gateway:

1. Copy `evtivity-lc-updater.sh` to `/usr/local/lib/evtivity-lc/`, and the `.service`, `.path` and `.timer` units to `/etc/systemd/system/`. The host needs `jq` and `cosign`.
2. Run the controller with `evtivity-lc.service` (or an equivalent unit) that reads its image from `/etc/evtivity-lc/image.env` (`LC_IMAGE=<image>@sha256:<digest>`).
3. Create `/var/lib/evtivity-lc/updates`, owned by the controller's user (uid 1000 in the image), mount it into the controller at the bootstrap `updates.spoolDir`, and set that field.
4. Optional settings go in `/etc/evtivity-lc/updater.env` (`updater.env.example`).
5. `systemctl enable --now evtivity-lc-updater.path evtivity-lc-updater.timer`.

## Resetting the Local Controller

`Reset` with type `OnIdle` restarts at once when no member charges, else answers `Scheduled` and restarts after the last session ends. `Immediate` restarts at once. A restart closes the members' CSMS connections for its duration; the stations keep their current limits.

## Firmware for the stations

Member stations get their firmware updates from the CSMS unchanged: the controller relays `UpdateFirmware` and the station's `FirmwareStatusNotification` byte for byte, and the station applies its own rules.

`PublishFirmware` makes the controller download a file (http or https), check its MD5 checksum and serve it over its station port's TLS at `https://<controller host>:<station port>/firmware/<md5>/<file name>`. The controller keeps at most four published files and removes the oldest one no station is downloading when a fifth arrives. `UnpublishFirmware` answers `DownloadOngoing` while a station still downloads the file.
