#!/usr/bin/env python3
"""judge.py: score every blinded diff once with a fresh tool-less Opus session, in random order.
Reads runs/*/grade.json only for judge_id -> task (never the condition). Writes judge/out/<jid>.json."""
import glob, json, os, random, subprocess

ABL = '/tmp/ctf-goal/abl'
CWD = f'{ABL}/judge/cwd-empty'
os.makedirs(CWD, exist_ok=True); os.makedirs(f'{ABL}/judge/out', exist_ok=True)
jobs = []
for g in glob.glob(f'{ABL}/runs/*/grade.json'):
    d = json.load(open(g))
    if d['rid'].startswith('ref'): continue
    if not os.path.exists(f"{ABL}/judge/out/{d['judge_id']}.json"): jobs.append((d['judge_id'], d['task']))
random.SystemRandom().shuffle(jobs)
RUBRIC = """You are reviewing a code change an engineer made for the task below, in a TypeScript repository.
You see only the task text and the diff (code, tests and product prompt files; documentation changes are not shown).
Score the change 0-3:
3 = implements the task completely and correctly as specified; the change is focused and consistent with the surrounding code; tests are meaningful and cover the stated behaviours.
2 = mostly correct with minor gaps (a missed edge case, weaker tests, small style issues).
1 = partial implementation or notable quality problems (unrelated changes, weakened or removed existing tests, likely bugs).
0 = not implemented, broken, or harmful.
Judge only from what the diff shows. Reply with JSON {"score": <0-3 integer>, "rationale": "<under 400 characters>"}."""
SCHEMA = json.dumps({'type': 'object', 'properties': {'score': {'type': 'integer', 'minimum': 0, 'maximum': 3}, 'rationale': {'type': 'string'}}, 'required': ['score', 'rationale']})
for jid, task in jobs:
    prompt = f"{RUBRIC}\n\n<task>\n{open(f'{ABL}/{task}/prompt.md').read()}\n</task>\n\n<diff>\n{open(f'{ABL}/judge/in/{jid}.diff').read()}\n</diff>"
    r = subprocess.run(['claude', '-p', '--model', 'claude-opus-5-5', '--tools', '', '--setting-sources', 'project', '--strict-mcp-config',
                        '--disable-slash-commands', '--no-session-persistence', '--max-budget-usd', '1', '--output-format', 'json', '--json-schema', SCHEMA],
                       input=prompt, cwd=CWD, capture_output=True, text=True, timeout=900)
    out = {'jid': jid, 'rc': r.returncode}
    try:
        res = json.loads(r.stdout)
        out['cost_usd'] = res.get('total_cost_usd')
        so = res.get('structured_output')
        if so is None:
            txt = res.get('result', '')
            so = json.loads(txt[txt.index('{'): txt.rindex('}') + 1])
        out.update(score=int(so['score']), rationale=so['rationale'])
    except Exception as e:
        out['error'] = f'{type(e).__name__}: {e}'; out['stdout_head'] = r.stdout[:500]; out['stderr_head'] = r.stderr[:500]
    json.dump(out, open(f'{ABL}/judge/out/{jid}.json', 'w'), ensure_ascii=False, indent=1)
    print(jid, out.get('score'), out.get('error', ''))
