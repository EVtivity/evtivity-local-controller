# Updater

The updater is a host service outside the LC container (plan 7.1, D7, F2; safety spec 10.7). It reads the update the LC writes to the shared spool folder, pulls the image by digest from the pinned repository, checks the runtime holds exactly that digest (images are not signed, LCD-74), installs it only after the LC allows it (no member charging, or the operator forced it), and rolls back when the new image does not become healthy within 10 minutes (F6). It writes each step to `status.jsonl`, which the running LC forwards as `FirmwareStatusNotification`. The spool is untrusted input: the updater's state, the verified image and the rollback image live in its private `/var/lib/evtivity-lc-updater`, symlinks in the spool are refused, and it runs as the unprivileged user `evtivity-lc-updater` (LCD-67).

- `evtivity-lc-updater.sh run`: one pass over the spool (the systemd service).
- `evtivity-lc-updater.sh health <container>`: the container runtime's health status of the LC (the image HEALTHCHECK: own BootNotification Accepted and the station port listening).
- `evtivity-lc-updater.service`, `.path`, `.timer`: the oneshot service, started when the LC writes to the spool and every 30 seconds as a backstop.
- `evtivity-lc.service`: an example unit that runs the LC from the image in `/var/lib/evtivity-lc-updater/image.env`.
- `50-evtivity-lc-updater.rules`: the polkit rule that lets the updater user restart that unit and nothing else.
- `updater.env.example`: the optional settings.
- `evtivity-lc-updater.test.sh`: the shell test with a fake runtime, systemctl and clock.

## Install

Install on the gateway:

1. Copy `evtivity-lc-updater.sh` to `/usr/local/lib/evtivity-lc/`, the `.service`, `.path` and `.timer` units to `/etc/systemd/system/`, and `50-evtivity-lc-updater.rules` to `/etc/polkit-1/rules.d/`. The host needs `jq`.
2. Create the group that shares the spool, `groupadd --gid 2550 evtivity-lc` (the example `evtivity-lc.service` adds gid 2550 to the container), and the system user `evtivity-lc-updater` in the groups `docker` (root-equivalent) and `evtivity-lc`. The updater runs as that user, keeps its state and the image file in `/var/lib/evtivity-lc-updater` (mode 0700, created by systemd), and may restart only `evtivity-lc.service`. The units drive Docker as shown; a rootless Podman setup needs its own unit pair and is not covered here.
3. Run the controller with `evtivity-lc.service` (or an equivalent unit) that reads its image from `/var/lib/evtivity-lc-updater/image.env` (`LC_IMAGE=<repository>@sha256:<digest>`). Pin it by digest: the updater refuses to install when the running image is not a digest of the repository, because it could not roll back to it.
4. Create the spool as a setgid folder of the shared group: `install -d -o evtivity-lc-updater -g evtivity-lc -m 2770 /var/lib/evtivity-lc/updates`. Files created in it take the group `evtivity-lc`: the controller (uid 1000, with gid 2550 added) writes `request.json` and `install.json` with mode 0640, and the updater writes `status.jsonl` with mode 0640, so each side reads the other's files and nobody else does. Mount it into the controller at the bootstrap `updates.spoolDir` and set that field. Never mount `/var/lib/evtivity-lc-updater` into the controller.
5. Optional settings go in `/etc/evtivity-lc/updater.env` (`updater.env.example`).
6. `systemctl enable --now evtivity-lc-updater.path evtivity-lc-updater.timer`.

The spool is untrusted: the updater refuses to run when a spool file is a symlink, installs only the image it verified (never a location rewritten later), and keeps its progress and the rollback image in its private folder.
