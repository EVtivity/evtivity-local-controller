#!/usr/bin/env bash
# Tests of the updater: the service refuses to run (exit 78) until plan task 6.2, and the
# `health` rollback check reads the container runtime's health status (F6).
set -uo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
updater="$dir/evtivity-lc-updater.sh"
fail=0
check() {
  local want="$1" got="$2" what="$3"
  if [ "$want" != "$got" ]; then
    echo "FAIL $what: got $got, expected $want"
    fail=1
  fi
}

bash "$updater" >/dev/null 2>&1
check 78 $? "the service exit code"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# A fake runtime: answers `inspect` with the status in $FAKE_STATUS, or fails for "missing".
cat > "$work/fake-runtime" <<'FAKE'
#!/usr/bin/env bash
[ "$1" = "inspect" ] || exit 9
[ "${!#}" = "missing" ] && exit 1
echo "$FAKE_STATUS"
FAKE
chmod +x "$work/fake-runtime"

out=$(LC_CONTAINER_RUNTIME="$work/fake-runtime" FAKE_STATUS=healthy bash "$updater" health lc 2>/dev/null)
check "0 healthy" "$? $out" "a healthy container"
out=$(LC_CONTAINER_RUNTIME="$work/fake-runtime" FAKE_STATUS=starting bash "$updater" health lc 2>/dev/null)
check "1 starting" "$? $out" "a starting container"
out=$(LC_CONTAINER_RUNTIME="$work/fake-runtime" FAKE_STATUS=unhealthy bash "$updater" health lc 2>/dev/null)
check "1 unhealthy" "$? $out" "an unhealthy container"
out=$(LC_CONTAINER_RUNTIME="$work/fake-runtime" bash "$updater" health missing 2>/dev/null)
check "1 unknown" "$? $out" "a missing container"
bash "$updater" health >/dev/null 2>&1
check 2 $? "health without a container"

[ "$fail" = 0 ] && echo "PASS updater refuses to run and reads container health"
exit "$fail"
