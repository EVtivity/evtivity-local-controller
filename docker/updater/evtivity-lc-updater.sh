#!/usr/bin/env bash
# EVtivity Local Controller updater (plan 7.1, D7, F2, F5, F6, F26; safety spec 10.7).
#
#   evtivity-lc-updater.sh run                 processes the update spool once (the systemd unit)
#   evtivity-lc-updater.sh health <container>  prints the LC container's health; exit 0 only
#                                              when it is healthy
#   evtivity-lc-updater.sh                     usage, exit 2
#
# A host service outside the LC container (F2): only it drives Docker or Podman. The LC and this
# service share one spool folder (docs/decisions.md LCD-62):
#   request.json   written by the LC: { requestId, location, retries?, retryInterval? }
#   install.json   written by the LC once no member charges or the operator forced it (U2)
#   status.jsonl   appended here, one FirmwareStatus per line; the running LC forwards them
#   state.json     this service's own progress, so a restart (or a host reboot) resumes
# The LC is network facing, so nothing it writes is trusted: the location must name the pinned
# repository by digest, and the image must carry a cosign signature of the pinned signer (U1).
#
# The LC runs as the systemd service $LC_SERVICE, whose container image is the `LC_IMAGE=` line of
# $LC_IMAGE_FILE. An install keeps the running image in `<image file>.previous`, writes the new one
# and restarts the service; when the new container is not healthy (its own BootNotification
# Accepted and its station port listening, the image HEALTHCHECK) within the rollback window, the
# previous image goes back (U3).
set -euo pipefail

runtime="${LC_CONTAINER_RUNTIME:-docker}"
spool="${LC_SPOOL_DIR:-/var/lib/evtivity-lc/updates}"
repository="${LC_IMAGE_REPOSITORY:-ghcr.io/evtivity/evtivity-local-controller}"
image_file="${LC_IMAGE_FILE:-/etc/evtivity-lc/image.env}"
service="${LC_SERVICE:-evtivity-lc.service}"
container="${LC_CONTAINER:-evtivity-lc}"
signer="${LC_SIGNER_IDENTITY_REGEXP:-^https://github\.com/EVtivity/evtivity-local-controller/\.github/workflows/tag\.yml@refs/tags/v[0-9]}"
issuer="${LC_SIGNER_ISSUER:-https://token.actions.githubusercontent.com}"
window="${LC_ROLLBACK_WINDOW_S:-600}"
poll="${LC_POLL_S:-5}"
cosign="${LC_COSIGN:-cosign}"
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

now() { date +%s; }

# One status line for the LC to forward (FirmwareStatusNotification, L01.FR.01).
status() {
  local rid="$1" st="$2" reason="${3:-}"
  if [ -n "$reason" ]; then
    jq -nc --argjson r "$rid" --arg s "$st" --arg c "$reason" \
      '{requestId: $r, status: $s, reasonCode: $c}' >> "$spool/status.jsonl"
  else
    jq -nc --argjson r "$rid" --arg s "$st" '{requestId: $r, status: $s}' >> "$spool/status.jsonl"
  fi
  echo "evtivity-lc-updater: request $rid $st${reason:+ ($reason)}"
}

save_state() {
  local tmp="$spool/state.json.tmp"
  jq -nc --argjson r "$1" --arg p "$2" --argjson t "${3:-0}" --arg prev "${4:-}" \
    '{requestId: $r, phase: $p, startedAt: $t, previous: $prev}' > "$tmp"
  mv "$tmp" "$spool/state.json"
}

state_field() {
  [ -f "$spool/state.json" ] || { echo ""; return; }
  jq -r --arg f "$1" '.[$f] // "" | tostring' "$spool/state.json" 2>/dev/null || echo ""
}

current_image() {
  sed -n 's/^LC_IMAGE=//p' "$image_file" 2>/dev/null | head -n 1
}

write_image() {
  local tmp="$image_file.tmp"
  printf 'LC_IMAGE=%s\n' "$1" > "$tmp"
  mv "$tmp" "$image_file"
}

# The request id the LC wrote last (an integer), or empty.
request_id() {
  [ -f "$spool/request.json" ] || { echo ""; return; }
  jq -r '.requestId | select(type == "number" and . == floor and . >= 0)' \
    "$spool/request.json" 2>/dev/null || echo ""
}

# Fetches and checks a new request; ends in state verified or done.
fetch_and_verify() {
  local rid="$1" location retries interval attempt digest
  location=$(jq -r '.location | strings' "$spool/request.json" 2>/dev/null || echo "")
  retries=$(jq -r '.retries // 0 | select(type == "number") | floor' "$spool/request.json")
  interval=$(jq -r '.retryInterval // 60 | select(type == "number") | floor' "$spool/request.json")
  [[ "$retries" =~ ^[0-9]+$ ]] || retries=0
  [[ "$interval" =~ ^[0-9]+$ ]] || interval=60
  : > "$spool/status.jsonl"
  # U1: only a digest of the pinned repository, checked again here (the LC is not trusted).
  digest="${location#"$repository@sha256:"}"
  if [ "$digest" = "$location" ] || ! [[ "$digest" =~ ^[0-9a-f]{64}$ ]]; then
    status "$rid" DownloadFailed Location
    save_state "$rid" done
    return
  fi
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
  if ! "$cosign" verify --certificate-identity-regexp "$signer" \
    --certificate-oidc-issuer "$issuer" "$location" >/dev/null 2>&1; then
    status "$rid" InvalidSignature
    save_state "$rid" done
    return
  fi
  status "$rid" SignatureVerified
  save_state "$rid" verified
}

# Swaps the image once the LC allowed it (install.json names the request).
install() {
  local rid="$1" location previous
  location=$(jq -r '.location | strings' "$spool/request.json")
  previous=$(current_image)
  status "$rid" Installing
  printf '%s\n' "$previous" > "$image_file.previous"
  save_state "$rid" installing "$(now)" "$previous"
  write_image "$location"
  status "$rid" InstallRebooting # L01.FR.15, .32 (a): the new image reports Installed
  "$systemctl" restart "$service"
}

# The new container must be healthy and run the new image within the window, else rollback (U3).
watch_install() {
  local rid="$1" started deadline location previous running
  started=$(state_field startedAt)
  previous=$(state_field previous)
  location=$(jq -r '.location | strings' "$spool/request.json")
  [[ "$started" =~ ^[0-9]+$ ]] || started=$(now)
  deadline=$((started + window))
  while [ "$(now)" -lt "$deadline" ]; do
    running=$("$runtime" inspect --format '{{.Config.Image}}' "$container" 2>/dev/null || echo "")
    if [ "$running" = "$location" ] && health "$container" >/dev/null; then
      status "$rid" Installed
      save_state "$rid" done
      return
    fi
    sleep "$poll"
  done
  if [ -n "$previous" ]; then
    write_image "$previous"
    "$systemctl" restart "$service" || true
  fi
  status "$rid" InstallVerificationFailed RolledBack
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
