#!/usr/bin/env bash
cd /tmp/ctf-goal/abl
pids=()
for C in A B C; do
  rid=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
  echo "$(date -u +%FT%TZ) start rerun rep=3 T2 $C $rid" >> runs.log
  ./run_subject.sh T2 "$C" "$rid" & pids+=($!)
done
wait "${pids[@]}"; echo "$(date -u +%FT%TZ) rerun done" >> runs.log
