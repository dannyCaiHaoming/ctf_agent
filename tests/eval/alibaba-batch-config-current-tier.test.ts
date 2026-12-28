import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { useTempCleanup } from '../contract/helpers/temp-cleanup.js';
import { EVAL_LONG_SOFT_ADDED_BUDGET } from '../contract/eval-profile-expectations.js';
import { REPO, JS_MAX_SAFE_INTEGER, asRecord, asArray, pyHarness, jsonFile, editJson, makeTasks } from './helpers/alibaba-batch-config-harness.js';

// V28 A2：`tests/manual/alibaba-batch-config.py` 的 current 檔位使用自己的模板。
// 零容器、零網路、零模型呼叫；共用輔助在 helpers/alibaba-batch-config-harness.ts。
const temp = useTempCleanup();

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

    const own = ['profileId', 'pi', 'challenges'];
    const shared = (profile: Record<string, unknown>) => Object.fromEntries(Object.entries(profile).filter(([key]) => !own.includes(key)));
    expect(budgetOf(full.batch)).toEqual(exampleBudget());
    expect(shared(profileOf(full.batch))).toEqual(shared(example()));
    expect(Object.keys(profileOf(full.batch)).sort()).toEqual(Object.keys(example()).sort());
    // The current template carries neither retired field, so the generator must not add `os` back.
    expect(profileOf(full.batch)).not.toHaveProperty('os');
    expect(profileOf(full.batch)).not.toHaveProperty('reference');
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
