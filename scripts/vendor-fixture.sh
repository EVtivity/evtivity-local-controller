#!/usr/bin/env bash
# Test helper for the release script tests: source it, then
#   vendor_fixture <dir> <version> [<manifest version>]
# writes <dir>/vendor/ with the two shared package tarballs named for <version> (their own
# package.json carries <manifest version>, default <version>), and <dir>/package.json and
# <dir>/package-lock.json pinning and locking each at <version> from its tarball with its
# integrity, as scripts/refresh-vendor.sh leaves them. package.json keeps its other fields.

vendor_fixture() {
  local dir="${1:?vendor_fixture needs a folder}" version="${2:?vendor_fixture needs a version}"
  local inner="${3:-$2}" src pkg
  src=$(mktemp -d)
  rm -rf "$dir/vendor"
  mkdir -p "$dir/vendor"
  for pkg in ocpp-protocol load-rules; do
    mkdir -p "$src/$pkg/package"
    printf '{"name":"@evtivity/%s","version":"%s"}\n' "$pkg" "$inner" > "$src/$pkg/package/package.json"
    tar -czf "$dir/vendor/evtivity-$pkg-$version.tgz" -C "$src/$pkg" package
  done
  rm -rf "$src"
  (cd "$dir" && VERSION="$version" node -e '
    const { createHash } = require("crypto");
    const fs = require("fs");
    const version = process.env.VERSION;
    const read = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback);
    const pkg = read("package.json", {});
    const lock = read("package-lock.json", { lockfileVersion: 3, packages: { "": {} } });
    pkg.dependencies = pkg.dependencies ?? {};
    lock.packages = lock.packages ?? {};
    for (const name of ["@evtivity/load-rules", "@evtivity/ocpp-protocol"]) {
      const spec = `file:vendor/${name.slice(1).replace("/", "-")}-${version}.tgz`;
      pkg.dependencies[name] = spec;
      const integrity = "sha512-" + createHash("sha512").update(fs.readFileSync(spec.slice(5))).digest("base64");
      lock.packages[`node_modules/${name}`] = { version, resolved: spec, integrity };
    }
    fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
    fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
  ')
}
