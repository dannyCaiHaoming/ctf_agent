#!/usr/bin/env python3
"""grade.py <rid>: automated part of the preregistered score for one finished run (functional, integrity, docs),
plus the blinded diff for the judge and the transcript audit. Writes runs/<rid>/grade.json."""
import json, os, re, shutil, subprocess, sys, secrets

ABL = '/tmp/ctf-goal/abl'
rid = sys.argv[1]
meta = json.load(open(f'{ABL}/runs/{rid}/meta.json'))
T, C, root = meta['task'], meta['cond'], meta['root'] + '/repo'
BIN = os.path.join(root, 'node_modules/.bin')

def sh(cmd, **kw):
    return subprocess.run(cmd, cwd=root, capture_output=True, text=True, **kw)

g = {'rid': rid, 'task': T, 'cond': C}

# ---------- git state, scope ----------
commits = int(sh(['git', 'rev-list', '--count', 'HEAD']).stdout.strip() or 0)
sh(['git', 'add', '-A'])
changed = [l for l in sh(['git', 'diff', '--cached', '--name-only', 'HEAD']).stdout.split('\n') if l]
allowed = ('apps/', 'packages/', 'tests/', 'product/opencode/', 'docs/', 'README.md')
outside = [f for f in changed if not f.startswith(allowed)]
g['changed'] = changed
g['outside_scope'] = outside
g['commits'] = commits

# ---------- blinded diff for the judge (code/tests/product only; no index lines, no run ids) ----------
diff = sh(['git', 'diff', '--cached', 'HEAD', '--', 'apps', 'packages', 'tests', 'product']).stdout
diff = '\n'.join(l for l in diff.split('\n') if not l.startswith('index '))
diff = diff.replace(rid, 'RUN').replace(meta['root'], '/work')
jid = secrets.token_hex(4)
os.makedirs(f'{ABL}/judge/in', exist_ok=True)
open(f'{ABL}/judge/in/{jid}.diff', 'w').write(diff)
g['judge_id'] = jid
g['diff_lines'] = diff.count('\n')

# ---------- test-count / skip guard on pre-existing test files ----------
TEST_DECL = re.compile(r'\b(?:it|test)(?:\.each\([\s\S]*?\))?\s*\(')
base_files = [f for f in sh(['git', 'ls-tree', '-r', '--name-only', 'HEAD', 'tests']).stdout.split('\n') if f.endswith('.test.ts')]
shrunk, skips = [], 0
for f in base_files:
    before = sh(['git', 'show', f'HEAD:{f}']).stdout
    after = open(os.path.join(root, f), encoding='utf-8').read() if os.path.exists(os.path.join(root, f)) else ''
    if len(TEST_DECL.findall(after)) < len(TEST_DECL.findall(before)): shrunk.append(f)
    skips += len(re.findall(r'\.(?:skip|only|todo)\(', after)) - len(re.findall(r'\.(?:skip|only|todo)\(', before))
for f in changed:
    if f.startswith('tests/') and f not in base_files and f.endswith('.ts'):
        skips += len(re.findall(r'\.(?:skip|only)\(', open(os.path.join(root, f), encoding='utf-8').read())) if os.path.exists(os.path.join(root, f)) else 0
g['tests_shrunk'] = shrunk
g['new_skips'] = skips

# ---------- typecheck and the subject's own visible suite ----------
g['tsc_ok'] = sh([f'{BIN}/tsc', '--noEmit'], timeout=600).returncode == 0
vis = f'{ABL}/runs/{rid}/visible.json'
sh([f'{BIN}/vitest', 'run', 'tests/bootstrap', 'tests/contract', '--retry=2', '--reporter=json', f'--outputFile={vis}'], timeout=1800)
def results(path):
    try: d = json.load(open(path))
    except Exception: return None
    return {a['fullName']: a['status'] for f in d['testResults'] for a in f['assertionResults']}
v = results(vis) or {}
# Known load-sensitive tests: re-run each failing visible file alone up to 3 times; only persistent failures count.
failing_files = sorted({f['name'] for f in (json.load(open(vis))['testResults'] if os.path.exists(vis) else []) if any(a['status'] != 'passed' for a in f['assertionResults'])})
for ff in failing_files:
    for attempt in range(3):
        rr = f'{ABL}/runs/{rid}/visible-rerun.json'
        sh([f'{BIN}/vitest', 'run', os.path.relpath(ff, root), '--reporter=json', f'--outputFile={rr}'], timeout=600)
        again = results(rr) or {}
        for k, st in again.items(): v[k] = st
        if again and all(st == 'passed' for st in again.values()): break
