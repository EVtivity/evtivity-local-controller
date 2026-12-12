#!/usr/bin/env bash
# Tests for scripts/check-commit-msg.sh.
set -uo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
expect() {
  local name="$1" want="$2" message="$3"
  printf '%b' "$message" > "$tmp/msg"
  bash "$dir/check-commit-msg.sh" "$tmp/msg" >/dev/null 2>&1
  local status=$?
  if { [ "$want" = pass ] && [ $status -ne 0 ]; } || { [ "$want" = fail ] && [ $status -eq 0 ]; }; then
    echo "FAIL $name: expected $want, exit $status"
    fails=$((fails + 1))
  fi
}
expect "conventional subject" pass 'build: scaffold the repository [skip ci]\n'
expect "scoped subject" pass 'fix(store): keep the fence [skip ci]\n'
expect "breaking subject" pass 'feat(bridge)!: new routing\n'
expect "release subject" pass 'release: version 0.1.0\n'
expect "comment lines ignored" pass '# Co-authored-by: in a comment\nchore: tidy\n'
expect "co-author trailer" fail 'feat: x\n\nCo-authored-by: Someone <a@example.com>\n'
expect "co-author any case" fail 'feat: x\n\nCO-AUTHORED-BY: Someone <a@example.com>\n'
expect "anthropic address" fail 'feat: x\n\nnoreply@anthropic.com\n'
expect "generated with" fail 'feat: x\n\nGenerated with [Claude Code]\n'
expect "session link" fail 'feat: x\n\nClaude-Session: link\n'
expect "free subject" fail 'scaffold the repository\n'
expect "unknown type" fail 'wip: something\n'
if [ "$fails" -ne 0 ]; then
  echo "check-commit-msg tests: $fails failed"
  exit 1
fi
echo "check-commit-msg tests: all passed"
