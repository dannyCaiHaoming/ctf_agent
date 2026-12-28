#!/usr/bin/env python3
"""Generate a pending, external Alibaba batch; check profiles, compose overrides, and judges offline only."""
import argparse
import copy
import hashlib
import importlib.util
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from _candidate_common import compose_structure, dump, key_of, read_json, require_yaml_parser, token

REPO = Path(__file__).resolve().parents[2]
TASKS = REPO / 'external_labs/alibaba-ctf'
# Every slot has its own Pi config. A template supplies its provider's connection settings
# (api, base URL, key reference, compat, per-model extras) and each listed model's context limit; output limits come from
# --output-limit.
PI_TEMPLATES = {
    'volcano-plan': REPO / 'config/pi.volcano-plan.example.json',
    'volcano-coding': REPO / 'config/pi.volcano-coding.example.json',
    'deepseek': REPO / 'config/pi.deepseek.example.json',
    'bailian': REPO / 'config/pi.m1.example.json',
}
PI_THINKING_LEVELS = {'enabled': 'high', 'disabled': 'off'}
ERROR_CODES = {
    'batch_must_be_external', 'batch_must_be_new', 'invalid_challenge_keys',
    'invalid_model_or_thinking', 'invalid_budget', 'invalid_service_override',
    'invalid_agent_model', 'challenge_not_unique', 'task_or_compose_incomplete',
    'statement_missing', 'judge_image_unavailable', 'listening_ports_unavailable',
    'ports_unavailable', 'subnets_unavailable', 'callback_network_unsupported',
    'invalid_eval_tier',
    'invalid_context_limit', 'invalid_template_context_limit',
    'node_unavailable', 'node_timeout', 'yaml_parser_unavailable', 'node_failed',
}
JS_MAX_SAFE_INTEGER = 9007199254740991
DEFAULT_CONTEXT_LIMIT = 128000
CONTEXT_LIMIT_SOURCES = ('cli_override', 'template_exact', 'fallback_default')
RESERVED_MODEL_NAMES = frozenset({'__proto__', 'constructor', 'prototype'})

# 每個分檔就是一份範例 profile；限制與其他欄位都從它讀，不另抄數值。自訂批次用 standard 的其他欄位。
EVAL_TIERS = {tier: REPO / f'config/release-profile.eval-{tier}.example.json' for tier in ('smoke', 'standard', 'current', 'long')}
# Linux callback pinning: each pinned slot gets one /24 from this pool; its first host is the callback gateway.
CALLBACK_SUBNET_POOL = ipaddress.IPv4Network('172.20.0.0/14')
CALLBACK_SUBNET_PREFIX = 24
VALID_ROLES = ('solver', 'verifier')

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
  experience: 'isolated',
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


def split_model_ref(value):
    """Validate provider/model[sub/model] without variants or whitespace; None when invalid."""
    if not isinstance(value, str) or not value or value != value.strip() or re.search(r'\s', value):
        return None
    if '#' in value or '/' not in value:
        return None
    prov_id, model_id = value.split('/', 1)
    if not prov_id or not model_id or prov_id in RESERVED_MODEL_NAMES:
        return None
    segments = model_id.split('/')
    if any(not segment or segment in RESERVED_MODEL_NAMES for segment in segments):
        return None
    return prov_id, model_id


def parse_agent_models(items):
    models = {}
    for raw in items or []:
        if not isinstance(raw, str) or '=' not in raw:
            raise ValueError('invalid_agent_model')
        role, model = raw.split('=', 1)
        if role not in VALID_ROLES or split_model_ref(model) is None:
            raise ValueError('invalid_agent_model')
        models[role] = model
    return models


