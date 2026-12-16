# Updater

The updater is a host service outside the LC container (plan 7.1, D7, F2; safety spec 10.7). It reads the update the LC writes to the shared spool folder, pulls the image by digest from the pinned repository, checks the runtime holds exactly that digest (images are not signed, docs/decisions.md LCD-74), installs it only after the LC allows it (no member charging, or the operator forced it), and rolls back when the new image does not become healthy within 10 minutes (F6). It writes each step to `status.jsonl`, which the running LC forwards as `FirmwareStatusNotification`. The spool is untrusted input: the updater's state, the verified image and the rollback image live in its private `/var/lib/evtivity-lc-updater`, symlinks in the spool are refused, and it runs as the unprivileged user `evtivity-lc-updater` (docs/decisions.md LCD-67).

- `evtivity-lc-updater.sh run`: one pass over the spool (the systemd service).
- `evtivity-lc-updater.sh health <container>`: the container runtime's health status of the LC (the image HEALTHCHECK: own BootNotification Accepted and the station port listening).
- `evtivity-lc-updater.service`, `.path`, `.timer`: the oneshot service, started when the LC writes to the spool and every 30 seconds as a backstop.
- `evtivity-lc.service`: an example unit that runs the LC from the image in `/var/lib/evtivity-lc-updater/image.env`.
- `50-evtivity-lc-updater.rules`: the polkit rule that lets the updater user restart that unit and nothing else.
- `updater.env.example`: the optional settings.
- `evtivity-lc-updater.test.sh`: the shell test with a fake runtime, systemctl and clock.

Install steps: `docs/operators/updates.md`.
