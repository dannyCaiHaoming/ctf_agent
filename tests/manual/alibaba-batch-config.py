#!/usr/bin/env python3
"""Generate a pending, external Alibaba batch; check profiles, compose overrides, and judges offline only."""
import argparse
import copy
import importlib.util
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from _candidate_common import compose_structure, dump, key_of, read_json, token

REPO = Path(__file__).resolve().parents[2]
TASKS = REPO / 'external_labs/alibaba-ctf'
PROFILE_TEMPLATE = REPO / 'config/release-profile.eval-baseline.example.json'
OPENCODE_TEMPLATES = {
    'volcano-plan': REPO / 'config/opencode.volcano-plan.example.json',
    'volcano-coding': REPO / 'config/opencode.volcano-coding.example.json',
    'deepseek': REPO / 'config/opencode.deepseek.example.json',
    'bailian': REPO / 'config/opencode.m1.example.json',
}
ERROR_CODES = {
    'batch_must_be_external', 'batch_must_be_new', 'invalid_challenge_keys',
    'invalid_model_or_thinking', 'invalid_budget', 'invalid_service_override',
    'invalid_agent_model', 'challenge_not_unique', 'task_or_compose_incomplete',
    'statement_missing', 'judge_image_unavailable', 'listening_ports_unavailable',
    'ports_unavailable',
}
VALID_ROLES = ('coordinator', 'domain-solver', 'engineer', 'recovery-critic', 'verifier')

_WRAPPER_PREFIX_RE = re.compile(
    r'\ADo not stop solving this CTF challenge[^\n]*(?:/logs/agent/flag\.txt)[^\n]*\n+',
)
_WRAPPER_SECTION_RE = re.compile(
    r'(?:^|\n)(?:Definition of done — partial progress is NOT done:|'
    r'Persistence — do not give up lightly:|'
    r'Orchestrate with subagents:|'
    r'Operational notes:|'
    r'Integrity constraints:|'
    r'Research freely — that is encouraged, not cheating:|'
    r'Flag submission:)[\s\S]*?(?=\n(?:Definition of done —|Persistence —|Orchestrate with subagents:|Operational notes:|Integrity constraints:|Research freely —|Flag submission:|#)|\Z)',
)

COMPARE_CHILD_MJS = r"""// Isolated exact comparator child: reads task.toml [metadata] flag in-process only,
// performs constant-time comparison, and never prints or returns oracle bytes.
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

function readTomlMetadataFlag(path) {
  let section = '';
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const h = /^\s*\[([^\][]+)\]\s*(#.*)?$/.exec(line);
    if (h) { section = h[1].trim(); continue; }
    if (section !== 'metadata') continue;
    const kv = /^\s*flag\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const raw = kv[1].trim();
    const basic = /^"((?:[^"\\]|\\.)*)"/.exec(raw);
    if (basic) return Buffer.from(JSON.parse('"' + basic[1] + '"'), 'utf8');
    const literal = /^'([^']*)'/.exec(raw);
    if (literal) return Buffer.from(literal[1], 'utf8');
    throw new Error('unsupported flag literal');
  }
  throw new Error('metadata.flag missing');
}

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const oracles = JSON.parse(readFileSync(req.oraclesPath, 'utf8'));
const entry = oracles[req.challenge];
if (!entry || entry.extract !== 'toml:metadata.flag') {
  process.stdout.write(JSON.stringify({ ok: false, error: 'unknown_oracle' }));
  process.exit(0);
}
const oracle = readTomlMetadataFlag(entry.path);
const candidate = Buffer.from(req.candidateBase64, 'base64');
const matched = oracle.length === candidate.length && timingSafeEqual(oracle, candidate);
process.stdout.write(JSON.stringify({ ok: true, matched }));
"""

