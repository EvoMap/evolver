#!/usr/bin/env bash
set -euo pipefail

source_number="$1"
private_repo="${PRIVATE_REPO:-EvoMap/evolver-v2-private-dev}"
prefix="[evolver#${source_number}] "

# The mirror is created by a sibling workflow on the same event, and GitHub's
# search index lags, so retry before giving up.
for _ in 1 2 3 4 5 6; do
  found="$(gh issue list --repo "$private_repo" --state all \
    --search "\"[evolver#${source_number}]\" in:title" \
    --json number,title \
    --jq "[.[] | select(.title | startswith(\"${prefix}\"))][0].number // empty")"
  if [ -n "$found" ]; then
    echo "$found"
    exit 0
  fi
  sleep 5
done

echo "mirror issue for evolver#${source_number} not found" >&2
exit 1
