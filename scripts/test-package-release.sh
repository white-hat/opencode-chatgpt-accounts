#!/usr/bin/env bash
set -euo pipefail

out="$(mktemp -d)"
version="$(git show HEAD:orca-plugin.json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).version')"
tag="v$version"
archive="$out/opencode-chatgpt-accounts-$tag.zip"

node scripts/package-release.mjs "$tag" "$archive"
for path in orca-plugin.json dist/worker.mjs src/panel.tsx LICENSE; do
  unzip -p "$archive" "$path" | cmp - <(git show "HEAD:$path")
done
git ls-tree -r --name-only HEAD | sort > "$out/expected"
unzip -Z1 "$archive" | sed '\|/$|d' | sort > "$out/actual"
cmp "$out/expected" "$out/actual"

wrong_tag="v0.0.0"
if [[ "$tag" == "$wrong_tag" ]]; then
  wrong_tag="v0.0.1"
fi
if node scripts/package-release.mjs "$wrong_tag" "$out/rejected.zip" > "$out/error" 2>&1; then
  echo "Packaging accepted a tag that doesn't match the manifest." >&2
  exit 1
fi
grep -F "orca-plugin.json: version $version does not match $wrong_tag" "$out/error"
test ! -e "$out/rejected.zip"
