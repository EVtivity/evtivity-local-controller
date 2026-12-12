#!/usr/bin/env bash
# commit-msg check (run by .husky/commit-msg). Refuses:
#   - AI attribution in any line (Co-authored-by trailers included; workspace commit rules);
#   - a subject that is not a Conventional Commit (the changelog reads the subjects, F24).
# Comment lines are ignored, as git drops them.
#
# Usage: scripts/check-commit-msg.sh <commit message file>
set -euo pipefail
file="${1:?Usage: check-commit-msg.sh <commit message file>}"
AI_ATTRIBUTION_RE='co-authored-by|noreply@anthropic\.com|generated with \[?claude|claude-session'

hits=$(grep -v '^#' "$file" | grep -n -i -E "$AI_ATTRIBUTION_RE" || true)
if [ -n "$hits" ]; then
  echo "commit message carries a co-author or AI attribution line, refused:"
  echo "$hits"
  exit 1
fi

subject=$(grep -v '^#' "$file" | sed -n '/./{p;q;}')
types='feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert|release'
if ! [[ "$subject" =~ ^($types)(\([a-z0-9._/-]+\))?!?:\ .+ ]] && ! [[ "$subject" =~ ^(Merge|Revert)\  ]]; then
  echo "commit subject is not a Conventional Commit (<type>[(scope)][!]: <subject>), refused:"
  echo "  $subject"
  exit 1
fi
