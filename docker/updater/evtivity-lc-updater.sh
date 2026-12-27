#!/usr/bin/env bash
# EVtivity Local Controller updater (plan 7.1, D7, F2, F5, F6; safety spec 10.7).
#
#   evtivity-lc-updater.sh run                 processes the update spool once (the systemd unit)
#   evtivity-lc-updater.sh health <container>  prints the LC container's health; exit 0 only
#                                              when it is healthy
#   evtivity-lc-updater.sh                     usage, exit 2
#
# A host service outside the LC container (F2): only it drives Docker or Podman. The LC and this
# service share one spool folder, which holds only the LC's input and this service's output
# (LCD-62, LCD-67):
#   request.json   written by the LC: { requestId, location, retries?, retryInterval? }
#   install.json   written by the LC once no member charges or the operator forced it (U2)
#   status.jsonl   written here, one FirmwareStatus per line; the running LC forwards them
#   store-refused.json  written by a new image that cannot use the store: { why }
# The updater is more privileged than the LC, so everything in the spool is untrusted input:
# - Its own progress, the verified image and the rollback image live in $LC_STATE_DIR, which the
#   LC container never mounts (U6). Nothing in the spool can claim a phase or name an image.
# - The location must name the pinned repository by digest, and the pulled image must carry
#   exactly that digest (U1, LCD-74: images are not signed). The install writes
#   the image saved at verification, never the request again, and every image written (install or rollback) is checked to be a digest reference of
#   the pinned repository first.
# - A spool path that is a symlink is refused (exit 1), temporary files are made with mktemp in
#   private folders, and the status file is replaced by remove and create, never truncated.
#
# The LC runs as the systemd service $LC_SERVICE, whose container image is the `LC_IMAGE=` line of
# $LC_IMAGE_FILE. An install keeps the running image as the rollback image, writes the new one
# and restarts the service. The new image stays as soon as its container is healthy (the image
# HEALTHCHECK: the controller works by itself). When it is not within the rollback window, the
# previous image goes back (U3). Only time this script watched counts, never the time of day: a host
# that was off or a clock that jumps takes nothing back. A new image that says in the spool that it
# cannot use the store (store-refused.json) goes back at once: waiting does not help.
# The store itself is no matter of this script: the new image copies it before a change, and the
# image that comes back puts that copy in place (src/store/migration-copy.ts).
set -euo pipefail

runtime="${LC_CONTAINER_RUNTIME:-docker}"
spool="${LC_SPOOL_DIR:-/var/lib/evtivity-lc/updates}"
state_dir="${LC_STATE_DIR:-/var/lib/evtivity-lc-updater}"
repository="${LC_IMAGE_REPOSITORY:-ghcr.io/evtivity/evtivity-local-controller}"
image_file="${LC_IMAGE_FILE:-/var/lib/evtivity-lc-updater/image.env}"
service="${LC_SERVICE:-evtivity-lc.service}"
container="${LC_CONTAINER:-evtivity-lc}"
window="${LC_ROLLBACK_WINDOW_S:-600}"
poll="${LC_POLL_S:-5}"
systemctl="${LC_SYSTEMCTL:-systemctl}"

health() {
  local name="$1" status
  if ! status=$("$runtime" inspect --format '{{.State.Health.Status}}' "$name" 2>/dev/null); then
    echo "unknown"
    return 1
  fi
  echo "$status"
  [ "$status" = "healthy" ]
}

if [ "${1:-}" = "health" ]; then
  if [ -z "${2:-}" ]; then
    echo "usage: evtivity-lc-updater.sh health <container>" >&2
    exit 2
  fi
  health "$2"
  exit $?
fi

if [ "${1:-}" != "run" ]; then
  echo "usage: evtivity-lc-updater.sh run | health <container>" >&2
  exit 2
fi

command -v jq >/dev/null || { echo "evtivity-lc-updater: jq is required" >&2; exit 78; }

refuse() {
  echo "evtivity-lc-updater: $1; refusing to run" >&2
  exit 1
}

# A spool path the updater reads or writes must not be a symlink (U6).
no_link() {
  [ -L "$1" ] && refuse "$1 is a symlink"
  return 0
}

no_link "$spool"
[ -d "$spool" ] || refuse "the spool $spool is missing"
for name in request.json install.json status.jsonl store-refused.json; do no_link "$spool/$name"; done
[ -L "$state_dir" ] && refuse "$state_dir is a symlink"
mkdir -p "$state_dir"
chmod 700 "$state_dir"
[ -L "$image_file" ] && refuse "$image_file is a symlink"

