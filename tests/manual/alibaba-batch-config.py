#!/usr/bin/env python3
"""Generate a pending, external Alibaba batch; check profiles, compose overrides, and judges offline only."""
import argparse
import copy
from dataclasses import dataclass
import hashlib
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
from _candidate_common import compose_structure, dump, key_of, read_json, require_yaml_parser, token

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
    'invalid_context_limit', 'invalid_template_context_limit', 'template_provider_conflict',
    'node_unavailable', 'node_timeout', 'yaml_parser_unavailable', 'node_failed',
}
# Budget tiers mirror config/release-profile.eval-*.example.json (deadline in minutes).
JS_MAX_SAFE_INTEGER = 9007199254740991
CONTEXT_CLOSURE_MIN_OUTPUT_TOKENS = 4096
DEFAULT_CONTEXT_LIMIT = 128000
CONTEXT_LIMIT_SOURCES = ('cli_override', 'template_exact', 'fallback_default')
RESERVED_MODEL_NAMES = frozenset({'__proto__', 'constructor', 'prototype'})


EVAL_TIERS = {
    'baseline': {'deadline': 20, 'max_steps': 120, 'max_tool_jobs': 16, 'max_tokens': 800000},
    'smoke': {'deadline': 15, 'max_steps': 80, 'max_tool_jobs': 12, 'max_tokens': 400000},
    'standard': {'deadline': 30, 'max_steps': 200, 'max_tool_jobs': 32, 'max_tokens': 2000000},
    'long': {'deadline': 45, 'max_steps': 300, 'max_tool_jobs': 48, 'max_tokens': 3500000},
    'long-soft': {'deadline': 45, 'max_steps': 300, 'max_tool_jobs': 48, 'max_tokens': 3500000},
}
# V26.4: budget keys a tier writes on top of the shared template, only when that tier is chosen explicitly. The profile loader
# requires minDispatchRemainingMs strictly below the run deadline, so generate() refuses such a tier up front when it is not.
EVAL_TIER_EXTRA_BUDGETS = {
    'long-soft': {
        'solverCheckpointAfterModelCalls': 12,
        'solverCheckpointAfterTurnMs': 600000,
        'solverCheckpointOnCompactionWithoutWorkbook': True,
        'minDispatchRemainingMs': 180000,
    },
}
# V28 A2：未列出的分檔與自訂批次用 PROFILE_TEMPLATE；列在這裡的分檔，四個限制也由範本推導，不另抄數值，
# 所以日後調整建議值只需改範例檔。五個舊分檔是凍結的歷史對照，維持上面的手抄數值。
EVAL_TIER_TEMPLATES = {'current': REPO / 'config/release-profile.eval-current.example.json'}
EVAL_TIER_NAMES = (*EVAL_TIERS, *EVAL_TIER_TEMPLATES)
# V30：releaseProfile.ts 對這兩個鍵的上下限。產生器先擋下，才不會留下 loader 必定拒絕的批次；測試逐值與 loader 對照。
DISPATCH_REMAINING_MS_RANGE = (1000, 600000)
CONTEXT_CLOSURE_MIN_OUTPUT_TOKENS_RANGE = (1024, 16384)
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


def _is_safe_positive_int(value):
    return isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= JS_MAX_SAFE_INTEGER


def _in_range(value, bounds):
    return _is_safe_positive_int(value) and bounds[0] <= value <= bounds[1]


@dataclass(frozen=True)
class ProfileTemplate:
    """某個分檔的 profile 範本在某一刻的位元組；`tier` 為 None 表示自訂批次。以 load_profile_template() 取得。

    限制、產物與 batch-meta.json 的摘要都由同一份快照而來，中途改寫範例檔也不會讓三者各說各話。
    """
    tier: str | None
    raw: bytes
    sha256: str

    def content(self):
        """每次重新解析，呼叫端修改結果不影響快照。

        分檔自帶的範本先檢查數值型別與範圍；共用範本沿用既有行為，不加嚴。
        """
        template = json.loads(self.raw)
        if self.tier in EVAL_TIER_TEMPLATES:
            budget = template.get('budget') if isinstance(template, dict) else None
            if not isinstance(budget, dict):
                raise ValueError('invalid_budget')
            checked = [budget.get(key) for key in ('wallClockMs', 'maxSteps', 'maxToolJobs', 'maxObservableTokens')]
            # 分檔時限以分鐘表示；不能整除時，整數除法會悄悄改變時限。
            if not all(map(_is_safe_positive_int, checked)) or budget['wallClockMs'] % 60000:
                raise ValueError('invalid_budget')
            if 'contextClosureMinOutputTokens' in budget and not _in_range(
                    budget['contextClosureMinOutputTokens'], CONTEXT_CLOSURE_MIN_OUTPUT_TOKENS_RANGE):
                raise ValueError('invalid_budget')
        return template


def load_profile_template(tier):
    """讀取一次分檔的範本，並先確認內容可用。"""
    if tier is not None and tier not in EVAL_TIER_NAMES:
        raise ValueError('invalid_eval_tier')
    raw = EVAL_TIER_TEMPLATES.get(tier, PROFILE_TEMPLATE).read_bytes()
    snapshot = ProfileTemplate(tier, raw, hashlib.sha256(raw).hexdigest())
    snapshot.content()
    return snapshot


def _check_snapshot(tier, snapshot):
    """快照只能用於它自己的分檔。不符時拒絕而不改為自行讀取，否則呼叫端以為的一致性並不存在。"""
    if snapshot is not None and (not isinstance(snapshot, ProfileTemplate) or snapshot.tier != tier):
        raise ValueError('invalid_eval_tier')


def tier_limits(tier, snapshot=None):
    """分檔的四個預設限制（時限以分鐘計）。generate() 不解析限制，直接呼叫它的程式要先取這裡的值。

    不傳 `snapshot` 時由本函式自行讀取。之後還要呼叫 generate() 的程式，須把同一份 load_profile_template() 的結果
    傳給兩者，限制與產物才保證來自同一份範本。
    """
    if tier not in EVAL_TIER_NAMES:
        raise ValueError('invalid_eval_tier')
    _check_snapshot(tier, snapshot)
    if tier in EVAL_TIERS:
        return dict(EVAL_TIERS[tier])
    budget = (snapshot or load_profile_template(tier)).content()['budget']
    return {'deadline': budget['wallClockMs'] // 60000, 'max_steps': budget['maxSteps'],
            'max_tool_jobs': budget['maxToolJobs'], 'max_tokens': budget['maxObservableTokens']}


