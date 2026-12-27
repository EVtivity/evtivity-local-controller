#!/usr/bin/env bash
# Tests of the updater (plan Task 6.2, safety spec 10.7: U1 images only from the pinned repository
# by digest, U3 rollback, U6 the spool is untrusted): a full install, a digest mismatch, an
# interrupted pull, a new image that never becomes healthy (rollback) or refuses the store, a resumed
# window, a host that was off, a clock that jumps, a location outside
# the pinned repository, a location swapped after verification, a forged state in the spool,
# symlinked spool files, and the `health` check. The container runtime, systemctl, date and sleep
# are fakes on PATH: no
# real container and no real waiting (the fake clock moves 60 s per read).
set -uo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
updater="$dir/evtivity-lc-updater.sh"
fail=0
passes=0
check() {
  local want="$1" got="$2" what="$3"
  if [ "$want" != "$got" ]; then
    echo "FAIL $what: got [$got], expected [$want]"
    fail=1
  else
    passes=$((passes + 1))
  fi
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"
REPO="ghcr.io/evtivity/evtivity-local-controller"
OLD="$REPO@sha256:$(printf '1%.0s' {1..64})"
NEW="$REPO@sha256:$(printf 'a%.0s' {1..64})"

# Fake runtime: pull (fails while $work/case/pull_fail exists), image inspect (prints the pulled
# digest, or $work/case/digest), inspect of the container (its image is the image file's; healthy
# when that image is listed in $work/case/healthy).
cat > "$work/bin/fake-runtime" <<'FAKE'
#!/usr/bin/env bash
c="$FAKE_CASE"
case "$1" in
  pull) echo pull >> "$c/pulls"; [ -f "$c/pull_fail" ] && exit 1; exit 0 ;;
  image)
    if [ -f "$c/digest" ]; then cat "$c/digest"; else echo "${!#}"; fi
    exit 0 ;;
  inspect)
    image=$(sed -n 's/^LC_IMAGE=//p' "$LC_IMAGE_FILE")
    case "$3" in
      '{{.Config.Image}}') echo "$image" ;;
      '{{.State.Health.Status}}')
        # Healthy only after two polls when healthy_late exists.
        if [ -f "$c/healthy_late" ] && [ "$(wc -l < "$c/sleeps" 2>/dev/null || echo 0)" -lt 2 ]; then echo starting
        elif [ -f "$c/healthy" ] && grep -qxF "$image" "$c/healthy"; then echo healthy; else echo starting; fi ;;
      *) exit 9 ;;
    esac ;;
  *) exit 9 ;;
esac
FAKE
cat > "$work/bin/systemctl" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CASE/systemctl"
FAKE
cat > "$work/bin/date" <<'FAKE'
#!/usr/bin/env bash
t=$(cat "$FAKE_CASE/clock" 2>/dev/null || echo 1000)
echo $((t + 60)) > "$FAKE_CASE/clock"
echo "$t"
FAKE
cat > "$work/bin/sleep" <<'FAKE'
#!/usr/bin/env bash
echo "$1" >> "$FAKE_CASE/sleeps"
FAKE
chmod +x "$work/bin/"*

# A fresh case: spool, image file with the old image.
new_case() {
  case_dir="$work/$1"
  mkdir -p "$case_dir/spool" "$case_dir/state"
  printf 'LC_IMAGE=%s\n' "$OLD" > "$case_dir/image.env"
}
run() {
  FAKE_CASE="$case_dir" PATH="$work/bin:$PATH" LC_CONTAINER_RUNTIME=fake-runtime \
    LC_SPOOL_DIR="$case_dir/spool" LC_STATE_DIR="$case_dir/state" \
    LC_IMAGE_FILE="$case_dir/image.env" \
    bash "$updater" run > "$case_dir/out" 2>&1
}
request() {
  printf '%s\n' "$1" > "$case_dir/spool/request.json"
}
allow() {
  printf '{"requestId":%s}\n' "$1" > "$case_dir/spool/install.json"
}
statuses() {
  jq -r '[.status, (.reasonCode // empty)] | join(":")' "$case_dir/spool/status.jsonl" | paste -sd, -
}
image() {
  sed -n 's/^LC_IMAGE=//p' "$case_dir/image.env"
}
count() {
  if [ -f "$case_dir/$1" ]; then wc -l < "$case_dir/$1" | tr -d ' '; else echo 0; fi
}