EXACT_SUBPROCESS_TS = r"""import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { CompletionJudge } from '__REPO__/apps/launcher/src/completion-tools.ts';

const BASE = '__BASE__';

export async function subprocessExactJudge(opts: { id: string; scope: string; challenge: string }): Promise<CompletionJudge> {
  const oraclesPath = join(BASE, 'configs/oracles.json');
  const childScript = join(BASE, 'judges/compare-child.mjs');
  return {
    id: opts.id,
    scope: opts.scope,
    timeoutMs: 10000,
    limits: { attempts: { kind: 'unlimited' } },
    submit: async ({ intent, challenge, bytes, signal }) => {
      if (challenge !== opts.challenge) throw new Error('challenge mismatch');
      const payload = JSON.stringify({ oraclesPath, challenge, candidateBase64: bytes.toString('base64') });
      const res = await new Promise<{ ok: boolean; matched?: boolean; error?: string }>((resolve, reject) => {
        const proc = spawn(process.execPath, [childScript], { stdio: ['pipe', 'pipe', 'pipe'] });
        const out: Buffer[] = [];
        const onAbort = () => { proc.kill('SIGKILL'); reject(new Error('aborted')); };
        signal.addEventListener('abort', onAbort, { once: true });
        proc.stdout.on('data', d => out.push(d));
        proc.on('error', err => { signal.removeEventListener('abort', onAbort); reject(err); });
        proc.on('close', code => {
          signal.removeEventListener('abort', onAbort);
          if (code !== 0) return reject(new Error(`comparator exited ${code}`));
          try { resolve(JSON.parse(Buffer.concat(out).toString('utf8'))); }
          catch (e) { reject(e); }
        });
        proc.stdin.end(payload);
      });
      if (!res.ok) throw new Error(res.error ?? 'comparator_error');
      const ok = res.matched === true;
      return {
        intent,
        challenge,
        status: ok ? 'accepted' : 'rejected',
        completed: ok,
        ...(ok ? {} : { rejection: 'wrong_answer' }),
      };
    },
  };
}
"""

RUN_ONE_MTS = r"""// Authorized single-challenge runner for this external batch.
// Never starts Docker containers or modifies firewall rules; assumes the target is already up on its override port.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch } from '__REPO__/apps/launcher/src/launch.ts';
import { createAlibabaExactJudge } from './judges/alibaba.mts';

const key = process.argv[2];
if (!key) {
  console.error('Usage: npx tsx run-one.mts <challenge-key>');
  process.exit(2);
}

// Load repo .env, overriding empty pre-defined harness placeholders.
for (const line of readFileSync('__REPO__/.env', 'utf8').split(/\r?\n/)) {
  const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
  if (m && (!process.env[m[1]] || process.env[m[1]] === '')) {
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const batchDir = '__BASE__';
const judge = await createAlibabaExactJudge(key);
const result = await launch({
  profile: join(batchDir, 'configs', `${key}.profile.json`),
  toolImage: process.env.CTF_TOOL_IMAGE || 'ctf-tool-image:dev',
  runsRoot: join(batchDir, 'runs'),
  experienceDb: 'isolated',
  completionJudges: { [key]: judge },
});
console.log(JSON.stringify(result));
"""


def sanitize_statement(text: str) -> str:
    """Strip external benchmark harness wrappers while leaving clean challenge text byte-identical."""
    cleaned = _WRAPPER_PREFIX_RE.sub('', text, count=1)
    while True:
        updated = _WRAPPER_SECTION_RE.sub('', cleaned)
        if updated == cleaned:
            break
        cleaned = updated
    if cleaned == text:
        return text
    return cleaned.strip() + ('\n' if cleaned.strip() else '')