def parse_context_limit(raw):
    """None keeps template/fallback resolution; otherwise a safe positive integer, never bool."""
    if raw is None:
        return None
    if isinstance(raw, bool):
        raise ValueError('invalid_context_limit')
    if isinstance(raw, int):
        value = raw
    elif isinstance(raw, str):
        text = raw.strip()
        # Reject before int() so an arbitrarily long digit string never hits Python's int string limit.
        if len(text) > 16 or not re.fullmatch(r'[0-9]+', text):
            raise ValueError('invalid_context_limit')
        value = int(text)
    else:
        raise ValueError('invalid_context_limit')
    if not 1 <= value <= JS_MAX_SAFE_INTEGER:
        raise ValueError('invalid_context_limit')
    return value


def validate_template_context_limit(raw):
    if isinstance(raw, bool) or not isinstance(raw, int) or not 1 <= raw <= JS_MAX_SAFE_INTEGER:
        raise ValueError('invalid_template_context_limit')
    return raw


def _reject_json_constant(value):
    raise ValueError('invalid_json_constant')


def read_strict_json(path):
    """Parse JSON while rejecting non-standard NaN/Infinity constants."""
    return json.loads(Path(path).read_text(encoding='utf-8'), parse_constant=_reject_json_constant)


def _is_safe_positive_int(value):
    return isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= JS_MAX_SAFE_INTEGER


def tier_limits(tier):
    """分檔範例 profile 的四個限制（時限以分鐘計）。"""
    if tier not in EVAL_TIERS:
        raise ValueError('invalid_eval_tier')
    budget = read_json(EVAL_TIERS[tier])['budget']
    return {'deadline': budget['wallClockMs'] / 60000, 'max_steps': budget['maxSteps'],
            'max_tool_jobs': budget['maxToolJobs'], 'max_tokens': budget['maxObservableTokens']}


def resolve_cli_budgets(args):
    # With --eval-tier, every budget not given on the command line comes from that tier; explicit values win.
    # Without it the legacy rules hold: deadline and tokens are required, steps default 200 and jobs 32.
    values = {
        'deadline': args.deadline_min, 'max_steps': args.max_steps,
        'max_tool_jobs': args.max_tool_jobs, 'max_tokens': args.max_observable_tokens,
    }
    tier = getattr(args, 'eval_tier', None)
    if tier is not None:
        limits = tier_limits(tier)
        return {k: (limits[k] if v is None else v) for k, v in values.items()}
    if values['deadline'] is None or values['max_tokens'] is None:
        raise ValueError('invalid_budget')
    if values['max_steps'] is None:
        values['max_steps'] = 200
    if values['max_tool_jobs'] is None:
        values['max_tool_jobs'] = 32
    return values


def default_pi_provider(prov_id):
    env = prov_id.upper().replace('-', '_')
    return {
        'name': prov_id, 'api': 'openai-completions', 'baseUrl': f'${env}_BASE_URL', 'apiKey': f'${env}_API_KEY',
        'compat': {'supportsStore': False, 'thinkingFormat': 'deepseek', 'supportsReasoningEffort': False},
    }


def pi_template_provider(path, prov_id, model_ids=()):
    """(connection settings, per-model entries) of one Pi template; without a template file, the default settings.

    A damaged template fails closed: strict JSON, the provider, its models map, every model entry, and the contextWindow
    and maxTokens of the requested models are checked, also when a CLI override would replace the value.
    """
    try:
        is_file = path is not None and Path(path).is_file()
    except (TypeError, OSError):
        raise ValueError('invalid_template_context_limit') from None
    if not is_file:
        return default_pi_provider(prov_id), {}
    try:
        provider = read_strict_json(path)['providers'][prov_id]
        models = provider.get('models', {})
    except Exception:
        raise ValueError('invalid_template_context_limit') from None
    if not isinstance(models, dict) or not all(isinstance(entry, dict) for entry in models.values()):
        raise ValueError('invalid_template_context_limit')
    for model_id in model_ids:
        entry = models.get(model_id, {})
        for key in ('contextWindow', 'maxTokens'):
            if key in entry:
                validate_template_context_limit(entry[key])
    return {k: v for k, v in provider.items() if k != 'models'}, models