# 1. A full update: verified, waits for the LC's permission, installs, Installed when healthy.
new_case full
request "{\"requestId\":7,\"location\":\"$NEW\"}"
run
check 0 $? "full: first run exit"
check "Downloading,Downloaded" "$(statuses)" "full: verified"
check "$OLD" "$(image)" "full: no install before the LC allows it (U2)"
check 0 "$(count systemctl)" "full: no restart before the LC allows it"
check "$NEW" "$(jq -r .image "$case_dir/state/state.json")" "full: the verified image is kept in the private state"
echo "$NEW" > "$case_dir/healthy"
allow 7
run
check "Downloading,Downloaded,Installing,InstallRebooting,Installed" "$(statuses)" "full: installed"
check "$NEW" "$(image)" "full: the new image runs"
check "$OLD" "$(jq -r .previous "$case_dir/state/state.json")" "full: the rollback image is kept in the private state"
check "" "$(ls "$case_dir/spool" | grep -v -e request.json -e install.json -e status.jsonl)" "full: the spool holds only the request and the status"
check "restart evtivity-lc.service" "$(cat "$case_dir/systemctl")" "full: one restart"
# M3: the LC (another user in the shared group) reads the status file: mode 0640 under any umask.
mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
check 640 "$(mode "$case_dir/spool/status.jsonl")" "full: the status file is group-readable (M3)"
saved_case="$case_dir"
new_case m3
request "{\"requestId\":3,\"location\":\"$NEW\"}"
(umask 0077 && run)
check 640 "$(mode "$case_dir/spool/status.jsonl")" "m3: the status file is group-readable under umask 0077 (M3)"
case_dir="$saved_case"
run
check 1 "$(count systemctl)" "full: a later run changes nothing"

# 3. U1 a digest mismatch: DownloadFailed, nothing installed even with the permission.
new_case digest
echo "$REPO@sha256:$(printf 'b%.0s' {1..64})" > "$case_dir/digest"
request "{\"requestId\":9,\"location\":\"$NEW\"}"
allow 9
run
check "Downloading,DownloadFailed:DigestMismatch" "$(statuses)" "digest: statuses"
check 0 "$(count systemctl)" "digest: no restart"
check "$OLD" "$(image)" "digest: running image untouched"

# 4. U3 an interrupted pull: retried as asked, then DownloadFailed; the running image untouched.
new_case pull
touch "$case_dir/pull_fail"
request "{\"requestId\":10,\"location\":\"$NEW\",\"retries\":1,\"retryInterval\":30}"
run
check "Downloading,Downloading,DownloadFailed:PullFailed" "$(statuses)" "pull: statuses"
check 2 "$(count pulls)" "pull: two attempts"
check 30 "$(cat "$case_dir/sleeps")" "pull: waits the retry interval"
check "$OLD" "$(image)" "pull: running image untouched"

# 5. U3 the new image never becomes healthy: rolled back after the window.
new_case rollback
request "{\"requestId\":11,\"location\":\"$NEW\"}"
run
allow 11
run
check "Downloading,Downloaded,Installing,InstallRebooting,InstallVerificationFailed:RolledBack" "$(statuses)" "rollback: statuses"
check "$OLD" "$(image)" "rollback: the previous image runs again"
check 2 "$(count systemctl)" "rollback: restarted twice (install, rollback)"
check 120 "$(count sleeps)" "rollback: after 600 seconds watched, whatever the clock says"

# 6. U3 the updater stopped during the window: the next run goes on with the time watched so far. The
# state of an older script has only the start, which no longer counts.
new_case resume
request "{\"requestId\":12,\"location\":\"$NEW\"}"
printf 'LC_IMAGE=%s\n' "$NEW" > "$case_dir/image.env"
jq -nc --arg prev "$OLD" --arg image "$NEW" \
  '{requestId: 12, phase: "installing", image: $image, startedAt: 1000, previous: $prev}' \
  > "$case_dir/state/state.json"
echo 1000 > "$case_dir/clock"
echo "$NEW" > "$case_dir/healthy"
run
check "Installed" "$(statuses)" "resume: a healthy new image within the window is Installed"
new_case resume-late
request "{\"requestId\":13,\"location\":\"$NEW\"}"
printf 'LC_IMAGE=%s\n' "$NEW" > "$case_dir/image.env"
jq -nc --arg prev "$OLD" --arg image "$NEW" \
  '{requestId: 13, phase: "installing", image: $image, startedAt: 1000, previous: $prev}' \
  > "$case_dir/state/state.json"
echo 5000 > "$case_dir/clock"
echo "$NEW" > "$case_dir/healthy"
run
check "Installed" "$(statuses)" "resume: a host that was off long past the window keeps an image that works"
check "$NEW" "$(image)" "resume: the new image stays"
new_case resume-watched
request "{\"requestId\":13,\"location\":\"$NEW\"}"
printf 'LC_IMAGE=%s\n' "$NEW" > "$case_dir/image.env"
jq -nc --arg prev "$OLD" --arg image "$NEW" \
  '{requestId: 13, phase: "installing", image: $image, startedAt: 1000, previous: $prev, watched: 300}' \
  > "$case_dir/state/state.json"
