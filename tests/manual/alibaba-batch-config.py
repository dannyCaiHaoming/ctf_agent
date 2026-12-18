#!/usr/bin/env python3
"""Generate a pending, external Alibaba batch; check profiles, compose overrides, and judges offline only."""
import argparse
import copy
import importlib.util
import ipaddress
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
    'ports_unavailable', 'subnets_unavailable', 'callback_network_unsupported',
    'invalid_eval_tier', 'invalid_solver_closure_calls',
}
# Budget tiers mirror config/release-profile.eval-*.example.json (deadline in minutes).
JS_MAX_SAFE_INTEGER = 9007199254740991
EVAL_TIERS = {
    'baseline': {'deadline': 20, 'max_steps': 120, 'max_tool_jobs': 16, 'max_tokens': 800000},
    'smoke': {'deadline': 15, 'max_steps': 80, 'max_tool_jobs': 12, 'max_tokens': 400000},
    'standard': {'deadline': 30, 'max_steps': 200, 'max_tool_jobs': 32, 'max_tokens': 2000000},
    'long': {'deadline': 45, 'max_steps': 300, 'max_tool_jobs': 48, 'max_tokens': 3500000},
}
# Linux callback pinning: each pinned slot gets one /24 from this pool; its first host is the callback gateway.
CALLBACK_SUBNET_POOL = ipaddress.IPv4Network('172.20.0.0/14')
CALLBACK_SUBNET_PREFIX = 24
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


def parse_solver_closure_calls(raw):
    # None keeps the template value; 'off' removes the field; otherwise a JS safe positive integer
    # (releaseProfile.ts and release-profile.schema.json bound it the same way).
    if raw is None:
        return None
    if isinstance(raw, bool):
        raise ValueError('invalid_solver_closure_calls')
    if isinstance(raw, int):
        value = raw
    elif isinstance(raw, str):
        text = raw.strip()
        if text.lower() == 'off':
            return 'off'
        if not re.fullmatch(r'[0-9]+', text):
            raise ValueError('invalid_solver_closure_calls')
        value = int(text)
    else:
        raise ValueError('invalid_solver_closure_calls')
    if not 1 <= value <= JS_MAX_SAFE_INTEGER:
        raise ValueError('invalid_solver_closure_calls')
    return value


def resolve_cli_budgets(args):
    # With --eval-tier, every budget not given on the command line comes from that tier; explicit values win.
    # Without it the legacy rules hold: deadline and tokens are required, steps default 200 and jobs 32.
    values = {
        'deadline': args.deadline_min, 'max_steps': args.max_steps,
        'max_tool_jobs': args.max_tool_jobs, 'max_tokens': args.max_observable_tokens,
    }
    tier = getattr(args, 'eval_tier', None)
    if tier is not None:
        if tier not in EVAL_TIERS:
            raise ValueError('invalid_eval_tier')
        return {k: (EVAL_TIERS[tier][k] if v is None else v) for k, v in values.items()}
    if values['deadline'] is None or values['max_tokens'] is None:
        raise ValueError('invalid_budget')
    if values['max_steps'] is None:
        values['max_steps'] = 200
    if values['max_tool_jobs'] is None:
        values['max_tool_jobs'] = 32
    return values


def template_provider(template, prov_id):
    """Provider entry of an OpenCode example config: native v2 `providers` (V15) or the v1 `provider` container.

    Both key styles inside the entry (`package`/`npm`, `settings`/`options`) are kept as written; the launcher's
    loader translates them and refuses a conflicting pair. The two containers must agree when both name the provider.
    """
    found = []
    for key in ('providers', 'provider'):
        container = template.get(key)
        if isinstance(container, dict) and isinstance(container.get(prov_id), dict):
            found.append(container[prov_id])
    if len(found) == 2 and found[0] != found[1]:
        raise ValueError('template_provider_conflict')
    entry = found[0] if found else {}
    settings = [entry.get(key) for key in ('settings', 'options') if key in entry]
    if len(settings) == 2 and settings[0] != settings[1]:
        raise ValueError('template_provider_conflict')
    return entry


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
                base_prov = copy.deepcopy(template_provider(tmpl, prov_id))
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


def callback_pinning_required(platform_name, template):
    """Linux, explicit local-docker, allowed local-listener callback: the template loopback is unreachable from containers."""
    deployment = template.get('deployment') if isinstance(template, dict) else None
    callback = deployment.get('callback') if isinstance(deployment, dict) else None
    return (platform_name == 'linux' and isinstance(callback, dict)
            and deployment.get('mode') == 'local-docker'
            and callback.get('policy') == 'allowed' and callback.get('backend') == 'local-listener')


