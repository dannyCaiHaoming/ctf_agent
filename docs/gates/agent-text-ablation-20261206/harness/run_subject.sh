#!/usr/bin/env bash
# run_subject.sh <task T1|T2> <cond A|B|C> <rid>: fresh replica at a neutral path, one headless Sonnet session.
set -uo pipefail
T="$1"; C="$2"; RID="$3"
ROOT=/private/tmp/wsr/$RID
OUT=/tmp/ctf-goal/abl/runs/$RID
mkdir -p "$OUT"
/tmp/ctf-goal/abl/mkreplica.sh /tmp/ctf-goal/abl/trees/$T-$C "$ROOT"
cd "$ROOT/repo"
PROMPT="$(cat /tmp/ctf-goal/abl/$T/prompt.md)"
start=$(date +%s)
claude -p "$PROMPT" --model claude-sonnet-5-5 --output-format stream-json --verbose \
  --setting-sources project --strict-mcp-config --disable-slash-commands \
  --permission-mode acceptEdits --permission-prompts none --no-session-persistence --max-budget-usd 5 \
  --disallowedTools Agent WebFetch WebSearch "Read(//Users/**)" "Bash(*/Users/*)" "Bash(*pentest-agent*)" "Bash(*ctf-goal*)" \
  --allowedTools "Bash(npm *)" "Bash(npx *)" "Bash(./node_modules/.bin/*)" "Bash(node *)" \
    "Bash(git status*)" "Bash(git diff*)" "Bash(git log*)" "Bash(git show*)" \
    "Bash(ls*)" "Bash(cat *)" "Bash(grep *)" "Bash(rg *)" "Bash(sed -n*)" "Bash(head *)" "Bash(tail *)" "Bash(wc *)" "Bash(find *)" \
  > "$OUT/transcript.jsonl" 2> "$OUT/stderr.log"
rc=$?
end=$(date +%s)
printf '{"task":"%s","cond":"%s","rid":"%s","rc":%d,"wall_s":%d,"root":"%s"}\n' "$T" "$C" "$RID" "$rc" "$((end-start))" "$ROOT" > "$OUT/meta.json"