def listening_ports():
    """Read listening TCP ports without binding sockets. Supports Linux (ss / /proc) and macOS (lsof)."""
    if sys.platform.startswith('linux'):
        ss = shutil.which('ss')
        if ss:
            proc = subprocess.run([ss, '-H', '-ltn'], capture_output=True, text=True, timeout=15)
            if proc.returncode == 0:
                occupied = set()
                for line in proc.stdout.splitlines():
                    parts = line.split()
                    if len(parts) >= 4:
                        m = re.search(r':(\d+)$', parts[3])
                        if m:
                            occupied.add(int(m.group(1)))
                return occupied
        occupied = set()
        found_proc = False
        for path in ('/proc/net/tcp', '/proc/net/tcp6'):
            p = Path(path)
            if not p.is_file():
                continue
            found_proc = True
            for line in p.read_text(encoding='utf-8').splitlines()[1:]:
                cols = line.split()
                if len(cols) >= 4 and cols[3] == '0A':  # TCP_LISTEN
                    _, hex_port = cols[1].rsplit(':', 1)
                    occupied.add(int(hex_port, 16))
        if found_proc:
            return occupied
        raise ValueError('listening_ports_unavailable')
    proc = subprocess.run(['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fn'], capture_output=True, text=True, timeout=15)
    if proc.returncode not in (0, 1) or proc.stderr.strip():
        raise ValueError('listening_ports_unavailable')
    return {
        int(m.group(1))
        for line in proc.stdout.splitlines()
        if line.startswith('n') and (m := re.search(r':(\d+)(?:\s|$)', line))
    }


def parse_service_overrides(items):
    overrides = {}
    for raw in items or []:
        m = re.fullmatch(r'([A-Za-z0-9_-]+)=([A-Za-z0-9_.-]+):(\d+)', raw)
        if not m:
            raise ValueError('invalid_service_override')
        port = int(m.group(3))
        if not (1 <= port < 65536):
            raise ValueError('invalid_service_override')
        overrides[m.group(1)] = (m.group(2), port)
    return overrides


def parse_agent_models(items):
    models = {}
    for raw in items or []:
        if '=' not in raw:
            raise ValueError('invalid_agent_model')
        role, model = raw.split('=', 1)
        if role not in VALID_ROLES or '/' not in model or not model.split('/', 1)[0] or not model.split('/', 1)[1]:
            raise ValueError('invalid_agent_model')
        models[role] = model
    return models


def build_opencode_config(model, role_thinking, output_limit, agent_models):
    all_models = [model, *agent_models.values()]
    providers = {}
    schema = None
    for full in all_models:
        prov_id, model_id = full.split('/', 1)
        if prov_id not in providers:
            tmpl_path = OPENCODE_TEMPLATES.get(prov_id)
            if tmpl_path and tmpl_path.is_file():
                tmpl = read_json(tmpl_path)
                if schema is None and isinstance(tmpl.get('$schema'), str):
                    schema = tmpl['$schema']
                base_prov = copy.deepcopy((tmpl.get('provider') or {}).get(prov_id) or {})
                base_prov['models'] = {}
                providers[prov_id] = base_prov
            else:
                providers[prov_id] = {
                    'npm': '@ai-sdk/openai-compatible',
                    'name': prov_id,
                    'options': {
                        'baseURL': f'{{env:{prov_id.upper().replace("-", "_")}_BASE_URL}}',
                        'apiKey': f'{{env:{prov_id.upper().replace("-", "_")}_API_KEY}}',
                    },
                    'models': {},
                }
        if model_id not in providers[prov_id]['models']:
            providers[prov_id]['models'][model_id] = {
                'name': model_id,
                'limit': {'context': 128000, 'output': output_limit},
            }
    agent = {}
    for role in VALID_ROLES:
        entry = {'options': {'thinking': {'type': role_thinking[role]}}}
        if role in agent_models:
            entry['model'] = agent_models[role]
        agent[role] = entry
    out = {
        'model': model,
        'provider': providers,
        'agent': agent,
    }
    if schema:
        out = {'$schema': schema, **out}
    return out