def _check_composed_budget(budget, deadline, max_tool_jobs):
    """在讀題與建立目錄之前，先擋下 profile loader 必定拒絕的組合。

    只檢查合成後 budget 實際有的鍵：沒有這些鍵的舊分檔與自訂批次，接受範圍因此不變。
    規則對應 releaseProfile.ts 的 concurrencyBudgetError()、dispatchReserveFits() 與 hardeningBudgetError()。
    """
    if 'minDispatchRemainingMs' in budget:
        reserve_ms, deadline_ms = budget['minDispatchRemainingMs'], round(deadline * 60000)
        if not _in_range(reserve_ms, DISPATCH_REMAINING_MS_RANGE) or not _is_safe_positive_int(deadline_ms) or deadline_ms <= reserve_ms:
            raise ValueError('invalid_budget')
    if 'verificationJobReserve' in budget:
        reserve = budget['verificationJobReserve']
        # 保留 0 個作業是合法值；type() 排除同樣等於 0 的 False 與 0.0。
        reserve_ok = _is_safe_positive_int(reserve) or (type(reserve) is int and reserve == 0)
        if not reserve_ok or not _is_safe_positive_int(max_tool_jobs) or reserve > max_tool_jobs - 1:
            raise ValueError('invalid_budget')
    if 'solverTurnMaxJobs' in budget:
        turn_jobs = budget['solverTurnMaxJobs']
        if not _is_safe_positive_int(turn_jobs) or not _is_safe_positive_int(max_tool_jobs) or turn_jobs > max_tool_jobs:
            raise ValueError('invalid_budget')


def resolve_cli_budgets(args, snapshot=None):
    # With --eval-tier, every budget not given on the command line comes from that tier; explicit values win.
    # Without it the legacy rules hold: deadline and tokens are required, steps default 200 and jobs 32.
    values = {
        'deadline': args.deadline_min, 'max_steps': args.max_steps,
        'max_tool_jobs': args.max_tool_jobs, 'max_tokens': args.max_observable_tokens,
    }
    tier = getattr(args, 'eval_tier', None)
    _check_snapshot(tier, snapshot)
    if tier is not None:
        limits = tier_limits(tier, snapshot)
        return {k: (limits[k] if v is None else v) for k, v in values.items()}
    if values['deadline'] is None or values['max_tokens'] is None:
        raise ValueError('invalid_budget')
    if values['max_steps'] is None:
        values['max_steps'] = 200
    if values['max_tool_jobs'] is None:
        values['max_tool_jobs'] = 32
    return values


def _json_equal(left, right):
    """Type-sensitive JSON equality: Python treats True == 1 == 1.0, but template values must not be conflated."""
    return json.dumps(left, sort_keys=True, separators=(',', ':'), ensure_ascii=True) == json.dumps(
        right, sort_keys=True, separators=(',', ':'), ensure_ascii=True
    )


def template_provider(template, prov_id, model_ids=None):
    """Provider entry of an OpenCode example config: native v2 `providers` (V15) or the v1 `provider` container.

    Both key styles inside the entry (`package`/`npm`, `settings`/`options`) are kept as written; the launcher's
    loader translates them and refuses a conflicting pair. The two containers must agree when both name the provider.
    Every matched container entry validates all generated model contexts before any type-sensitive conflict comparison,
    so a malformed value in the second container cannot be hidden by Python's bool/int/float equality.
    """
    if not isinstance(template, dict):
        raise ValueError('invalid_template_context_limit')
    targets = [] if model_ids is None else ([model_ids] if isinstance(model_ids, str) else list(model_ids))
    found = []
    for key in ('providers', 'provider'):
        if key not in template:
            continue
        container = template[key]
        if not isinstance(container, dict):
            raise ValueError('invalid_template_context_limit')
        if prov_id in container:
            entry = container[prov_id]
            if not isinstance(entry, dict):
                raise ValueError('invalid_template_context_limit')
            if 'models' in entry:
                models = entry['models']
                if not isinstance(models, dict):
                    raise ValueError('invalid_template_context_limit')
                for model_id in targets:
                    if model_id in models:
                        model_entry = models[model_id]
                        if not isinstance(model_entry, dict):
                            raise ValueError('invalid_template_context_limit')
                        if 'limit' in model_entry:
                            limit_obj = model_entry['limit']
                            if not isinstance(limit_obj, dict):
                                raise ValueError('invalid_template_context_limit')
                            if 'context' in limit_obj:
                                validate_template_context_limit(limit_obj['context'])
            found.append(entry)
    if len(found) == 2 and not _json_equal(found[0], found[1]):
        raise ValueError('template_provider_conflict')
    entry = found[0] if found else {}
    settings = [entry.get(key) for key in ('settings', 'options') if key in entry]
    if len(settings) == 2 and not _json_equal(settings[0], settings[1]):
        raise ValueError('template_provider_conflict')
    return entry


def default_provider(prov_id):
    return {
        'npm': '@ai-sdk/openai-compatible',
        'name': prov_id,
        'options': {
            'baseURL': f'{{env:{prov_id.upper().replace("-", "_")}_BASE_URL}}',
            'apiKey': f'{{env:{prov_id.upper().replace("-", "_")}_API_KEY}}',
        },
        'models': {},
    }