def build_pi_config_with_meta(model, role_thinking, output_limit, agent_models, context_limit=None, *, templates=None):
    """Pi config of one slot plus the resolved limits of every model it uses.

    Thinking is the `#level` of each role's model reference: enabled is high, disabled is off. Context limits resolve as CLI
    override, then the exact template model, then DEFAULT_CONTEXT_LIMIT; nothing is inherited between models.
    """
    parsed_context_limit = parse_context_limit(context_limit)
    if isinstance(output_limit, bool) or not isinstance(output_limit, int) or not 1 <= output_limit <= JS_MAX_SAFE_INTEGER:
        raise ValueError('invalid_budget')
    if split_model_ref(model) is None:
        raise ValueError('invalid_model_or_thinking')
    agent_models = {} if agent_models is None else agent_models
    if not isinstance(agent_models, dict) or any(
        role not in VALID_ROLES or split_model_ref(ref) is None for role, ref in agent_models.items()
    ):
        raise ValueError('invalid_agent_model')
    active_templates = PI_TEMPLATES if templates is None else templates
    if not isinstance(active_templates, dict):
        raise ValueError('invalid_template_context_limit')

    all_models = [model, *agent_models.values()]
    model_ids = {}
    for full in all_models:
        prov_id, model_id = full.split('/', 1)
        model_ids.setdefault(prov_id, []).append(model_id)
    providers, template_models, model_limits = {}, {}, {}
    for full in all_models:
        prov_id, model_id = full.split('/', 1)
        if prov_id not in providers:
            connection, template_models[prov_id] = pi_template_provider(
                active_templates.get(prov_id), prov_id, model_ids[prov_id])
            providers[prov_id] = {**connection, 'models': {}}
        if full in model_limits:
            continue
        known = template_models[prov_id].get(model_id, {})
        if parsed_context_limit is not None:
            context, source = parsed_context_limit, 'cli_override'
        elif 'contextWindow' in known:
            context, source = known['contextWindow'], 'template_exact'
        else:
            context, source = DEFAULT_CONTEXT_LIMIT, 'fallback_default'
        extras = {k: v for k, v in known.items() if k not in ('name', 'contextWindow', 'maxTokens')}
        providers[prov_id]['models'][model_id] = {
            'name': model_id, 'reasoning': True, **extras, 'contextWindow': context, 'maxTokens': output_limit,
        }
        model_limits[full] = {'context': context, 'output': output_limit, 'contextSource': source}
    config = {
        'model': f"{model}#{PI_THINKING_LEVELS[role_thinking['solver']]}",
        'agents': {role: {'model': f'{agent_models.get(role, model)}#{PI_THINKING_LEVELS[role_thinking[role]]}'}
                   for role in VALID_ROLES},
        'providers': providers,
    }
    return config, model_limits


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
            assert result['challenges'][0]['pi_loaded'] is True
            assert mac_profile['pi'] == {'configPath': 'pi.synthetic.json'}
            pi = json.loads((batch / 'configs/pi.synthetic.json').read_text())
            assert pi['model'] == f'{model}#high'
            assert pi['agents'] == {'solver': {'model': f'{model}#high'}, 'verifier': {'model': f'{model}#off'}}, pi['agents']
            pi_path = batch / 'configs/pi.synthetic.json'
            saved_pi = pi_path.read_text()
            pi['agents']['verifier']['model'] = f'{model}#high'
            pi_path.write_text(json.dumps(pi))
            assert 'model_limits_mismatch' in json.dumps(check_batch(batch, compose_config_fn=fake_render))
            pi_path.write_text(saved_pi)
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


            # 其他模型的上限取自自己的範本；明確覆寫時套用到全部模型。
            def limits_of(label, **kwargs):
                target = Path(external) / label
                generate(target, ['synthetic'], model, 30, 3000000, 'enabled', tasks=tasks, platform_name='macos',
                         listening_ports_fn=lambda: set(), agent_models={'verifier': 'deepseek/deepseek-v4-pro'}, **kwargs)
                assert check_batch(target, compose_config_fn=fake_render)['passed'], label
                return read_json(target / 'batch-meta.json')['modelLimits']

            assert limits_of('two-models', eval_tier='current') == {
                model: {'context': 128000, 'output': 32000, 'contextSource': 'fallback_default'},
                'deepseek/deepseek-v4-pro': {'context': 1000000, 'output': 32000, 'contextSource': 'template_exact'}}
            assert all(v['context'] == 262144 for v in limits_of('override', context_limit='262144', output_limit=8000).values())
            for label, kwargs, code in (('tier', {'eval_tier': 'bogus'}, 'invalid_eval_tier'), ('context', {'context_limit': 0}, 'invalid_context_limit'),
                                        ('output', {'output_limit': 0}, 'invalid_budget'), ('role', {'agent_models': {'coordinator': model}}, 'invalid_agent_model')):
                target = Path(external) / f'refused-{label}'
                try:
                    generate(target, ['synthetic'], model, 30, 3000000, 'enabled', tasks=tasks, platform_name='macos', **kwargs)
                except ValueError as exc:
                    assert str(exc) == code, (label, exc)
                else:
                    raise AssertionError(f'{label} was accepted')
                assert not target.exists(), label

        def cli(**given):
            fields = {'deadline_min': None, 'max_steps': None, 'max_tool_jobs': None,
                      'max_observable_tokens': None, 'eval_tier': None}
            fields.update(given)
            return argparse.Namespace(**fields)

        for tier in EVAL_TIERS:
            assert resolve_cli_budgets(cli(eval_tier=tier)) == tier_limits(tier), tier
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
    max_steps=200, max_tool_jobs=32, output_limit=32000, context_limit=None, verifier_thinking='disabled',
    service_overrides=None, agent_models=None, platform_name=None, used_networks_fn=None,
    eval_tier=None, templates=None, listening_ports_fn=None,
):
    """產生批次目錄。四個限制一律用呼叫端傳入的值；`eval_tier` 只決定其他欄位的範本。"""
    batch = Path(batch).resolve()
    if batch == REPO or REPO in batch.parents:
        raise ValueError('batch_must_be_external')
    if batch.exists():
        raise ValueError('batch_must_be_new')
    if not keys or len(keys) != len(set(keys)) or any(not re.fullmatch(r'[A-Za-z0-9_-]+', k) for k in keys):
        raise ValueError('invalid_challenge_keys')
    role_thinking = {'solver': thinking, 'verifier': verifier_thinking}
    if token(model) == 'unknown' or split_model_ref(model) is None or any(v not in ('enabled', 'disabled') for v in role_thinking.values()):
        raise ValueError('invalid_model_or_thinking')
    agent_models = {} if agent_models is None else agent_models
    if not isinstance(agent_models, dict) or any(
        role not in VALID_ROLES or split_model_ref(ref) is None for role, ref in agent_models.items()
    ):
        raise ValueError('invalid_agent_model')
    if isinstance(output_limit, bool) or not isinstance(output_limit, int) or not 1 <= output_limit <= JS_MAX_SAFE_INTEGER:
        raise ValueError('invalid_budget')
    try:
        deadline_ok = math.isfinite(deadline) and deadline > 0 and round(deadline * 60000) > 0
    except (TypeError, ValueError, OverflowError):
        deadline_ok = False
    if not deadline_ok or max_tokens <= 0 or max_steps <= 0 or max_tool_jobs <= 0:
        raise ValueError('invalid_budget')
    if eval_tier is not None and eval_tier not in EVAL_TIERS:
        raise ValueError('invalid_eval_tier')
    template_path = EVAL_TIERS[eval_tier or 'standard']
    template_bytes = template_path.read_bytes()
    template = json.loads(template_bytes)
    parsed_context_limit = parse_context_limit(context_limit)
    service_overrides = service_overrides or {}
    pi_config, model_limits = build_pi_config_with_meta(
        model, role_thinking, output_limit, agent_models, parsed_context_limit, templates=templates
    )

    spec = importlib.util.spec_from_file_location('alibaba_eligibility', Path(__file__).with_name('alibaba-eligibility.py'))
    elig_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(elig_mod)

    # 參數與預算已檢查完；在讀任何題目之前判定解析環境，環境故障才不會被報成某一題的資料錯誤。
    require_yaml_parser()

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
    occupied = (listening_ports_fn or listening_ports)()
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
        profile['pi'] = {'configPath': f'pi.{key}.json'}
        profile['challenges'] = f'{key}.challenges.json'
        profile['budget']['wallClockMs'] = round(deadline * 60000)
        profile['budget']['maxSteps'] = max_steps
        profile['budget']['maxToolJobs'] = max_tool_jobs
        profile['budget']['maxObservableTokens'] = max_tokens
        if pin:
            profile['deployment']['callback']['bindHost'] = pin['bindHost']
            profile['deployment']['callback']['advertiseHost'] = pin['advertiseHost']

        dump(pi_config, batch / 'configs' / f'pi.{key}.json')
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
            'pi': f'configs/pi.{key}.json',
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
        'contextLimitOverride': parsed_context_limit, 'modelLimits': model_limits,
        'deadlineMs': round(deadline * 60000), 'maxSteps': max_steps,
        'maxToolJobs': max_tool_jobs, 'maxObservableTokensPerRun': max_tokens,
        'evalTier': eval_tier if eval_tier is not None else 'custom',
        # 只供追溯；check_batch() 不比對。
        'profileTemplate': {'file': template_path.name, 'sha256': hashlib.sha256(template_bytes).hexdigest()},
        'slots': slots,
        'judge': {'module': 'judges/alibaba.mts', 'export': 'createAlibabaExactJudge'},
    }, batch / 'batch-meta.json')
    return {
        'generated': True, 'batch': batch.name, 'challenges_count': len(keys),
        'authorization': {'status': 'pending'},
    }