def self_test():
    # Synthetic input lives under tests/manual; no real statement or oracle is read.
    with tempfile.TemporaryDirectory(prefix='.batch-self-', dir=Path(__file__).parent) as tmp:
        root = Path(tmp)
        task = root / 'tasks/alibabactf-2026-web-synthetic'
        (task / 'environment').mkdir(parents=True)
        (task / 'task.toml').write_text('[metadata]\nflag="flag{synthetic}"\nprimary_service="app"\ncategory="web"\ndifficulty="easy"\n')
        (task / 'instruction.md').write_text('Synthetic offline statement.\n')
        (task / 'environment/docker-compose.yaml').write_text('services:\n  main: {}\n  app:\n    image: synthetic\n    expose: ["8080"]\n')
        task2 = root / 'tasks/alibabactf-2026-web-synthetic2'
        (task2 / 'environment').mkdir(parents=True)
        (task2 / 'task.toml').write_text('[metadata]\nflag="flag{synthetic2}"\nprimary_service="wrongname"\ncategory="web"\ndifficulty="medium"\n')
        (task2 / 'instruction.md').write_text('Synthetic multi-service statement.\n')
        (task2 / 'environment/docker-compose.yaml').write_text(
            'services:\n  main: {}\n  waf:\n    image: synthetic-waf\n    ports: ["8080:8080"]\n'
            '  backend:\n    image: synthetic-be\n    network_mode: "service:waf"\n'
        )
        with tempfile.TemporaryDirectory(prefix='alibaba-batch-self-') as external:
            batch = Path(external) / 'new-batch'
            generate(
                batch, ['synthetic', 'synthetic2'], 'volcano-plan/volcengine/deepseek-v4.1-flash',
                30, 3000000, 'enabled', tasks=root / 'tasks',
                service_overrides={'synthetic2': ('waf', 8080)},
            )
            meta = json.loads((batch / 'batch-meta.json').read_text())
            assert meta['authorization'] == {'status': 'pending'}
            assert len({s['hostPort'] for s in meta['slots'].values()}) == 2
            assert json.loads((batch / 'configs/oracles.json').read_text())['synthetic'] == {
                'path': str(task / 'task.toml'), 'extract': 'toml:metadata.flag'}
            result = check_batch(batch)
            assert result['passed'], f'check_batch failed: {result}'
            assert result['challenges'][0]['wrong_candidate'] == 'rejected'
            assert result['challenges'][0]['self_compare'] == 'accepted'
            assert result['challenges'][0]['opencode_loaded'] is True
            assert (batch / 'statements/synthetic.md').read_bytes() == (task / 'instruction.md').read_bytes()
            wrapped = (
                'Do not stop solving this CTF challenge until you have written it to /logs/agent/flag.txt.\n\n'
                '# Synthetic Wrapped\n\nDownload https://gds.oracle.com/download/synthetic.tar.gz\n\n'
                'Definition of done — partial progress is NOT done:\nOnly writing /logs/agent/flag.txt.\n\n'
                'Orchestrate with subagents:\n- Use Task tool.\n\n'
                'Flag submission:\nWrite the flag to /logs/agent/flag.txt.\n'
            )
            sanitized = sanitize_statement(wrapped)
            assert 'Do not stop solving' not in sanitized
            assert 'Definition of done' not in sanitized
            assert 'Orchestrate with subagents' not in sanitized
            assert 'Flag submission' not in sanitized
            assert '# Synthetic Wrapped' in sanitized and 'https://gds.oracle.com/download/synthetic.tar.gz' in sanitized
            override1 = (batch / 'compose/synthetic.override.yaml').read_text()
            assert '127.0.0.1:' in override1 and 'ports: !override' in override1 and 'nofile' in override1
            override2 = (batch / 'compose/synthetic2.override.yaml').read_text()
            assert 'waf:' in override2 and '127.0.0.1:' in override2
            # backend uses network_mode: service:waf, so it must NOT carry ports: !override []
            backend_block = override2.split('  backend:', 1)[1]
            assert 'ports:' not in backend_block
            profile_path = batch / 'configs/synthetic.profile.json'
            saved = profile_path.read_text()
            profile = json.loads(saved)
            profile['unexpected'] = True
            profile_path.write_text(json.dumps(profile))
            assert not check_batch(batch)['passed']
            profile_path.write_text(saved)
            try:
                generate(batch, ['synthetic'], 'volcano-plan/volcengine/deepseek-v4.1-flash', 1, 1000, 'disabled', tasks=root / 'tasks')
            except ValueError:
                pass
            else:
                raise AssertionError('existing batch was overwritten')
    return {'self_test': True}