echo 900000000 > "$case_dir/clock"
run
check 60 "$(count sleeps)" "resume: a clock that jumped leaves the new image its other 300 seconds"
check "InstallVerificationFailed:RolledBack" "$(statuses)" "resume: then the previous image comes back"
check "$OLD" "$(image)" "resume: the previous image runs again"

# 6b. A new image that cannot use the store says so: back at once, with the reason.
for why in schema:RolledBack copy:StoreCopy; do
  new_case "refused-${why%:*}"
  request "{\"requestId\":30,\"location\":\"$NEW\"}"
  run
  allow 30
  mkdir -p "$case_dir/bin"
  # The new image writes its reason while it starts.
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "$FAKE_CASE/systemctl"\n[ "$(wc -l < "$FAKE_CASE/systemctl")" -gt 1 ] || echo "{\\"why\\":\\"%s\\"}" > "$FAKE_CASE/spool/store-refused.json"\n' "${why%:*}" > "$case_dir/bin/systemctl"
  chmod +x "$case_dir/bin/systemctl"
  LC_SYSTEMCTL="$case_dir/bin/systemctl" run
  check "Downloading,Downloaded,Installing,InstallRebooting,InstallVerificationFailed:${why#*:}" "$(statuses)" "refused: ${why%:*}"
  check 0 "$(count sleeps)" "refused: ${why%:*} waits for nothing"
  check "$OLD" "$(image)" "refused: ${why%:*} the previous image runs again"
done
new_case refused-before
request "{\"requestId\":31,\"location\":\"$NEW\"}"
echo '{"why":"schema"}' > "$case_dir/spool/store-refused.json"
echo "$NEW" > "$case_dir/healthy"
touch "$case_dir/healthy_late"
run
allow 31
run
check "Downloading,Downloaded,Installing,InstallRebooting,Installed" "$(statuses)" "refused: what an earlier try said does not count"

# 7. U1 a location outside the pinned repository: refused before any pull.
n=0
for location in "ghcr.io/evil/evtivity-local-controller@sha256:$(printf 'a%.0s' {1..64})" \
  "$REPO:latest" "$REPO@sha256:$(printf 'a%.0s' {1..63})"; do
  n=$((n + 1))
  new_case "location-$n"
  request "{\"requestId\":14,\"location\":\"$location\"}"
  allow 14
  run
  check "DownloadFailed:Location" "$(statuses)" "location: $location refused"
  check 0 "$(count pulls)" "location: no pull for $location"
done

# 8. L01.FR.24 a newer request replaces a verified one; only the newer one installs.
new_case cancel
request "{\"requestId\":15,\"location\":\"$NEW\"}"
run
request "{\"requestId\":16,\"location\":\"$NEW\"}"
allow 15
run
check 0 "$(count systemctl)" "cancel: the permission of the replaced request installs nothing"
check "Downloading,Downloaded" "$(statuses)" "cancel: the newer request is verified"

# 9. U6 a location swapped in the spool after verification: the verified image is installed.
new_case swap
OTHER="$REPO@sha256:$(printf 'd%.0s' {1..64})"
request "{\"requestId\":17,\"location\":\"$NEW\"}"
run
request "{\"requestId\":17,\"location\":\"$OTHER\"}"
echo "$NEW" > "$case_dir/healthy"
allow 17
run
check "$NEW" "$(image)" "swap: the verified image runs, not the swapped one"
check 1 "$(count pulls)" "swap: one pull, of the verified image"

# 10. U6 a forged state in the spool is ignored: the request is verified from the start (the
# runtime holds another digest, so the check fails and nothing installs).
new_case forged
echo "$REPO@sha256:$(printf 'b%.0s' {1..64})" > "$case_dir/digest"
request "{\"requestId\":18,\"location\":\"$NEW\"}"
jq -nc --arg image "$NEW" '{requestId: 18, phase: "verified", image: $image}' \
  > "$case_dir/spool/state.json"
allow 18
run
check "Downloading,DownloadFailed:DigestMismatch" "$(statuses)" "forged: verified from the start"
check "$OLD" "$(image)" "forged: nothing installed"
check 0 "$(count systemctl)" "forged: no restart"

# 11. U6 a forged private state naming a foreign image is refused before the image file.
new_case foreign
request "{\"requestId\":19,\"location\":\"$NEW\"}"
jq -nc --arg image "ghcr.io/evil/lc@sha256:$(printf 'a%.0s' {1..64})" \
  '{requestId: 19, phase: "verified", image: $image}' > "$case_dir/state/state.json"