def build_opencode_config_with_meta(
    model, role_thinking, output_limit, agent_models, context_limit=None, *, templates=None
):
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
    active_templates = OPENCODE_TEMPLATES if templates is None else templates
    if not isinstance(active_templates, dict):
        raise ValueError('invalid_template_context_limit')

    all_models = [model, *agent_models.values()]
    models_by_provider = {}
    for full in all_models:
        prov_id, model_id = full.split('/', 1)
        models_by_provider.setdefault(prov_id, [])
        if model_id not in models_by_provider[prov_id]:
            models_by_provider[prov_id].append(model_id)
    providers = {}
    model_limits = {}
    tmpl_models_by_provider = {}
    schema = None
    for full in all_models:
        prov_id, model_id = full.split('/', 1)
        if prov_id not in providers:
            tmpl_path = active_templates.get(prov_id)
            tmpl_models = {}
            loaded_template = False
            if tmpl_path is not None:
                try:
                    path = Path(tmpl_path)
                    is_file = path.is_file()
                except (TypeError, OSError):
                    raise ValueError('invalid_template_context_limit') from None
                if is_file:
                    try:
                        tmpl = read_strict_json(path)
                    except Exception:
                        raise ValueError('invalid_template_context_limit') from None
                    if not isinstance(tmpl, dict):
                        raise ValueError('invalid_template_context_limit')
                    if schema is None and isinstance(tmpl.get('$schema'), str):
                        schema = tmpl['$schema']
                    base_prov = copy.deepcopy(template_provider(tmpl, prov_id, models_by_provider.get(prov_id, [])))
                    if 'models' in base_prov:
                        if not isinstance(base_prov['models'], dict):
                            raise ValueError('invalid_template_context_limit')
                        tmpl_models = base_prov['models']
                    base_prov['models'] = {}
                    providers[prov_id] = base_prov
                    loaded_template = True
            if not loaded_template:
                providers[prov_id] = default_provider(prov_id)
            tmpl_models_by_provider[prov_id] = tmpl_models
        raw_models = tmpl_models_by_provider.get(prov_id, {})
        tmpl_ctx = None
        if model_id in raw_models:
            entry = raw_models[model_id]
            if not isinstance(entry, dict):
                raise ValueError('invalid_template_context_limit')
            if 'limit' in entry:
                limit_obj = entry['limit']
                if not isinstance(limit_obj, dict):
                    raise ValueError('invalid_template_context_limit')
                if 'context' in limit_obj:
                    # Validate even under a CLI override so a damaged template is never masked.
                    tmpl_ctx = validate_template_context_limit(limit_obj['context'])
        if parsed_context_limit is not None:
            resolved_context, source = parsed_context_limit, 'cli_override'
        elif tmpl_ctx is not None:
            resolved_context, source = tmpl_ctx, 'template_exact'
        else:
            resolved_context, source = DEFAULT_CONTEXT_LIMIT, 'fallback_default'
        if model_id not in providers[prov_id]['models']:
            providers[prov_id]['models'][model_id] = {
                'name': model_id,
                'limit': {'context': resolved_context, 'output': output_limit},
            }
        if full not in model_limits:
            model_limits[full] = {
                'context': resolved_context,
                'output': output_limit,
                'contextSource': source,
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
    return out, model_limits


def build_opencode_config(model, role_thinking, output_limit, agent_models, context_limit=None, *, templates=None):
    return build_opencode_config_with_meta(
        model, role_thinking, output_limit, agent_models, context_limit, templates=templates
    )[0]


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

            # V26.4: long-soft is its own arm, so it stays out of the single-variable closure comparison above. With the resolver's four
            # limits and no room for the output floor, the generated budget is exactly the shipped example.
            soft_extra = {'solverCheckpointAfterModelCalls': 12, 'solverCheckpointAfterTurnMs': 600000,
                          'solverCheckpointOnCompactionWithoutWorkbook': True, 'minDispatchRemainingMs': 180000}
            soft_values = resolve_cli_budgets(argparse.Namespace(
                deadline_min=None, max_steps=None, max_tool_jobs=None, max_observable_tokens=None, eval_tier='long-soft'))
            assert soft_values == {'deadline': 45, 'max_steps': 300, 'max_tool_jobs': 48, 'max_tokens': 3500000}, soft_values

            def generate_tier(label, tier, deadline, **kwargs):
                target = Path(external) / f'tier-{label}'
                generate(target, ['synthetic'], model, deadline, soft_values['max_tokens'], 'enabled', tasks=tasks,
                         platform_name='macos', listening_ports_fn=lambda: set(), eval_tier=tier,
                         max_steps=soft_values['max_steps'], max_tool_jobs=soft_values['max_tool_jobs'], **kwargs)
                return (target, json.loads((target / 'configs/synthetic.profile.json').read_text())['budget'],
                        json.loads((target / 'batch-meta.json').read_text()))

            soft, soft_budget, soft_meta = generate_tier('soft', 'long-soft', soft_values['deadline'], output_limit=4096)
            assert soft_budget == read_json(REPO / 'config/release-profile.eval-long-soft.example.json')['budget'], soft_budget
            assert soft_meta['evalTier'] == 'long-soft' and soft_meta['tierBudgetOverrides'] == soft_extra, soft_meta
            result = check_batch(soft, compose_config_fn=fake_render)
            assert result['passed'], f'long-soft check_batch failed: {result}'
            for label, raw, effective in (('b48', '48', 48), ('off', 'off', None)):
                _, budget, meta = generate_tier(f'soft-{label}', 'long-soft', 45, output_limit=4096, solver_closure_after_model_calls=raw)
                expected_budget = {**soft_budget, 'solverClosureAfterModelCalls': effective}
                if effective is None:
                    del expected_budget['solverClosureAfterModelCalls']
                assert budget == expected_budget, budget
                assert meta['tierBudgetOverrides'] == soft_extra and meta['solverClosureAfterModelCalls'] == effective, meta
            _, budget, _ = generate_tier('soft-edge', 'long-soft', 180001 / 60000)
            assert budget['wallClockMs'] == 180001 and budget['contextClosureMinOutputTokens'] == 4096, budget
            # The same short deadline stays accepted by every other tier and by custom, which carry none of the extra keys.
            for tier in (None, 'baseline', 'smoke', 'standard', 'long'):
                _, budget, meta = generate_tier(f'short-{tier}', tier, 1.9)
                assert budget['wallClockMs'] == 114000 and not set(soft_extra) & set(budget), (tier, budget)
                assert 'tierBudgetOverrides' not in meta, (tier, meta)
            for label, bad in (('114000', 1.9), ('179999', 179999 / 60000), ('180000', 3), ('zero', 0), ('negative', -45), ('bool', True),
                               ('text', '45'), ('nan', math.nan), ('inf', math.inf), ('unsafe', (JS_MAX_SAFE_INTEGER + 1) / 60000)):
                target = Path(external) / f'tier-refused-{label}'
                try:
                    # A tasks path that does not exist shows that the refusal comes before any task is read.
                    generate(target, ['synthetic'], model, bad, 3500000, 'enabled', tasks=Path(external) / 'absent-tasks',
                             platform_name='macos', listening_ports_fn=lambda: set(), eval_tier='long-soft')
                except ValueError as exc:
                    assert str(exc) == 'invalid_budget', (label, exc)
                else:
                    raise AssertionError(f'long-soft deadline {label} was accepted')
                assert not target.exists(), label

            # V28 A2：current 用自己的範本。限制取自 tier_limits()，產出的 budget 就是範例本身。
            example_path = REPO / 'config/release-profile.eval-current.example.json'
            example_budget = read_json(example_path)['budget']
            limits = tier_limits('current')
            assert all(type(value) is int for value in limits.values()), limits

            def generate_current(label, **kwargs):
                target = Path(external) / f'tier-current-{label}'
                given = {**limits, **kwargs}
                generate(target, ['synthetic'], model, given.pop('deadline'), given.pop('max_tokens'), 'enabled',
                         **{'tasks': tasks, **given}, platform_name='macos', listening_ports_fn=lambda: set(), eval_tier='current')
                return target

            current = generate_current('full')
            assert read_json(current / 'configs/synthetic.profile.json')['budget'] == example_budget
            meta = read_json(current / 'batch-meta.json')
            assert meta['evalTier'] == 'current' and meta['solverClosureAfterModelCalls'] is None, meta
            assert 'tierBudgetOverrides' not in meta and meta['profileTemplate'] == {
                'file': example_path.name, 'sha256': hashlib.sha256(example_path.read_bytes()).hexdigest()}, meta
            result = check_batch(current, compose_config_fn=fake_render)
            assert result['passed'], f'current check_batch failed: {result}'
            small = read_json(generate_current('small', output_limit=example_budget['contextClosureMinOutputTokens'])
                              / 'configs/synthetic.profile.json')['budget']
            assert small == {k: v for k, v in example_budget.items() if k != 'contextClosureMinOutputTokens'}, small
            floor_ms, turn_jobs = example_budget['minDispatchRemainingMs'], example_budget['solverTurnMaxJobs']
            generate_current('edge', deadline=(floor_ms + 1) / 60000, max_tool_jobs=turn_jobs)
            for label, bad in (('deadline', {'deadline': floor_ms / 60000}), ('jobs', {'max_tool_jobs': turn_jobs - 1}),
                               ('float', {'max_tool_jobs': turn_jobs + 0.5}), ('unsafe', {'max_tool_jobs': JS_MAX_SAFE_INTEGER + 1})):
                try:
                    generate_current(f'refused-{label}', tasks=Path(external) / 'absent-tasks', **bad)
                except ValueError as exc:
                    assert str(exc) == 'invalid_budget', (label, exc)
                else:
                    raise AssertionError(f'current {label} was accepted')
                assert not (Path(external) / f'tier-current-refused-{label}').exists(), label

            # V30：兩個鍵的上下限，以及快照只能用於自己的分檔。
            def variant(**budget):
                raw = json.dumps({**read_json(example_path), 'budget': {**example_budget, **budget}}).encode()
                return ProfileTemplate('current', raw, hashlib.sha256(raw).hexdigest())

            for key, low, high in (('minDispatchRemainingMs', 1000, 600000), ('contextClosureMinOutputTokens', 1024, 16384)):
                for value, accepted in ((1, False), (low - 1, False), (low, True), (high, True), (high + 1, False)):
                    try:
                        target = generate_current(f'range-{key}-{value}', profile_template=variant(**{key: value}))
                    except ValueError as exc:
                        assert not accepted and str(exc) == 'invalid_budget', (key, value, exc)
                        assert not (Path(external) / f'tier-current-range-{key}-{value}').exists(), (key, value)
                    else:
                        assert accepted, (key, value)
                        assert read_json(target / 'configs/synthetic.profile.json')['budget'][key] == value, (key, value)
            changed = variant(maxSteps=77)
            assert tier_limits('current', changed)['max_steps'] == 77 and limits['max_steps'] != 77
            meta = read_json(generate_current('snapshot', profile_template=changed) / 'batch-meta.json')
            assert meta['profileTemplate']['sha256'] == changed.sha256, meta
            smoke = load_profile_template('smoke')
            for label, call in (('limits', lambda: tier_limits('current', smoke)),
                                ('resolve', lambda: resolve_cli_budgets(argparse.Namespace(
                                    deadline_min=None, max_steps=None, max_tool_jobs=None, max_observable_tokens=None, eval_tier='current'), smoke)),
                                ('generate', lambda: generate_current('foreign', profile_template=smoke))):
                try:
                    call()
                except ValueError as exc:
                    assert str(exc) == 'invalid_eval_tier', (label, exc)
                else:
                    raise AssertionError(f'{label} accepted the snapshot of another tier')
            assert not (Path(external) / 'tier-current-foreign').exists()

        # V19 Batch 2b: context-limit precedence, template fail-closed, metadata consistency and CLI errors.
        assert DEFAULT_CONTEXT_LIMIT == 128000
        assert CONTEXT_LIMIT_SOURCES == ('cli_override', 'template_exact', 'fallback_default')
        assert parse_context_limit(None) is None
        assert parse_context_limit(262144) == 262144
        assert parse_context_limit(' 1000000 ') == 1000000
        assert parse_context_limit(JS_MAX_SAFE_INTEGER) == JS_MAX_SAFE_INTEGER
        assert parse_context_limit(str(JS_MAX_SAFE_INTEGER)) == JS_MAX_SAFE_INTEGER
        for bad in (True, False, 0, -1, 1.5, JS_MAX_SAFE_INTEGER + 1, '', ' ', '0', '-1', '+128000', '1.5', '2.0',
                    '1e5', '128_000', 'abc', 'true', '9007199254740992', '9' * 5000, [], {}):
            try:
                parse_context_limit(bad)
            except ValueError as exc:
                assert str(exc) == 'invalid_context_limit', (bad, exc)
            else:
                raise AssertionError(f'invalid context limit accepted: {bad!r}')
        for bad in (0, -10, True, 128000.0, '128000', None, JS_MAX_SAFE_INTEGER + 1):
            try:
                validate_template_context_limit(bad)
            except ValueError as exc:
                assert str(exc) == 'invalid_template_context_limit', (bad, exc)
            else:
                raise AssertionError(f'invalid template context accepted: {bad!r}')
        assert validate_template_context_limit(128000) == 128000

        # Model ref validation: valid multi-segment IDs pass; whitespace, empty segments, reserved names and variants fail.
        assert parse_agent_models(['verifier=custom-gw/org/model']) == {'verifier': 'custom-gw/org/model'}
        for bad_ref in ('', 'noslash', '/m', 'p/', 'p//m', 'p/a//b', ' p/m', 'p/m ', 'p/m\n', 'p/m#v', 'p/m#',
                        '__proto__/m', 'constructor/m', 'prototype/m', 'p/__proto__', 'p/constructor', 'p/prototype'):
            try:
                parse_agent_models([f'verifier={bad_ref}'])
            except ValueError as exc:
                assert str(exc) == 'invalid_agent_model', (bad_ref, exc)
            else:
                raise AssertionError(f'invalid agent ref accepted: {bad_ref!r}')
            try:
                build_opencode_config_with_meta(bad_ref, {r: 'disabled' for r in VALID_ROLES}, 8000, {})
            except ValueError as exc:
                assert str(exc) == 'invalid_model_or_thinking', (bad_ref, exc)
            else:
                raise AssertionError(f'invalid main ref accepted: {bad_ref!r}')

        role_thinking = {r: 'disabled' for r in VALID_ROLES}

        def limits_for(full, *, context_limit=None, agent_models=None, templates=None):
            config, limits = build_opencode_config_with_meta(
                full, role_thinking, 32000, agent_models or {}, context_limit, templates=templates
            )
            return config, limits

        # C01/C02/C03/C04: exact template match, no cross-model inheritance, legal omissions fall back.
        for full in ('volcano-plan/deepseek-v4.1-flash', 'volcano-coding/deepseek-v4-1-flash-261017',
                     'bailian/deepseek-v4-flash-0731'):
            config, limits = limits_for(full)
            assert limits[full] == {'context': 128000, 'output': 32000, 'contextSource': 'template_exact'}, limits
        config, limits = limits_for('deepseek/deepseek-flash', agent_models={
            'recovery-critic': 'deepseek/deepseek-v4-pro', 'verifier': 'deepseek/deepseek-other'})
        assert limits['deepseek/deepseek-flash']['context'] == 1000000
        assert limits['deepseek/deepseek-flash']['contextSource'] == 'template_exact'
        assert limits['deepseek/deepseek-v4-pro']['context'] == 1000000
        assert limits['deepseek/deepseek-v4-pro']['contextSource'] == 'template_exact'
        assert limits['deepseek/deepseek-other'] == {'context': 128000, 'output': 32000, 'contextSource': 'fallback_default'}
        assert config['provider']['deepseek']['models']['deepseek-other']['limit']['context'] == 128000
        config, limits = limits_for('volcano-plan/volcengine/deepseek-v4.1-flash', agent_models={
            'verifier': 'volcano-plan/other-model', 'engineer': 'custom-gw/m1'})
        for full in ('volcano-plan/volcengine/deepseek-v4.1-flash', 'volcano-plan/other-model', 'custom-gw/m1'):
            assert limits[full] == {'context': 128000, 'output': 32000, 'contextSource': 'fallback_default'}, (full, limits)
        # templates={} is truly empty, not OPENCODE_TEMPLATES.
        config, limits = limits_for('volcano-plan/deepseek-v4.1-flash', templates={})
        assert limits['volcano-plan/deepseek-v4.1-flash']['contextSource'] == 'fallback_default'

        templates_dir = root / 'b2b-templates'
        templates_dir.mkdir()
        tpl_path = templates_dir / 'omitted.json'
        tpl_path.write_text(json.dumps({'providers': {'tpl-ok': {'models': {
            'm1': {'name': 'm1'},
            'm2': {'name': 'm2', 'limit': {}},
            'm3': {'name': 'm3', 'limit': {'context': 65536}},
        }}}}))
        config, limits = limits_for('tpl-ok/m1', agent_models={'verifier': 'tpl-ok/m2', 'engineer': 'tpl-ok/m3'},
                                    templates={'tpl-ok': tpl_path})
        assert limits['tpl-ok/m1']['contextSource'] == 'fallback_default'
        assert limits['tpl-ok/m2']['contextSource'] == 'fallback_default'
        assert limits['tpl-ok/m3'] == {'context': 65536, 'output': 32000, 'contextSource': 'template_exact'}

        with tempfile.TemporaryDirectory(prefix='alibaba-batch-b2b-') as external2:
            ext2 = Path(external2)
            ports_fn = lambda: set()

            # C05: heterogeneous main + agent models, exact per-model limits and check_batch agreement.
            c05 = ext2 / 'c05'
            generate(c05, ['synthetic'], 'volcano-plan/volcengine/deepseek-v4.1-flash', 30, 3000000, 'enabled',
                     tasks=tasks, platform_name='macos', listening_ports_fn=ports_fn, agent_models={
                         'recovery-critic': 'deepseek/deepseek-v4-pro',
                         'verifier': 'volcano-coding/deepseek-v4-1-flash-261017',
                     })
            meta = json.loads((c05 / 'batch-meta.json').read_text())
            assert meta['contextLimitOverride'] is None
            assert meta['modelLimits'] == {
                'volcano-plan/volcengine/deepseek-v4.1-flash': {'context': 128000, 'output': 32000, 'contextSource': 'fallback_default'},
                'deepseek/deepseek-v4-pro': {'context': 1000000, 'output': 32000, 'contextSource': 'template_exact'},
                'volcano-coding/deepseek-v4-1-flash-261017': {'context': 128000, 'output': 32000, 'contextSource': 'template_exact'},
            }, meta['modelLimits']
            c05_config = json.loads((c05 / 'configs/opencode.synthetic.json').read_text())
            assert c05_config['provider']['deepseek']['models']['deepseek-v4-pro']['limit']['context'] == 1000000
            result = check_batch(c05, compose_config_fn=fake_render)
            assert result['passed'] and result['challenges'][0]['model_limits_ok'] is True, result

            # C06: explicit override applies to every generated model, including boundaries.
            c06 = ext2 / 'c06'
            generate(c06, ['synthetic'], 'volcano-plan/volcengine/deepseek-v4.1-flash', 30, 3000000, 'enabled',
                     tasks=tasks, platform_name='macos', listening_ports_fn=ports_fn, context_limit='262144',
                     agent_models={'verifier': 'deepseek/deepseek-v4-pro'})
            meta = json.loads((c06 / 'batch-meta.json').read_text())
            assert meta['contextLimitOverride'] == 262144
            assert all(v['context'] == 262144 and v['contextSource'] == 'cli_override' and v['output'] == 32000
                       for v in meta['modelLimits'].values()), meta['modelLimits']
            assert check_batch(c06, compose_config_fn=fake_render)['passed']
            for boundary in (1, JS_MAX_SAFE_INTEGER):
                _, limits = limits_for('deepseek/deepseek-flash', context_limit=boundary,
                                       agent_models={'verifier': 'volcano-plan/deepseek-v4.1-flash'})
                assert all(v['context'] == boundary and v['contextSource'] == 'cli_override' for v in limits.values()), limits

            # C08: Python API invalid context limit fails before mkdir.
            for bad in (0, -1, True, False, 1.5, JS_MAX_SAFE_INTEGER + 1, 'abc', []):
                target = ext2 / f'c08-{abs(hash(repr(bad)))}'
                try:
                    generate(target, ['synthetic'], model, 30, 3000000, 'enabled', tasks=tasks, platform_name='macos',
                             listening_ports_fn=ports_fn, context_limit=bad)
                except ValueError as exc:
                    assert str(exc) == 'invalid_context_limit', (bad, exc)
                else:
                    raise AssertionError(f'invalid context_limit accepted: {bad!r}')
                assert not target.exists()

            # C09/M5: malformed templates fail closed with or without a legal override, leaving no directory.
            bad_templates = [
                ('ctx-0', {'providers': {'tpl-bad': {'models': {'m1': {'limit': {'context': 0}}}}}}),
                ('ctx-neg', {'providers': {'tpl-bad': {'models': {'m1': {'limit': {'context': -10}}}}}}),
                ('ctx-bool', {'providers': {'tpl-bad': {'models': {'m1': {'limit': {'context': True}}}}}}),
                ('ctx-float', {'providers': {'tpl-bad': {'models': {'m1': {'limit': {'context': 128000.0}}}}}}),
                ('ctx-str', {'providers': {'tpl-bad': {'models': {'m1': {'limit': {'context': '128000'}}}}}}),
                ('ctx-none', {'providers': {'tpl-bad': {'models': {'m1': {'limit': {'context': None}}}}}}),
                ('ctx-unsafe', {'providers': {'tpl-bad': {'models': {'m1': {'limit': {'context': JS_MAX_SAFE_INTEGER + 1}}}}}}),
                ('limit-nondict', {'providers': {'tpl-bad': {'models': {'m1': {'limit': 'bad'}}}}}),
                ('entry-nondict', {'providers': {'tpl-bad': {'models': {'m1': 'bad'}}}}),
                ('models-nondict', {'providers': {'tpl-bad': {'models': []}}}),
                ('root-list', []),
                ('container-nondict', {'providers': []}),
                ('provider-nondict', {'providers': {'tpl-bad': 'bad'}}),
                ('legacy-provider-nondict', {'provider': []}),
            ]
            for label, payload in bad_templates:
                path = templates_dir / f'{label}.json'
                path.write_text(json.dumps(payload))
                for override in (None, 262144):
                    target = ext2 / f'c09-{label}-{override}'
                    try:
                        generate(target, ['synthetic'], 'tpl-bad/m1', 30, 3000000, 'enabled', tasks=tasks,
                                 platform_name='macos', listening_ports_fn=ports_fn, context_limit=override,
                                 templates={'tpl-bad': path})
                    except ValueError as exc:
                        assert str(exc) == 'invalid_template_context_limit', (label, override, exc)
                    else:
                        raise AssertionError(f'bad template accepted: {label} {override}')
                    assert not target.exists(), (label, override)
            broken_json = templates_dir / 'broken.json'
            broken_json.write_text('{not json')
            for override in (None, 262144):
                target = ext2 / f'c09-broken-{override}'
                try:
                    generate(target, ['synthetic'], 'tpl-bad/m1', 30, 3000000, 'enabled', tasks=tasks,
                             platform_name='macos', listening_ports_fn=ports_fn, context_limit=override,
                             templates={'tpl-bad': broken_json})
                except ValueError as exc:
                    assert str(exc) == 'invalid_template_context_limit', exc
                else:
                    raise AssertionError('broken template JSON accepted')
                assert not target.exists()
            conflict = templates_dir / 'conflict.json'
            conflict.write_text(json.dumps({
                'providers': {'tpl-bad': {'models': {'m1': {}}}},
                'provider': {'tpl-bad': {'npm': 'different', 'models': {'m1': {}}}},
            }))
            target = ext2 / 'c09-conflict'
            try:
                generate(target, ['synthetic'], 'tpl-bad/m1', 30, 3000000, 'enabled', tasks=tasks,
                         platform_name='macos', listening_ports_fn=ports_fn, templates={'tpl-bad': conflict})
            except ValueError as exc:
                assert str(exc) == 'template_provider_conflict', exc
            else:
                raise AssertionError('template_provider_conflict was not raised')
            assert not target.exists()

            # C10/M4: per-challenge check_batch tamper detection and old-batch compatibility.
            make_task('synthetic3', 'services:\n  main: {}\n  app:\n    image: synthetic\n    expose: ["8080"]\n')
            base = ext2 / 'c10-base'
            generate(base, ['synthetic', 'synthetic3'], model, 30, 3000000, 'enabled', tasks=tasks,
                     platform_name='macos', listening_ports_fn=ports_fn,
                     agent_models={'verifier': 'deepseek/deepseek-v4-pro'})
            assert check_batch(base, compose_config_fn=fake_render)['passed']

            def copy_case(label):
                target = ext2 / f'c10-{label}'
                shutil.copytree(base, target)
                return target

            def failed_case(case, check_row=None):
                result = check_batch(case, compose_config_fn=fake_render)
                assert not result['passed'], result
                assert 'model_limits_mismatch' in json.dumps(result), result
                if check_row is not None:
                    assert result['challenges'][check_row]['model_limits_ok'] is False, result
                    assert result['challenges'][check_row]['model_limits_error'] == 'model_limits_mismatch', result
                return result

            first_cfg = copy_case('first-config')
            cfg_path = first_cfg / 'configs/opencode.synthetic.json'
            cfg = json.loads(cfg_path.read_text())
            cfg['provider']['volcano-plan']['models']['volcengine/deepseek-v4.1-flash']['limit']['context'] = 999
            cfg_path.write_text(json.dumps(cfg))
            result = failed_case(first_cfg, 0)
            assert result['challenges'][1]['model_limits_ok'] is True, result
            last_cfg = copy_case('last-config')
            cfg_path = last_cfg / 'configs/opencode.synthetic3.json'
            cfg = json.loads(cfg_path.read_text())
            cfg['provider']['deepseek']['models']['deepseek-v4-pro']['limit']['context'] = 999
            cfg_path.write_text(json.dumps(cfg))
            result = failed_case(last_cfg, 1)
            assert result['challenges'][0]['model_limits_ok'] is True, result
            missing_model = copy_case('missing-model')
            cfg_path = missing_model / 'configs/opencode.synthetic.json'
            cfg = json.loads(cfg_path.read_text())
            del cfg['provider']['deepseek']['models']['deepseek-v4-pro']
            cfg_path.write_text(json.dumps(cfg))
            failed_case(missing_model, 0)
            only_limits = copy_case('only-limits')
            meta_path = only_limits / 'batch-meta.json'
            meta = json.loads(meta_path.read_text())
            del meta['contextLimitOverride']
            meta_path.write_text(json.dumps(meta))
            failed_case(only_limits)
            only_override = copy_case('only-override')
            meta_path = only_override / 'batch-meta.json'
            meta = json.loads(meta_path.read_text())
            del meta['modelLimits']
            meta_path.write_text(json.dumps(meta))
            failed_case(only_override)
            bad_source = copy_case('bad-source')
            meta_path = bad_source / 'batch-meta.json'
            meta = json.loads(meta_path.read_text())
            meta['modelLimits']['deepseek/deepseek-v4-pro']['contextSource'] = 'cli_override'
            meta_path.write_text(json.dumps(meta))
            failed_case(bad_source)
            bad_agent = copy_case('bad-agent')
            cfg_path = bad_agent / 'configs/opencode.synthetic.json'
            cfg = json.loads(cfg_path.read_text())
            cfg['agent']['verifier']['model'] = 'deepseek/deepseek-flash'
            cfg_path.write_text(json.dumps(cfg))
            failed_case(bad_agent, 0)
            old = copy_case('old-batch')
            meta_path = old / 'batch-meta.json'
            meta = json.loads(meta_path.read_text())
            del meta['modelLimits']
            del meta['contextLimitOverride']
            meta_path.write_text(json.dumps(meta))
            result = check_batch(old, compose_config_fn=fake_render)
            assert result['passed'], result
            assert all('model_limits_ok' not in row and 'model_limits_error' not in row for row in result['challenges']), result

            # C11/M5: build_opencode_config 4-positional compatibility, output-limit scope and validation.
            wrapped = build_opencode_config(model, role_thinking, 8000, {'verifier': 'deepseek/deepseek-v4-pro'})
            assert isinstance(wrapped, dict) and wrapped['provider']['deepseek']['models']['deepseek-v4-pro']['limit']['output'] == 8000
            c11 = ext2 / 'c11'
            generate(c11, ['synthetic'], model, 30, 3000000, 'enabled', tasks=tasks, platform_name='macos',
                     listening_ports_fn=ports_fn, output_limit=8000,
                     agent_models={'verifier': 'deepseek/deepseek-v4-pro'})
            meta = json.loads((c11 / 'batch-meta.json').read_text())
            assert meta['outputLimit'] == 8000
            assert all(v['output'] == 8000 for v in meta['modelLimits'].values()), meta['modelLimits']
            for full in meta['modelLimits']:
                prov, mod = full.split('/', 1)
                cfg = json.loads((c11 / 'configs/opencode.synthetic.json').read_text())
                assert cfg['provider'][prov]['models'][mod]['limit']['output'] == 8000
            # V20 §4.4: floor present only when output limit > 4096 (launch Blocks limit <= floor).
            assert json.loads((c11 / 'configs/synthetic.profile.json').read_text())['budget']['contextClosureMinOutputTokens'] == 4096
            for small in (4096, 2048):
                c11s = ext2 / f'c11-small-{small}'
                generate(c11s, ['synthetic'], model, 30, 3000000, 'enabled', tasks=tasks, platform_name='macos',
                         listening_ports_fn=ports_fn, output_limit=small)
                assert 'contextClosureMinOutputTokens' not in json.loads((c11s / 'configs/synthetic.profile.json').read_text())['budget'], small
            c11b = ext2 / 'c11-4097'
            generate(c11b, ['synthetic'], model, 30, 3000000, 'enabled', tasks=tasks, platform_name='macos',
                     listening_ports_fn=ports_fn, output_limit=4097)
            assert json.loads((c11b / 'configs/synthetic.profile.json').read_text())['budget']['contextClosureMinOutputTokens'] == 4096
            for bad in (True, False, 0, -1, 8000.0, JS_MAX_SAFE_INTEGER + 1):
                target = ext2 / f'c11-bad-{abs(hash(repr(bad)))}'
                try:
                    generate(target, ['synthetic'], model, 30, 3000000, 'enabled', tasks=tasks, platform_name='macos',
                             listening_ports_fn=ports_fn, output_limit=bad)
                except ValueError as exc:
                    assert str(exc) == 'invalid_budget', (bad, exc)
                else:
                    raise AssertionError(f'invalid output_limit accepted: {bad!r}')
                assert not target.exists()

            # C07/M5: CLI invalid context limits (exit 1 fixed JSON; argparse syntax errors exit 2).
            script = Path(__file__).resolve()
            def cli(args, target):
                return subprocess.run(
                    [sys.executable, '-B', '-I', str(script), '--batch', str(target), '--challenges', 'synthetic',
                     '--model', model, '--deadline-min', '30', '--max-observable-tokens', '1000',
                     '--solver-thinking', 'enabled', *args],
                    capture_output=True, text=True, timeout=30,
                )
            for idx, args in enumerate((
                ['--context-limit', 'abc'], ['--context-limit', '0'], ['--context-limit', '9007199254740992'],
                ['--context-limit', '1' * 5000], ['--context-limit=-abc'], ['--context-limit', ''],
            )):
                target = ext2 / f'c07-{idx}'
                proc = cli(args, target)
                assert proc.returncode == 1 and proc.stderr == '', (args, proc.returncode, proc.stderr)
                assert json.loads(proc.stdout) == {'error': 'ValueError', 'reason': 'invalid_context_limit'}, (args, proc.stdout)
                assert not target.exists(), args
            for idx, args in enumerate((['--context-limit'], ['--context-limit', '-abc'])):
                target = ext2 / f'c07-syntax-{idx}'
                proc = cli(args, target)
                assert proc.returncode == 2 and proc.stdout == '' and proc.stderr, (args, proc.returncode, proc.stdout, proc.stderr)
                assert not target.exists(), args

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
        assert resolve_cli_budgets(cli(eval_tier='current')) == tier_limits('current')
        assert resolve_cli_budgets(cli(eval_tier='current', max_tool_jobs=20)) == {**tier_limits('current'), 'max_tool_jobs': 20}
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
    max_steps=200, max_tool_jobs=32, output_limit=32000, context_limit=None,
    coordinator_thinking='disabled', engineer_thinking='enabled',
    critic_thinking='enabled', verifier_thinking='enabled',
    service_overrides=None, agent_models=None, platform_name=None, used_networks_fn=None,
    eval_tier=None, solver_closure_after_model_calls=None, templates=None,
    listening_ports_fn=None, profile_template=None,
):
    """產生批次目錄。`profile_template` 是 load_profile_template() 的快照；不傳時自行讀取一次。

    限制由呼叫端傳入，未傳的步數與作業數是固定的 200 與 32。先以 tier_limits() 取限制的程式，須把同一份快照傳給兩者。
    """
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
    if eval_tier is not None and eval_tier not in EVAL_TIER_NAMES:
        raise ValueError('invalid_eval_tier')
    # eval_tier 在這裡只決定範本與疊加鍵；四個限制一律用呼叫端傳入的值。
    _check_snapshot(eval_tier, profile_template)
    snapshot = profile_template or load_profile_template(eval_tier)
    template = snapshot.content()
    tier_overrides = EVAL_TIER_EXTRA_BUDGETS.get(eval_tier, {})
    template['budget'].update(tier_overrides)
    _check_composed_budget(template['budget'], deadline, max_tool_jobs)
    parsed_closure = parse_solver_closure_calls(solver_closure_after_model_calls)
    parsed_context_limit = parse_context_limit(context_limit)
    service_overrides = service_overrides or {}
    oc_config, model_limits = build_opencode_config_with_meta(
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
        profile['opencode'] = {'configPath': f'opencode.{key}.json'}
        profile['challenges'] = f'{key}.challenges.json'
        profile['budget']['wallClockMs'] = round(deadline * 60000)
        profile['budget']['maxSteps'] = max_steps
        profile['budget']['maxToolJobs'] = max_tool_jobs
        profile['budget']['maxObservableTokens'] = max_tokens
        # V20 §4.4: opt-in pre-admission floor; only when the declared output limit leaves room above it.
        # Launch refuses limit <= floor, so a small limit omits the field instead of blocking the batch.
        # 範本自帶下限時以它為準，日後調整範本，產物隨之改變。
        output_floor = template['budget'].get('contextClosureMinOutputTokens', CONTEXT_CLOSURE_MIN_OUTPUT_TOKENS)
        if output_limit > output_floor:
            profile['budget']['contextClosureMinOutputTokens'] = output_floor
        else:
            profile['budget'].pop('contextClosureMinOutputTokens', None)
        profile['os'] = {'platform': platform_name}
        if pin:
            profile['deployment']['callback']['bindHost'] = pin['bindHost']
            profile['deployment']['callback']['advertiseHost'] = pin['advertiseHost']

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
        'contextLimitOverride': parsed_context_limit, 'modelLimits': model_limits,
        'deadlineMs': round(deadline * 60000), 'maxSteps': max_steps,
        'maxToolJobs': max_tool_jobs, 'maxObservableTokensPerRun': max_tokens,
        'evalTier': eval_tier if eval_tier is not None else 'custom',
        'solverClosureAfterModelCalls': profile_closure_effective,
        **({'tierBudgetOverrides': dict(tier_overrides)} if tier_overrides else {}),
        # 只供追溯；check_batch() 不比對，日後調整範例才不會使舊批次失效。
        **({'profileTemplate': {'file': EVAL_TIER_TEMPLATES[eval_tier].name, 'sha256': snapshot.sha256}}
           if eval_tier in EVAL_TIER_TEMPLATES else {}),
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


def _verify_challenge_model_limits(batch_path, key, meta):
    checked = _validate_model_limits_meta(meta)
    if checked is None:
        return False
    try:
        config = read_strict_json(batch_path / 'configs' / f'opencode.{key}.json')
    except (OSError, ValueError):
        return False
    if not isinstance(config, dict) or config.get('model') != checked['model']:
        return False
    # New batch format only emits the v1 singular `agent` map; a parallel `agents` map could inject roles the loader honors.
    if 'agents' in config:
        return False
    agent = config.get('agent')
    if not isinstance(agent, dict) or set(agent) != set(VALID_ROLES):
        return False
    for role in VALID_ROLES:
        entry = agent.get(role)
        if not isinstance(entry, dict):
            return False
        if role in checked['agentModels']:
            if entry.get('model') != checked['agentModels'][role]:
                return False
        elif 'model' in entry:
            return False
    declared = {}
    for container_key in ('provider', 'providers'):
        if container_key not in config:
            continue
        container = config.get(container_key)
        if not isinstance(container, dict):
            return False
        for prov_id, prov_entry in container.items():
            if not isinstance(prov_id, str) or not prov_id or '/' in prov_id or not isinstance(prov_entry, dict):
                return False
            models = prov_entry.get('models')
            if not isinstance(models, dict):
                return False
            for model_id, model_entry in models.items():
                if not isinstance(model_id, str) or not isinstance(model_entry, dict):
                    return False
                # Compare by the exact (providerID, modelID) pair; string concatenation cannot distinguish `p` + `org/m`
                # from `p/org` + `m`.
                ref = split_model_ref(f'{prov_id}/{model_id}')
                if ref is None or ref != (prov_id, model_id):
                    return False
                limit = model_entry.get('limit')
                if not isinstance(limit, dict):
                    return False
                context, output = limit.get('context'), limit.get('output')
                if not _is_safe_positive_int(context) or not _is_safe_positive_int(output):
                    return False
                if output != checked['outputLimit']:
                    return False
                if ref in declared and declared[ref] != (context, output):
                    return False
                declared[ref] = (context, output)
    if set(declared) != set(checked['limits']):
        return False
    return all(declared[ref] == checked['limits'][ref] for ref in checked['limits'])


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
    parser.add_argument('--eval-tier', choices=EVAL_TIER_NAMES, default=None,
                        help='fill budgets not given explicitly from config/release-profile.eval-<tier>.example.json values; '
                             'long-soft (explicit choice only) also writes the soft checkpoint reminders and minDispatchRemainingMs 180000, '
                             'so its effective deadline must be above 180000 ms; '
                             'current uses its own template, config/release-profile.eval-current.example.json, for every budget key')
    parser.add_argument('--solver-closure-after-model-calls', default=None,
                        help='1..9007199254740991, or off to remove the field (default: keep the template value)')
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
        # 限制與產物用同一份範本；沒有自己範本的分檔，限制是固定值，由 generate() 自行讀取即可。
        snapshot = load_profile_template(args.eval_tier) if args.eval_tier in EVAL_TIER_TEMPLATES else None
        budgets = resolve_cli_budgets(args, snapshot)
        dump(generate(
            args.batch, args.challenges.split(','), args.model, budgets['deadline'],
            budgets['max_tokens'], args.solver_thinking,
            max_steps=budgets['max_steps'], max_tool_jobs=budgets['max_tool_jobs'], output_limit=args.output_limit,
            context_limit=parsed_context_limit,
            eval_tier=args.eval_tier, solver_closure_after_model_calls=args.solver_closure_after_model_calls,
            coordinator_thinking=args.coordinator_thinking, engineer_thinking=args.engineer_thinking,
            critic_thinking=args.critic_thinking, verifier_thinking=args.verifier_thinking,
            service_overrides=parse_service_overrides(args.service_override),
            agent_models=parse_agent_models(args.agent_model),
            profile_template=snapshot,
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
