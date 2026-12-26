import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

// V19 Batch 2b: offline contract coverage for `tests/manual/alibaba-batch-config.py`.
// Zero Docker, zero network, zero model calls; synthetic tasks/flags, injected ports and compose renderer.
// 三個測試檔共用的輔助；不含模組層級 hook，清理登記由各測試檔自行建立。
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const SCRIPT = join(REPO, 'tests', 'manual', 'alibaba-batch-config.py');
export const JS_MAX_SAFE_INTEGER = 9007199254740991;
/** Placeholders for every variable the shipped Pi examples reference; the loader never reads real credentials here. */
export const PI_ENV = { VOLCANO_PLAN_BASE_URL: 'http://127.0.0.1:9999/v1', VOLCANO_PLAN_API_KEY: 'synthetic',
  ARK_API_KEY: 'synthetic', DEEPSEEK_API_KEY: 'synthetic', DASHSCOPE_API_KEY: 'synthetic' };

export const PY_HARNESS = `import argparse, contextlib, importlib.util, io, json, os, re, sys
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
        config, limits = mod.build_pi_config_with_meta(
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

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected object');
  return value as Record<string, unknown>;
}

export function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected array');
  return value;
}

export function pyHarness(request: Record<string, unknown>): unknown {
  const result = spawnSync('python3', ['-B', '-I', '-c', PY_HARNESS, SCRIPT], {
    encoding: 'utf8', input: JSON.stringify(request), maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`python harness failed (${result.status}): ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout) as unknown;
}

export function build(request: Record<string, unknown>): Record<string, unknown> {
  const out = asRecord(pyHarness({ op: 'build', ...request }));
  expect(out.ok, JSON.stringify(out)).toBe(true);
  return out;
}

export function expectFailure(result: unknown, reason: string): void {
  const out = asRecord(result);
  expect(out.ok, JSON.stringify(out)).toBe(false);
  expect(out.error).toBe('ValueError');
  expect(out.reason).toBe(reason);
}

export function limitEntry(limits: Record<string, unknown>, full: string): Record<string, unknown> {
  return asRecord(limits[full]);
}

/** Limits of one model in a generated Pi config, under the batch metadata's names. */
export function configLimit(config: Record<string, unknown>, provider: string, model: string): Record<string, unknown> {
  const providers = asRecord(config.providers);
  const entry = asRecord(asRecord(asRecord(providers[provider]).models)[model]);
  return { context: entry.contextWindow, output: entry.maxTokens };
}

export function jsonFile(path: string): Record<string, unknown> {
  return asRecord(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

export function editJson(path: string, change: (value: Record<string, unknown>) => void): void {
  const value = jsonFile(path);
  change(value);
  writeFileSync(path, JSON.stringify(value));
}

export function makeTasks(root: string, keys: readonly string[]): string {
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

export function templateFile(dir: string, name: string, payload: unknown): string {
  const path = join(dir, name);
  if (Buffer.isBuffer(payload)) writeFileSync(path, payload);
  else writeFileSync(path, typeof payload === 'string' ? payload : JSON.stringify(payload));
  return path;
}

export function generateMany(common: Record<string, unknown>, cases: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return asArray(pyHarness({ op: 'generate_many', common, cases })).map(asRecord);
}

export function checkBatches(batches: string[]): Array<Record<string, unknown>> {
  return asArray(pyHarness({ op: 'check_batch_many', batches })).map(asRecord);
}

export function parseMany(kind: 'context' | 'template', raws: unknown[]): Array<Record<string, unknown>> {
  return asArray(pyHarness({ op: 'parse_many', kind, raws })).map(asRecord);
}

export function cli(args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('python3', ['-B', '-I', SCRIPT, ...args], { encoding: 'utf8' });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}