now() { date +%s; }

# True for a digest reference of the pinned repository (U1).
valid_ref() {
  local ref="$1" digest
  digest="${ref#"$repository@sha256:"}"
  [ "$digest" != "$ref" ] && [[ "$digest" =~ ^[0-9a-f]{64}$ ]]
}

# One status line for the LC to forward (FirmwareStatusNotification, L01.FR.01).
status() {
  local rid="$1" st="$2" reason="${3:-}" line
  if [ -n "$reason" ]; then
    line=$(jq -nc --argjson r "$rid" --arg s "$st" --arg c "$reason" \
      '{requestId: $r, status: $s, reasonCode: $c}')
  else
    line=$(jq -nc --argjson r "$rid" --arg s "$st" '{requestId: $r, status: $s}')
  fi
  no_link "$spool/status.jsonl"
  [ -e "$spool/status.jsonl" ] || new_status_file
  printf '%s\n' "$line" >> "$spool/status.jsonl"
  echo "evtivity-lc-updater: request $rid $st${reason:+ ($reason)}"
}

# Renames a file over a spool path without following a link there: GNU mv -T, BSD mv -h (a
# rename replaces a symlink itself, never its target).
replace_path() {
  if mv --version >/dev/null 2>&1; then mv -fT "$1" "$2"; else mv -fh "$1" "$2"; fi
}

# A new status file for a new request: made with mktemp (O_EXCL) in the spool, given mode 0640
# (the LC reads it through the shared group of the setgid spool, M3), then renamed over
# status.jsonl. No spool path is ever truncated or chmod-ed, so a link planted there is replaced,
# never followed (LCD-67).
new_status_file() {
  local tmp
  tmp=$(mktemp "$spool/.status.XXXXXX")
  chmod 0640 "$tmp"
  replace_path "$tmp" "$spool/status.jsonl"
}

save_state() {
  local tmp
  tmp=$(mktemp "$state_dir/state.XXXXXX")
  jq -nc --argjson r "$1" --arg p "$2" --arg image "${3:-}" --argjson t "${4:-0}" \
    --arg prev "${5:-}" --argjson w "${6:-0}" \
    '{requestId: $r, phase: $p, image: $image, startedAt: $t, previous: $prev, watched: $w}' \
    > "$tmp"
  mv "$tmp" "$state_dir/state.json"
}

state_field() {
  [ -f "$state_dir/state.json" ] || { echo ""; return; }
  jq -r --arg f "$1" '.[$f] // "" | tostring' "$state_dir/state.json" 2>/dev/null || echo ""
}

current_image() {
  sed -n 's/^LC_IMAGE=//p' "$image_file" 2>/dev/null | head -n 1
}

# Writes the image the LC service runs; only a digest reference of the pinned repository (U1).
write_image() {
  local ref="$1" tmp
  valid_ref "$ref" || refuse "image $ref is not a digest of $repository"
  [ -L "$image_file" ] && refuse "$image_file is a symlink"
  tmp=$(mktemp "$(dirname "$image_file")/.image.XXXXXX")
  printf 'LC_IMAGE=%s\n' "$ref" > "$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$image_file"
}

# The request id the LC wrote last (an integer), or empty.
request_id() {
  no_link "$spool/request.json"
  [ -f "$spool/request.json" ] || { echo ""; return; }
  jq -r '.requestId | select(type == "number" and . == floor and . >= 0)' \
    "$spool/request.json" 2>/dev/null || echo ""
}