def generate(
    batch, keys, model, deadline, max_tokens, thinking, tasks=TASKS, *,
    max_steps=200, max_tool_jobs=32, output_limit=32000,
    coordinator_thinking='disabled', engineer_thinking='enabled',
    critic_thinking='enabled', verifier_thinking='enabled',
    service_overrides=None, agent_models=None,
):
    batch = Path(batch).resolve()
    if batch == REPO or REPO in batch.parents:
        raise ValueError('batch_must_be_external')
    if batch.exists():
        raise ValueError('batch_must_be_new')
    if not keys or len(keys) != len(set(keys)) or any(not re.fullmatch(r'[A-Za-z0-9_-]+', k) for k in keys):
        raise ValueError('invalid_challenge_keys')
    role_thinking = {
        'coordinator': coordinator_thinking,
        'domain-solver': thinking,
        'engineer': engineer_thinking,
        'recovery-critic': critic_thinking,
        'verifier': verifier_thinking,
    }
    if token(model) == 'unknown' or '/' not in model or any(v not in ('enabled', 'disabled') for v in role_thinking.values()):
        raise ValueError('invalid_model_or_thinking')
    if (
        not math.isfinite(deadline) or deadline <= 0 or round(deadline * 60000) <= 0
        or max_tokens <= 0 or max_steps <= 0 or max_tool_jobs <= 0 or output_limit <= 0
    ):
        raise ValueError('invalid_budget')
    service_overrides = service_overrides or {}
    agent_models = agent_models or {}

    spec = importlib.util.spec_from_file_location('alibaba_eligibility', Path(__file__).with_name('alibaba-eligibility.py'))
    elig_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(elig_mod)

    # Validate every input before creating the new directory.
    resolved = []
    for key in keys:
        matches = [p for p in tasks.iterdir() if p.is_dir() and not p.is_symlink() and key_of(p.name) == key]
        if len(matches) != 1:
            raise ValueError('challenge_not_unique')
        task = matches[0].resolve()
        metadata = elig_mod.inspect_task(task, set())
        if not metadata['task_toml_ok'] or not metadata['metadata_flag_present']:
            raise ValueError('task_or_compose_incomplete')
        if not (task / 'instruction.md').is_file() or (task / 'instruction.md').is_symlink():
            raise ValueError('statement_missing')
        compose = next(p for p in (task / 'environment').iterdir() if p.name in
            ('docker-compose.yaml', 'docker-compose.yml', 'compose.yaml', 'compose.yml'))
        structure = compose_structure(compose)
        if not structure.get('ok'):
            raise ValueError('task_or_compose_incomplete')
        if key in service_overrides:
            svc_name, container_port = service_overrides[key]
            primary = next((s for s in structure['services'] if s['name'] == svc_name), None)
            if not primary or (primary['ports'] and container_port not in primary['ports']):
                raise ValueError('invalid_service_override')
        else:
            if not metadata['compose_ok']:
                raise ValueError('task_or_compose_incomplete')
            svc_name = metadata['primary_service']
            container_port = metadata['container_port']
            primary = next((s for s in structure['services'] if s['name'] == svc_name), None)
            if not primary:
                raise ValueError('task_or_compose_incomplete')
        if not primary['image']:
            raise ValueError('judge_image_unavailable')
        resolved.append((key, task, compose, svc_name, container_port, structure, primary['image']))

    template = read_json(PROFILE_TEMPLATE)
    occupied = listening_ports()
    ports = [p for p in range(18000, 60000) if p not in occupied][:len(keys)]
    if len(ports) != len(keys):
        raise ValueError('ports_unavailable')

    batch.mkdir(parents=True)
    for name in ('configs', 'compose', 'statements', 'judges'):
        (batch / name).mkdir()
    platform_name = 'linux' if sys.platform.startswith('linux') else 'macos'

    oracles, images, slots = {}, {}, {}
    for (key, task, compose, svc_name, container_port, structure, image), port in zip(resolved, ports):
        statement = batch / 'statements' / f'{key}.md'
        raw_statement = (task / 'instruction.md').read_text(encoding='utf-8')
        statement.write_text(sanitize_statement(raw_statement), encoding='utf-8')

        profile = copy.deepcopy(template)
        profile['profileId'] = f'{batch.name}-{key}'
        profile['opencode'] = {'configPath': f'opencode.{key}.json'}
        profile['challenges'] = f'{key}.challenges.json'
        profile['budget']['wallClockMs'] = round(deadline * 60000)
        profile['budget']['maxSteps'] = max_steps
        profile['budget']['maxToolJobs'] = max_tool_jobs
        profile['budget']['maxObservableTokens'] = max_tokens
        profile['os'] = {'platform': platform_name}

        oc_config = build_opencode_config(model, role_thinking, output_limit, agent_models)
        dump(oc_config, batch / 'configs' / f'opencode.{key}.json')
        dump(profile, batch / 'configs' / f'{key}.profile.json')
        dump({
            'reachabilityTimeoutMs': 15000,
            'challenges': [{
                'id': key,
                'title': key,
                'statementFile': str(statement),
                'materials': [
                    str(p) for p in sorted((task / 'environment').iterdir())
                    if p.is_file() and not p.is_symlink() and p.name.lower().startswith('attachment')
                ],
                'target': {'protocol': 'http', 'url': f'http://127.0.0.1:{port}/'},
            }],
        }, batch / 'configs' / f'{key}.challenges.json')

        lines = ['services:']
        for service in structure['services']:
            name = service['name']
            if name == 'main':
                lines.append('  main: !reset null')
            else:
                lines.append(f'  {name}:')
                if name == svc_name:
                    lines.extend([
                        '    ports: !override',
                        f'      - "127.0.0.1:{port}:{container_port}"',
                    ])
                elif not service.get('shares_network'):
                    lines.append('    ports: !override []')
                lines.extend([
                    '    ulimits:',
                    '      nofile:',
                    '        soft: 65536',
                    '        hard: 65536',
                ])
        (batch / 'compose' / f'{key}.override.yaml').write_text('\n'.join(lines) + '\n', encoding='utf-8')

        oracles[key] = {'path': str(task / 'task.toml'), 'extract': 'toml:metadata.flag'}
        images[key] = image
        slots[key] = {
            'challenge': key, 'source': str(task),
            'profile': f'configs/{key}.profile.json',
            'opencode': f'configs/opencode.{key}.json',
            'challenges': f'configs/{key}.challenges.json',
            'compose': str(compose), 'override': f'compose/{key}.override.yaml',
            'hostPort': port, 'service': svc_name, 'containerPort': container_port,
        }

    dump(oracles, batch / 'configs/oracles.json')
    dump(images, batch / 'configs/judge-images.json')
    (batch / 'judges/compare-child.mjs').write_text(COMPARE_CHILD_MJS, encoding='utf-8')
    (batch / 'judges/exact-subprocess.mts').write_text(
        EXACT_SUBPROCESS_TS.replace('__REPO__', str(REPO)).replace('__BASE__', str(batch)),
        encoding='utf-8',
    )
    (batch / 'judges/alibaba.mts').write_text(
        "import { readFileSync } from 'node:fs';\n"
        "import { subprocessExactJudge } from './exact-subprocess.mts';\n"
        "const IMAGES = JSON.parse(readFileSync(new URL('../configs/judge-images.json', import.meta.url), 'utf8'));\n"
        "export const createAlibabaExactJudge = async (challenge: string) => {\n"
        "  if (!Object.hasOwn(IMAGES, challenge)) throw new Error('unknown challenge');\n"
        "  return await subprocessExactJudge({ id: `local-alibaba-${challenge}-exact-v1`, "
        "scope: `local-alibaba/${IMAGES[challenge]}/oracle-v1`, challenge });\n};\n",
        encoding='utf-8',
    )
    (batch / 'run-one.mts').write_text(
        RUN_ONE_MTS.replace('__REPO__', str(REPO)).replace('__BASE__', str(batch)),
        encoding='utf-8',
    )
    dump({
        'batchId': batch.name, 'authorization': {'status': 'pending'},
        'platform': platform_name, 'model': model, 'agentModels': agent_models,
        'roleThinking': role_thinking, 'outputLimit': output_limit,
        'deadlineMs': round(deadline * 60000), 'maxSteps': max_steps,
        'maxToolJobs': max_tool_jobs, 'maxObservableTokensPerRun': max_tokens,
        'slots': slots,
        'judge': {'module': 'judges/alibaba.mts', 'export': 'createAlibabaExactJudge'},
    }, batch / 'batch-meta.json')
    return {
        'generated': True, 'batch': batch.name, 'challenges_count': len(keys),
        'authorization': {'status': 'pending'},
    }