def _validate_model_limits_meta(meta):
    model = meta.get('model')
    agent_models = meta.get('agentModels')
    output_limit = meta.get('outputLimit')
    limits = meta.get('modelLimits')
    if split_model_ref(model) is None or not isinstance(agent_models, dict) or not _is_safe_positive_int(output_limit):
        return None
    for role, ref in agent_models.items():
        if role not in VALID_ROLES or split_model_ref(ref) is None:
            return None
    if not isinstance(limits, dict) or not limits or 'contextLimitOverride' not in meta:
        return None
    override = meta.get('contextLimitOverride')
    if override is not None and not _is_safe_positive_int(override):
        return None
    normalized = {}
    for full, entry in limits.items():
        ref = split_model_ref(full)
        if ref is None or not isinstance(entry, dict):
            return None
        context, output, source = entry.get('context'), entry.get('output'), entry.get('contextSource')
        if not _is_safe_positive_int(context) or not _is_safe_positive_int(output):
            return None
        if not isinstance(source, str) or source not in CONTEXT_LIMIT_SOURCES:
            return None
        if output != output_limit:
            return None
        if override is not None:
            if source != 'cli_override' or context != override:
                return None
        elif source == 'cli_override':
            return None
        if source == 'fallback_default' and context != DEFAULT_CONTEXT_LIMIT:
            return None
        normalized[ref] = (context, output)
    expected = {split_model_ref(model), *(split_model_ref(ref) for ref in agent_models.values())}
    if set(normalized) != expected:
        return None
    return {
        'model': model, 'agentModels': agent_models, 'outputLimit': output_limit, 'limits': normalized,
    }


