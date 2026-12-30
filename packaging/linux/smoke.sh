#!/usr/bin/env bash
# Tests the Linux packages of this checkout in throwaway containers with systemd: install, setup
# in both modes, upgrade, update, rollback, removal (test/smoke/native-smoke.ts). Needs Docker,
# which may be on another machine: sources and results travel through the Docker client.
#
# Usage: packaging/linux/smoke.sh [image...]     default: the oldest and newest supported ones
# Env: ARCH (arm64 or x64; default the Docker host's), KEEP=1 (keeps the built releases for the
#      next run), REUSE=1 (uses them). MODES (default "universal evtivity").
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[ "$(git rev-parse --is-shallow-repository)" = false ] ||
  { echo "needs the whole history: git fetch --unshallow (fetch-depth: 0 in a workflow)"; exit 1; }
images=("$@")
[ $# -gt 0 ] || images=(debian:12 debian:13 ubuntu:22.04 ubuntu:24.04 rockylinux/rockylinux:9 fedora:43)
host=$(docker info --format '{{.Architecture}}')
case "${ARCH:-$host}" in
  arm64 | aarch64) arch=arm64 platform=linux/arm64 ;;
  *) arch=x64 platform=linux/amd64 ;;
esac
id="lc-smoke-$arch"
cleanup() {
  docker rm -f "$id-build" "$id-host" > /dev/null 2>&1 || true
  [ "${KEEP:-}" = 1 ] || docker volume rm "$id" > /dev/null 2>&1 || true
}
trap cleanup EXIT
docker rm -f "$id-build" "$id-host" > /dev/null 2>&1 || true

if [ "${REUSE:-}" != 1 ]; then
  docker build -q -t lc-smoke-build - < packaging/smoke/Dockerfile.build > /dev/null
  docker volume rm "$id" > /dev/null 2>&1 || true
  docker create --name "$id-build" --memory 2g --cpus 2 -v "$id:/out" -w /src lc-smoke-build sleep infinity > /dev/null
  docker start "$id-build" > /dev/null
  # The committed tree with its history of one commit, whose time the archives carry.
  bundle=$(mktemp -d)
  git bundle create -q "$bundle/src.bundle" HEAD
  docker cp -q "$bundle/src.bundle" "$id-build:/src.bundle"
  rm -rf "$bundle"
  docker exec "$id-build" sh -c "git -c init.defaultBranch=main -c advice.detachedHead=false clone -q /src.bundle /src && packaging/linux/install-nfpm.sh && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error > /dev/null && node packaging/smoke/prepare.mjs /out/releases linux-$arch"
  docker rm -f "$id-build" > /dev/null
  # The library Node.js needs, for the test alone: it runs before the package brings it.
  docker run --rm --platform "$platform" -v "$id:/out" --entrypoint sh \
    "$(sed -n 's/^FROM //p' packaging/smoke/Dockerfile.build)" \
    -c 'mkdir /out/lib && cp -L /usr/lib/*-linux-gnu/libatomic.so.1 /out/lib/'
fi

failed=0
for image in "${images[@]}"; do
  tag="lc-smoke-host:$(echo "$image" | tr '/:' '--')-$arch"
  docker build -q --platform "$platform" --build-arg "BASE=$image" -t "$tag" - \
    < packaging/smoke/Dockerfile.host > /dev/null
  for mode in ${MODES:-universal evtivity}; do
    docker rm -f "$id-host" > /dev/null 2>&1 || true
    docker run -d --name "$id-host" --platform "$platform" --privileged --cgroupns=private \
      --tmpfs /run --tmpfs /tmp --memory 1g --cpus 2 -v "$id:/smoke:ro" "$tag" > /dev/null
    # The package's own Node.js, taken from its archive: the host has none.
    docker exec "$id-host" sh -c "
      until systemctl is-system-running 2> /dev/null | grep -qE 'running|degraded'; do sleep 1; done
      mkdir -p /root/test && cd /root/test
      tar -xzf /smoke/releases/pages/v9.0.1/evtivity-lc-9.0.1-linux-$arch.tar.gz
      cp /smoke/releases/smoke.mjs . && ln -s app/node_modules node_modules
      LD_LIBRARY_PATH=/smoke/lib ./node/bin/node smoke.mjs /smoke/releases $mode" || failed=$((failed + 1))
  done
done
docker rm -f "$id-host" > /dev/null 2>&1 || true
[ "$failed" -eq 0 ] || { echo "$failed runs failed"; exit 1; }
