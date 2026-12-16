# Controller software updates, resets and published station firmware

## Updating the controller software

The CSMS sends a controller software update as the OCPP `UpdateFirmware` on the controller's own connection. The location names the image by digest (`ghcr.io/evtivity/evtivity-local-controller@sha256:<digest>`). Images are not signed: the configured repository and the digest are the protection.

- The controller refuses a request whose location is not a digest of the configured repository (`LC_IMAGE_REPOSITORY` on the updater, the bootstrap `updates.imageRepository` on the controller; default `ghcr.io/evtivity/evtivity-local-controller`). A signing certificate or signature in the request is ignored.
- The host updater (`docker/updater/`) checks the location again, pulls the image by digest and checks that the container runtime holds exactly that digest. It never installs an image that fails a check.
- The install waits while any member charges (`InstallScheduled`). A member counts as charging when the controller saw a session start that has not ended, or when its last reported connector status is in use. To install anyway, the operator forces the update in the CSMS (Install Even While Sessions Run).
- The updater restarts the controller with the new image. When the new controller is not healthy within 10 minutes (its own BootNotification Accepted and its station port listening), the updater starts the previous image again and reports `InstallVerificationFailed`.

Install on the gateway:

1. Copy `evtivity-lc-updater.sh` to `/usr/local/lib/evtivity-lc/`, the `.service`, `.path` and `.timer` units to `/etc/systemd/system/`, and `50-evtivity-lc-updater.rules` to `/etc/polkit-1/rules.d/`. The host needs `jq`.
2. Create the group that shares the spool, `groupadd --gid 2550 evtivity-lc` (the example `evtivity-lc.service` adds gid 2550 to the container), and the system user `evtivity-lc-updater` in the groups `docker` (root-equivalent) and `evtivity-lc`. The updater runs as that user, keeps its state and the image file in `/var/lib/evtivity-lc-updater` (mode 0700, created by systemd), and may restart only `evtivity-lc.service`. The units drive Docker as shown; a rootless Podman setup needs its own unit pair and is not covered here.
3. Run the controller with `evtivity-lc.service` (or an equivalent unit) that reads its image from `/var/lib/evtivity-lc-updater/image.env` (`LC_IMAGE=<repository>@sha256:<digest>`). Pin it by digest: the updater refuses to install when the running image is not a digest of the repository, because it could not roll back to it.
4. Create the spool as a setgid folder of the shared group: `install -d -o evtivity-lc-updater -g evtivity-lc -m 2770 /var/lib/evtivity-lc/updates`. Files created in it take the group `evtivity-lc`: the controller (uid 1000, with gid 2550 added) writes `request.json` and `install.json` with mode 0640, and the updater writes `status.jsonl` with mode 0640, so each side reads the other's files and nobody else does. Mount it into the controller at the bootstrap `updates.spoolDir` and set that field. Never mount `/var/lib/evtivity-lc-updater` into the controller.
5. Optional settings go in `/etc/evtivity-lc/updater.env` (`updater.env.example`).
6. `systemctl enable --now evtivity-lc-updater.path evtivity-lc-updater.timer`.

The spool is untrusted: the updater refuses to run when a spool file is a symlink, installs only the image it verified (never a location rewritten later), and keeps its progress and the rollback image in its private folder.

## Resetting the Local Controller

`Reset` with type `OnIdle` restarts at once when no member charges, else answers `Scheduled` and restarts after the last session ends. `Immediate` restarts at once. A restart closes the members' CSMS connections for its duration; the stations keep their current limits.

## Station firmware

Member stations get their firmware updates from the CSMS unchanged: the controller relays `UpdateFirmware` and the station's `FirmwareStatusNotification` byte for byte, and the station applies its own rules.

`PublishFirmware` makes the controller download a file (http or https), check its MD5 checksum and serve it over its station port's TLS at `https://<controller host>:<station port>/firmware/<md5>/<file name>`. The controller keeps at most four published files and removes the oldest one no station is downloading when a fifth arrives. `UnpublishFirmware` answers `DownloadOngoing` while a station still downloads the file.
