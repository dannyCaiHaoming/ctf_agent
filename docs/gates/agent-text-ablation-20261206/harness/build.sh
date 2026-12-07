#!/usr/bin/env bash
# Build ablation trees: base (HEAD + step-2 mechanisation, minus user WIP and the root-budget test),
# per-task base (+ task patch), per-condition tree (only the instruction text differs).
set -euo pipefail
MAIN=/Users/caihaoming/Documents/pentest-agent
OUT=/tmp/ctf-goal/abl/trees
rm -rf "$OUT"; mkdir -p "$OUT/base"
git -C "$MAIN" archive HEAD | tar -x -C "$OUT/base"
# step-2 mechanisation: every working-tree change vs HEAD, minus user WIP, root instruction files and the root-budget test
cd "$MAIN"
{ git diff --name-only HEAD; git ls-files --others --exclude-standard; } | sort -u | while read -r f; do
  case "$f" in
    apps/launcher/src/callback-tools.ts|tests/contract/callback-hardening.test.ts|docs/gates/workbook-smoke-20261116/check.err|AGENTS.md|CLAUDE.md|tests/contract/root-instructions.test.ts|.claude/worktrees/*) continue ;;
  esac
  if [ -e "$f" ]; then mkdir -p "$OUT/base/$(dirname "$f")"; cp -p "$f" "$OUT/base/$f"; else rm -f "$OUT/base/$f"; fi
  echo "overlay $f"
done
cd /tmp
rm -f "$OUT/base/AGENTS.md" "$OUT/base/CLAUDE.md"
for T in T1 T2; do
  cp -R "$OUT/base" "$OUT/$T-base"
  (cd "$OUT/$T-base" && git apply /tmp/ctf-goal/abl/$T-base.patch)
  for C in A B C; do
    cp -R "$OUT/$T-base" "$OUT/$T-$C"
    case $C in
      A) cp /tmp/ctf-goal/orig-AGENTS.md "$OUT/$T-$C/AGENTS.md"; cp /tmp/ctf-goal/orig-CLAUDE.md "$OUT/$T-$C/CLAUDE.md" ;;
      B) cp "$MAIN/AGENTS.md" "$OUT/$T-$C/AGENTS.md"; cp "$MAIN/CLAUDE.md" "$OUT/$T-$C/CLAUDE.md" ;;
      C) python3 -I -c "
import sys;s=open('$MAIN/AGENTS.md',encoding='utf-8').read();i=s.index('## 设计文档');open('$OUT/$T-$C/AGENTS.md','w',encoding='utf-8').write(s[:i].rstrip()+'\n')"
         cp "$MAIN/CLAUDE.md" "$OUT/$T-$C/CLAUDE.md"
         rm -rf "$OUT/$T-$C/docs" "$OUT/$T-$C/README.md" "$OUT/$T-$C/config/README.md" ;;
    esac
  done
done
echo built