# Fetches and checks a new request; ends in state verified (with the verified image) or done.
fetch_and_verify() {
  local rid="$1" location retries interval attempt digest
  location=$(jq -r '.location | strings' "$spool/request.json" 2>/dev/null || echo "")
  retries=$(jq -r '.retries // 0 | select(type == "number") | floor' "$spool/request.json")
  interval=$(jq -r '.retryInterval // 60 | select(type == "number") | floor' "$spool/request.json")
  [[ "$retries" =~ ^[0-9]+$ ]] || retries=0
  [[ "$interval" =~ ^[0-9]+$ ]] || interval=60
  new_status_file
  # U1: only a digest of the pinned repository, checked again here (the LC is not trusted).
  if ! valid_ref "$location"; then
    status "$rid" DownloadFailed Location
    save_state "$rid" done
    return
  fi
  digest="${location#"$repository@sha256:"}"
  status "$rid" Downloading
  attempt=0
  until "$runtime" pull --quiet "$location" >/dev/null 2>&1; do
    if [ "$attempt" -ge "$retries" ]; then
      status "$rid" DownloadFailed PullFailed
      save_state "$rid" done
      return
    fi
    attempt=$((attempt + 1))
    sleep "$interval"
    [ "$(request_id)" = "$rid" ] || return 0 # cancelled by a newer request (L01.FR.24)
    status "$rid" Downloading
  done
  # The image the runtime holds must carry exactly the requested digest.
  if ! "$runtime" image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$location" \
    2>/dev/null | grep -qxF "$repository@sha256:$digest"; then
    status "$rid" DownloadFailed DigestMismatch
    save_state "$rid" done
    return
  fi
  status "$rid" Downloaded
  # The verified reference is kept here; the install never reads the request again (U1).
  save_state "$rid" verified "$location"
}

# Swaps the image once the LC allowed it (install.json names the request).
install() {
  local rid="$1" image previous
  image=$(state_field image)
  previous=$(current_image)
  if ! valid_ref "$image"; then
    status "$rid" InstallationFailed VerifiedImage
    save_state "$rid" done
    return
  fi
  # Without a valid rollback image an install could not be undone (U3): refused.
  if ! valid_ref "$previous"; then
    status "$rid" InstallationFailed PreviousImage
    save_state "$rid" done
    return
  fi
  status "$rid" Installing
  # What an earlier try said does not count for this one.
  rm -f "$spool/store-refused.json"
  save_state "$rid" installing "$image" "$(now)" "$previous"
  write_image "$image"
  status "$rid" InstallRebooting # L01.FR.15, .32 (a): the new image reports Installed
  "$systemctl" restart "$service"
}

# Why the new image cannot use the store, or empty.
refused() {
  no_link "$spool/store-refused.json"
  [ -f "$spool/store-refused.json" ] || { echo ""; return; }
  jq -r '.why | select(. == "schema" or . == "copy")' "$spool/store-refused.json" 2>/dev/null || echo ""
}

# Watches the new image: kept as soon as it is healthy, else rolled back (U3). The health comes
# before the time, so an image that works is never taken back for being late.
watch_install() {
  local rid="$1" started image previous running watched why reason=RolledBack
  started=$(state_field startedAt)
  previous=$(state_field previous)
  image=$(state_field image)
  # Seconds watched so far, by this run and those before it. A state of an older script has none.
  watched=$(state_field watched)
  [[ "$started" =~ ^[0-9]+$ ]] || started=0
  [[ "$watched" =~ ^[0-9]+$ ]] || watched=0
  while :; do
    running=$("$runtime" inspect --format '{{.Config.Image}}' "$container" 2>/dev/null || echo "")
    if valid_ref "$image" && [ "$running" = "$image" ] && health "$container" >/dev/null; then
      status "$rid" Installed
      save_state "$rid" done "$image" "$started" "$previous"
      return
    fi
    why=$(refused)
    if [ -n "$why" ]; then
      [ "$why" = copy ] && reason=StoreCopy
      break
    fi
    [ "$watched" -lt "$window" ] || break
    sleep "$poll"
    watched=$((watched + poll))
    save_state "$rid" installing "$image" "$started" "$previous" "$watched"
  done
  if valid_ref "$previous"; then
    write_image "$previous"
    "$systemctl" restart "$service" || true
  fi
  status "$rid" InstallVerificationFailed "$reason"
  save_state "$rid" done
}

# Runs steps until nothing changes (an install.json written during a pull is seen at the end).
while :; do
  rid=$(request_id)
  [ -n "$rid" ] || exit 0
  phase=""
  if [ "$(state_field requestId)" = "$rid" ]; then phase=$(state_field phase); fi
  case "$phase" in
    "")
      fetch_and_verify "$rid"
      ;;
    verified)
      no_link "$spool/install.json"
      allowed=$(jq -r '.requestId // empty' "$spool/install.json" 2>/dev/null || echo "")
      [ "$allowed" = "$rid" ] || exit 0
      install "$rid"
      ;;
    installing)
      watch_install "$rid"
      ;;
    *)
      exit 0
      ;;
  esac
done
