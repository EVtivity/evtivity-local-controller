#!/usr/bin/env bash
# Runs the host updater (docker/updater/evtivity-lc-updater.sh) against real images of this checkout
# and against the last release, with a real store. Needs Docker, git, jq and the last release image;
# nothing is installed on the host. The service manager and the registry are stand-ins: "systemctl
# restart" starts the container, and each image has a made-up digest of the pinned repository.
#
# Usage: test/smoke/updater-smoke.sh [release image]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
released="${1:-ghcr.io/evtivity/evtivity-local-controller:0.1.56}"
script="$PWD/docker/updater/evtivity-lc-updater.sh"
name=lc-updater-smoke
work="$PWD/.updater-smoke"
repo=ghcr.io/evtivity/evtivity-local-controller
fail() { echo "FAIL $*"; docker logs --tail 20 "$name" 2>&1 | cut -c1-300 || true; exit 1; }
step() { echo "  $1"; }
cleanup() {
  docker rm -f "$name" > /dev/null 2>&1 || true
  for t in base ok broken; do docker rmi "$name:$t" > /dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT
cleanup
mkdir -p "$work/bin"

ref() { printf '%s@sha256:%s\n' "$repo" "$(printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1)"; }
# digest reference, image the stand-in runs for it
images() {
  for t in base ok broken; do echo "$(ref "$t") $name:$t"; done
  echo "$(ref released) $released"
}
docker build -q -t "$name:base" -f docker/Dockerfile . > /dev/null
# Two images with a newer store format: one that works, one that says it does not run.
schema() { echo "RUN node -e \"const f='dist/store/schema.js',s=require('fs');let t=s.readFileSync(f,'utf8');const l='export const SCHEMA_VERSION';if(!t.includes(l))process.exit(1);t=t.replace(l,Array($1).fill('MIGRATIONS.push({version:MIGRATIONS.at(-1).version+1,statements:[]});').join('')+l);s.writeFileSync(f,t)\""; }
printf 'FROM %s\nUSER root\n%s\nUSER node\n' "$name:base" "$(schema 1)" | docker build -q -t "$name:ok" - > /dev/null
{
  printf 'FROM %s\nUSER root\n%s\n' "$name:base" "$(schema 2)"
  echo "RUN sed -i 's/return state.stationServer && state.adminPage/return false/' dist/lib/health.js && grep -q 'return false' dist/lib/health.js"
  echo 'USER node'
} | docker build -q -t "$name:broken" - > /dev/null
images > "$work/images"

cat > "$work/bin/runtime" <<'FAKE'
#!/usr/bin/env bash
case "$1 $2" in
  "pull "*) exit 0 ;;
  "image inspect") echo "${!#}"; exit 0 ;;
  "inspect --format")
    # The container names its image by tag; the updater knows it by digest.
    if [ "$3" = '{{.Config.Image}}' ]; then
      tag=$(docker "$@") || exit 1
      sed -n "s|^\(.*\) $tag\$|\1|p" "$SMOKE/images"
      exit 0
    fi ;;
esac
exec docker "$@"
FAKE
cat > "$work/bin/systemctl" <<'FAKE'
#!/usr/bin/env bash
image=$(sed -n 's/^LC_IMAGE=//p' "$LC_IMAGE_FILE")
docker rm -f "$SMOKE_NAME" > /dev/null 2>&1
docker run -d --name "$SMOKE_NAME" --restart always --memory 512m --cpus 1 \
  --health-interval 5s --health-start-period 5s \
  -v "$SMOKE_HOST/data:/data" -v "$SMOKE_HOST/updates:/updates" -v "$SMOKE_HOST/config:/config:ro" \
  -e LC_BOOTSTRAP_FILE=/config/bootstrap.json \
  "$(sed -n "s|^$image ||p" "$SMOKE/images")" > /dev/null
FAKE
chmod +x "$work/bin/"*
export SMOKE="$work" SMOKE_NAME="$name"

