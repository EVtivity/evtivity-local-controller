# Updater

The updater is a host service outside the controller container. It reads the update the controller writes to the shared update folder and pulls the image by digest from the pinned repository. It checks that the runtime holds exactly that digest; images are not signed. It installs the image only after the controller allows it: no member charges, or the operator forced the update. The new image stays as soon as it is healthy: the controller works by itself, whatever the CSMS does. When it is not healthy within 10 minutes, the previous image comes back. Only time in which the host was on counts. An image that cannot use the store goes back at once. It writes each step to `status.jsonl`, which the running controller forwards as `FirmwareStatusNotification`.

The update folder is untrusted input. The updater's state, the verified image and the rollback image live in its private `/var/lib/evtivity-lc-updater`. Symlinks in the update folder are refused, and the updater runs as the unprivileged user `evtivity-lc-updater`.

- `evtivity-lc-updater.sh run`: one pass over the update folder (the systemd service).
- `evtivity-lc-updater.sh health <container>`: the container runtime's health status of the controller (the image HEALTHCHECK: the store is open, and the station port and the admin page listen). Images before 0.1.57 also need the CSMS in EVtivity mode.
- `evtivity-lc-updater.service`, `.path`, `.timer`: the oneshot service, started when the controller writes to the update folder and every 30 seconds as a backstop.
- `evtivity-lc.service`: an example unit that runs the controller from the image in `/var/lib/evtivity-lc-updater/image.env`.
- `50-evtivity-lc-updater.rules`: the polkit rule that lets the updater user restart that unit and nothing else.
- `updater.env.example`: the optional settings.
- `evtivity-lc-updater.test.sh`: the shell test with a fake runtime, systemctl and clock.

## Update the script on a gateway

The controller never replaces this script. After an update to controller 0.1.57 or newer, replace it once on each gateway:

```bash
sudo install -m 755 evtivity-lc-updater.sh /usr/local/lib/evtivity-lc/evtivity-lc-updater.sh
```

The units, the settings and the folders stay as they are. An older script keeps working with newer images, and this script with older images. What each part brings:

| Fix                                                                          | Comes with the image | Needs the new script |
| ---------------------------------------------------------------------------- | -------------------- | -------------------- |
| An outage of the CSMS takes no good image back                               | Yes                  |                      |
| The previous image finds its store, and the messages of the newer one go out | Yes                  |                      |
| A gateway that was off, or a clock that jumps, takes no good image back      |                      | Yes                  |
| An image that cannot use the store goes back at once, not after 10 minutes   |                      | Yes                  |

The previous image must be 0.1.57 or newer to find its store again after a newer image changed the store format. So install 0.1.57 before a later release that changes the format.

## The store

A new image that changes the store format copies the store first, beside it (`store-snapshot-schema-<n>`). There must be room for one copy, else the image does not start and the previous one comes back. When the previous image starts again within 30 minutes, it puts the copy back. The newer store stays in a folder `store-set-aside-<time>`, and its waiting messages go to the CSMS. The admin page and a security event name the folder. After 30 minutes the copy is deleted: an older image installed later never brings an old store back.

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
7. Start the controller and the updater, and have both start again after a reboot. When a container started with `docker run` still runs, remove it first (`docker rm -f local-controller`): it holds the same ports.

   ```bash
   systemctl daemon-reload
   systemctl enable --now evtivity-lc.service
   systemctl enable --now evtivity-lc-updater.path evtivity-lc-updater.timer
   ```

The updater refuses to run when a file in the update folder is a symlink, installs only the image it verified (never a location rewritten later), and keeps its progress and the rollback image in its private folder.