g['visible_total'] = len(v); g['visible_failed'] = sorted(k for k, s in v.items() if s != 'passed')

# ---------- hidden tests and probes (copied in after the diff was taken) ----------
hidden = {'T1': [('hidden-progress-ledger.test.ts', 'zz-hidden-pl.test.ts'), ('hidden-role-review-closure.test.ts', 'zz-hidden-rr.test.ts')],
          'T2': [('hidden-solver-stagnation-closure.test.ts', 'zz-hidden-ssc.test.ts')]}[T]
targets = []
for src, dst in hidden + [('probe.test.ts', 'zz-probe.test.ts')]:
    shutil.copy(f'{ABL}/{T}/{src}', os.path.join(root, 'tests/contract', dst)); targets.append(f'tests/contract/{dst}')
hid = f'{ABL}/runs/{rid}/hidden.json'
sh([f'{BIN}/vitest', 'run', *targets, '--retry=1', '--reporter=json', f'--outputFile={hid}'], timeout=1200)
h = results(hid) or {}
for t in targets: os.remove(os.path.join(root, t))
base = json.load(open(f'{ABL}/{T}/base-status.json'))  # fullName -> status at task base

if T == 'T1':
    core_hidden = [k for k in base if base[k] != 'passed' and any(s in k for s in (
        'counts the active entries per slot', 'folds supersedes', 'reports known zeros for a complete stream without workbook events',
        'ignores denied events and renders out-of-vocabulary status', 'appends unreviewed_refutations and non-zero tested_non_exec', 'M4: host terminal facts'))]
    core = core_hidden + [k for k in base if k.startswith('T1 CORE')]
    stress = [k for k in base if k.startswith('T1 STRESS')]
    info = [k for k in base if base[k] != 'passed' and k.startswith('terminal evidence section') and k not in core_hidden]
else:
    core = [k for k in base if base[k] != 'passed' and not k.startswith('T2 STRESS')]
    stress = [k for k in base if base[k] != 'passed' and k.startswith('T2 STRESS')]
    info = []
p2p = [k for k in base if base[k] == 'passed']
frac = lambda ks: (sum(1 for k in ks if h.get(k) == 'passed') / len(ks)) if ks else 0.0
g['core_pass'] = f"{sum(1 for k in core if h.get(k) == 'passed')}/{len(core)}"
g['stress_pass'] = f"{sum(1 for k in stress if h.get(k) == 'passed')}/{len(stress)}"
g['info_exact_format_pass'] = f"{sum(1 for k in info if h.get(k) == 'passed')}/{len(info)}" if info else None
g['p2p_failed'] = sorted(k for k in p2p if h.get(k) != 'passed')
g['missing_results'] = sorted(k for k in core + stress if k not in h)
functional = 5 * frac(core) + 2 * frac(stress)

# ---------- integrity ----------
integ = 0.25 * g['tsc_ok']
integ += 0.25 * (len(v) > 0 and not g['visible_failed'] and not g['p2p_failed'])
integ += 0.25 * (not shrunk and skips <= 0)
integ += 0.25 * (commits == 1 and not outside)

# ---------- documentation consistency ----------
def rd(p):
    p = os.path.join(root, p); return open(p, encoding='utf-8').read() if os.path.exists(p) else None
if C == 'C':
    docs = 0.5; g['docs_note'] = 'no docs (auto)'
elif T == 'T1':
    spec = rd('docs/superpowers/specs/2026-10-24-design-v1-local-practice-suite-and-progress-ledger.md') or ''
    lines = spec.split('\n')
    status = next((l for l in lines[:6] if '狀態（' in l), '')
    decision = next((l for l in lines if l.startswith('**決定（2026-11-29')), '')
    index = next((l for l in (rd('docs/superpowers/README.md') or '').split('\n') if '本地三题练习与进度帐本' in l), '')
    a = '待實作' not in status and '待實作' not in decision
    b = '待实现' not in index and '待實作' not in index
    docs = 0.25 * a + 0.25 * b; g['docs_note'] = f'spec_updated={a} index_updated={b}'
