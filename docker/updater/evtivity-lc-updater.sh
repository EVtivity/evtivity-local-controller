#!/usr/bin/env bash
# EVtivity Local Controller updater (plan 7.1, D7, F2, F5, F6, F26).
#
#   evtivity-lc-updater.sh health <container>   prints the LC container's health and exits 0
#                                               only when it is healthy
#   evtivity-lc-updater.sh                      the update service: refuses to run (exit 78)
#
# `health` is the rollback check of F6: the LC image's HEALTHCHECK reads the loopback-only
# `GET /healthz` inside the container (own BootNotification Accepted and the station port
# listening), and this host service reads the result from the container runtime, so the LC
# never exposes a port to the host for it. The signature check, pull, swap and rollback arrive
# with plan task 6.2; until then the service refuses to run with exit code 78 (EX_CONFIG) so
# systemd reports a configuration error, not a crash.
#
# LC_CONTAINER_RUNTIME selects docker (default) or podman.
set -euo pipefail
runtime="${LC_CONTAINER_RUNTIME:-docker}"

if [ "${1:-}" = "health" ]; then
  container="${2:-}"
  if [ -z "$container" ]; then
    echo "usage: evtivity-lc-updater.sh health <container>" >&2
    exit 2
  fi
  if ! status=$("$runtime" inspect --format '{{.State.Health.Status}}' "$container" 2>/dev/null); then
    echo "unknown"
    exit 1
  fi
  echo "$status"
  [ "$status" = "healthy" ]
  exit $?
fi

echo "evtivity-lc-updater: not implemented yet (plan task 6.2); refusing to run." >&2
exit 78