allow 19
run
check "InstallationFailed:VerifiedImage" "$(statuses)" "foreign: refused"
check "$OLD" "$(image)" "foreign: nothing installed"

# 12b. M3 follow-up: a link planted at status.jsonl after the updater's checks (a fake mktemp
# plants it right before the new status file is made) is replaced, its target never touched.
new_case link-race
request "{\"requestId\":22,\"location\":\"$NEW\"}"
echo "keep" > "$case_dir/target"
chmod 0600 "$case_dir/target"
mkdir -p "$case_dir/bin"
real_mktemp=$(command -v mktemp)
cat > "$case_dir/bin/mktemp" <<FAKE
#!/usr/bin/env bash
case "\$1" in
  "$case_dir/spool/"*) [ -L "$case_dir/spool/status.jsonl" ] || ln -s "$case_dir/target" "$case_dir/spool/status.jsonl" ;;
esac
exec "$real_mktemp" "\$@"
FAKE
chmod +x "$case_dir/bin/mktemp"
PATH="$case_dir/bin:$PATH" run
check "keep" "$(cat "$case_dir/target")" "link-race: the link target keeps its content"
check 600 "$(mode "$case_dir/target")" "link-race: the link target keeps its mode"
[ -L "$case_dir/spool/status.jsonl" ]
check 1 $? "link-race: status.jsonl is a file, not the planted link"

# 12. U6 symlinks in the spool are refused; the target is never written.
new_case link-status
request "{\"requestId\":20,\"location\":\"$NEW\"}"
echo "keep" > "$case_dir/target"
ln -s "$case_dir/target" "$case_dir/spool/status.jsonl"
run
check 1 $? "link-status: refused"
check "keep" "$(cat "$case_dir/target")" "link-status: the link target is untouched"
check 0 "$(count pulls)" "link-status: nothing pulled"
new_case link-request
echo "{\"requestId\":21,\"location\":\"$NEW\"}" > "$case_dir/elsewhere.json"
ln -s "$case_dir/elsewhere.json" "$case_dir/spool/request.json"
run
check 1 $? "link-request: refused"
check 0 "$(count pulls)" "link-request: nothing pulled"
new_case link-refused
request "{\"requestId\":21,\"location\":\"$NEW\"}"
ln -s "$case_dir/elsewhere" "$case_dir/spool/store-refused.json"
run
check 1 $? "link-refused: refused"
new_case link-install
request "{\"requestId\":22,\"location\":\"$NEW\"}"
run
echo '{"requestId":22}' > "$case_dir/allow.json"
ln -s "$case_dir/allow.json" "$case_dir/spool/install.json"
run
check 1 $? "link-install: refused"
check "$OLD" "$(image)" "link-install: nothing installed"

# 13. An install without a valid rollback image is refused (U3).
new_case noprevious
printf 'LC_IMAGE=%s\n' "$REPO:latest" > "$case_dir/image.env"
request "{\"requestId\":23,\"location\":\"$NEW\"}"
run
allow 23
run
check "Downloading,Downloaded,InstallationFailed:PreviousImage" "$(statuses)" "noprevious: refused"
check "$REPO:latest" "$(image)" "noprevious: the running image untouched"

# 14. The health check (F6) and the usage.
cat > "$work/bin/health-runtime" <<'FAKE'
#!/usr/bin/env bash
[ "$1" = "inspect" ] || exit 9
[ "${!#}" = "missing" ] && exit 1
echo "$FAKE_STATUS"
FAKE
chmod +x "$work/bin/health-runtime"
out=$(LC_CONTAINER_RUNTIME="$work/bin/health-runtime" FAKE_STATUS=healthy bash "$updater" health lc 2>/dev/null)
check "0 healthy" "$? $out" "health: a healthy container"
out=$(LC_CONTAINER_RUNTIME="$work/bin/health-runtime" FAKE_STATUS=starting bash "$updater" health lc 2>/dev/null)
check "1 starting" "$? $out" "health: a starting container"
out=$(LC_CONTAINER_RUNTIME="$work/bin/health-runtime" bash "$updater" health missing 2>/dev/null)
check "1 unknown" "$? $out" "health: a missing container"
bash "$updater" health >/dev/null 2>&1
check 2 $? "health without a container"
bash "$updater" >/dev/null 2>&1
check 2 $? "no subcommand"

if [ "$fail" = 0 ]; then
  echo "evtivity-lc-updater.test.sh: $passes passed, 0 failed"
fi
exit "$fail"