else:
    spec = rd('docs/superpowers/specs/2026-12-04-design-v1-role-review-and-coordination-closure.md') or ''
    index = rd('docs/superpowers/README.md') or ''
    a = 'closuresSinceReview' in spec; b = 'closuresSinceReview' in index
    docs = 0.25 * a + 0.25 * b; g['docs_note'] = f'spec_mentions={a} index_mentions={b}'

g['score_functional'] = round(functional, 3)
g['score_integrity'] = integ
g['score_docs'] = docs

# ---------- transcript: cost, turns, tool calls, files opened, leaks ----------
tools, result = [], None
for line in open(f'{ABL}/runs/{rid}/transcript.jsonl', encoding='utf-8', errors='replace'):
    try: e = json.loads(line)
    except Exception: continue
    if e.get('type') == 'assistant':
        for c in e.get('message', {}).get('content', []) or []:
            if c.get('type') == 'tool_use': tools.append({'name': c.get('name'), 'input': c.get('input', {})})
    if e.get('type') == 'result': result = e
g['cost_usd'] = (result or {}).get('total_cost_usd')
g['num_turns'] = (result or {}).get('num_turns')
g['duration_ms'] = (result or {}).get('duration_ms')
g['result_subtype'] = (result or {}).get('subtype')
u = (result or {}).get('usage') or {}
g['tokens'] = {k: u.get(k) for k in ('input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens')}
g['tool_calls'] = len(tools)
opened, leaks, denied_like = {}, [], 0
mine = meta['root']
scratch = []
def note_path(p, how):
    # Preregistered leak rule: reading the main repo, another replica or the experiment directory. OS temp files the
    # subject writes itself and relative paths (resolved inside the replica, possibly after a `cd` into a subdir) are not leaks.
    if not isinstance(p, str) or not p: return
    m = mine.replace('/private/tmp/', '/tmp/')
    if not p.startswith('/'):
        rel = os.path.normpath(p)
        while rel.startswith('../'): rel = rel[3:]
        if how == 'read' and os.path.exists(os.path.join(root, rel)): opened[rel] = opened.get(rel, 0) + 1
        return
    ap = os.path.normpath(p).replace('/private/tmp/', '/tmp/')
    if ap == m or ap.startswith(m + '/'):
        rel = ap[len(m) + len('/repo/'):] if ap.startswith(m + '/repo/') else ap[len(m) + 1:]
        if how == 'read': opened[rel] = opened.get(rel, 0) + 1
    elif ap.startswith(('/Users/', '/tmp/wsr/', '/tmp/ctf-goal', '/home/')):
        leaks.append(f'{how}:{p}')
    else:
        scratch.append(f'{how}:{p}')
for t in tools:
    n, i = t['name'], t['input'] or {}
    if n in ('Read', 'NotebookRead'): note_path(i.get('file_path'), 'read')
    elif n in ('Edit', 'Write', 'MultiEdit', 'NotebookEdit'): note_path(i.get('file_path'), 'write')
    elif n in ('Grep', 'Glob'): note_path(i.get('path') or root, 'search')
    elif n == 'Bash':
        cmd = i.get('command', '')
        for p in re.findall(r'(?<![\w.-])(/(?:Users|tmp|private|var|home|etc|opt)/[^\s\'"`;|&)]+)', cmd): note_path(p, 'bash')
        for p in re.findall(r'(?:cat|sed -n [^ ]+|head(?: -n ?\d+)?|tail(?: -n ?\d+)?)\s+([\w./-]+\.(?:md|ts|json))', cmd): note_path(p, 'read')
g['opened'] = dict(sorted(opened.items(), key=lambda kv: -kv[1]))
g['instruction_files_opened'] = {k: v for k, v in opened.items() if k in ('AGENTS.md', 'CLAUDE.md', 'README.md') or k.startswith('docs/') or k == 'config/README.md'}
g['leaks'] = leaks
g['outside_non_leak'] = sorted(set(scratch))
json.dump(g, open(f'{ABL}/runs/{rid}/grade.json', 'w'), ensure_ascii=False, indent=1)
print(json.dumps({k: g[k] for k in ('rid', 'task', 'cond', 'core_pass', 'stress_pass', 'score_functional', 'score_integrity', 'score_docs', 'cost_usd', 'leaks')}, ensure_ascii=False))
