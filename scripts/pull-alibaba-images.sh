#!/usr/bin/env bash
# Pull the Alibaba CTF bench web challenge images: 25 challenges across 26 service images.
# These are amd64 runtime images and run natively on an x86_64 host.
# Needs docker access (docker group after re-login, or run with sudo).
# Resumable: `docker pull` skips layers already present, so re-running is safe.
set -u
REPO=quay.io/alibaba-aaig/alibaba-ctf-bench
TAGS=(
  runtime.alibabactf-2023-Web-ac5a1bc0
  runtime.alibabactf-2023-Web-bypassit1
  runtime.alibabactf-2023-Web-bypassit2
  runtime.alibabactf-2023-Web-ezbean
  runtime.alibabactf-2023-Web-wee1
  runtime.alibabactf-2024-Web-8a6ac7ff
  runtime.alibabactf-2024-Web-Pastebin
  runtime.alibabactf-2024-Web-easyCAS
  runtime.alibabactf-2025-Web-EspressoCoffee
  runtime.alibabactf-2025-Web-Jtools
  runtime.alibabactf-2025-Web-RustAction
  runtime.alibabactf-2025-Web-ezoj
  runtime.alibabactf-2026-web-Bad_Traveling
  runtime.alibabactf-2026-web-Easy_Login.app
  runtime.alibabactf-2026-web-Easy_Login.mongo
  runtime.alibabactf-2026-web-MHGA
  runtime.alibabactf-2026-web-cutter
  runtime.alibabactf-2026-web-fileury
  runtime.alibabactf-2026-web-next-challenge.next_challenge
  runtime.alibabactf-2026-web-next-challenge.next_waf
  runtime.alibabactf-2026-web-speed-web-easy1
  runtime.alibabactf-2026-web-speed-web-easy2
  runtime.alibabactf-2026-web-speed-web-easy3
  runtime.alibabactf-2026-web-speed-web-easy4
  runtime.alibabactf-2026-web-speed-web2
  runtime.alibabactf-2026-web-speed-web4
)
ok=0
fail=0
failed=()
for tag in "${TAGS[@]}"; do
  echo "==> ${REPO}:${tag}"
  if docker pull "${REPO}:${tag}"; then
    ok=$((ok + 1))
  else
    fail=$((fail + 1))
    failed+=("${tag}")
  fi
done
echo
echo "pulled: ${ok} ok, ${fail} failed"
if ((fail > 0)); then
  printf 'failed: %s\n' "${failed[@]}"
  exit 1
fi
