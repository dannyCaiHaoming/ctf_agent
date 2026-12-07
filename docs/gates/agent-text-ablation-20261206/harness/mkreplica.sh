#!/usr/bin/env bash
# mkreplica.sh <tree> <dest-dir>: fresh single-commit git repo with no history, neutral branch and author.
set -euo pipefail
tree="$1"; dest="$2"
mkdir -p "$dest"; cp -R "$tree" "$dest/repo"; cd "$dest/repo"
ln -s /Users/caihaoming/Documents/pentest-agent/node_modules node_modules
git init -q -b main; printf 'node_modules\n' >> .git/info/exclude
git add -A
GIT_AUTHOR_NAME=dev GIT_AUTHOR_EMAIL=dev@example.test GIT_COMMITTER_NAME=dev GIT_COMMITTER_EMAIL=dev@example.test \
GIT_AUTHOR_DATE='2026-12-06T00:00:00Z' GIT_COMMITTER_DATE='2026-12-06T00:00:00Z' git commit -q -m base
