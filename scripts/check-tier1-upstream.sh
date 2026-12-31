#!/usr/bin/env bash
set -euo pipefail

UPSTREAM_URL="https://github.com/gr8rstudio/gr8r-studio.git"
UPSTREAM_SHA="b432d9e660c9e2431d7189985fc0c64df5616ea1"

tier1_paths=(
  ".editorconfig"
  ".gitattributes"
  ".prettierignore"
  ".prettierrc.json"
  "docs/preview.png"
  "index.html"
  "public/favicon.svg"
  "src/features/archive.js"
  "src/features/subtasks.js"
  "src/pages/errors.js"
  "src/pages/favorites.js"
  "src/shell/skeletons.js"
  "src/styles/states.css"
  "src/styles/views/table.css"
  "vercel.json"
  "vite.config.js"
)

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

if ! git cat-file -e "${UPSTREAM_SHA}^{commit}" 2>/dev/null; then
  git fetch --no-tags --depth=1 "$UPSTREAM_URL" "$UPSTREAM_SHA"
  fetched_sha="$(git rev-parse FETCH_HEAD)"
  if [[ "$fetched_sha" != "$UPSTREAM_SHA" ]]; then
    printf 'Fetched commit %s does not match pinned upstream SHA %s.\n' "$fetched_sha" "$UPSTREAM_SHA" >&2
    exit 1
  fi
fi

missing=0
for file in "${tier1_paths[@]}"; do
  if [[ "$(git cat-file -t "${UPSTREAM_SHA}:${file}" 2>/dev/null || true)" != "blob" ]]; then
    printf 'Tier 1 path does not exist as a file at pinned upstream commit %s: %s\n' "$UPSTREAM_SHA" "$file" >&2
    missing=1
  fi
  if [[ ! -f "$file" ]] || ! git ls-files --error-unmatch -- "$file" >/dev/null 2>&1; then
    printf 'Missing tracked Tier 1 upstream file: %s\n' "$file" >&2
    missing=1
  fi
done
if [[ "$missing" -ne 0 ]]; then
  exit 1
fi

git diff --exit-code --name-status "$UPSTREAM_SHA" HEAD -- "${tier1_paths[@]}"