def callback_network(structure):
    """Return the single effective network name of the kept services, or raise callback_network_unsupported."""
    unsupported = ValueError('callback_network_unsupported')
    if structure.get('networks_ambiguous'):
        raise unsupported
    kept = [svc for svc in structure.get('services') or [] if svc.get('name') != 'main']
    if any(not svc.get('name') for svc in kept):
        raise unsupported
    by_name = {svc['name']: svc for svc in kept}
    union = set()
    for svc in kept:
        mode = svc.get('network_mode')
        if mode == 'service':
            seen = {svc['name']}
            current = svc
            while current.get('network_mode') == 'service':
                target = current.get('network_mode_target')
                if not target or target == 'main' or target not in by_name or target in seen:
                    raise unsupported
                seen.add(target)
                current = by_name[target]
            if current.get('network_mode') is not None:
                raise unsupported
            continue
        if mode is not None:
            raise unsupported
        if svc.get('networks_ambiguous'):
            raise unsupported
        names = svc.get('networks')
        union |= {'default'} if names is None else set(names)
    if len(union) != 1:
        raise unsupported
    name = next(iter(union))
    declared = (structure.get('networks') or {}).get(name)
    if declared is not None and any(declared.get(k) is not False for k in ('ambiguous', 'external', 'internal', 'has_ipam')):
        raise unsupported
    return name


def _ipv4_network(text):
    try:
        net = ipaddress.ip_network(str(text).strip(), strict=False)
    except ValueError:
        return None
    return net if isinstance(net, ipaddress.IPv4Network) else None


def parse_proc_net_route(text):
    """IPv4 destinations from /proc/net/route (little-endian hex); the default route (mask 0) is skipped."""
    nets = []
    for line in text.splitlines()[1:]:
        cols = line.split()
        if len(cols) < 8:
            continue
        try:
            dest = ipaddress.IPv4Address(int(cols[1], 16).to_bytes(4, 'little'))
            mask = ipaddress.IPv4Address(int(cols[7], 16).to_bytes(4, 'little'))
        except (ValueError, OverflowError):
            continue
        if int(mask) == 0:
            continue
        net = _ipv4_network(f'{dest}/{mask}')
        if net is not None:
            nets.append(net)
    return nets


def parse_ip_route(text):
    """IPv4 destinations from `ip -4 route show`; `default` routes are skipped."""
    nets = []
    for line in text.splitlines():
        first = line.split()[0] if line.split() else ''
        if not first or first == 'default':
            continue
        net = _ipv4_network(first if '/' in first else f'{first}/32')
        if net is not None and net.prefixlen > 0:
            nets.append(net)
    return nets


def host_used_networks():
    """Existing Docker IPAM subnets plus host IPv4 routes; raises subnets_unavailable when they cannot be listed."""
    docker = shutil.which('docker')
    if not docker:
        raise ValueError('subnets_unavailable')
    try:
        listed = subprocess.run([docker, 'network', 'ls', '-q'], capture_output=True, text=True, timeout=15)
        if listed.returncode:
            raise ValueError('subnets_unavailable')
        ids = listed.stdout.split()
        used = []
        if ids:
            inspected = subprocess.run([docker, 'network', 'inspect', *ids], capture_output=True, text=True, timeout=30)
            if inspected.returncode:
                raise ValueError('subnets_unavailable')
            for item in json.loads(inspected.stdout or '[]'):
                for cfg in ((item.get('IPAM') or {}).get('Config') or []):
                    net = _ipv4_network(cfg.get('Subnet', '')) if isinstance(cfg, dict) else None
                    if net is not None:
                        used.append(net)
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        raise ValueError('subnets_unavailable') from None
    routes_read = False
    proc_route = Path('/proc/net/route')
    if proc_route.is_file():
        used.extend(parse_proc_net_route(proc_route.read_text(encoding='utf-8')))
        routes_read = True
    ip = shutil.which('ip')
    if ip:
        try:
            shown = subprocess.run([ip, '-4', 'route', 'show'], capture_output=True, text=True, timeout=15)
            if shown.returncode == 0:
                used.extend(parse_ip_route(shown.stdout))
                routes_read = True
        except (OSError, subprocess.TimeoutExpired):
            pass
    if not routes_read:
        raise ValueError('subnets_unavailable')
    return used


def allocate_subnets(count, used):
    """Pick `count` /24 subnets from the pool that overlap neither `used` nor each other."""
    taken = list(used)
    picked = []
    for candidate in CALLBACK_SUBNET_POOL.subnets(new_prefix=CALLBACK_SUBNET_PREFIX):
        if len(picked) == count:
            break
        if any(candidate.overlaps(other) for other in taken):
            continue
        picked.append(candidate)
        taken.append(candidate)
    if len(picked) != count:
        raise ValueError('subnets_unavailable')
    return picked


