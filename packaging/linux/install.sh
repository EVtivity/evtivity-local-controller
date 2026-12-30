#!/bin/sh
# Installs the EVtivity Local Controller on Debian, Ubuntu, RHEL, Fedora and their relatives.
#
#   curl -fsSL https://github.com/EVtivity/evtivity-local-controller/releases/latest/download/install.sh | sudo sh
#   ... | sudo sh -s -- --csms <address> --code <setup code>      for an EVtivity CSMS
#
# Options: --version <x.y.z> (default: the latest release), --from <address> (a mirror; needs
# --version), --no-setup (install only). Every other option goes to "evtivity-lc setup". A script
# gives the setup code in the environment variable LC_SETUP_CODE instead of --code.
#
# The package is installed only when the signed list of checksums names it.
set -eu

# The release key as a GnuPG keyring in base64; the release build fills it in.
RELEASE_KEYRING='@RELEASE_KEYRING@'
RELEASES=https://github.com/EVtivity/evtivity-local-controller/releases

fail() {
  echo "$1" >&2
  exit 1
}

# What the Windows and the macOS installer show on their first page.
about() {
  number=${1#evtivity-lc?}
  case "$1" in *.deb) number=${number%_*} ;; *) number=${number%-1.*} ;; esac
  cat << EOF
EVtivity Local Controller $number
(c) 2026-2027 EVtivity. Business Source License 1.1
Full text once installed: /usr/share/doc/evtivity-lc/copyright

The controller collects no usage data for EVtivity. It sends data only to your charging stations
and to the CSMS that you choose. Updates come from GitHub or your mirror, and station firmware from
the address your CSMS names. These servers see your IP address.

EOF
}

fetch() {
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 -o "$2" "$1" ||
    fail "Download failed: $1"
}

# In a function called on the last line: a download cut in the middle runs nothing.
main() {
  version='' from='' setup=yes csms=no code=''
  # The setup options stay in "$@": read each word once, keep those that are not ours.
  count=$#
  while [ "$count" -gt 0 ]; do
    word=$1
    shift
    count=$((count - 1))
    case "$word" in
      --version | --from | --code)
        [ "$count" -gt 0 ] || fail "$word needs a value."
        case "$word" in
          --version) version=${1#v} ;;
          --from) from=${1%/} ;;
          *) code=$1 ;;
        esac
        shift
        count=$((count - 1))
        ;;
      --code=*) code=${word#--code=} ;;
      --no-setup) setup=no ;;
      *)
        [ "$word" != --csms ] || csms=yes
        set -- "$@" "$word"
        ;;
    esac
  done

  [ "$(id -u)" -eq 0 ] || fail 'Run this as root, for example with sudo.'
  case "$RELEASE_KEYRING" in @*) fail 'This copy of the installer has no release key. Use the one of a release.' ;; esac
  command -v curl > /dev/null || fail 'curl is missing. Install it and try again.'
  case "$(uname -m)" in
    x86_64 | amd64) deb=amd64 rpm=x86_64 ;;
    aarch64 | arm64) deb=arm64 rpm=aarch64 ;;
    *) fail "There is no package for $(uname -m), only for x86_64 and arm64." ;;
  esac
  if command -v apt-get > /dev/null; then manager=apt
  elif command -v dnf > /dev/null; then manager=dnf
  else fail 'This Linux has neither apt nor dnf. Use the container image instead.'; fi

  if [ -n "$from" ]; then
    [ -n "$version" ] || fail '--from needs --version.'
    base="$from/v$version"
  elif [ -n "$version" ]; then base="$RELEASES/download/v$version"
  else base="$RELEASES/latest/download"; fi

  if ! command -v gpgv > /dev/null; then
    if [ "$manager" = apt ]; then
      apt-get update -qq && apt-get install -y -qq gpgv > /dev/null
    else dnf install -y -q gnupg2 > /dev/null; fi || fail 'gpgv could not be installed.'
  fi

  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  # apt reads the package as its own user.
  chmod 755 "$work"
  fetch "$base/SHA256SUMS" "$work/SHA256SUMS"
  fetch "$base/SHA256SUMS.asc" "$work/SHA256SUMS.asc"
  printf '%s' "$RELEASE_KEYRING" | base64 -d > "$work/release.gpg"
  gpgv --quiet --keyring "$work/release.gpg" "$work/SHA256SUMS.asc" "$work/SHA256SUMS" \
    2> /dev/null || fail 'The release is not signed by EVtivity. Nothing was installed.'

  if [ "$manager" = apt ]; then pattern="evtivity-lc_[0-9][^/ ]*_$deb\\.deb"
  else pattern="evtivity-lc-[0-9][^/ ]*\\.$rpm\\.rpm"; fi
  file=$(sed -n -E "s/^[0-9a-f]{64}  ($pattern)\$/\\1/p" "$work/SHA256SUMS")
  [ "$(printf '%s\n' "$file" | grep -c .)" -eq 1 ] || fail "The release has no package for this host."
  # A signed list of another version is not what was asked for.
  if [ -n "$version" ]; then
    case "$file" in
      "evtivity-lc_${version}_$deb.deb" | "evtivity-lc-$version-1.$rpm.rpm") ;;
      *) fail "The release holds $file, not version $version. Nothing was installed." ;;
    esac
  fi
  about "$file"
  echo "Downloading $file"
  fetch "$base/$file" "$work/$file"
  (cd "$work" && grep "  $file\$" SHA256SUMS | sha256sum -c --quiet) ||
    fail 'The download is damaged. Nothing was installed.'

  if [ "$manager" = apt ]; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$work/$file" > /dev/null
  else dnf install -y -q "$work/$file"; fi || fail 'The package could not be installed.'
  # apt and dnf run nothing for a version that is installed already. This makes it ready again, for
  # the case that the controller went back to the version before it.
  /opt/evtivity-lc/bin/evtivity-lc updater stage-package > /dev/null ||
    fail 'The package could not be made ready.'

  if [ -f /etc/evtivity-lc/bootstrap.json ] && [ "$csms" = no ]; then
    echo 'The controller is set up already; its settings are unchanged.'
    evtivity-lc status || true
  elif [ "$setup" = yes ]; then
    # A mirror serves the updates too.
    [ -z "$from" ] || set -- --releases-from "$from" "$@"
    # In the environment: every user can read the arguments of a program.
    [ -z "$code" ] || export LC_SETUP_CODE="$code"
    evtivity-lc setup "$@"
  fi
}

main "$@"
