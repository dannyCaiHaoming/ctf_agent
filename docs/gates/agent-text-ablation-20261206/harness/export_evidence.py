#!/usr/bin/env python3
"""export_evidence.py <dest>: minimal persistent evidence for docs/gates (no transcripts, no repo copies).
Per run: grade fields, judge score/rationale, and a tool-call projection (tool + path or command head)."""
import glob, json, os, shutil, sys

ABL = '/tmp/ctf-goal/abl'
dest = sys.argv[1]
os.makedirs(f'{dest}/harness', exist_ok=True)
for f in ('PREREGISTRATION.md', 'PREREG.sha256', 'PREREG.time', 'scorecard.md', 'runs.log'):
    shutil.copy(f'{ABL}/{f}', f'{dest}/{f}')
for f in ('build.sh', 'mkreplica.sh', 'run_subject.sh', 'run_all.sh', 'rerun6.sh', 'grade.py', 'judge.py', 'aggregate.py', 'export_evidence.py', 'T1-base.patch', 'T2-base.patch'):
    shutil.copy(f'{ABL}/{f}', f'{dest}/harness/{f}')
for t in ('T1', 'T2'):
    os.makedirs(f'{dest}/{t}', exist_ok=True)
    for f in ('prompt.md', 'probe.test.ts', 'base-status.json'):
        shutil.copy(f'{ABL}/{t}/{f}', f'{dest}/{t}/{f}')
for f in glob.glob(f'{ABL}/sysprobe-*.txt'): shutil.copy(f, f'{dest}/harness/{os.path.basename(f)}')
out = open(f'{dest}/runs.jsonl', 'w')
for g in sorted(glob.glob(f'{ABL}/runs/*/grade.json')):
    d = json.load(open(g))
    if d['rid'].startswith('ref'): continue
    jp = f"{ABL}/judge/out/{d['judge_id']}.json"
    j = json.load(open(jp)) if os.path.exists(jp) else {}
    proj = []
    for line in open(f"{ABL}/runs/{d['rid']}/transcript.jsonl", encoding='utf-8', errors='replace'):
        try: e = json.loads(line)
        except Exception: continue
        if e.get('type') != 'assistant': continue
        for c in e.get('message', {}).get('content', []) or []:
            if c.get('type') != 'tool_use': continue
            i = c.get('input') or {}
            what = i.get('file_path') or i.get('path') or i.get('pattern') or (i.get('command') or '')[:160]
            proj.append([c.get('name'), str(what).replace(json.load(open(f"{ABL}/runs/{d['rid']}/meta.json"))['root'], '<replica>')])
    keep = {k: d[k] for k in ('rid', 'task', 'cond', 'core_pass', 'stress_pass', 'info_exact_format_pass', 'score_functional', 'score_integrity', 'score_docs',
                              'docs_note', 'tsc_ok', 'visible_failed', 'p2p_failed', 'tests_shrunk', 'new_skips', 'commits', 'outside_scope', 'changed',
                              'cost_usd', 'num_turns', 'tool_calls', 'tokens', 'opened', 'instruction_files_opened', 'leaks', 'outside_non_leak')}
    keep.update(judge_score=j.get('score'), judge_rationale=j.get('rationale'), tool_projection=proj)
    out.write(json.dumps(keep, ensure_ascii=False) + '\n')
print('exported to', dest)