# A new gateway in the given mode with the given image. EVtivity mode names a CSMS that never answers.
gateway() {
  export SMOKE_HOST="$work/$1"
  mkdir -p "$SMOKE_HOST"/{data,updates,config,state}
  chmod -R 777 "$SMOKE_HOST"
  docker run --rm -i -v "$SMOKE_HOST/config:/config" "$name:base" node --input-type=module - "$2" <<'JS'
import { writeFileSync } from 'node:fs';
import { createSelfSigned } from '/app/dist/lib/self-signed.js';
const passphrase = 'smoke-key-passphrase';
const make = () => createSelfSigned({ names: ['localhost'], passphrase, nowMs: Date.now() });
const [station, store] = [make(), make()];
const evtivity = process.argv[2] === 'evtivity';
const files = {
  passphrase,
  'station.crt': station.cert,
  'station.p8': station.key,
  'store.p8': store.key,
  'bootstrap.json': JSON.stringify({
    identity: 'LC01',
    mode: process.argv[2],
    ...(evtivity
      ? {
          csmsUrl: 'wss://127.0.0.1:1/ocpp',
          csmsRootCaFile: 'station.crt',
          security: { profile: 2, password: 'smoke-password-1' },
        }
      : {}),
    stationListen: { host: '0.0.0.0', port: 8443 },
    stationTls: { certificateFile: 'station.crt', keyFile: 'station.p8' },
    updates: { spoolDir: '/updates' },
    keys: { provider: 'file', passphraseFile: 'passphrase', storeKeyFile: 'store.p8' },
  }),
};
for (const [name, text] of Object.entries(files)) writeFileSync(`/config/${name}`, text);
JS
  export LC_IMAGE_FILE="$SMOKE_HOST/image.env"
  echo "LC_IMAGE=$(ref "$3")" > "$LC_IMAGE_FILE"
  "$work/bin/systemctl"
  healthy "$3"
}
healthy() {
  for _ in $(seq 1 60); do
    [ "$(docker inspect --format '{{.State.Health.Status}} {{.Config.Image}}' "$name")" = "healthy $(sed -n "s|^$(ref "$1") ||p" "$work/images")" ] && return
    sleep 1
  done
  fail "$1 is not healthy"
}
updater() {
  LC_CONTAINER_RUNTIME="$work/bin/runtime" LC_SYSTEMCTL="$work/bin/systemctl" LC_CONTAINER="$name" \
    LC_SPOOL_DIR="$SMOKE_HOST/updates" LC_STATE_DIR="$SMOKE_HOST/state" \
    LC_ROLLBACK_WINDOW_S="${WINDOW:-60}" LC_POLL_S=2 bash "$1" run > "$work/updater.log" 2>&1
}
id=0
# update <script> <image>: asks for it, allows it, and leaves the last status in $last
update() {
  id=$((id + 1))
  echo "{\"requestId\":$id,\"location\":\"$(ref "$2")\"}" > "$SMOKE_HOST/updates/request.json"
  updater "$1"
  echo "{\"requestId\":$id}" > "$SMOKE_HOST/updates/install.json"
  updater "$1"
  last=$(tail -1 "$SMOKE_HOST/updates/status.jsonl" | jq -r '[.status, (.reasonCode // empty)] | join(" ")')
}
expect() { [ "$last" = "$1" ] || { cat "$work/updater.log"; fail "expected $1, got $last"; }; }
# SQL on the store of the running controller: one value, or nothing
sql() {
  docker exec -i "$name" node --input-type=module - "$1" <<'JS'
import Database from '/app/node_modules/better-sqlite3-multiple-ciphers/lib/index.js';
import { loadBootstrap } from '/app/dist/lib/bootstrap.js';
import { loadKeys } from '/app/dist/lib/keys.js';
const bootstrap = await loadBootstrap('/config/bootstrap.json');
const db = new Database(bootstrap.storeFile);
db.pragma("cipher='sqlcipher'");
db.pragma('legacy=4');
db.pragma(`key="x'${(await loadKeys(bootstrap)).storeKey.toString('hex')}'"`);
const statement = db.prepare(process.argv[2]);
console.log(statement.reader ? String(statement.pluck().get()) : statement.run().changes);
JS
}
asides() { find "$SMOKE_HOST/data" -maxdepth 1 -name 'store-set-aside-*' | wc -l | tr -d ' '; }

echo "$(uname -m), EVtivity mode, the CSMS never answers"
gateway evtivity evtivity base
format=$(sql 'PRAGMA user_version')
update "$script" ok
expect Installed
healthy ok
[ "$(sql 'PRAGMA user_version')" = $((format + 1)) ] || fail 'the store has the new format'
step 'a new image stays without the CSMS and changes the store format'

update_broken() { WINDOW=40 update "$script" broken; }
(
  for _ in $(seq 1 40); do
    if [ "$(docker inspect --format '{{.Config.Image}}' "$name" 2> /dev/null)" = "$name:broken" ] &&
      sql "INSERT INTO offline_queue (station_id, seq, action, payload, enqueued_at) VALUES ('CS01', 1, 'TransactionEvent', '{}', 1)" > "$work/inserted" 2> /dev/null; then
      break
    fi
    sleep 1
  done
) &
update_broken
wait
expect 'InstallVerificationFailed RolledBack'
[ "$(cat "$work/inserted")" = 1 ] || fail 'no message reached the broken image'
healthy ok
[ "$(sql 'PRAGMA user_version')" = $((format + 1)) ] || fail 'the store of before is back'
[ "$(sql "SELECT count(*) FROM offline_queue WHERE station_id = 'CS01'")" = 1 ] || fail 'the message is kept'
[ "$(asides)" = 1 ] || fail 'the newer store is kept'
step 'a broken image goes back: the store of before, the message of the newer one, its store kept'

begin=$(date +%s)
WINDOW=600 update "$script" base
expect 'InstallVerificationFailed RolledBack'
[ $(($(date +%s) - begin)) -lt 60 ] || fail 'it waited although the image cannot use the store'
healthy ok
[ "$(sql 'PRAGMA user_version')" = $((format + 1)) ] && [ "$(asides)" = 1 ] || fail 'the store is untouched'
step 'an image that cannot read the store goes back at once'

# The updater of 0.1.54 to 0.1.56, which many gateways keep.
echo 'the script of 0.1.56'
git show "${OLD_UPDATER:-bffaf92:docker/updater/evtivity-lc-updater.sh}" > "$work/old-updater.sh"
docker rm -f "$name" > /dev/null
gateway old-script evtivity base
update "$work/old-updater.sh" ok
expect Installed
healthy ok
step 'installs a new image without the CSMS'
WINDOW=40 update "$work/old-updater.sh" broken
expect 'InstallVerificationFailed RolledBack'
healthy ok
[ "$(sql 'PRAGMA user_version')" = $((format + 1)) ] || fail 'the store of before is back'
step 'goes back to an image that finds its store'

echo 'the image of the last release'
docker rm -f "$name" > /dev/null
gateway released universal released
update "$script" base
expect Installed
healthy base
update "$script" released
expect Installed
healthy released
step 'is updated and installed by the new script'
echo PASS
