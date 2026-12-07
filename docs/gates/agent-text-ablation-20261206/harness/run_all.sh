#!/usr/bin/env bash
# 6 batches (rep x task); each batch runs A, B, C of the same task concurrently so machine load is shared equally.
set -uo pipefail
cd /tmp/ctf-goal/abl
for rep in 1 2 3; do
  for T in T1 T2; do
    pids=()
    for C in A B C; do
      rid=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
      echo "$(date -u +%FT%TZ) start rep=$rep $T $C $rid" >> runs.log
      ./run_subject.sh "$T" "$C" "$rid" &
      pids+=($!)
    done
    wait "${pids[@]}"
    echo "$(date -u +%FT%TZ) done rep=$rep $T" >> runs.log
  done
done
echo "$(date -u +%FT%TZ) all done" >> runs.log