def subnet_gateway(subnet):
    return str(next(ipaddress.IPv4Network(subnet).hosts()))


def host_is_loopback_or_wildcard(host):
    if not isinstance(host, str) or not host.strip():
        return True
    text = host.strip().strip('[]').lower()
    name = text.rstrip('.')
    if name == 'localhost' or name.endswith('.localhost'):
        return True
    try:
        addr = ipaddress.ip_address(text.split('%', 1)[0])
    except ValueError:
        return False
    mapped = getattr(addr, 'ipv4_mapped', None)
    if mapped is not None:
        addr = mapped
    return addr.is_loopback or addr.is_unspecified


def docker_compose_config(compose, override):
    """Static `docker compose config --format json` render; None when docker is unavailable. Never starts containers."""
    docker = shutil.which('docker')
    if not docker:
        return None
    try:
        proc = subprocess.run([docker, 'compose', '-f', str(compose), '-f', str(override), 'config', '--format', 'json'],
                              capture_output=True, text=True, timeout=30)
    except OSError:
        return None
    except subprocess.TimeoutExpired:
        return (1, '', '')
    return (proc.returncode, proc.stdout, proc.stderr)


def self_test():
    # Synthetic input lives under tests/manual; no real statement or oracle is read. Docker is only used for a static
    # `docker compose config` render when present; every other compose render below is an in-memory fake.
    marker = 'SYNTHETIC-SELFTEST-STDERR-MARKER-7f3a'
    model = 'volcano-plan/volcengine/deepseek-v4.1-flash'
    with tempfile.TemporaryDirectory(prefix='.batch-self-', dir=Path(__file__).parent) as tmp:
        root = Path(tmp)
        tasks = root / 'tasks'

        def make_task(key, compose_text, primary='app', instruction='Synthetic offline statement.\n'):
            task = tasks / f'alibabactf-2026-web-{key}'
            (task / 'environment').mkdir(parents=True)
            (task / 'task.toml').write_text(
                f'[metadata]\nflag="flag{{{key}}}"\nprimary_service="{primary}"\ncategory="web"\ndifficulty="easy"\n')
            (task / 'instruction.md').write_text(instruction)
            (task / 'environment/docker-compose.yaml').write_text(compose_text)
            return task

        task = make_task('synthetic', 'services:\n  main: {}\n  app:\n    image: synthetic\n    expose: ["8080"]\n')
        make_task('synthetic2',
            'services:\n  main: {}\n  waf:\n    image: synthetic-waf\n    ports: ["8080:8080"]\n'
            '  backend:\n    image: synthetic-be\n    network_mode: "service:waf"\n',
            primary='wrongname', instruction='Synthetic multi-service statement.\n')
        app = '  app:\n    image: synthetic\n    expose: ["8080"]\n'
        unsupported = {
            'twonet': 'services:\n  main: {}\n' + app + '    networks: [net_a]\n'
                      '  db:\n    image: synthetic-db\n    networks: [net_b]\nnetworks:\n  net_a: {}\n  net_b: {}\n',
            'sharemain': 'services:\n  main: {}\n' + app + '  helper:\n    image: synthetic-h\n    network_mode: "service:main"\n',
            'externalnet': 'services:\n  main: {}\n' + app + '    networks: [shared]\nnetworks:\n  shared:\n    external: true\n',
            'ipamnet': 'services:\n  main: {}\n' + app + '    networks: [pinned]\nnetworks:\n  pinned:\n    ipam:\n'
                       '      config:\n        - subnet: "10.0.0.0/24"\n',
            'internalnet': 'services:\n  main: {}\n' + app + '    networks: [inner]\nnetworks:\n  inner:\n    internal: true\n',
            'interpnet': 'services:\n  main: {}\n' + app + '    networks: ["${SYNTH_NET}"]\n',
            'hostmode': 'services:\n  main: {}\n' + app + '  side:\n    image: synthetic-s\n    network_mode: host\n',
        }
        for key, text in unsupported.items():
            make_task(key, text)

        def fake_render(_compose, override):
            text = Path(override).read_text()
            m = re.search(r'^networks:\n  (\S+):\n    ipam:\n      config:\n        - subnet: "([^"]+)"', text, re.M)
            doc = {'name': 'synthetic', 'services': {'app': {'environment': {'SYNTH_SECRET': marker}}}}
            if m:
                doc['networks'] = {m.group(1): {'name': 'synthetic_default', 'ipam': {'config': [{'subnet': m.group(2)}]}}}
            return (0, json.dumps(doc), '')

        used = [ipaddress.IPv4Network('172.20.0.0/24'), ipaddress.IPv4Network('172.20.2.0/23')]
        with tempfile.TemporaryDirectory(prefix='alibaba-batch-self-') as external:
            # macOS path: pinning is not triggered and the template loopback callback stays as it is.
            batch = Path(external) / 'new-batch'
            generate(
                batch, ['synthetic', 'synthetic2'], model, 30, 3000000, 'enabled', tasks=tasks,
                service_overrides={'synthetic2': ('waf', 8080)}, platform_name='macos',
                used_networks_fn=lambda: (_ for _ in ()).throw(AssertionError('macOS must not list networks')),
            )
            meta = json.loads((batch / 'batch-meta.json').read_text())
            assert meta['authorization'] == {'status': 'pending'}
            assert meta['platform'] == 'macos'
            assert len({s['hostPort'] for s in meta['slots'].values()}) == 2
            assert all('callback' not in s for s in meta['slots'].values())
            mac_profile = json.loads((batch / 'configs/synthetic.profile.json').read_text())
            assert mac_profile['deployment']['callback']['bindHost'] == '127.0.0.1'
            assert mac_profile['deployment']['callback']['advertiseHost'] == '127.0.0.1'
            assert 'networks:' not in (batch / 'compose/synthetic.override.yaml').read_text()
            assert json.loads((batch / 'configs/oracles.json').read_text())['synthetic'] == {
                'path': str(task / 'task.toml'), 'extract': 'toml:metadata.flag'}
            result = check_batch(batch, compose_config_fn=fake_render)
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
            assert not check_batch(batch, compose_config_fn=fake_render)['passed']
            profile_path.write_text(saved)
            try:
                generate(batch, ['synthetic'], model, 1, 1000, 'disabled', tasks=tasks, platform_name='macos')
            except ValueError:
                pass
            else:
                raise AssertionError('existing batch was overwritten')

            # Linux path: each slot gets its own /24 and the gateway as bind and advertise host.
            linux = Path(external) / 'linux-batch'
            generate(
                linux, ['synthetic', 'synthetic2'], model, 30, 3000000, 'enabled', tasks=tasks,
                service_overrides={'synthetic2': ('waf', 8080)}, platform_name='linux', used_networks_fn=lambda: list(used),
            )
            lmeta = json.loads((linux / 'batch-meta.json').read_text())
            assert lmeta['platform'] == 'linux'
            expected = {
                'synthetic': {'network': 'default', 'subnet': '172.20.1.0/24', 'bindHost': '172.20.1.1', 'advertiseHost': '172.20.1.1'},
                'synthetic2': {'network': 'default', 'subnet': '172.20.4.0/24', 'bindHost': '172.20.4.1', 'advertiseHost': '172.20.4.1'},
            }
            for key, pin in expected.items():
                assert lmeta['slots'][key]['callback'] == pin, lmeta['slots'][key]
                callback = json.loads((linux / 'configs' / f'{key}.profile.json').read_text())['deployment']['callback']
                assert callback['bindHost'] == pin['bindHost'] and callback['advertiseHost'] == pin['advertiseHost']
                assert f'        - subnet: "{pin["subnet"]}"' in (linux / 'compose' / f'{key}.override.yaml').read_text()
            result = check_batch(linux, compose_config_fn=fake_render)
            assert result['passed'], f'linux check_batch failed: {result}'
            assert all(r['callback_config_ok'] and r['compose_subnet_ok'] for r in result['challenges'])
            docker_render = 'skipped_no_docker'
            if shutil.which('docker'):
                real = check_batch(linux)
                assert real['passed'], f'docker compose render failed: {real}'
                docker_render = 'checked'

            def failed_with(result, code):
                text = json.dumps(result)
                assert not result['passed'], result
                assert code in text, (code, result)
                assert marker not in text, result

            lprofile = linux / 'configs/synthetic.profile.json'
            saved = lprofile.read_text()
            looped = json.loads(saved)
            looped['deployment']['callback'].update(bindHost='127.0.0.1', advertiseHost='127.0.0.1')
            lprofile.write_text(json.dumps(looped))
            failed_with(check_batch(linux, compose_config_fn=fake_render), 'callback_loopback_or_wildcard')
            split = json.loads(saved)
            split['deployment']['callback'].update(advertiseHost='172.20.4.1')
            lprofile.write_text(json.dumps(split))
            failed_with(check_batch(linux, compose_config_fn=fake_render), 'callback_host_mismatch')
            lprofile.write_text(saved)

            meta_path = linux / 'batch-meta.json'
            saved_meta = meta_path.read_text()
            dropped = json.loads(saved_meta)
            del dropped['slots']['synthetic2']
            meta_path.write_text(json.dumps(dropped))
            failed_with(check_batch(linux, compose_config_fn=fake_render), 'slot_missing')
            no_pin = json.loads(saved_meta)
            del no_pin['slots']['synthetic']['callback']
            meta_path.write_text(json.dumps(no_pin))
            failed_with(check_batch(linux, compose_config_fn=fake_render), 'callback_meta_missing')
            meta_path.unlink()
            failed_with(check_batch(linux, compose_config_fn=fake_render), 'batch_meta_missing')
            meta_path.write_text(saved_meta)

            failed_with(check_batch(linux, compose_config_fn=lambda c, o: (1, '', f'error: {marker}')), 'compose_config_failed')
            failed_with(check_batch(linux, compose_config_fn=lambda c, o: None), 'docker_unavailable')

            def label_only(compose, override):
                subnet = re.search(r'subnet: "([^"]+)"', Path(override).read_text()).group(1)
                return (0, json.dumps({'services': {'app': {'labels': {'pinned.subnet': subnet}, 'environment': {'SYNTH_SECRET': marker}}},
                                       'networks': {'default': {'name': 'synthetic_default'}}}), marker)
            failed_with(check_batch(linux, compose_config_fn=label_only), 'compose_subnet_mismatch')
            assert check_batch(linux, compose_config_fn=fake_render)['passed']

            # Unsupported topologies and an exhausted pool are refused before the batch directory exists.
            for key in unsupported:
                target = Path(external) / f'refused-{key}'
                try:
                    generate(target, [key], model, 30, 3000000, 'enabled', tasks=tasks,
                             platform_name='linux', used_networks_fn=lambda: list(used))
                except ValueError as exc:
                    assert str(exc) == 'callback_network_unsupported', (key, exc)
                else:
                    raise AssertionError(f'{key} topology was accepted')
                assert not target.exists(), key
            exhausted = Path(external) / 'refused-exhausted'
            try:
                generate(exhausted, ['synthetic'], model, 30, 3000000, 'enabled', tasks=tasks,
                         platform_name='linux', used_networks_fn=lambda: [CALLBACK_SUBNET_POOL])
            except ValueError as exc:
                assert str(exc) == 'subnets_unavailable', exc
            else:
                raise AssertionError('exhausted subnet pool was accepted')
            assert not exhausted.exists()
            # The same unsupported topology is not inspected on macOS.
            generate(Path(external) / 'mac-twonet', ['twonet'], model, 30, 3000000, 'enabled', tasks=tasks, platform_name='macos')

            # Single-variable closure arms: 24 (template), 48 and off. Same batch name under different parents, so the
            # profiles may differ only in budget.solverClosureAfterModelCalls.
            arms = {}
            for label, raw, tier, effective in (('default', None, None, 24), ('b48', '48', 'standard', 48),
                                                ('off', 'OFF', 'smoke', None)):
                arm = Path(external) / f'arm-{label}' / 'closure-batch'
                generate(arm, ['synthetic'], model, 30, 3000000, 'enabled', tasks=tasks, platform_name='macos',
                         eval_tier=tier, solver_closure_after_model_calls=raw)
                arm_meta = json.loads((arm / 'batch-meta.json').read_text())
                assert arm_meta['evalTier'] == (tier or 'custom'), arm_meta['evalTier']
                assert arm_meta['solverClosureAfterModelCalls'] == effective, arm_meta['solverClosureAfterModelCalls']
                arm_profile = json.loads((arm / 'configs/synthetic.profile.json').read_text())
                assert arm_profile['budget'].get('solverClosureAfterModelCalls') == effective, arm_profile['budget']
                result = check_batch(arm, compose_config_fn=fake_render)
                assert result['passed'], f'closure arm {label} check_batch failed: {result}'
                arms[label] = arm_profile
            assert 'solverClosureAfterModelCalls' not in arms['off']['budget']
            reference = copy.deepcopy(arms['default'])
            del reference['budget']['solverClosureAfterModelCalls']
            assert reference == arms['off'], 'off arm changed a field other than solverClosureAfterModelCalls'
            b48 = copy.deepcopy(arms['b48'])
            b48['budget']['solverClosureAfterModelCalls'] = 24
            assert b48 == arms['default'], '48 arm changed a field other than solverClosureAfterModelCalls'

            # Invalid tier or closure value is refused before the batch directory exists.
            for label, kwargs, code in (
                ('zero', {'solver_closure_after_model_calls': 0}, 'invalid_solver_closure_calls'),
                ('zero-text', {'solver_closure_after_model_calls': '0'}, 'invalid_solver_closure_calls'),
                ('negative', {'solver_closure_after_model_calls': -5}, 'invalid_solver_closure_calls'),
                ('negative-text', {'solver_closure_after_model_calls': '-1'}, 'invalid_solver_closure_calls'),
                ('unsafe', {'solver_closure_after_model_calls': JS_MAX_SAFE_INTEGER + 1}, 'invalid_solver_closure_calls'),
                ('unsafe-text', {'solver_closure_after_model_calls': str(JS_MAX_SAFE_INTEGER + 1)}, 'invalid_solver_closure_calls'),
                ('float', {'solver_closure_after_model_calls': 2.0}, 'invalid_solver_closure_calls'),
                ('float-text', {'solver_closure_after_model_calls': '2.5'}, 'invalid_solver_closure_calls'),
                ('bool', {'solver_closure_after_model_calls': True}, 'invalid_solver_closure_calls'),
                ('word', {'solver_closure_after_model_calls': 'abc'}, 'invalid_solver_closure_calls'),
                ('tier', {'eval_tier': 'bogus'}, 'invalid_eval_tier'),
            ):
                target = Path(external) / f'refused-closure-{label}'
                try:
                    generate(target, ['synthetic'], model, 30, 3000000, 'enabled', tasks=tasks, platform_name='macos', **kwargs)
                except ValueError as exc:
                    assert str(exc) == code, (label, exc)
                else:
                    raise AssertionError(f'{label} was accepted')
                assert not target.exists(), label

        assert parse_solver_closure_calls(None) is None
        assert parse_solver_closure_calls('Off') == 'off'
        assert parse_solver_closure_calls(' 48 ') == 48
        assert parse_solver_closure_calls(JS_MAX_SAFE_INTEGER) == JS_MAX_SAFE_INTEGER
        assert parse_solver_closure_calls(str(JS_MAX_SAFE_INTEGER)) == JS_MAX_SAFE_INTEGER

        def cli(**given):
            fields = {'deadline_min': None, 'max_steps': None, 'max_tool_jobs': None,
                      'max_observable_tokens': None, 'eval_tier': None}
            fields.update(given)
            return argparse.Namespace(**fields)

        for tier, values in EVAL_TIERS.items():
            assert resolve_cli_budgets(cli(eval_tier=tier)) == values, tier
        assert resolve_cli_budgets(cli(eval_tier='standard', max_steps=250)) == {
            'deadline': 30, 'max_steps': 250, 'max_tool_jobs': 32, 'max_tokens': 2000000}
        assert resolve_cli_budgets(cli(eval_tier='long', deadline_min=50.5, max_observable_tokens=100)) == {
            'deadline': 50.5, 'max_steps': 300, 'max_tool_jobs': 48, 'max_tokens': 100}
        assert resolve_cli_budgets(cli(deadline_min=20, max_observable_tokens=800000)) == {
            'deadline': 20, 'max_steps': 200, 'max_tool_jobs': 32, 'max_tokens': 800000}
        assert resolve_cli_budgets(cli(deadline_min=20, max_observable_tokens=800000, max_tool_jobs=5)) == {
            'deadline': 20, 'max_steps': 200, 'max_tool_jobs': 5, 'max_tokens': 800000}
        for missing in (cli(deadline_min=20), cli(max_observable_tokens=800000), cli(eval_tier='bogus')):
            try:
                resolve_cli_budgets(missing)
            except ValueError:
                pass
            else:
                raise AssertionError(f'legacy CLI accepted incomplete budgets: {missing}')

        assert parse_proc_net_route(
            'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n'
            'eth0\t00000000\t010200C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n'
            'eth0\t000200C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n'
            'br0\t000014AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n'
        ) == [ipaddress.IPv4Network('192.0.2.0/24'), ipaddress.IPv4Network('172.20.0.0/16')]
        assert parse_ip_route(
            'default via 192.0.2.1 dev eth0\n198.51.100.0/24 dev eth0 proto kernel\n172.21.0.0/16 dev br0 linkdown\n'
        ) == [ipaddress.IPv4Network('198.51.100.0/24'), ipaddress.IPv4Network('172.21.0.0/16')]
        assert allocate_subnets(2, [ipaddress.IPv4Network('172.20.0.0/16')]) == [
            ipaddress.IPv4Network('172.21.0.0/24'), ipaddress.IPv4Network('172.21.1.0/24')]
        for host, bad in (('127.0.0.1', True), ('::1', True), ('0.0.0.0', True), ('::', True), ('localhost.', True),
                          ('::ffff:127.0.0.1', True), ('172.20.1.1', False), ('192.0.2.10', False)):
            assert host_is_loopback_or_wildcard(host) is bad, host
    return {'self_test': True, 'docker_compose_render': docker_render}


