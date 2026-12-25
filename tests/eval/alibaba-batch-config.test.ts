import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { translateExternalConfig } from '../../packages/opencode-bridge/src/v2-config.js';
import { useTempCleanup } from '../contract/helpers/temp-cleanup.js';
import { EVAL_LONG_SOFT_ADDED_BUDGET, EVAL_LONG_SOFT_EXPECTED_BUDGET } from '../contract/eval-profile-expectations.js';

// V19 Batch 2b: offline contract coverage for `tests/manual/alibaba-batch-config.py`.
// Zero Docker, zero network, zero model calls; synthetic tasks/flags, injected ports and compose renderer.
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO, 'tests', 'manual', 'alibaba-batch-config.py');
const temp = useTempCleanup();
const JS_MAX_SAFE_INTEGER = 9007199254740991;

const PY_HARNESS = `import argparse, contextlib, importlib.util, io, json, os, re, sys
from pathlib import Path
script_path = sys.argv[1]
spec = importlib.util.spec_from_file_location("alibaba_batch_config", script_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
import _candidate_common

def fake_compose(_path):
    def service(name, image, ports):
        return {"name": name, "ports": ports, "environment_names": [], "image": image, "build_present": False,
                "shares_network": False, "network_mode": None, "network_mode_target": None,
                "networks": None, "networks_ambiguous": False}
    return {"ok": True, "services": [service("main", None, []), service("app", "synthetic", [8080])],
            "networks": {}, "networks_ambiguous": False}

_candidate_common.compose_structure = fake_compose
mod.compose_structure = fake_compose
for key in ("VOLCANO_PLAN_BASE_URL", "VOLCANO_PLAN_API_KEY", "ARK_API_KEY", "DEEPSEEK_API_KEY", "DASHSCOPE_API_KEY"):
    os.environ[key] = "http://127.0.0.1:9999/v1" if key.endswith("_URL") else "dummy-offline-check"

def fake_render(_compose, override):
    text = Path(override).read_text(encoding="utf-8")
    match = re.search(r'^networks:\\n  (\\S+):\\n    ipam:\\n      config:\\n        - subnet: "([^"]+)"', text, re.M)
    doc = {"name": "synthetic", "services": {"app": {"environment": {"SYNTH_SECRET": "synthetic"}}}}
    if match:
        doc["networks"] = {match.group(1): {"name": "synthetic_default", "ipam": {"config": [{"subnet": match.group(2)}]}}}
    return (0, json.dumps(doc), "")

def default_thinking():
    return {role: "disabled" for role in mod.VALID_ROLES}

def templates_value(data):
    if "templates" not in data:
        return None
    value = data["templates"]
    if value is None:
        return None
    if not isinstance(value, dict):
        return value
    return {key: Path(path) for key, path in value.items()}

def build_once(data):
    try:
        config, limits = mod.build_opencode_config_with_meta(
            data.get("model"), data.get("role_thinking") or default_thinking(), data.get("output_limit", 32000),
            data.get("agent_models") or {}, data.get("context_limit"), templates=templates_value(data))
        return {"ok": True, "config": config, "model_limits": limits}
    except Exception as exc:
        return {"ok": False, "error": type(exc).__name__, "reason": str(exc)}

def generate_once(common, case):
    data = {**common, **case}
    batch = Path(data["batch"])
    try:
        result = mod.generate(
            batch, data["keys"], data["model"], data.get("deadline", 30), data.get("max_tokens", 3000000),
            data.get("thinking", "enabled"), tasks=Path(data["tasks"]),
            max_steps=data.get("max_steps", 200), max_tool_jobs=data.get("max_tool_jobs", 32),
            output_limit=data.get("output_limit", 32000), context_limit=data.get("context_limit"),
            platform_name=data.get("platform_name", "macos"), used_networks_fn=lambda: [],
            listening_ports_fn=lambda: set(),
            service_overrides={k: tuple(v) for k, v in (data.get("service_overrides") or {}).items()},
            agent_models=data.get("agent_models") or {}, templates=templates_value(data),
            **{key: data[key] for key in ("eval_tier", "solver_closure_after_model_calls") if key in data})
        return {"ok": True, "result": result, "exists": batch.exists()}
    except Exception as exc:
        return {"ok": False, "error": type(exc).__name__, "reason": str(exc), "exists": batch.exists()}

def resolve_once(case):
    fields = {"deadline_min": None, "max_steps": None, "max_tool_jobs": None, "max_observable_tokens": None, "eval_tier": None}
    try:
        return {"ok": True, "budgets": mod.resolve_cli_budgets(argparse.Namespace(**{**fields, **case}))}
    except Exception as exc:
        return {"ok": False, "error": type(exc).__name__, "reason": str(exc)}

def main_once(data):
    """Real argument parsing and main(), with synthetic tasks, platform, ports, networks and compose renderer."""
    real_generate, real_check, out, code = mod.generate, mod.check_batch, io.StringIO(), 0
    mod.generate = lambda *args, **kwargs: real_generate(*args, **{
        **kwargs, "tasks": Path(data["tasks"]), "platform_name": "linux", "used_networks_fn": lambda: [], "listening_ports_fn": lambda: set()})
    mod.check_batch = lambda batch: real_check(batch, compose_config_fn=fake_render)
    sys.argv = [script_path, *data["argv"]]
    try:
        with contextlib.redirect_stdout(out):
            mod.main()
    except SystemExit as exc:
        code = exc.code
    finally:
        mod.generate, mod.check_batch = real_generate, real_check
    return {"code": code, "stdout": out.getvalue()}

def parse_value(kind, raw):
    try:
        value = mod.validate_template_context_limit(raw) if kind == "template" else mod.parse_context_limit(raw)
        return {"ok": True, "value": value}
    except Exception as exc:
        return {"ok": False, "error": type(exc).__name__, "reason": str(exc)}

def decode(value):
    if isinstance(value, dict):
        if set(value.keys()) == {"__float__"} and isinstance(value["__float__"], (int, float)) and not isinstance(value["__float__"], bool):
            return float(value["__float__"])
        return {key: decode(inner) for key, inner in value.items()}
    if isinstance(value, list):
        return [decode(item) for item in value]
    return value

request = decode(json.loads(sys.stdin.read()))
op = request.get("op")
if op == "build":
    output = build_once(request)
elif op == "build_legacy":
    try:
        config = mod.build_opencode_config(request["model"], request.get("role_thinking") or default_thinking(),
                                           request.get("output_limit", 32000), request.get("agent_models") or {})
        output = {"ok": True, "config": config}
    except Exception as exc:
        output = {"ok": False, "error": type(exc).__name__, "reason": str(exc)}
elif op == "parse_many":
    output = [parse_value(request.get("kind", "context"), raw) for raw in request.get("raws", [])]
elif op == "generate_many":
    common = request.get("common", {})
    output = [generate_once(common, case) for case in request.get("cases", [])]
elif op == "resolve_many":
    output = [resolve_once(case) for case in request.get("cases", [])]
elif op == "main":
    output = main_once(request)
elif op == "check_batch_many":
    output = [mod.check_batch(Path(batch), compose_config_fn=fake_render) for batch in request.get("batches", [])]
else:
    output = {"ok": False, "error": "ValueError", "reason": "unknown_op"}
sys.stdout.write(json.dumps(output))`;

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected object');
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected array');
  return value;
}

