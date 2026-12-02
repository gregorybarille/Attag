#!/usr/bin/env bash
# Fails if Solid 1.x patterns appear in the frontend source.
# Adjust the list if the installed Solid 2 cheatsheet says otherwise.
set -euo pipefail

SRC="${1:-src}"
patterns=(
  'from "solid-js/web"'
  "from 'solid-js/web'"
  'from "solid-js/store"'
  "from 'solid-js/store'"
  '<Suspense'
  '<SuspenseList'
  '<ErrorBoundary'
  'createResource'
  'mergeProps'
  'splitProps'
  'onMount'
  'use:'
)

found=0
for p in "${patterns[@]}"; do
  if grep -rnF --include='*.ts' --include='*.tsx' -- "$p" "$SRC"; then
    found=1
  fi
done

if [ "$found" -ne 0 ]; then
  echo "Solid 1.x patterns found. See .claude/skills/solid2/SKILL.md" >&2
  exit 1
fi
echo "No Solid 1.x patterns found."