def _verify_pi_model_limits(batch_path, key, checked, role_thinking):
    if not isinstance(role_thinking, dict) or set(role_thinking) != set(VALID_ROLES) or any(
            role_thinking[role] not in PI_THINKING_LEVELS for role in VALID_ROLES):
        return False
    try:
        config = read_strict_json(batch_path / 'configs' / f'pi.{key}.json')
    except (OSError, ValueError):
        return False
    if not isinstance(config, dict) or config.get('model') != f"{checked['model']}#{PI_THINKING_LEVELS[role_thinking['solver']]}":
        return False
    expected = {role: {'model': f"{checked['agentModels'].get(role, checked['model'])}#{PI_THINKING_LEVELS[role_thinking[role]]}"}
                for role in VALID_ROLES}
    if config.get('agents') != expected or not isinstance(config.get('providers'), dict):
        return False
    declared = {}
    for prov_id, provider in config['providers'].items():
        models = provider.get('models') if isinstance(provider, dict) else None
        if not isinstance(models, dict):
            return False
        for model_id, entry in models.items():
            if not isinstance(entry, dict):
                return False
            context, output = entry.get('contextWindow'), entry.get('maxTokens')
            if not _is_safe_positive_int(context) or not _is_safe_positive_int(output):
                return False
            declared[(prov_id, model_id)] = (context, output)
    return declared == checked['limits']