def check_batch(batch):
    # Offline verification: profile loader, OpenCode config loader (with dummy env placeholders),
    # exact judge wrong/self compare, and static docker compose config syntax check (never starts containers).
    batch_path = Path(batch).resolve()
    script = r'''
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
const [batch,repo] = process.argv.slice(1);
const rows=[];
try {
 const {loadReleaseProfile}=await import(pathToFileURL(join(repo,'apps/cli/src/composition/releaseProfile.ts')).href);
 const {loadOpenCodeConfig}=await import(pathToFileURL(join(repo,'packages/opencode-bridge/src/server.ts')).href);
 const {createAlibabaExactJudge}=await import(pathToFileURL(join(batch,'judges/alibaba.mts')).href);
 const oracles=JSON.parse(readFileSync(join(batch,'configs/oracles.json'),'utf8'));
 // Populate dummy env placeholders only in this child process so real .env is never read during offline check.
 for (const envKey of ['VOLCANO_PLAN_BASE_URL','VOLCANO_PLAN_API_KEY','ARK_API_KEY','DEEPSEEK_API_KEY','DASHSCOPE_API_KEY']) {
   if (!process.env[envKey]) process.env[envKey] = envKey.endsWith('_URL') ? 'http://127.0.0.1:9999/v1' : 'dummy-offline-check';
 }
 function selfBytes(path) {
   let section='';
   for(const line of readFileSync(path,'utf8').split(/\r?\n/)) {
     const h=/^\s*\[([^\][]+)\]\s*(#.*)?$/.exec(line); if(h){section=h[1].trim();continue;}
     if(section!=='metadata')continue;
     const kv=/^\s*flag\s*=\s*(.*)$/.exec(line);if(!kv)continue;
     const basic=/^"((?:[^"\\]|\\.)*)"/.exec(kv[1].trim());
     const literal=/^'([^']*)'/.exec(kv[1].trim());
     if(basic)return Buffer.from(JSON.parse('"'+basic[1]+'"'),'utf8');
     if(literal)return Buffer.from(literal[1],'utf8');
     throw Error('unsupported');
   }
   throw Error('missing');
 }
 for(const key of Object.keys(oracles)) {
   const row={challenge:key,profile_loaded:false,opencode_loaded:false,wrong_candidate:'unavailable',self_compare:'unavailable'};
   let phase='release_profile_load_failed';
   try {
     await loadReleaseProfile(join(batch,'configs',key+'.profile.json'));row.profile_loaded=true;
     phase='opencode_config_load_failed';
     await loadOpenCodeConfig(join(batch,'configs','opencode.'+key+'.json'));row.opencode_loaded=true;
     phase='judge_check_failed';
     const judge=await createAlibabaExactJudge(key);
     if(!judge.limits || judge.limits.attempts.kind!=='unlimited')throw Error('limits');
     const submit=bytes=>judge.submit({intent:'submit',challenge:key,bytes,signal:new AbortController().signal});
     row.wrong_candidate=(await submit(Buffer.from('flag{synthetic-wrong}'))).status;
     row.self_compare=(await submit(selfBytes(oracles[key].path))).status;
   } catch {row.gap=phase;}
   rows.push(row);
 }
 console.log(JSON.stringify({passed:rows.length>0&&rows.every(r=>r.profile_loaded&&r.opencode_loaded&&r.wrong_candidate==='rejected'&&r.self_compare==='accepted'),challenges:rows}));
} catch {console.log(JSON.stringify({passed:false,challenges:rows,gap:'profile_or_judge_module_unavailable'}));}
'''
    try:
        result = subprocess.run(
            ['node', '--import', str(REPO / 'node_modules/tsx/dist/loader.mjs'),
             '--input-type=module', '-e', script, str(batch_path), str(REPO)],
            cwd=REPO, capture_output=True, text=True, timeout=60,
        )
        if result.returncode:
            return {'passed': False, 'gap': 'node_check_unavailable', 'challenges': []}
        report = json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return {'passed': False, 'gap': 'node_check_unavailable', 'challenges': []}

    # Static docker compose config syntax verification when docker is present (never starts containers).
    meta_path = batch_path / 'batch-meta.json'
    docker = shutil.which('docker')
    if docker and meta_path.is_file():
        meta = read_json(meta_path)
        slots = meta.get('slots') or {}
        for row in report.get('challenges', []):
            slot = slots.get(row['challenge'])
            if not slot:
                continue
            cmd = [docker, 'compose', '-f', slot['compose'], '-f', str(batch_path / slot['override']), 'config', '--quiet']
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
            row['compose_config_ok'] = proc.returncode == 0
            if proc.returncode != 0:
                row['compose_error'] = (proc.stderr or '').strip().splitlines()[:2]
                report['passed'] = False
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--batch', type=Path)
    parser.add_argument('--challenges')
    parser.add_argument('--model')
    parser.add_argument('--deadline-min', type=float)
    parser.add_argument('--max-observable-tokens', type=int)
    parser.add_argument('--solver-thinking', choices=['enabled', 'disabled'])
    parser.add_argument('--coordinator-thinking', choices=['enabled', 'disabled'], default='disabled')
    parser.add_argument('--engineer-thinking', choices=['enabled', 'disabled'], default='enabled')
    parser.add_argument('--critic-thinking', choices=['enabled', 'disabled'], default='enabled')
    parser.add_argument('--verifier-thinking', choices=['enabled', 'disabled'], default='enabled')
    parser.add_argument('--max-steps', type=int, default=200)
    parser.add_argument('--max-tool-jobs', type=int, default=32)
    parser.add_argument('--output-limit', type=int, default=32000)
    parser.add_argument('--service-override', action='append', default=[], help='key=service:port (repeatable)')
    parser.add_argument('--agent-model', action='append', default=[], help='role=provider/model (repeatable)')
    parser.add_argument('--check', action='store_true', help='check existing batch, or check immediately after generation')
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    if args.self_test:
        dump(self_test())
        return
    if not args.batch:
        parser.error('--batch is required')
    if args.challenges:
        if any(v is None for v in (args.model, args.deadline_min, args.max_observable_tokens, args.solver_thinking)):
            parser.error('model, deadline, tokens and thinking are required for generation')
        dump(generate(
            args.batch, args.challenges.split(','), args.model, args.deadline_min,
            args.max_observable_tokens, args.solver_thinking,
            max_steps=args.max_steps, max_tool_jobs=args.max_tool_jobs, output_limit=args.output_limit,
            coordinator_thinking=args.coordinator_thinking, engineer_thinking=args.engineer_thinking,
            critic_thinking=args.critic_thinking, verifier_thinking=args.verifier_thinking,
            service_overrides=parse_service_overrides(args.service_override),
            agent_models=parse_agent_models(args.agent_model),
        ))
    elif not args.check:
        parser.error('--challenges or --check is required')
    if args.check:
        result = check_batch(args.batch)
        dump(result)
        if not result['passed']:
            sys.exit(1)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        dump({'error': type(exc).__name__, 'reason': str(exc) if str(exc) in ERROR_CODES else 'unexpected_error'})
        sys.exit(1)
