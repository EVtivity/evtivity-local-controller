# Updater

The updater is a host service outside the controller container. It reads the update the controller writes to the shared update folder and pulls the image by digest from the pinned repository. It checks that the runtime holds exactly that digest; images are not signed. It installs the image only after the controller allows it: no member charges, or the operator forced the update. It rolls back when the new image does not become healthy within 10 minutes. It writes each step to `status.jsonl`, which the running controller forwards as `FirmwareStatusNotification`.

The update folder is untrusted input. The updater's state, the verified image and the rollback image live in its private `/var/lib/evtivity-lc-updater`. Symlinks in the update folder are refused, and the updater runs as the unprivileged user `evtivity-lc-updater`.

- `evtivity-lc-updater.sh run`: one pass over the update folder (the systemd service).
- `evtivity-lc-updater.sh health <container>`: the container runtime's health status of the controller (the image HEALTHCHECK: the station port listens and, in EVtivity mode, the CSMS accepted the controller's BootNotification).
- `evtivity-lc-updater.service`, `.path`, `.timer`: the oneshot service, started when the controller writes to the update folder and every 30 seconds as a backstop.
- `evtivity-lc.service`: an example unit that runs the controller from the image in `/var/lib/evtivity-lc-updater/image.env`.
- `50-evtivity-lc-updater.rules`: the polkit rule that lets the updater user restart that unit and nothing else.
- `updater.env.example`: the optional settings.
- `evtivity-lc-updater.test.sh`: the shell test with a fake runtime, systemctl and clock.

## Install

Install on the gateway:

1. Copy `evtivity-lc-updater.sh` to `/usr/local/lib/evtivity-lc/`, the `.service`, `.path` and `.timer` units to `/etc/systemd/system/`, and `50-evtivity-lc-updater.rules` to `/etc/polkit-1/rules.d/`. The host needs `jq`.
2. Create the group that shares the update folder, `groupadd --gid 2550 evtivity-lc` (the example `evtivity-lc.service` adds gid 2550 to the container), and the system user `evtivity-lc-updater` in the groups `docker` (root-equivalent) and `evtivity-lc`. The updater runs as that user, keeps its state and the image file in `/var/lib/evtivity-lc-updater` (mode 0700, created by systemd), and may restart only `evtivity-lc.service`. The units drive Docker as shown; a rootless Podman setup needs its own unit pair and is not covered here.
3. Prepare the folders `evtivity-lc.service` mounts. The container runs as uid 1000, and that user must be able to read or write them:

   | Gateway                        | Container      | Content                                                                                                                                                                  | Access of uid 1000 |
   | ------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
   | `/etc/evtivity-lc/config`      | `/config`      | `bootstrap.json` ([example](../bootstrap.universal.example.json)), the store key and the station certificate and key; in EVtivity mode also the CSMS root CA certificate | Read               |
   | `/run/evtivity-lc/secrets`     | `/run/secrets` | `lc_key_passphrase`. `/run` is empty after a reboot: write the file again before the unit starts                                                                         | Read               |
   | `/var/lib/evtivity-lc/data`    | `/data`        | The encrypted store                                                                                                                                                      | Read and write     |
   | `/var/lib/evtivity-lc/updates` | `/updates`     | The update folder of step 5                                                                                                                                              | Through gid 2550   |

4. Run the controller with `evtivity-lc.service` (or an equivalent unit) that reads its image from `/var/lib/evtivity-lc-updater/image.env` (`LC_IMAGE=<repository>@sha256:<digest>`). Pin it by digest: the updater refuses to install when the running image is not a digest of the repository, because it could not roll back to it. The unit publishes the station port 8443 and the admin page port 9443, which Universal mode needs for its setup.
5. Create the update folder as a setgid folder of the shared group: `install -d -o evtivity-lc-updater -g evtivity-lc -m 2770 /var/lib/evtivity-lc/updates`. Files created in it take the group `evtivity-lc`: the controller (uid 1000, with gid 2550 added) writes `request.json` and `install.json` with mode 0640, and the updater writes `status.jsonl` with mode 0640, so each side reads the other's files and nobody else does. Mount it into the controller at the bootstrap `updates.spoolDir` and set that field. The controller refuses an update while it cannot use this folder. Never mount `/var/lib/evtivity-lc-updater` into the controller.
6. Optional settings go in `/etc/evtivity-lc/updater.env` (`updater.env.example`).
7. `systemctl enable --now evtivity-lc-updater.path evtivity-lc-updater.timer`.

The updater refuses to run when a file in the update folder is a symlink, installs only the image it verified (never a location rewritten later), and keeps its progress and the rollback image in its private folder.
