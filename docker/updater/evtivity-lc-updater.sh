#!/usr/bin/env bash
# EVtivity Local Controller updater (plan 7.1, D7, F2, F5, F6, F26).
# Skeleton: refuses to run until plan task 6.2 implements the signature check, pull, swap and
# rollback. Exit code 78 (EX_CONFIG) so systemd reports a configuration error, not a crash.
set -euo pipefail
echo "evtivity-lc-updater: not implemented yet (plan task 6.2); refusing to run." >&2
exit 78
