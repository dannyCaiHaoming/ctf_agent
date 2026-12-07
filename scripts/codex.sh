#!/usr/bin/env bash
# 用法：scripts/codex.sh think|impl <brief-file> <output-file>
set -euo pipefail

usage() {
  echo "用法：$0 think|impl <brief-file> <output-file>" >&2
  echo "  think：gpt-6.2-astra，read-only（需求判斷、design、驗收）" >&2
  echo "  impl ：gpt-6.2-sol，workspace-write（按 brief 改代碼與測試）" >&2
  echo "  注意：impl 沙箱不能開 socket，需要本地 server 的測試在沙箱外跑" >&2
  exit 2
}

[ "$#" -eq 3 ] || usage
mode="$1"; brief="$2"; out="$3"

case "$mode" in
  think) model="gpt-6.2-astra"; sandbox="read-only" ;;
  impl)  model="gpt-6.2-sol";   sandbox="workspace-write" ;;
  *) usage ;;
esac

[ -f "$brief" ] || { echo "找不到 brief：$brief" >&2; exit 2; }

probe_file="$(mktemp)"
trap 'rm -f "$probe_file"' EXIT
probe_log="$(codex exec -m "$model" -c model_reasoning_effort=high -s read-only -o "$probe_file" "只回覆 OK" 2>&1 || true)"
if ! grep -q "OK" "$probe_file" 2>/dev/null; then
  echo "型號探測失敗：$model 的最後回覆不含 OK。輸出開頭：" >&2
  printf '%s\n' "$probe_log" | head -n 5 >&2
  exit 1
fi

codex exec -m "$model" -c model_reasoning_effort=high -s "$sandbox" -o "$out" - < "$brief"