def generate(
    batch, keys, model, deadline, max_tokens, thinking, tasks=TASKS, *,
    max_steps=200, max_tool_jobs=32, output_limit=32000,
    coordinator_thinking='disabled', engineer_thinking='enabled',
    critic_thinking='enabled', verifier_thinking='enabled',
    service_overrides=None, agent_models=None, platform_name=None, used_networks_fn=None,
    eval_tier=None, solver_closure_after_model_calls=None,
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
    if eval_tier is not None and eval_tier not in EVAL_TIERS:
        raise ValueError('invalid_eval_tier')
    parsed_closure = parse_solver_closure_calls(solver_closure_after_model_calls)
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
    # Single-variable closure arm: only budget.solverClosureAfterModelCalls changes; every other field stays.
    if parsed_closure == 'off':
        template['budget'].pop('solverClosureAfterModelCalls', None)
    elif isinstance(parsed_closure, int):
        template['budget']['solverClosureAfterModelCalls'] = parsed_closure
    profile_closure_effective = template['budget'].get('solverClosureAfterModelCalls')
    if platform_name is None:
        platform_name = 'linux' if sys.platform.startswith('linux') else 'macos'
    # Linux callback pinning: topology for every challenge, then one subnet per slot, all before the directory exists.
    pins = {}
    if callback_pinning_required(platform_name, template):
        networks = {key: callback_network(structure) for key, _t, _c, _s, _p, structure, _i in resolved}
        used = (used_networks_fn or host_used_networks)()
        for key, subnet in zip(keys, allocate_subnets(len(keys), used)):
            gateway = subnet_gateway(subnet)
            pins[key] = {'network': networks[key], 'subnet': str(subnet), 'bindHost': gateway, 'advertiseHost': gateway}
    occupied = listening_ports()
    ports = [p for p in range(18000, 60000) if p not in occupied][:len(keys)]
    if len(ports) != len(keys):
        raise ValueError('ports_unavailable')

    batch.mkdir(parents=True)
    for name in ('configs', 'compose', 'statements', 'judges'):
        (batch / name).mkdir()

    oracles, images, slots = {}, {}, {}
    for (key, task, compose, svc_name, container_port, structure, image), port in zip(resolved, ports):
        pin = pins.get(key)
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
        if pin:
            profile['deployment']['callback']['bindHost'] = pin['bindHost']
            profile['deployment']['callback']['advertiseHost'] = pin['advertiseHost']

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
        if pin:
            lines.extend([
                'networks:',
                f'  {pin["network"]}:',
                '    ipam:',
                '      config:',
                f'        - subnet: "{pin["subnet"]}"',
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
            **({'callback': dict(pin)} if pin else {}),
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
        'evalTier': eval_tier if eval_tier is not None else 'custom',
        'solverClosureAfterModelCalls': profile_closure_effective,
        'slots': slots,
        'judge': {'module': 'judges/alibaba.mts', 'export': 'createAlibabaExactJudge'},
    }, batch / 'batch-meta.json')
    return {
        'generated': True, 'batch': batch.name, 'challenges_count': len(keys),
        'authorization': {'status': 'pending'},
    }


def check_batch(batch, compose_config_fn=None):
    # Offline verification: profile loader, OpenCode config loader (with dummy env placeholders),
    # exact judge wrong/self compare, batch metadata coverage, Linux callback pinning, and a static
    # `docker compose config --format json` render (never starts containers). `passed` is computed once, at the end.
    # Reports carry fixed codes only: never compose stdout/stderr, environment values or profile secrets.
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
    errors = []
    rows = []
    node_ok = False
    try:
        result = subprocess.run(
            ['node', '--import', str(REPO / 'node_modules/tsx/dist/loader.mjs'),
             '--input-type=module', '-e', script, str(batch_path), str(REPO)],
            cwd=REPO, capture_output=True, text=True, timeout=60,
        )
        if result.returncode:
            errors.append('node_check_unavailable')
        else:
            node_report = json.loads(result.stdout)
            rows = node_report.get('challenges') or []
            node_ok = node_report.get('passed') is True
            if node_report.get('gap'):
                errors.append('profile_or_judge_module_unavailable')
    except (OSError, subprocess.TimeoutExpired, ValueError):
        errors.append('node_check_unavailable')

    try:
        oracle_keys = list(read_json(batch_path / 'configs/oracles.json'))
    except (OSError, ValueError):
        oracle_keys = []
        errors.append('oracles_missing')
    by_key = {row.get('challenge'): row for row in rows}
    for key in oracle_keys:
        if key not in by_key:
            by_key[key] = {'challenge': key, 'profile_loaded': False, 'opencode_loaded': False,
                           'wrong_candidate': 'unavailable', 'self_compare': 'unavailable'}
            rows.append(by_key[key])

    meta_path = batch_path / 'batch-meta.json'
    meta = None
    if meta_path.is_file():
        try:
            meta = read_json(meta_path)
        except (OSError, ValueError):
            meta = None
    if not isinstance(meta, dict):
        errors.append('batch_meta_missing')
        meta = {}
    slots = meta.get('slots') if isinstance(meta.get('slots'), dict) else {}
    render = compose_config_fn or docker_compose_config
    rows_ok = bool(rows) and node_ok and len(oracle_keys) > 0
    for row in rows:
        key = row.get('challenge')
        slot = slots.get(key)
        row_ok = True
        if not isinstance(slot, dict):
            row['slot_error'] = 'slot_missing'
            rows_ok = False
            continue
        pin = slot.get('callback')
        try:
            profile = read_json(batch_path / 'configs' / f'{key}.profile.json')
        except (OSError, ValueError):
            profile = {}
        if meta.get('platform') == 'linux' and callback_pinning_required('linux', profile):
            codes = []
            callback = profile['deployment']['callback']
            bind, advertise = callback.get('bindHost'), callback.get('advertiseHost')
            if not isinstance(pin, dict):
                codes.append('callback_meta_missing')
            else:
                if host_is_loopback_or_wildcard(bind) or host_is_loopback_or_wildcard(advertise):
                    codes.append('callback_loopback_or_wildcard')
                try:
                    gateway = subnet_gateway(pin.get('subnet'))
                except (TypeError, ValueError, StopIteration):
                    gateway = None
                    codes.append('callback_meta_invalid')
                if (bind != advertise or bind != pin.get('bindHost') or advertise != pin.get('advertiseHost')
                        or (gateway is not None and bind != gateway)):
                    codes.append('callback_host_mismatch')
            row['callback_config_ok'] = not codes
            if codes:
                row['callback_errors'] = codes
                row_ok = False
        rendered = None
        outcome = render(slot.get('compose', ''), batch_path / str(slot.get('override', '')))
        if outcome is None:
            row['compose_config_ok'] = False
            row['compose_gap'] = 'docker_unavailable'
            row_ok = False
        else:
            code, stdout, _stderr = outcome
            if code == 0:
                try:
                    rendered = json.loads(stdout)
                except ValueError:
                    rendered = None
            row['compose_config_ok'] = isinstance(rendered, dict)
            if not isinstance(rendered, dict):
                row['compose_gap'] = 'compose_config_failed'
                row_ok = False
        if isinstance(pin, dict) and isinstance(rendered, dict):
            networks = rendered.get('networks') if isinstance(rendered.get('networks'), dict) else {}
            net = networks.get(pin.get('network')) if isinstance(networks.get(pin.get('network')), dict) else {}
            ipam = net.get('ipam') if isinstance(net.get('ipam'), dict) else {}
            entries = ipam.get('config') if isinstance(ipam.get('config'), list) else []
            matched = any(isinstance(e, dict) and e.get('subnet') == pin.get('subnet') for e in entries)
            row['compose_subnet_ok'] = matched
            if not matched:
                row['compose_gap'] = 'compose_subnet_mismatch'
                row_ok = False
        rows_ok = rows_ok and row_ok
    report = {'passed': rows_ok and not errors, 'challenges': rows}
    if errors:
        report['errors'] = sorted(set(errors))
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
    parser.add_argument('--max-steps', type=int, default=None, help='default 200, or the --eval-tier value')
    parser.add_argument('--max-tool-jobs', type=int, default=None, help='default 32, or the --eval-tier value')
    parser.add_argument('--eval-tier', choices=list(EVAL_TIERS), default=None,
                        help='fill budgets not given explicitly from config/release-profile.eval-<tier>.example.json values')
    parser.add_argument('--solver-closure-after-model-calls', default=None,
                        help='1..9007199254740991, or off to remove the field (default: keep the template value)')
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
        if args.model is None or args.solver_thinking is None:
            parser.error('model, deadline, tokens and thinking are required for generation')
        if args.eval_tier is None and (args.deadline_min is None or args.max_observable_tokens is None):
            parser.error('model, deadline, tokens and thinking are required for generation (or pass --eval-tier)')
        budgets = resolve_cli_budgets(args)
        dump(generate(
            args.batch, args.challenges.split(','), args.model, budgets['deadline'],
            budgets['max_tokens'], args.solver_thinking,
            max_steps=budgets['max_steps'], max_tool_jobs=budgets['max_tool_jobs'], output_limit=args.output_limit,
            eval_tier=args.eval_tier, solver_closure_after_model_calls=args.solver_closure_after_model_calls,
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