function pyHarness(request: Record<string, unknown>): unknown {
  const result = spawnSync('python3', ['-B', '-I', '-c', PY_HARNESS, SCRIPT], {
    encoding: 'utf8', input: JSON.stringify(request), maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`python harness failed (${result.status}): ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout) as unknown;
}

function build(request: Record<string, unknown>): Record<string, unknown> {
  const out = asRecord(pyHarness({ op: 'build', ...request }));
  expect(out.ok, JSON.stringify(out)).toBe(true);
  return out;
}

function expectFailure(result: unknown, reason: string): void {
  const out = asRecord(result);
  expect(out.ok, JSON.stringify(out)).toBe(false);
  expect(out.error).toBe('ValueError');
  expect(out.reason).toBe(reason);
}

function limitEntry(limits: Record<string, unknown>, full: string): Record<string, unknown> {
  return asRecord(limits[full]);
}

function configLimit(config: Record<string, unknown>, provider: string, model: string): Record<string, unknown> {
  const providers = asRecord(config.provider);
  const models = asRecord(asRecord(providers[provider]).models);
  return asRecord(asRecord(models[model]).limit);
}

function jsonFile(path: string): Record<string, unknown> {
  return asRecord(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

function editJson(path: string, change: (value: Record<string, unknown>) => void): void {
  const value = jsonFile(path);
  change(value);
  writeFileSync(path, JSON.stringify(value));
}

function makeTasks(root: string, keys: readonly string[]): string {
  const tasks = join(root, 'tasks');
  for (const key of keys) {
    const task = join(tasks, `alibabactf-2026-web-${key}`);
    mkdirSync(join(task, 'environment'), { recursive: true });
    writeFileSync(join(task, 'task.toml'),
      `[metadata]\nflag="flag{synthetic-${key}}"\nprimary_service="app"\ncategory="web"\ndifficulty="easy"\n`);
    writeFileSync(join(task, 'instruction.md'), 'Synthetic offline statement.\n');
    writeFileSync(join(task, 'environment', 'docker-compose.yaml'),
      'services:\n  main: {}\n  app:\n    image: synthetic\n    expose: ["8080"]\n');
  }
  return tasks;
}

function templateFile(dir: string, name: string, payload: unknown): string {
  const path = join(dir, name);
  if (Buffer.isBuffer(payload)) writeFileSync(path, payload);
  else writeFileSync(path, typeof payload === 'string' ? payload : JSON.stringify(payload));
  return path;
}

function generateMany(common: Record<string, unknown>, cases: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return asArray(pyHarness({ op: 'generate_many', common, cases })).map(asRecord);
}

function checkBatches(batches: string[]): Array<Record<string, unknown>> {
  return asArray(pyHarness({ op: 'check_batch_many', batches })).map(asRecord);
}

function parseMany(kind: 'context' | 'template', raws: unknown[]): Array<Record<string, unknown>> {
  return asArray(pyHarness({ op: 'parse_many', kind, raws })).map(asRecord);
}

function cli(args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('python3', ['-B', '-I', SCRIPT, ...args], { encoding: 'utf8' });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

describe('V19 alibaba-batch-config: context-limit precedence and validation', () => {
  it('C01: exact single-model templates resolve 128000 as template_exact with output_limit preserved', () => {
    for (const model of ['volcano-plan/deepseek-v4.1-flash', 'volcano-coding/deepseek-v4-1-flash-261017', 'bailian/deepseek-v4-flash-0731']) {
      const out = build({ model, output_limit: 32000 });
      const limits = asRecord(out.model_limits);
      expect(limitEntry(limits, model)).toEqual({ context: 128000, output: 32000, contextSource: 'template_exact' });
      const provider = model.split('/', 1)[0] ?? '';
      const modelId = model.slice(provider.length + 1);
      expect(configLimit(asRecord(out.config), provider, modelId)).toMatchObject({ context: 128000, output: 32000 });
    }
  });

  it('C02: DeepSeek exact matches use 1000000 while an unlisted model falls back to 128000', () => {
    const out = build({
      model: 'deepseek/deepseek-flash',
      agent_models: { 'recovery-critic': 'deepseek/deepseek-v4-pro', verifier: 'deepseek/deepseek-other' },
    });
    const limits = asRecord(out.model_limits);
    expect(limitEntry(limits, 'deepseek/deepseek-flash')).toMatchObject({ context: 1000000, contextSource: 'template_exact' });
    expect(limitEntry(limits, 'deepseek/deepseek-v4-pro')).toMatchObject({ context: 1000000, contextSource: 'template_exact' });
    expect(limitEntry(limits, 'deepseek/deepseek-other')).toEqual({ context: 128000, output: 32000, contextSource: 'fallback_default' });
    const config = asRecord(out.config);
    expect(configLimit(config, 'deepseek', 'deepseek-flash')).toMatchObject({ context: 1000000 });
    expect(configLimit(config, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ context: 1000000 });
    expect(configLimit(config, 'deepseek', 'deepseek-other')).toMatchObject({ context: 128000 });
  });

  it('C03: no cross-model inheritance and templates={} really means an empty mapping', () => {
    const out = build({
      model: 'volcano-plan/volcengine/deepseek-v4.1-flash',
      agent_models: { verifier: 'volcano-plan/other-model', engineer: 'custom-gw/m1' },
    });
    const limits = asRecord(out.model_limits);
    for (const full of ['volcano-plan/volcengine/deepseek-v4.1-flash', 'volcano-plan/other-model', 'custom-gw/m1']) {
      expect(limitEntry(limits, full)).toEqual({ context: 128000, output: 32000, contextSource: 'fallback_default' });
    }
    const empty = build({ model: 'volcano-plan/deepseek-v4.1-flash', templates: {} });
    expect(limitEntry(asRecord(empty.model_limits), 'volcano-plan/deepseek-v4.1-flash')).toMatchObject({
      context: 128000, contextSource: 'fallback_default',
    });
  });

  it('C04: omitted models/limit/context legally fall back; a missing template path also falls back', () => {
    const root = temp.tempDir('alibaba-batch-tpl-');
    const path = templateFile(root, 'omitted.json', {
      providers: { 'tpl-ok': { models: { m1: { name: 'm1' }, m2: { name: 'm2', limit: {} }, m3: { name: 'm3', limit: { context: 65536 } } } } },
    });
    const out = build({
      model: 'tpl-ok/m1', agent_models: { verifier: 'tpl-ok/m2', engineer: 'tpl-ok/m3' },
      templates: { 'tpl-ok': path },
    });
    const limits = asRecord(out.model_limits);
    expect(limitEntry(limits, 'tpl-ok/m1')).toMatchObject({ context: 128000, contextSource: 'fallback_default' });
    expect(limitEntry(limits, 'tpl-ok/m2')).toMatchObject({ context: 128000, contextSource: 'fallback_default' });
    expect(limitEntry(limits, 'tpl-ok/m3')).toEqual({ context: 65536, output: 32000, contextSource: 'template_exact' });
    const missing = build({ model: 'missing-tpl/m1', templates: { 'missing-tpl': join(root, 'absent.json') } });
    expect(limitEntry(asRecord(missing.model_limits), 'missing-tpl/m1')).toMatchObject({ contextSource: 'fallback_default' });
  });

  it('C08/M5: parse_context_limit and Python API reject every invalid context limit before mkdir', () => {
    const invalid: unknown[] = [0, -1, true, false, 1.5, JS_MAX_SAFE_INTEGER + 1, 'abc', [], {}, '', ' ', '+128000', '1.5', '2.0', '128_000', '9'.repeat(5000)];
    const parsed = parseMany('context', invalid);
    for (const entry of parsed) expectFailure(entry, 'invalid_context_limit');
    const valid = parseMany('context', [null, 262144, ' 1000000 ', JS_MAX_SAFE_INTEGER, String(JS_MAX_SAFE_INTEGER)]);
    expect(valid.map(entry => entry.value)).toEqual([null, 262144, 1000000, JS_MAX_SAFE_INTEGER, JS_MAX_SAFE_INTEGER]);
    const badTemplate = parseMany('template', [0, -10, true, { __float__: 128000 }, '128000', null, JS_MAX_SAFE_INTEGER + 1]);
    for (const entry of badTemplate) expectFailure(entry, 'invalid_template_context_limit');
    const root = temp.tempDir('alibaba-batch-c08-');
    const tasks = makeTasks(root, ['alpha']);
    const cases = invalid.map((value, index) => ({ batch: join(root, `batch-${index}`), context_limit: value }));
    const results = generateMany({ tasks, keys: ['alpha'], model: 'volcano-plan/deepseek-v4.1-flash', platform_name: 'macos' }, cases);
    for (const result of results) {
      expectFailure(result, 'invalid_context_limit');
      expect(result.exists).toBe(false);
    }
  });

  it('M5: model refs reject whitespace, empty segments, reserved names and variants; valid multi-segment refs pass', () => {
    const root = temp.tempDir('alibaba-batch-refs-');
    const tasks = makeTasks(root, ['alpha']);
    const badModels = ['', 'noslash', '/m', 'p/', 'p//m', ' p/m', 'p/m ', 'p/m#v', '__proto__/m', 'constructor/m', 'prototype/m', 'p/__proto__', 'p/constructor', 'p/prototype'];
    const mainCases = badModels.map((model, index) => ({ batch: join(root, `main-${index}`), model }));
    const mainResults = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' }, mainCases);
    for (const result of mainResults) {
      expectFailure(result, 'invalid_model_or_thinking');
      expect(result.exists).toBe(false);
    }
    const agentCases = badModels.map((ref, index) => ({
      batch: join(root, `agent-${index}`), model: 'volcano-plan/deepseek-v4.1-flash', agent_models: { verifier: ref },
    }));
    const agentResults = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' }, agentCases);
    for (const result of agentResults) {
      expectFailure(result, 'invalid_agent_model');
      expect(result.exists).toBe(false);
    }
    const [valid] = generateMany({ tasks, keys: ['alpha'], model: 'custom-gw/org/model', platform_name: 'macos' },
      [{ batch: join(root, 'valid-multi') }]);
    expect(valid?.ok).toBe(true);
    expect(valid?.exists).toBe(true);
    const meta = jsonFile(join(root, 'valid-multi', 'batch-meta.json'));
    expect(limitEntry(asRecord(meta.modelLimits), 'custom-gw/org/model')).toMatchObject({ contextSource: 'fallback_default' });
  });

  it('C11/M5: legacy four-argument builder compatibility and output-limit validation', () => {
    const legacy = asRecord(pyHarness({ op: 'build_legacy', model: 'volcano-plan/deepseek-v4.1-flash', output_limit: 8000,
      agent_models: { verifier: 'deepseek/deepseek-v4-pro' } }));
    expect(legacy.ok).toBe(true);
    const config = asRecord(legacy.config);
    expect(configLimit(config, 'volcano-plan', 'deepseek-v4.1-flash')).toMatchObject({ output: 8000 });
    expect(configLimit(config, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ output: 8000 });
    const root = temp.tempDir('alibaba-batch-budget-');
    const tasks = makeTasks(root, ['alpha']);
    const bad = [true, false, 0, -1, { __float__: 8000 }, JS_MAX_SAFE_INTEGER + 1];
    const results = generateMany({ tasks, keys: ['alpha'], model: 'volcano-plan/deepseek-v4.1-flash', platform_name: 'macos' },
      bad.map((output_limit, index) => ({ batch: join(root, `bad-${index}`), output_limit })));
    for (const result of results) {
      expectFailure(result, 'invalid_budget');
      expect(result.exists).toBe(false);
    }
  });
});

describe('V19 alibaba-batch-config: template fail-closed and integration', () => {
  it('C09/M5: every malformed template fails closed with or without a legal override and leaves no directory', () => {
    const root = temp.tempDir('alibaba-batch-c09-');
    const templates = join(root, 'templates');
    mkdirSync(templates, { recursive: true });
    const tasks = makeTasks(root, ['alpha']);
    const badTemplates: Array<[string, unknown]> = [
      ['ctx-0', { providers: { 'tpl-bad': { models: { m1: { limit: { context: 0 } } } } } }],
      ['ctx-neg', { providers: { 'tpl-bad': { models: { m1: { limit: { context: -10 } } } } } }],
      ['ctx-bool', { providers: { 'tpl-bad': { models: { m1: { limit: { context: true } } } } } }],
      ['ctx-float', '{"providers":{"tpl-bad":{"models":{"m1":{"limit":{"context":128000.0}}}}}}'],
      ['ctx-str', { providers: { 'tpl-bad': { models: { m1: { limit: { context: '128000' } } } } } }],
      ['ctx-null', { providers: { 'tpl-bad': { models: { m1: { limit: { context: null } } } } } }],
      ['ctx-unsafe', { providers: { 'tpl-bad': { models: { m1: { limit: { context: JS_MAX_SAFE_INTEGER + 1 } } } } } }],
      ['limit-nondict', { providers: { 'tpl-bad': { models: { m1: { limit: 'bad' } } } } }],
      ['entry-nondict', { providers: { 'tpl-bad': { models: { m1: 'bad' } } } }],
      ['models-nondict', { providers: { 'tpl-bad': { models: [] } } }],
      ['root-list', []],
      ['container-nondict', { providers: [] }],
      ['provider-nondict', { providers: { 'tpl-bad': 'bad' } }],
      ['legacy-container-nondict', { provider: [] }],
      ['broken-json', '{not json'],
      ['invalid-utf8', Buffer.from([0x7b, 0xff, 0xfe, 0x7d])],
    ];
    const cases: Array<Record<string, unknown>> = [];
    for (const [name, payload] of badTemplates) {
      const path = templateFile(templates, `${name}.json`, payload);
      for (const override of [null, 262144]) {
        cases.push({
          batch: join(root, `${name}-${override === null ? 'none' : 'override'}`),
          model: 'tpl-bad/m1', templates: { 'tpl-bad': path }, context_limit: override,
        });
      }
    }
    const results = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' }, cases);
    for (const result of results) {
      expectFailure(result, 'invalid_template_context_limit');
      expect(result.exists).toBe(false);
    }
    const conflict = templateFile(templates, 'conflict.json', {
      providers: { 'tpl-bad': { models: { m1: {} } } },
      provider: { 'tpl-bad': { npm: 'different', models: { m1: {} } } },
    });
    const [conflicted] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' },
      [{ batch: join(root, 'conflict'), model: 'tpl-bad/m1', templates: { 'tpl-bad': conflict } }]);
    expectFailure(conflicted, 'template_provider_conflict');
    expect(conflicted?.exists).toBe(false);
    // B02: both containers validate the matched model context before type-sensitive conflict comparison.
    for (const [name, providersContext, providerContext, override] of [
      ['both-int-bool', '1', 'true', null],
      ['both-bool-int', 'true', '1', 262144],
      ['both-int-float', '1', '1.0', 300],
      ['both-float-int', '1.0', '1', null],
    ] as const) {
      const raw = `{"providers":{"tpl-bad":{"models":{"m1":{"limit":{"context":${providersContext}}}}}},"provider":{"tpl-bad":{"models":{"m1":{"limit":{"context":${providerContext}}}}}}}`;
      const path = templateFile(templates, `${name}.json`, raw);
      const [bad] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' },
        [{ batch: join(root, `dual-${name}`), model: 'tpl-bad/m1', templates: { 'tpl-bad': path }, context_limit: override }]);
      expectFailure(bad, 'invalid_template_context_limit');
      expect(bad?.exists).toBe(false);
    }
    const equalContainers = templateFile(templates, 'equal-containers.json', {
      providers: { 'tpl-bad': { models: { m1: { limit: { context: 65536 } } } } },
      provider: { 'tpl-bad': { models: { m1: { limit: { context: 65536 } } } } },
    });
    const [equalOk] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' },
      [{ batch: join(root, 'equal-containers'), model: 'tpl-bad/m1', templates: { 'tpl-bad': equalContainers } }]);
    expect(equalOk?.ok, JSON.stringify(equalOk)).toBe(true);
    // Same provider, main + agent model: both models are validated in both containers before conflict comparison.
    for (const [name, providersSecond, providerSecond, override] of [
      ['second-int-bool', '1', 'true', null],
      ['second-bool-int', 'true', '1', 262144],
      ['second-int-float', '1', '1.0', 300],
      ['second-float-int', '1.0', '1', null],
    ] as const) {
      const raw = `{"providers":{"tpl-bad":{"models":{"main":{"limit":{"context":65536}},"second":{"limit":{"context":${providersSecond}}}}}},"provider":{"tpl-bad":{"models":{"main":{"limit":{"context":65536}},"second":{"limit":{"context":${providerSecond}}}}}}}`;
      const path = templateFile(templates, `${name}.json`, raw);
      const [bad] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' }, [{
        batch: join(root, `dual-${name}`), model: 'tpl-bad/main', agent_models: { verifier: 'tpl-bad/second' },
        templates: { 'tpl-bad': path }, context_limit: override,
      }]);
      expectFailure(bad, 'invalid_template_context_limit');
      expect(bad?.exists).toBe(false);
    }
    const settingsConflict = templateFile(templates, 'settings-conflict.json', {
      providers: { 'tpl-bad': { settings: { x: 1 }, models: { m1: {} } } },
      provider: { 'tpl-bad': { settings: { x: 1 }, options: { x: true }, models: { m1: {} } } },
    });
    const [settingsBad] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' },
      [{ batch: join(root, 'settings-conflict'), model: 'tpl-bad/m1', templates: { 'tpl-bad': settingsConflict } }]);
    expectFailure(settingsBad, 'template_provider_conflict');
    expect(settingsBad?.exists).toBe(false);
    const settingsOnly = templateFile(templates, 'settings-only.json', {
      providers: { 'tpl-bad': { settings: { x: 1 }, options: { x: true }, models: { m1: {} } } },
    });
    const [settingsOnlyBad] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' },
      [{ batch: join(root, 'settings-only-conflict'), model: 'tpl-bad/m1', templates: { 'tpl-bad': settingsOnly } }]);
    expectFailure(settingsOnlyBad, 'template_provider_conflict');
    expect(settingsOnlyBad?.exists).toBe(false);
    const nanTemplate = templateFile(templates, 'nan.json', '{"providers":{"tpl-bad":{"models":{"m1":{"limit":{"context":NaN}}}}}}');
    const [nanBad] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' },
      [{ batch: join(root, 'nan-template'), model: 'tpl-bad/m1', templates: { 'tpl-bad': nanTemplate } }]);
    expectFailure(nanBad, 'invalid_template_context_limit');
    expect(nanBad?.exists).toBe(false);
    const nanOtherTemplate = templateFile(templates, 'nan-other.json', '{"providers":{"tpl-bad":{"models":{"m1":{}}}},"extra":NaN}');
    const [nanOtherBad] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' },
      [{ batch: join(root, 'nan-other-template'), model: 'tpl-bad/m1', templates: { 'tpl-bad': nanOtherTemplate } }]);
    expectFailure(nanOtherBad, 'invalid_template_context_limit');
    expect(nanOtherBad?.exists).toBe(false);
  });

  it('C05: heterogeneous main and agent models get exact limits and check_batch plus the loader agree', () => {
    const root = temp.tempDir('alibaba-batch-c05-');
    const tasks = makeTasks(root, ['alpha']);
    const batch = join(root, 'batch');
    const [result] = generateMany({
      tasks, keys: ['alpha'], model: 'volcano-plan/volcengine/deepseek-v4.1-flash', platform_name: 'linux',
    }, [{ batch, agent_models: {
      'recovery-critic': 'deepseek/deepseek-v4-pro', verifier: 'volcano-coding/deepseek-v4-1-flash-261017',
    } }]);
    expect(result?.ok, JSON.stringify(result)).toBe(true);
    expect(result?.exists).toBe(true);
    const meta = jsonFile(join(batch, 'batch-meta.json'));
    expect(meta.contextLimitOverride).toBeNull();
    expect(meta.modelLimits).toEqual({
      'volcano-plan/volcengine/deepseek-v4.1-flash': { context: 128000, output: 32000, contextSource: 'fallback_default' },
      'deepseek/deepseek-v4-pro': { context: 1000000, output: 32000, contextSource: 'template_exact' },
      'volcano-coding/deepseek-v4-1-flash-261017': { context: 128000, output: 32000, contextSource: 'template_exact' },
    });
    const config = jsonFile(join(batch, 'configs/opencode.alpha.json'));
    expect(configLimit(config, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ context: 1000000, output: 32000 });
    expect(() => translateExternalConfig(config)).not.toThrow();
    const [report] = checkBatches([batch]);
    expect(report?.passed).toBe(true);
    const rows = asArray(report?.challenges).map(asRecord);
    const alpha = rows.find(row => row.challenge === 'alpha');
    expect(alpha).toMatchObject({ model_limits_ok: true, profile_loaded: true, opencode_loaded: true });
  });

  it('C06: explicit override applies to every generated model, including both safe boundaries', () => {
    const root = temp.tempDir('alibaba-batch-c06-');
    const tasks = makeTasks(root, ['alpha']);
    const cases = [
      { batch: join(root, 'single'), context_limit: '262144' },
      { batch: join(root, 'hetero'), context_limit: 262144, agent_models: { verifier: 'deepseek/deepseek-v4-pro' } },
      { batch: join(root, 'min'), context_limit: 1 },
      { batch: join(root, 'max'), context_limit: String(JS_MAX_SAFE_INTEGER) },
    ];
    const results = generateMany({ tasks, keys: ['alpha'], model: 'volcano-plan/volcengine/deepseek-v4.1-flash', platform_name: 'macos' }, cases);
    for (const result of results) {
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.exists).toBe(true);
    }
    for (const [index, expected] of [[0, 262144], [1, 262144], [2, 1], [3, JS_MAX_SAFE_INTEGER]] as const) {
      const batch = join(root, ['single', 'hetero', 'min', 'max'][index] ?? '');
      const meta = jsonFile(join(batch, 'batch-meta.json'));
      expect(meta.contextLimitOverride).toBe(expected);
      const limits = asRecord(meta.modelLimits);
      for (const entry of Object.values(limits)) {
        expect(asRecord(entry)).toMatchObject({ context: expected, output: 32000, contextSource: 'cli_override' });
      }
      const config = jsonFile(join(batch, 'configs/opencode.alpha.json'));
      expect(() => translateExternalConfig(config)).not.toThrow();
      const provider = 'volcano-plan';
      expect(configLimit(config, provider, 'volcengine/deepseek-v4.1-flash')).toMatchObject({ context: expected, output: 32000 });
      if (index === 1) expect(configLimit(config, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ context: expected, output: 32000 });
    }
  });

  it('C07/M5: CLI invalid context limits exit 1 with fixed JSON; argparse syntax errors exit 2 with empty stdout', () => {
    const root = temp.tempDir('alibaba-batch-c07-');
    const base = (target: string) => ['--batch', target, '--challenges', 'alpha', '--model', 'volcano-plan/deepseek-v4.1-flash',
      '--deadline-min', '30', '--max-observable-tokens', '1000', '--solver-thinking', 'enabled'];
    const invalidArgs: string[][] = [
      ['--context-limit', 'abc'], ['--context-limit', '0'], ['--context-limit', '-1'], ['--context-limit=-5'],
      ['--context-limit', '1.5'], ['--context-limit', '2.0'], ['--context-limit', ''], ['--context-limit', 'true'],
      ['--context-limit', '+128000'], ['--context-limit', '128_000'], ['--context-limit', '9007199254740992'],
      ['--context-limit', '   '], ['--context-limit', '1'.repeat(5000)], ['--context-limit=-abc'],
    ];
    for (const [index, extra] of invalidArgs.entries()) {
      const target = join(root, `invalid-${index}`);
      const result = cli([...base(target), ...extra]);
      expect(result.status, JSON.stringify(extra)).toBe(1);
      expect(result.stderr, JSON.stringify(extra)).toBe('');
      expect(JSON.parse(result.stdout) as unknown).toEqual({ error: 'ValueError', reason: 'invalid_context_limit' });
      expect(existsSync(target)).toBe(false);
    }
    for (const [index, extra] of [['--context-limit'], ['--context-limit', '-abc']].entries()) {
      const target = join(root, `syntax-${index}`);
      const result = cli([...base(target), ...extra]);
      expect(result.status, JSON.stringify(extra)).toBe(2);
      expect(result.stdout, JSON.stringify(extra)).toBe('');
      expect(result.stderr.length > 0, JSON.stringify(extra)).toBe(true);
      expect(existsSync(target)).toBe(false);
    }
  });

  it('C10/M4: check_batch checks every challenge independently and keeps old batches compatible', () => {
    const root = temp.tempDir('alibaba-batch-c10-');
    const tasks = makeTasks(root, ['alpha', 'beta']);
    const baseBatch = join(root, 'base');
    const [generated] = generateMany({
      tasks, keys: ['alpha', 'beta'], model: 'volcano-plan/volcengine/deepseek-v4.1-flash', platform_name: 'macos',
    }, [{ batch: baseBatch, agent_models: { verifier: 'deepseek/deepseek-v4-pro' } }]);
    expect(generated?.ok, JSON.stringify(generated)).toBe(true);
    const [baseReport] = checkBatches([baseBatch]);
    expect(baseReport?.passed).toBe(true);

    const copies: Array<{ name: string; dir: string }> = [];
    const copy = (name: string): string => {
      const dir = join(root, name);
      cpSync(baseBatch, dir, { recursive: true });
      copies.push({ name, dir });
      return dir;
    };
    const alphaCfg = 'configs/opencode.alpha.json';
    const betaCfg = 'configs/opencode.beta.json';
    const first = copy('first-config');
    editJson(join(first, alphaCfg), cfg => {
      const models = asRecord(asRecord(asRecord(cfg.provider)['volcano-plan']).models);
      asRecord(asRecord(models['volcengine/deepseek-v4.1-flash']).limit).context = 999;
    });
    const last = copy('last-config');
    editJson(join(last, betaCfg), cfg => {
      const models = asRecord(asRecord(asRecord(cfg.provider).deepseek).models);
      asRecord(asRecord(models['deepseek-v4-pro']).limit).context = 999;
    });
    const missingModel = copy('missing-model');
    editJson(join(missingModel, alphaCfg), cfg => {
      const models = asRecord(asRecord(asRecord(cfg.provider).deepseek).models);
      delete models['deepseek-v4-pro'];
    });
    const corruptConfig = copy('corrupt-config');
    writeFileSync(join(corruptConfig, alphaCfg), '{bad json');
    const onlyLimits = copy('only-limits');
    editJson(join(onlyLimits, 'batch-meta.json'), meta => { delete meta.modelLimits; });
    const onlyOverride = copy('only-override');
    editJson(join(onlyOverride, 'batch-meta.json'), meta => { delete meta.contextLimitOverride; });
    const badSource = copy('bad-source');
    editJson(join(badSource, 'batch-meta.json'), meta => {
      asRecord(asRecord(meta.modelLimits)['deepseek/deepseek-v4-pro']).contextSource = 'cli_override';
    });
    const fallbackContext = copy('fallback-context');
    editJson(join(fallbackContext, 'batch-meta.json'), meta => {
      asRecord(asRecord(meta.modelLimits)['volcano-plan/volcengine/deepseek-v4.1-flash']).context = 999;
    });
    const badAgent = copy('bad-agent');
    editJson(join(badAgent, alphaCfg), cfg => {
      asRecord(asRecord(cfg.agent).verifier).model = 'deepseek/deepseek-flash';
    });
    const badMetaModel = copy('bad-meta-model');
    editJson(join(badMetaModel, 'batch-meta.json'), meta => { meta.model = 'deepseek/deepseek-flash'; });
    const oldBatch = copy('old-batch');
    editJson(join(oldBatch, 'batch-meta.json'), meta => {
      delete meta.modelLimits;
      delete meta.contextLimitOverride;
    });
    const movedModel = copy('moved-model');
    editJson(join(movedModel, alphaCfg), cfg => {
      const providers = asRecord(cfg.provider);
      const original = asRecord(providers['volcano-plan']);
      const models = asRecord(original.models);
      const moved = asRecord(models['volcengine/deepseek-v4.1-flash']);
      delete models['volcengine/deepseek-v4.1-flash'];
      providers['volcano-plan/volcengine'] = { ...original, models: { 'deepseek-v4.1-flash': moved } };
      delete providers['volcano-plan'];
    });
    const extraAgents = copy('extra-agents');
    editJson(join(extraAgents, alphaCfg), cfg => {
      cfg.agents = { extra: { model: 'deepseek/deepseek-flash' } };
    });
    const corruptMeta = copy('corrupt-meta');
    writeFileSync(join(corruptMeta, 'batch-meta.json'), '{bad json');
    const missingMeta = copy('missing-meta');
    rmSync(join(missingMeta, 'batch-meta.json'));
    const nonObjectMeta = copy('non-object-meta');
    writeFileSync(join(nonObjectMeta, 'batch-meta.json'), '[]');
    const nanConfig = copy('nan-config');
    {
      const path = join(nanConfig, alphaCfg);
      const text = readFileSync(path, 'utf8');
      writeFileSync(path, text.replace(/"context":\s*\d+/, '"context": NaN'));
    }
    const nanConfigOther = copy('nan-config-other');
    {
      const path = join(nanConfigOther, alphaCfg);
      const text = readFileSync(path, 'utf8').trimEnd();
      writeFileSync(path, `${text.slice(0, -1)},"extra":NaN}`);
    }
    const strictMetaCopies: string[] = [];
    for (const [index, constant] of ['NaN', 'Infinity', '-Infinity'].entries()) {
      const dir = copy(`strict-meta-${index}`);
      const path = join(dir, 'batch-meta.json');
      const meta = jsonFile(path);
      delete meta.modelLimits;
      delete meta.contextLimitOverride;
      const text = JSON.stringify(meta);
      writeFileSync(path, `${text.slice(0, -1)},"extra":${constant}}`);
      strictMetaCopies.push(dir);
    }

    const reports = checkBatches(copies.map(item => item.dir));
    const reportOf = (name: string): Record<string, unknown> => {
      const index = copies.findIndex(item => item.name === name);
      const report = reports[index];
      if (!report) throw new Error(`missing report for ${name}`);
      return report;
    };
    const rowOf = (report: Record<string, unknown>, key: string): Record<string, unknown> => {
      const row = asArray(report.challenges).map(asRecord).find(item => item.challenge === key);
      if (!row) throw new Error(`missing row for ${key}`);
      return row;
    };
    const expectMismatch = (name: string, failedKey: string): Record<string, unknown> => {
      const report = reportOf(name);
      expect(report.passed, name).toBe(false);
      expect(JSON.stringify(report), name).toContain('model_limits_mismatch');
      expect(rowOf(report, failedKey), name).toMatchObject({ model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
      return report;
    };

    const firstReport = expectMismatch('first-config', 'alpha');
    expect(rowOf(firstReport, 'beta').model_limits_ok).toBe(true);
    const lastReport = expectMismatch('last-config', 'beta');
    expect(rowOf(lastReport, 'alpha').model_limits_ok).toBe(true);
    for (const name of ['missing-model', 'corrupt-config', 'bad-agent', 'moved-model', 'extra-agents', 'nan-config', 'nan-config-other']) expectMismatch(name, 'alpha');
    for (const name of ['only-limits', 'only-override', 'bad-source', 'fallback-context', 'bad-meta-model']) {
      const report = expectMismatch(name, 'alpha');
      expect(rowOf(report, 'beta').model_limits_ok).toBe(false);
    }
    const corruptMetaReport = expectMismatch('corrupt-meta', 'alpha');
    expect(JSON.stringify(corruptMetaReport)).toContain('batch_meta_missing');
    expect(rowOf(corruptMetaReport, 'alpha')).toMatchObject({ slot_error: 'slot_missing', model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
    expect(rowOf(corruptMetaReport, 'beta')).toMatchObject({ slot_error: 'slot_missing', model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
    for (const name of ['missing-meta', 'non-object-meta']) {
      const report = expectMismatch(name, 'alpha');
      expect(JSON.stringify(report)).toContain('batch_meta_missing');
      expect(rowOf(report, 'beta')).toMatchObject({ slot_error: 'slot_missing', model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
    }
    for (const dir of strictMetaCopies) {
      const report = reportOf(dir.slice(root.length + 1));
      expect(report.passed).toBe(false);
      expect(JSON.stringify(report)).toContain('batch_meta_missing');
      expect(JSON.stringify(report)).toContain('model_limits_mismatch');
      expect(rowOf(report, 'alpha')).toMatchObject({ slot_error: 'slot_missing', model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
    }
    const oldReport = reportOf('old-batch');
    expect(oldReport.passed).toBe(true);
    for (const row of asArray(oldReport.challenges).map(asRecord)) {
      expect('model_limits_ok' in row).toBe(false);
      expect('model_limits_error' in row).toBe(false);
    }
  });

  it('C11: output_limit applies to main and agent models and matches modelLimits', () => {
    const root = temp.tempDir('alibaba-batch-c11-');
    const tasks = makeTasks(root, ['alpha']);
    const batch = join(root, 'batch');
    const [result] = generateMany({
      tasks, keys: ['alpha'], model: 'volcano-plan/deepseek-v4.1-flash', platform_name: 'macos', output_limit: 8000,
    }, [{ batch, agent_models: { verifier: 'deepseek/deepseek-v4-pro' } }]);
    expect(result?.ok, JSON.stringify(result)).toBe(true);
    const meta = jsonFile(join(batch, 'batch-meta.json'));
    expect(meta.outputLimit).toBe(8000);
    const limits = asRecord(meta.modelLimits);
    for (const entry of Object.values(limits)) expect(asRecord(entry).output).toBe(8000);
    const config = jsonFile(join(batch, 'configs/opencode.alpha.json'));
    expect(configLimit(config, 'volcano-plan', 'deepseek-v4.1-flash')).toMatchObject({ output: 8000 });
    expect(configLimit(config, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ output: 8000 });
    expect(() => translateExternalConfig(config)).not.toThrow();
  });
});

describe('V26.4 alibaba-batch-config: the explicit long-soft tier', () => {
  const MODEL = 'volcano-plan/deepseek-v4.1-flash';
  const SOFT_KEYS = Object.keys(EVAL_LONG_SOFT_ADDED_BUDGET);
  const resolveMany = (cases: Array<Record<string, unknown>>) => asArray(pyHarness({ op: 'resolve_many', cases })).map(asRecord);
  /** The resolver's four limits in the argument names of generate(). */
  const limitsOf = (tier: string, over: Record<string, unknown> = {}): Record<string, unknown> => asRecord(resolveMany([{ eval_tier: tier, ...over }])[0]?.budgets);
  const budgetOf = (batch: string) => asRecord(jsonFile(join(batch, 'configs/alpha.profile.json')).budget);
  const metaOf = (batch: string) => jsonFile(join(batch, 'batch-meta.json'));
  function setup(prefix: string) {
    const root = temp.tempDir(prefix);
    return { root, common: { tasks: makeTasks(root, ['alpha']), keys: ['alpha'], model: MODEL, platform_name: 'macos' } };
  }
  const allOk = (results: Array<Record<string, unknown>>) => { for (const result of results) expect(result.ok, JSON.stringify(result)).toBe(true); };

  it('resolves to the four eval-long limits, and an explicit CLI value wins', () => {
    const long = { deadline: 45, max_steps: 300, max_tool_jobs: 48, max_tokens: 3_500_000 };
    expect(limitsOf('long-soft')).toEqual(long);
    expect(limitsOf('long')).toEqual(long);
    expect(limitsOf('long-soft', { deadline_min: 50.5, max_observable_tokens: 100 })).toEqual({ ...long, deadline: 50.5, max_tokens: 100 });
    expect(limitsOf('long-soft', { max_steps: 7, max_tool_jobs: 3 })).toEqual({ ...long, max_steps: 7, max_tool_jobs: 3 });
  });

  it('writes the four keys and records them; the output limit decides only about contextClosureMinOutputTokens', () => {
    const { root, common } = setup('alibaba-batch-soft-');
    const outputs = { small: { output_limit: 4096 }, above: { output_limit: 4097 }, preset: {} };
    const at = (name: string) => join(root, name);
    allOk(generateMany({ ...common, ...limitsOf('long-soft'), eval_tier: 'long-soft' }, Object.entries(outputs).map(([name, extra]) => ({ batch: at(name), ...extra }))));
    expect(budgetOf(at('small'))).toEqual(EVAL_LONG_SOFT_EXPECTED_BUDGET);
    for (const name of ['above', 'preset']) expect(budgetOf(at(name)), name).toEqual({ ...EVAL_LONG_SOFT_EXPECTED_BUDGET, contextClosureMinOutputTokens: 4096 });
    for (const name of Object.keys(outputs)) expect(metaOf(at(name)), name).toMatchObject({ evalTier: 'long-soft', tierBudgetOverrides: EVAL_LONG_SOFT_ADDED_BUDGET,
      deadlineMs: 2_700_000, maxSteps: 300, maxToolJobs: 48, maxObservableTokensPerRun: 3_500_000, solverClosureAfterModelCalls: 24 });
    for (const report of checkBatches(Object.keys(outputs).map(at))) expect(report.passed, JSON.stringify(report)).toBe(true);
  });

  it('a closure override or `off` leaves the four keys alone', () => {
    const { root, common } = setup('alibaba-batch-soft-closure-');
    const b48 = join(root, 'b48'), off = join(root, 'off');
    allOk(generateMany({ ...common, ...limitsOf('long-soft'), eval_tier: 'long-soft', output_limit: 4096 },
      [{ batch: b48, solver_closure_after_model_calls: '48' }, { batch: off, solver_closure_after_model_calls: 'off' }]));
    const { solverClosureAfterModelCalls: _closure, ...withoutClosure } = EVAL_LONG_SOFT_EXPECTED_BUDGET;
    expect(budgetOf(b48)).toEqual({ ...withoutClosure, solverClosureAfterModelCalls: 48 });
    expect(budgetOf(off)).toEqual(withoutClosure);
    expect([metaOf(b48), metaOf(off)].map(meta => [meta.solverClosureAfterModelCalls, meta.tierBudgetOverrides])).toEqual([[48, EVAL_LONG_SOFT_ADDED_BUDGET], [null, EVAL_LONG_SOFT_ADDED_BUDGET]]);
    for (const report of checkBatches([b48, off])) expect(report.passed, JSON.stringify(report)).toBe(true);
  });

  it('every other tier and custom keep their budget, metadata keys and deadline rules', () => {
    const { root, common } = setup('alibaba-batch-soft-others-');
    const { solverClosureAfterModelCalls: _closure, wallClockMs: _limit, maxSteps: _steps, maxToolJobs: _jobs, maxObservableTokens: _tokens, ...rest } = EVAL_LONG_SOFT_EXPECTED_BUDGET;
    const shared = Object.fromEntries(Object.entries(rest).filter(([key]) => !SOFT_KEYS.includes(key)));
    const tiers = ['baseline', 'smoke', 'standard', 'long', undefined];
    // 114000 ms is far below the long-soft floor; `true` and an unsafe integer passed the older deadline check too.
    const deadlines = [['short', 1.9, 114_000], ['bool', true, 60_000], ['unsafe', 1e12, 6e16]] as const;
    const cases = tiers.flatMap(tier => deadlines.map(([name, deadline, ms]) => ({ ms, tier, request: { batch: join(root, `${tier}-${name}`), deadline, ...(tier ? { eval_tier: tier } : {}) } })));
    allOk(generateMany({ ...common, max_steps: 5, max_tool_jobs: 2, max_tokens: 1000 }, cases.map(item => item.request)));
    for (const { ms, tier, request: { batch } } of cases) {
      expect(budgetOf(batch), batch).toEqual({ ...shared, wallClockMs: ms, maxSteps: 5, maxToolJobs: 2, maxObservableTokens: 1000, solverClosureAfterModelCalls: 24, contextClosureMinOutputTokens: 4096 });
      expect(Object.keys(metaOf(batch)), batch).toEqual(['batchId', 'authorization', 'platform', 'model', 'agentModels', 'roleThinking', 'outputLimit', 'contextLimitOverride', 'modelLimits', 'deadlineMs',
        'maxSteps', 'maxToolJobs', 'maxObservableTokensPerRun', 'evalTier', 'solverClosureAfterModelCalls', 'slots', 'judge']);
      expect(metaOf(batch).evalTier, batch).toBe(tier ?? 'custom');
    }
  });

  it('refuses an effective time limit of 180000 ms or less, or an unsafe one, before any task is read; 180001 and 2700000 pass', () => {
    const { root, common } = setup('alibaba-batch-soft-limit-');
    const soft = { ...common, ...limitsOf('long-soft'), eval_tier: 'long-soft' };
    const refused = [1.9, 179_999 / 60_000, 3, 180_000.4 / 60_000, true, 1e12].map((deadline, index) => ({ batch: join(root, `refused-${index}`), deadline }));
    // An absent tasks directory would give another error if it were looked at first.
    for (const result of generateMany({ ...soft, tasks: join(root, 'absent') }, refused)) {
      expectFailure(result, 'invalid_budget');
      expect(result.exists).toBe(false);
    }
    // The older checks keep their precedence, and an invalid closure value keeps its own code.
    const [closure] = generateMany(soft, [{ batch: join(root, 'closure'), solver_closure_after_model_calls: 0 }]);
    expectFailure(closure, 'invalid_solver_closure_calls');
    const edge = join(root, 'edge'), full = join(root, 'full');
    allOk(generateMany(soft, [{ batch: edge, deadline: 180_001 / 60_000 }, { batch: full }]));
    expect([edge, full].map(batch => budgetOf(batch).wallClockMs)).toEqual([180_001, 2_700_000]);
    const tampered = join(root, 'tampered');
    cpSync(edge, tampered, { recursive: true });
    editJson(join(tampered, 'configs/alpha.profile.json'), profile => { asRecord(profile.budget).wallClockMs = 180_000; });
    const [ok, bad] = checkBatches([edge, tampered]);
    expect(ok?.passed, JSON.stringify(ok)).toBe(true);
    expect(bad?.passed).toBe(false);
    expect(asRecord(asArray(bad?.challenges)[0])).toMatchObject({ profile_loaded: false, gap: 'release_profile_load_failed' });
  });

  it('main() generates and checks a long-soft batch from synthetic tasks, platform, ports, networks and renderer', () => {
    const { root, common } = setup('alibaba-batch-soft-main-');
    const batch = join(root, 'batch');
    const out = asRecord(pyHarness({ op: 'main', tasks: common.tasks, argv: ['--batch', batch, '--challenges', 'alpha', '--model', MODEL, '--solver-thinking', 'enabled',
      '--eval-tier', 'long-soft', '--output-limit', '4096', '--check'] }));
    expect(out.code, String(out.stdout)).toBe(0);
    expect(String(out.stdout)).toContain('"generated": true');
    expect(String(out.stdout)).toContain('"passed": true');
    expect(budgetOf(batch)).toEqual(EVAL_LONG_SOFT_EXPECTED_BUDGET);
    expect(asRecord(asRecord(metaOf(batch).slots).alpha)).toMatchObject({ source: join(common.tasks, 'alibabactf-2026-web-alpha'), hostPort: 18_000, callback: { subnet: '172.20.0.0/24' } });
  });

  it('the CLI process refuses a short limit with exit 1, fixed JSON and empty stderr, and names the explicit choice in its help', () => {
    const { root } = setup('alibaba-batch-soft-cli-');
    // The generator finds its tasks and templates from its own path, so a copy keeps even a wrongly accepted run away from the real directories.
    const copy = join(root, 'repo');
    for (const name of ['alibaba-batch-config.py', 'alibaba-eligibility.py', '_candidate_common.py']) cpSync(join(REPO, 'tests/manual', name), join(copy, 'tests/manual', name));
    cpSync(join(REPO, 'config'), join(copy, 'config'), { recursive: true });
    mkdirSync(join(copy, 'external_labs/alibaba-ctf'), { recursive: true });
    const run = (args: string[]) => spawnSync('python3', ['-B', '-I', join(copy, 'tests/manual/alibaba-batch-config.py'), ...args], { encoding: 'utf8' });
    for (const minutes of [1.9, 179_999 / 60_000, 3]) {
      const target = join(root, `cli-${minutes}`);
      const result = run(['--batch', target, '--challenges', 'alpha', '--model', MODEL, '--solver-thinking', 'enabled', '--eval-tier', 'long-soft', '--deadline-min', String(minutes)]);
      expect([result.status, result.stderr], String(minutes)).toEqual([1, '']);
      expect(JSON.parse(result.stdout) as unknown).toEqual({ error: 'ValueError', reason: 'invalid_budget' });
      expect(existsSync(target)).toBe(false);
    }
    const help = run(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('long-soft');
    expect(help.stdout.replace(/\s+/g, ' ')).toContain('must be above 180000 ms');
  });
});

// 獨立入口，不沿用 PY_HARNESS：後者換掉兩處 compose_structure，全綠不能證明 YAML 解析可用。
// 這裡只注入埠、網路列舉與 compose 渲染結果；解析、generate()、check_batch() 與 loader 都是真的。
const REAL_PATH_DRIVER = `import argparse, contextlib, importlib.util, io, json, os, sys
from pathlib import Path
manual, data = Path(sys.argv[1]), json.load(sys.stdin)
sys.path.insert(0, str(manual))
import _candidate_common as common
spec = importlib.util.spec_from_file_location("alibaba_batch_config", manual / "alibaba-batch-config.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

def render(_compose, _override):
    return (0, json.dumps({"name": "synthetic", "services": {"app": {}}}), "")

# 稽核事件涵蓋所有開檔方式，所以計數不依賴產生器用哪個函式讀範本。
template_reads = []
def audit(event, args):
    if event == "open" and isinstance(args[0], (str, bytes, os.PathLike)) and os.fsdecode(args[0]) == str(mod.EVAL_TIER_TEMPLATES["current"]) and (args[1] or "r")[0] == "r":
        template_reads.append(1)
sys.addaudithook(audit)

def run_main(case):
    """真實的 main()；可在解析限制之後、產生之前改寫範例檔。"""
    real_generate, real_resolve, out = mod.generate, mod.resolve_cli_budgets, io.StringIO()
    def resolve(*args, **kwargs):
        values = real_resolve(*args, **kwargs)
        mod.EVAL_TIER_TEMPLATES["current"].write_text(case["rewrite"], encoding="utf-8")
        return values
    mod.generate = lambda *args, **kwargs: real_generate(*args, **{
        **kwargs, "tasks": Path(case["tasks"]), "platform_name": "macos", "used_networks_fn": lambda: [], "listening_ports_fn": lambda: set()})
    mod.resolve_cli_budgets = resolve
    sys.argv = ["alibaba-batch-config.py", *case["argv"]]
    template_reads.clear()
    try:
        with contextlib.redirect_stdout(out):
            mod.main()
    finally:
        mod.generate, mod.resolve_cli_budgets = real_generate, real_resolve
    return {"reads": len(template_reads)}

def run_snapshot(case):
    """同一份快照供三個函式使用；template 是快照的分檔，tier 是要求的分檔。"""
    snapshot = mod.load_profile_template(case["template"])
    fields = {"deadline_min": 30, "max_steps": None, "max_tool_jobs": None, "max_observable_tokens": 1000, "eval_tier": case["tier"]}
    calls = {
        "limits": lambda: mod.tier_limits(case["tier"], snapshot),
        "resolve": lambda: mod.resolve_cli_budgets(argparse.Namespace(**fields), snapshot),
        "generate": lambda: mod.generate(Path(case["batch"]), ["alpha"], case["model"], 30, 1000, "enabled", tasks=Path(case["tasks"]), max_tool_jobs=32, platform_name="macos",
                                         used_networks_fn=lambda: [], listening_ports_fn=lambda: set(), eval_tier=case["tier"], profile_template=snapshot)["generated"],
    }
    out = {}
    for name, call in calls.items():
        try:
            out[name] = call()
        except ValueError as exc:
            out[name] = str(exc)
    return out

def run(case):
    if "example" in case:
        mod.EVAL_TIER_TEMPLATES["current"].write_text(case["example"], encoding="utf-8")
    if case["op"] == "limits":
        limits = mod.tier_limits(case["tier"])
        return {"limits": limits, "types": sorted({type(value).__name__ for value in limits.values()})}
    if case["op"] == "resolve":
        fields = {"deadline_min": None, "max_steps": None, "max_tool_jobs": None, "max_observable_tokens": None, "eval_tier": "current"}
        return mod.resolve_cli_budgets(argparse.Namespace(**{**fields, **case["args"]}))
    if case["op"] == "check":
        return mod.check_batch(Path(case["batch"]), compose_config_fn=render)
    if case["op"] == "main":
        return run_main(case)
    if case["op"] == "snapshot":
        return run_snapshot(case)
    if case["op"] == "immutable":
        snapshot = mod.load_profile_template("current")
        before = (snapshot.tier, snapshot.raw, snapshot.sha256)
        content = snapshot.content()
        content["budget"].clear()
        refused = 0
        for name in ("tier", "raw", "sha256"):
            try:
                setattr(snapshot, name, None)
            except AttributeError:
                refused += 1
        return {"refused": refused, "same": before == (snapshot.tier, snapshot.raw, snapshot.sha256), "budget": snapshot.content()["budget"]}
    return mod.generate(Path(case["batch"]), ["alpha"], case["model"], case["deadline"], case["max_tokens"], "enabled", tasks=Path(case["tasks"]),
                        platform_name="macos", used_networks_fn=lambda: [], listening_ports_fn=lambda: set(), **case["options"])

results = []
for case in data:
    try:
        results.append({"ok": True, "value": run(case)})
    except Exception as exc:
        results.append({"ok": False, "error": type(exc).__name__, "reason": str(exc)})
print(json.dumps({"results": results, "same": mod.compose_structure is common.compose_structure,
                  "source": common.compose_structure.__code__.co_filename, "name": common.compose_structure.__code__.co_name}))
`;

describe('V28 A2 alibaba-batch-config: the current tier uses its own template', () => {
  const MODEL = 'volcano-plan/deepseek-v4.1-flash';
  const EXAMPLE = 'release-profile.eval-current.example.json';
  const examplePath = join(REPO, 'config', EXAMPLE);
  const example = () => jsonFile(examplePath);
  const exampleBudget = () => asRecord(example().budget);
  const UNSAFE = JS_MAX_SAFE_INTEGER + 1;
  type Case = Record<string, unknown>;

  function drive(repo: string, cases: Case[]): Array<Record<string, unknown>> {
    // 案例可改寫範例檔，只准在臨時副本進行。
    if (repo === REPO && cases.some(item => 'example' in item)) throw new Error('example override needs a repo copy');
    const manual = join(repo, 'tests/manual');
    const result = spawnSync('python3', ['-B', '-I', '-c', REAL_PATH_DRIVER, manual], { encoding: 'utf8', input: JSON.stringify(cases), maxBuffer: 16 * 1024 * 1024 });
    expect(result.status, result.stderr).toBe(0);
    const out = asRecord(JSON.parse(result.stdout) as unknown);
    expect([out.same, out.source, out.name]).toEqual([true, join(manual, '_candidate_common.py'), 'compose_structure']);
    return asArray(out.results).map(asRecord);
  }
  /** 只含產生器所需檔案的副本；node_modules 連到主工作區，YAML 解析器仍是真的。 */
  function repoCopy(root: string): string {
    const copy = join(root, 'repo');
    for (const name of ['alibaba-batch-config.py', 'alibaba-eligibility.py', '_candidate_common.py']) cpSync(join(REPO, 'tests/manual', name), join(copy, 'tests/manual', name));
    cpSync(join(REPO, 'config'), join(copy, 'config'), { recursive: true });
    cpSync(join(REPO, 'package.json'), join(copy, 'package.json'));
    symlinkSync(join(REPO, 'node_modules'), join(copy, 'node_modules'));
    return copy;
  }
  /** 四個限制預設取範例值；options 是 generate() 的關鍵字參數。 */
  function generation(root: string, name: string, over: Case = {}, options: Case = {}): Case & { batch: string } {
    const budget = exampleBudget();
    return { op: 'generate', batch: join(root, name), tasks: join(root, 'tasks'), model: MODEL, deadline: Number(budget.wallClockMs) / 60_000, max_tokens: budget.maxObservableTokens, ...over,
      options: { eval_tier: 'current', max_steps: budget.maxSteps, max_tool_jobs: budget.maxToolJobs, ...options } };
  }
  /** 讀題之前就該拒絕：題目目錄不存在，若先讀題會得到別的錯誤。 */
  const refusal = (root: string, name: string, over: Case = {}, options: Case = {}) => generation(root, name, { tasks: join(root, 'absent'), ...over }, options);
  const withBudget = (change: Case, drop: string[] = []) => {
    const profile = example();
    profile.budget = Object.fromEntries(Object.entries({ ...exampleBudget(), ...change }).filter(([key]) => !drop.includes(key)));
    return JSON.stringify(profile);
  };
  const profileOf = (batch: string) => jsonFile(join(batch, 'configs/alpha.profile.json'));
  const budgetOf = (batch: string) => asRecord(profileOf(batch).budget);
  const metaOf = (batch: string) => jsonFile(join(batch, 'batch-meta.json'));
  const allOk = (results: Array<Record<string, unknown>>) => { for (const result of results) expect(result.ok, JSON.stringify(result)).toBe(true); };
  const allRefused = (cases: Array<Case & { batch: string }>, results: Array<Record<string, unknown>>) => {
    expect(results).toHaveLength(cases.length);
    results.forEach((result, index) => {
      const { batch } = cases[index]!;
      expect(result, batch).toEqual({ ok: false, error: 'ValueError', reason: 'invalid_budget' });
      expect(existsSync(batch), batch).toBe(false);
    });
  };

  it('real parser, generate(), check_batch() and loader: the product equals the example, and a reserve equal to the jobs is refused by the loader', () => {
    const root = temp.tempDir('alibaba-batch-current-real-');
    makeTasks(root, ['alpha']);
    const full = generation(root, 'full'), tampered = join(root, 'tampered');
    allOk(drive(REPO, [full]));
    cpSync(full.batch, tampered, { recursive: true });
    editJson(join(tampered, 'configs/alpha.profile.json'), profile => { const budget = asRecord(profile.budget); budget.verificationJobReserve = budget.maxToolJobs; });
    const checks = drive(REPO, [{ op: 'check', batch: full.batch }, { op: 'check', batch: tampered }]);
    allOk(checks);
    const [good, bad] = checks.map(result => asRecord(result.value));
    expect(good?.passed, JSON.stringify(good)).toBe(true);
    expect(bad?.passed).toBe(false);
    expect(asRecord(asArray(bad?.challenges)[0])).toMatchObject({ profile_loaded: false, gap: 'release_profile_load_failed' });

    const own = ['profileId', 'opencode', 'challenges', 'os'];
    const shared = (profile: Record<string, unknown>) => Object.fromEntries(Object.entries(profile).filter(([key]) => !own.includes(key)));
    expect(budgetOf(full.batch)).toEqual(exampleBudget());
    expect(shared(profileOf(full.batch))).toEqual(shared(example()));
    expect(Object.keys(profileOf(full.batch)).sort()).toEqual(Object.keys(example()).sort());
    expect('solverClosureAfterModelCalls' in budgetOf(full.batch)).toBe(false);
    const meta = metaOf(full.batch);
    expect(meta).toMatchObject({ evalTier: 'current', solverClosureAfterModelCalls: null, deadlineMs: exampleBudget().wallClockMs,
      profileTemplate: { file: EXAMPLE, sha256: createHash('sha256').update(readFileSync(examplePath)).digest('hex') } });
    expect('tierBudgetOverrides' in meta).toBe(false);
  });

  it('the example is the only source: its limits, an ordinary key and the output floor all reach the CLI values and the product', () => {
    const root = temp.tempDir('alibaba-batch-current-source-');
    const repo = repoCopy(root);
    makeTasks(root, ['alpha']);
    const changed = { wallClockMs: 1_260_000, maxSteps: 77, maxToolJobs: 33, maxObservableTokens: 1_234_567, callbackMaxActivePerSession: 3, contextClosureMinOutputTokens: 5000 };
    const text = withBudget(changed), values = { deadline: 21, max_steps: 77, max_tool_jobs: 33, max_tokens: 1_234_567 };
    const above = generation(root, 'above', { deadline: 21, max_tokens: 1_234_567 }, { max_steps: 77, max_tool_jobs: 33, output_limit: 5001 });
    const equal = generation(root, 'equal', {}, { output_limit: 5000 });
    const results = drive(repo, [{ op: 'resolve', args: {}, example: text }, { op: 'limits', tier: 'current' }, above, equal]);
    allOk(results);
    expect(results[0]?.value).toEqual(values);
    expect(results[1]?.value).toEqual({ limits: values, types: ['int'] });
    expect(budgetOf(above.batch)).toEqual({ ...exampleBudget(), ...changed });
    expect(asRecord(metaOf(above.batch).profileTemplate).sha256).toBe(createHash('sha256').update(text).digest('hex'));
    expect('contextClosureMinOutputTokens' in budgetOf(equal.batch)).toBe(false);
  });

  it('the CLI layer takes the four limits from the tier and explicit values win; generate() alone does not resolve them', () => {
    const root = temp.tempDir('alibaba-batch-current-layers-');
    const tasks = makeTasks(root, ['alpha']);
    const budget = exampleBudget();
    const limits = { deadline: Number(budget.wallClockMs) / 60_000, max_steps: budget.maxSteps, max_tool_jobs: budget.maxToolJobs, max_tokens: budget.maxObservableTokens };
    const direct = generation(root, 'direct');
    direct.options = { eval_tier: 'current' };
    const unknown = generation(root, 'unknown', {}, { eval_tier: 'bogus' });
    const results = drive(REPO, [{ op: 'resolve', args: {} }, { op: 'resolve', args: { deadline_min: 50.5, max_steps: 7, max_tool_jobs: 20, max_observable_tokens: 100 } },
      { op: 'limits', tier: 'current' }, direct, unknown, { op: 'limits', tier: 'bogus' }]);
    expect(results[0]?.value).toEqual(limits);
    expect(results[1]?.value).toEqual({ deadline: 50.5, max_steps: 7, max_tool_jobs: 20, max_tokens: 100 });
    expect(results[2]?.value).toEqual({ limits, types: ['int'] });
    allOk(results.slice(0, 4));
    expect(budgetOf(direct.batch)).toMatchObject({ maxSteps: 200, maxToolJobs: 32 });
    for (const result of results.slice(4)) expect(result).toEqual({ ok: false, error: 'ValueError', reason: 'invalid_eval_tier' });
    expect(existsSync(unknown.batch)).toBe(false);

    const batch = join(root, 'main');
    const out = asRecord(pyHarness({ op: 'main', tasks, argv: ['--batch', batch, '--challenges', 'alpha', '--model', MODEL, '--solver-thinking', 'enabled', '--eval-tier', 'current', '--max-tool-jobs', '20', '--check'] }));
    expect(out.code, String(out.stdout)).toBe(0);
    expect(budgetOf(batch)).toEqual({ ...budget, maxToolJobs: 20 });
  });

  it('the two job rules are separate: a template with only one of the keys has its own limit', () => {
    const root = temp.tempDir('alibaba-batch-current-jobs-');
    const repo = repoCopy(root);
    makeTasks(root, ['alpha']);
    const reserveOnly = (value: unknown) => withBudget({ verificationJobReserve: value }, ['solverTurnMaxJobs']);
    const turnOnly = (value: unknown) => withBudget({ solverTurnMaxJobs: value }, ['verificationJobReserve']);
    const refused = [[reserveOnly(4), 4], [turnOnly(16), 15], [reserveOnly(0), 0.5], [reserveOnly(-1), 5], [reserveOnly(1.5), 5], [reserveOnly(false), 5], [turnOnly(0), 5], [turnOnly(1.5), 5], [turnOnly(true), 5],
      // 兩個鍵並存時，作業數的型別檢查會互相遮蔽，所以在單鍵範本上各測一次。
      [reserveOnly(4), 5.5], [reserveOnly(4), UNSAFE], [turnOnly(16), 16.5], [turnOnly(16), UNSAFE]]
      .map(([text, jobs], index) => ({ ...refusal(root, `refused-${index}`, {}, { max_tool_jobs: jobs }), example: text }));
    const accepted = [[reserveOnly(4), 5], [turnOnly(16), 16], [reserveOnly(0), 1]]
      .map(([text, jobs], index) => ({ ...generation(root, `accepted-${index}`, {}, { max_tool_jobs: jobs }), example: text }));
    allRefused(refused, drive(repo, refused));
    allOk(drive(repo, accepted));
  });

  it('deadline and job values are accepted or refused exactly as the profile loader does', async () => {
    const root = temp.tempDir('alibaba-batch-current-edges-');
    makeTasks(root, ['alpha']);
    // [值, 接受]；時限以毫秒列出，傳入時換算為分鐘。
    const jobs = [[16.5, false], [true, false], [UNSAFE, false], [15, false], [16, true]] as const;
    const deadlines = [[120_000, false], [UNSAFE, false], [120_001, true]] as const;
    const edges = [
      ...jobs.map(([value, ok]) => ({ ok, field: 'maxToolJobs', value, over: {}, options: { max_tool_jobs: value } })),
      ...deadlines.map(([value, ok]) => ({ ok, field: 'wallClockMs', value, over: { deadline: value / 60_000 }, options: {} })),
    ];
    const refused = edges.filter(edge => !edge.ok).map((edge, index) => refusal(root, `refused-${index}`, edge.over, edge.options));
    const accepted = edges.filter(edge => edge.ok);
    const acceptedCases = accepted.map((edge, index) => generation(root, `accepted-${index}`, edge.over, edge.options));
    allRefused(refused, drive(REPO, refused));
    allOk(drive(REPO, acceptedCases));
    accepted.forEach((edge, index) => expect(budgetOf(acceptedCases[index]!.batch)[edge.field]).toBe(edge.value));

    const configs = join(acceptedCases[0]!.batch, 'configs');
    for (const [index, edge] of edges.entries()) {
      const file = join(configs, `edge-${index}.profile.json`);
      writeFileSync(file, JSON.stringify({ ...profileOf(acceptedCases[0]!.batch), budget: { ...exampleBudget(), [edge.field]: edge.value } }));
      const loaded = await loadReleaseProfile(file).then(() => 'loaded', (error: unknown) => String(error));
      if (edge.ok) expect(loaded, `${edge.field}=${edge.value}`).toBe('loaded');
      else expect(loaded, `${edge.field}=${edge.value}`).toContain('invalid budget.');
    }
  });

  it('V30: the two ranges of the loader hold for a tier with its own template, value by value', async () => {
    const root = temp.tempDir('alibaba-batch-current-ranges-');
    const repo = repoCopy(root);
    makeTasks(root, ['alpha']);
    // 預期結果只用來確認樣本兩邊都有；接受與否以真正的 loader 為準。
    const samples = { minDispatchRemainingMs: [[1, false], [999, false], [1000, true], [600_000, true], [600_001, false]], contextClosureMinOutputTokens: [[1, false], [1023, false], [1024, true], [16_384, true], [16_385, false]] } as const;
    const cases = Object.entries(samples).flatMap(([key, values]) => values.map(([value, ok]) => ({ key, value, ok, text: withBudget({ [key]: value }) })));
    for (const [index, { key, value, ok, text }] of cases.entries()) {
      const file = join(root, `range-${index}.profile.json`);
      writeFileSync(file, text);
      const loaded = await loadReleaseProfile(file).then(() => 'loaded', (error: unknown) => String(error));
      expect(loaded.includes(`invalid budget.${key}`), `${key}=${value}: ${loaded}`).toBe(!ok);
    }
    const refused = cases.filter(item => !item.ok).map(({ text }, index) => ({ ...refusal(root, `refused-${index}`), example: text }));
    const accepted = cases.filter(item => item.ok), acceptedCases = accepted.map(({ text }, index) => ({ ...generation(root, `accepted-${index}`), example: text }));
    const results = drive(repo, [...refused, ...acceptedCases]);
    allRefused(refused, results.slice(0, refused.length));
    allOk(results.slice(refused.length));
    accepted.forEach(({ key, value }, index) => expect(budgetOf(acceptedCases[index]!.batch)[key]).toBe(value));
  });

  it('V30: one main() run reads the template once, so a rewrite in between changes neither the product nor its digest', () => {
    const root = temp.tempDir('alibaba-batch-current-once-');
    const repo = repoCopy(root), batch = join(root, 'batch');
    const tasks = makeTasks(root, ['alpha']);
    const first = withBudget({ maxSteps: 77, callbackMaxActivePerSession: 3 }), second = withBudget({ maxSteps: 78, callbackMaxActivePerSession: 4 });
    const [result] = drive(repo, [{ op: 'main', tasks, example: first, rewrite: second, argv: ['--batch', batch, '--challenges', 'alpha', '--model', MODEL, '--solver-thinking', 'enabled', '--eval-tier', 'current'] }]);
    expect(result).toEqual({ ok: true, value: { reads: 1 } });
    expect(readFileSync(join(repo, 'config', EXAMPLE), 'utf8'), '改寫沒有發生').toBe(second);
    expect(budgetOf(batch)).toEqual(asRecord((JSON.parse(first) as Record<string, unknown>).budget));
    expect(asRecord(metaOf(batch).profileTemplate).sha256).toBe(createHash('sha256').update(first).digest('hex'));
  });

  it('V30: a snapshot serves only its own tier in all three functions, and changing its parsed content does not change it', () => {
    const root = temp.tempDir('alibaba-batch-current-snapshot-');
    const tasks = makeTasks(root, ['alpha']);
    const pairs = [['current', 'current'], ['smoke', 'smoke'], ['smoke', 'current'], ['current', 'smoke'], [null, 'current'], ['current', null], ['long', 'smoke']] as const;
    const results = drive(REPO, pairs.map(([template, tier], index) => ({ op: 'snapshot', template, tier, tasks, model: MODEL, batch: join(root, `pair-${index}`) })));
    allOk(results);
    const values = results.map(result => asRecord(result.value));
    for (const [index, [template, tier]] of pairs.entries()) {
      if (template === tier) expect(values[index], `${template}/${tier}`).toMatchObject({ limits: { deadline: expect.any(Number) }, resolve: { deadline: 30 }, generate: true });
      else expect(values[index], `${template}/${tier}`).toEqual({ limits: 'invalid_eval_tier', resolve: 'invalid_eval_tier', generate: 'invalid_eval_tier' });
      expect(existsSync(join(root, `pair-${index}`))).toBe(template === tier);
    }
    expect(drive(REPO, [{ op: 'immutable' }])).toEqual([{ ok: true, value: { refused: 3, same: true, budget: exampleBudget() } }]);
  });

  it('a template with an illegal number is refused before any task is read, by generate() and by the CLI values', () => {
    const root = temp.tempDir('alibaba-batch-current-types-');
    const repo = repoCopy(root);
    const limits = ['wallClockMs', 'maxSteps', 'maxToolJobs', 'maxObservableTokens'];
    const bad = (key: string) => [Number(exampleBudget()[key]) + 0.5, true, String(exampleBudget()[key]), 0, UNSAFE];
    const templates = [
      ...[...limits, 'contextClosureMinOutputTokens', 'minDispatchRemainingMs'].flatMap(key => bad(key).map(value => ({ key, text: withBudget({ [key]: value }) }))),
      // 前兩個只違反整除；最後一個能整除，只違反安全整數。
      ...[1_800_001, 90_000, 9_007_199_254_800_000].map(value => ({ key: 'wallClockMs', text: withBudget({ wallClockMs: value }) })),
      ...limits.map(key => ({ key, text: withBudget({}, [key]) })),
      { key: 'wallClockMs', text: JSON.stringify({ ...example(), budget: null }) },
    ];
    const cases = templates.map(({ text }, index) => ({ ...refusal(root, `types-${index}`), example: text }));
    allRefused(cases, drive(repo, cases));
    // 派發下限不是分檔限制，由 generate() 檢查；其餘在 CLI 解析限制時就拒絕。
    const forCli = templates.filter(({ key }) => key !== 'minDispatchRemainingMs');
    for (const result of drive(repo, forCli.map(({ text }) => ({ op: 'resolve', args: {}, example: text })))) expect(result).toEqual({ ok: false, error: 'ValueError', reason: 'invalid_budget' });
  });

  it('the output limit decides about the floor, and an explicit closure value is a variant while `off` equals the default', () => {
    const root = temp.tempDir('alibaba-batch-current-variants-');
    makeTasks(root, ['alpha']);
    const [small, above, b48, off] = [generation(root, 'small', {}, { output_limit: 4096 }), generation(root, 'above', {}, { output_limit: 4097 }),
      generation(root, 'b48', {}, { solver_closure_after_model_calls: '48' }), generation(root, 'off', {}, { solver_closure_after_model_calls: 'off' })] as const;
    allOk(drive(REPO, [small, above, b48, off]));
    const { contextClosureMinOutputTokens: floor, ...withoutFloor } = exampleBudget();
    expect(floor).toBe(4096);
    expect(budgetOf(small.batch)).toEqual(withoutFloor);
    expect(budgetOf(above.batch)).toEqual(exampleBudget());
    expect(budgetOf(b48.batch)).toEqual({ ...exampleBudget(), solverClosureAfterModelCalls: 48 });
    expect(budgetOf(off.batch)).toEqual(exampleBudget());
    expect([b48, off].map(item => metaOf(item.batch).solverClosureAfterModelCalls)).toEqual([48, null]);
  });

  it('the five older tiers and custom record no template and carry no key of the current example', () => {
    const root = temp.tempDir('alibaba-batch-current-others-');
    makeTasks(root, ['alpha']);
    const baseline = Object.keys(asRecord(jsonFile(join(REPO, 'config/release-profile.eval-baseline.example.json')).budget));
    const tiers = ['baseline', 'smoke', 'standard', 'long', 'long-soft', null];
    const cases = tiers.map(tier => generation(root, `tier-${tier}`, {}, { eval_tier: tier }));
    allOk(drive(REPO, cases));
    tiers.forEach((tier, index) => {
      const { batch } = cases[index]!;
      const extra = tier === 'long-soft' ? Object.keys(EVAL_LONG_SOFT_ADDED_BUDGET) : [];
      expect(Object.keys(budgetOf(batch)).sort(), String(tier)).toEqual([...baseline, ...extra, 'contextClosureMinOutputTokens'].sort());
      expect('profileTemplate' in metaOf(batch), String(tier)).toBe(false);
      expect(metaOf(batch).evalTier).toBe(tier ?? 'custom');
    });
  });

  it('the CLI process refuses an unknown tier with exit 2 and no output, a short job limit with fixed JSON, and names the template in its help', () => {
    const root = temp.tempDir('alibaba-batch-current-cli-');
    const repo = repoCopy(root);
    mkdirSync(join(repo, 'external_labs/alibaba-ctf'), { recursive: true });
    const run = (args: string[]) => spawnSync('python3', ['-B', '-I', join(repo, 'tests/manual/alibaba-batch-config.py'), ...args], { encoding: 'utf8' });
    const batch = join(root, 'batch');
    const base = ['--batch', batch, '--challenges', 'alpha', '--model', MODEL, '--solver-thinking', 'enabled'];
    const unknown = run([...base, '--eval-tier', 'bogus']);
    expect([unknown.status, unknown.stdout]).toEqual([2, '']);
    expect(unknown.stderr).toContain('--eval-tier');
    const short = run([...base, '--eval-tier', 'current', '--max-tool-jobs', '15']);
    expect([short.status, short.stderr]).toEqual([1, '']);
    expect(JSON.parse(short.stdout) as unknown).toEqual({ error: 'ValueError', reason: 'invalid_budget' });
    expect(existsSync(batch)).toBe(false);
    const help = run(['--help']).stdout.replace(/\s+/g, ' ');
    for (const text of ['long-soft', 'current uses its own template']) expect(help).toContain(text);
  });
});
