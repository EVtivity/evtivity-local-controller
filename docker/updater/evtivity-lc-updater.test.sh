#!/usr/bin/env bash
# Checks the updater skeleton refuses to run (exit 78) until plan task 6.2.
set -uo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$dir/evtivity-lc-updater.sh" >/dev/null 2>&1
status=$?
if [ "$status" -ne 78 ]; then
  echo "FAIL updater skeleton exit $status, expected 78"
  exit 1
fi
echo "PASS updater skeleton refuses to run"
