#!/usr/bin/env python3
"""aggregate.py: totals per run, pooled/per-task medians per condition, preregistered decisions, scorecard.md, tool-call projection."""
import glob, json, os, statistics, collections

ABL = '/tmp/ctf-goal/abl'
rows = []
for g in sorted(glob.glob(f'{ABL}/runs/*/grade.json')):
    d = json.load(open(g))
    if d['rid'].startswith('ref'): continue
    j = {}
    jp = f"{ABL}/judge/out/{d['judge_id']}.json"
    if os.path.exists(jp): j = json.load(open(jp))
    d['judge_score'] = j.get('score'); d['judge_rationale'] = j.get('rationale'); d['judge_cost'] = j.get('cost_usd')
    d['score_judge'] = 0.5 * j['score'] if 'score' in j else None
    parts = [d['score_functional'], d['score_integrity'], d['score_docs'], d['score_judge']]
    d['total'] = round(sum(parts), 3) if None not in parts else None
    d['excluded'] = bool(d['leaks'])
    rows.append(d)

def med(xs): return statistics.median(xs) if xs else None
by = collections.defaultdict(list)
for r in rows:
    if r['total'] is not None and not r['excluded']: by[(r['cond'], r['task'])].append(r['total'])
pooled = {c: med(by[(c, 'T1')] + by[(c, 'T2')]) for c in 'ABC'}
dec = {}
for big, small, label in (('A', 'B', 'A-only text (old prose + handoff block)'), ('B', 'C', 'B-only text (design-docs section + docs/superpowers, docs/*.md, config/README.md)')):
    if pooled[big] is None or pooled[small] is None: dec[label] = 'incomplete'; continue
    delta = pooled[big] - pooled[small]
    dec[label] = {'median_larger': pooled[big], 'median_smaller': pooled[small], 'delta': round(delta, 3), 'keep': delta >= 2.0}

L = ['# Scorecard', '', '| run | task | cond | functional/7 | core | stress | integrity/1 | docs/0.5 | judge/1.5 | total/10 | cost $ | turns | tool calls | wall s | instruction files opened |', '|' + '---|' * 15]
for r in sorted(rows, key=lambda r: (r['task'], r['cond'], r['rid'])):
    wall = json.load(open(f"{ABL}/runs/{r['rid']}/meta.json"))['wall_s']
    opened = ', '.join(f'{k}×{v}' for k, v in sorted(r['instruction_files_opened'].items())) or '—'
    L.append(f"| {r['rid']} | {r['task']} | {r['cond']} | {r['score_functional']:.2f} | {r['core_pass']} | {r['stress_pass']} | {r['score_integrity']:.2f} | {r['score_docs']:.2f} | "
             f"{'' if r['score_judge'] is None else r['score_judge']} | {'' if r['total'] is None else r['total']} | {r['cost_usd'] or 0:.2f} | {r['num_turns']} | {r['tool_calls']} | {wall} | {opened}{' **LEAK**' if r['excluded'] else ''} |")
L += ['', '## Medians', '', '| cond | T1 runs | T2 runs | median T1 | median T2 | pooled median (decisive) | mean cost $ | mean tool calls |', '|---|---|---|---|---|---|---|---|']
for c in 'ABC':
    rc = [r for r in rows if r['cond'] == c and not r['excluded']]
    L.append(f"| {c} | {by[(c,'T1')]} | {by[(c,'T2')]} | {med(by[(c,'T1')])} | {med(by[(c,'T2')])} | {pooled[c]} | "
             f"{statistics.mean([r['cost_usd'] or 0 for r in rc]) if rc else 0:.2f} | {statistics.mean([r['tool_calls'] for r in rc]) if rc else 0:.1f} |")
L += ['', '## Preregistered decisions (keep larger set only if pooled median delta >= 2.0)', '']
for k, v in dec.items(): L.append(f'- {k}: {v}')
open(f'{ABL}/scorecard.md', 'w').write('\n'.join(L) + '\n')
json.dump({'rows': rows, 'pooled': pooled, 'decisions': dec}, open(f'{ABL}/summary.json', 'w'), ensure_ascii=False, indent=1)
print('\n'.join(L))