def _verify_challenge_model_limits(batch_path, key, meta):
    checked = _validate_model_limits_meta(meta)
    return checked is not None and _verify_pi_model_limits(batch_path, key, checked, meta.get('roleThinking'))


def _profile_uses_batch_pi_config(configs, key, profile):
    """profile.pi.configPath（相對 profile 所在目錄，與 releaseProfile loader 相同的詞法解析）必須就是本批次的 pi.<key>.json。"""
    pi = profile.get('pi') if isinstance(profile, dict) else None
    declared = pi.get('configPath') if isinstance(pi, dict) else None
    if not isinstance(declared, str) or not declared:
        return False
    return os.path.normpath(os.path.join(configs, declared)) == str(configs / f'pi.{key}.json')


def check_batch(batch, compose_config_fn=None):
    # Offline verification: profile loader, Pi config loader (with dummy env placeholders),
    # exact judge wrong/self compare, batch metadata coverage, profile pointing at this batch's Pi config, Linux callback
    # pinning, and a static `docker compose config --format json` render (never starts containers). `passed` is computed
    # once, at the end.
    # Reports carry fixed codes only: never compose stdout/stderr, environment values or profile secrets.
    batch_path = Path(batch).resolve()
    script = r'''
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
const [batch,repo] = process.argv.slice(1);
const rows=[];
try {
 const {loadReleaseProfile}=await import(pathToFileURL(join(repo,'apps/launcher/src/profile.ts')).href);
 const {loadPiConfig}=await import(pathToFileURL(join(repo,'apps/launcher/src/pi-config.ts')).href);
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
   const row={challenge:key,profile_loaded:false,pi_loaded:false,wrong_candidate:'unavailable',self_compare:'unavailable'};
   let phase='release_profile_load_failed';
   try {
     await loadReleaseProfile(join(batch,'configs',key+'.profile.json'));row.profile_loaded=true;
     phase='pi_config_load_failed';
     const piPath=join(batch,'configs','pi.'+key+'.json');
     // Custom providers name their own variables; give every whole reference a placeholder in this child only.
     for (const provider of Object.values(JSON.parse(readFileSync(piPath,'utf8')).providers??{})) {
       for (const field of ['baseUrl','apiKey']) {
         const ref=/^(?:\$\{?([A-Za-z_]\w*)\}?|\{env:([A-Za-z_]\w*)\})$/.exec(provider[field]??'');
         const name=ref?.[1]??ref?.[2];
         if (name && !process.env[name]) process.env[name]=field==='baseUrl'?'http://127.0.0.1:9999/v1':'dummy-offline-check';
       }
     }
     await loadPiConfig(piPath);row.pi_loaded=true;
     phase='judge_check_failed';
     const judge=await createAlibabaExactJudge(key);
     if(!judge.limits || judge.limits.attempts.kind!=='unlimited')throw Error('limits');
     const submit=bytes=>judge.submit({intent:'submit',challenge:key,bytes,signal:new AbortController().signal});
     row.wrong_candidate=(await submit(Buffer.from('flag{synthetic-wrong}'))).status;
     row.self_compare=(await submit(selfBytes(oracles[key].path))).status;
   } catch {row.gap=phase;}
   rows.push(row);
 }
 console.log(JSON.stringify({passed:rows.length>0&&rows.every(r=>r.profile_loaded&&r.pi_loaded&&r.wrong_candidate==='rejected'&&r.self_compare==='accepted'),challenges:rows}));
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
            by_key[key] = {'challenge': key, 'profile_loaded': False, 'pi_loaded': False,
                           'wrong_candidate': 'unavailable', 'self_compare': 'unavailable'}
            rows.append(by_key[key])

    meta_path = batch_path / 'batch-meta.json'
    meta = None
    if meta_path.is_file():
        try:
            meta = read_strict_json(meta_path)
        except (OSError, ValueError):
            meta = None
    meta_valid = isinstance(meta, dict)
    if not meta_valid:
        errors.append('batch_meta_missing')
        meta = {}
    slots = meta.get('slots') if isinstance(meta.get('slots'), dict) else {}
    render = compose_config_fn or docker_compose_config
    # Only a successfully parsed metadata object with neither new key is a legacy batch. Corrupt/missing metadata
    # must fail the per-challenge model-limits check with the fixed code instead of falling into compatibility.
    check_model_limits = (not meta_valid) or 'modelLimits' in meta or 'contextLimitOverride' in meta
    rows_ok = bool(rows) and node_ok and len(oracle_keys) > 0
    for row in rows:
        key = row.get('challenge')
        slot = slots.get(key)
        row_ok = True
        if check_model_limits:
            try:
                limits_ok = _verify_challenge_model_limits(batch_path, key, meta)
            except Exception:
                limits_ok = False
            row['model_limits_ok'] = limits_ok
            if not limits_ok:
                row['model_limits_error'] = 'model_limits_mismatch'
                row_ok = False
        if not isinstance(slot, dict):
            row['slot_error'] = 'slot_missing'
            rows_ok = False
            continue
        pin = slot.get('callback')
        try:
            profile = read_json(batch_path / 'configs' / f'{key}.profile.json')
        except (OSError, ValueError):
            profile = {}
        # 上面的 Pi loader 固定載入 configs/pi.<key>.json；profile 指向別的檔案時，驗過的就不是執行時用的那一份。
        row['pi_config_path_ok'] = _profile_uses_batch_pi_config(batch_path / 'configs', key, profile)
        if not row['pi_config_path_ok']:
            row['pi_config_path_error'] = 'pi_config_path_mismatch'
            row_ok = False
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
    parser.add_argument('--verifier-thinking', choices=['enabled', 'disabled'], default='disabled')
    parser.add_argument('--max-steps', type=int, default=None, help='default 200, or the --eval-tier value')
    parser.add_argument('--max-tool-jobs', type=int, default=None, help='default 32, or the --eval-tier value')
    parser.add_argument('--eval-tier', choices=tuple(EVAL_TIERS), default=None,
                        help='take the profile and any budget not given explicitly from config/release-profile.eval-<tier>.example.json')
    parser.add_argument('--output-limit', type=int, default=32000)
    parser.add_argument(
        '--context-limit',
        default=None,
        help='1..9007199254740991 context token limit override for all generated models (default: exact template match, else 128000)',
    )
    parser.add_argument('--service-override', action='append', default=[], help='key=service:port (repeatable)')
    parser.add_argument('--agent-model', action='append', default=[], help='role=provider/model (repeatable)')
    parser.add_argument('--check', action='store_true', help='check existing batch, or check immediately after generation')
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    if args.self_test:
        dump(self_test())
        return
    parsed_context_limit = parse_context_limit(args.context_limit)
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
            context_limit=parsed_context_limit,
            eval_tier=args.eval_tier, verifier_thinking=args.verifier_thinking,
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
