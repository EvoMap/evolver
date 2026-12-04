#!/usr/bin/env bash
set -uo pipefail

patch="$1"
max_files="${AGENT_PATCH_MAX_FILES:-8}"
max_lines="${AGENT_PATCH_MAX_LINES:-300}"

# Superset of SENSITIVE_PATH_RE in scripts/harness-governance-check.js, plus
# CI config and dependency manifests that an agent must never change on its own.
blocked_paths='^(\.github/|package\.json$|package-lock\.json$|CONTRIBUTING\.md$|scripts/harness-governance-check\.js$|test/harnessGovernanceCheck\.test\.js$|src/evolve\.js$|src/evolve/|src/adapters/|src/experiment/|src/gep/|src/proxy/(router|trace)/|src/proxy/inject\.js$|assets/gep/)'

block() {
  echo "blocked: $1"
  exit 1
}

[ -s "$patch" ] || block "empty patch"

numstat="$(git apply --numstat "$patch")" || block "patch does not apply cleanly"
summary="$(git apply --summary "$patch")" || block "patch summary failed"

if printf '%s\n' "$summary" | grep -qE 'mode change|mode 120000|rename |copy '; then
  block "patch contains mode change, symlink, rename or copy"
fi

files=0
lines=0
while IFS=$'\t' read -r added deleted path; do
  [ -n "$path" ] || continue
  case "$path" in
    *'"'* | *\\* | /* | *..*) block "unsafe path: $path" ;;
  esac
  if [ "$added" = "-" ] || [ "$deleted" = "-" ]; then
    block "binary change: $path"
  fi
  if printf '%s' "$path" | grep -qE "$blocked_paths"; then
    block "touches protected path: $path"
  fi
  files=$((files + 1))
  lines=$((lines + added + deleted))
done <<< "$numstat"

[ "$files" -gt 0 ] || block "no files changed"
[ "$files" -le "$max_files" ] || block "too many files ($files > $max_files)"
[ "$lines" -le "$max_lines" ] || block "too many changed lines ($lines > $max_lines)"

echo "ok: $files files, $lines lines"
