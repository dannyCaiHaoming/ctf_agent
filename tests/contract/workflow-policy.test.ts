import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { FACT_SENTENCES } from '../../scripts/devloop/brief.js';
import { UNSUPPORTED_FACTS } from '../../scripts/devloop/gate.js';
import { classifyPattern, firstChoice, loadPolicy, parsePolicy, POLICY_PATH, ruleForFile, type Policy } from '../../scripts/devloop/policy.js';

// V29 §2：流程規則只有一處定義。以前逐檔改型號與命令，每次都有檔案沒跟上；這裡把每個引用處與 policy.json 比對。
// 只讀檔案，不執行 codex.sh（它的型號探測會發出真實模型呼叫）。檢查是純函式，下方以改過的內容自檢，證明失步真的會被抓到。
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const policy = loadPolicy();

const DEV = 'docs/multi-model-arch-dev-workflow.md', SOLVE = 'docs/multi-model-solving-workflow.md';
const GUIDE = 'docs/development/typescript-guidelines.md', CI = '.github/workflows/ci.yml', CODEX = 'scripts/codex.sh';
const AGENT_AB = '.claude/agents/implementer-high.md', AGENT_C = '.claude/agents/implementer.md';
const SPEC = 'docs/superpowers/specs/2026-12-25-design-v29-devloop-mvp.md';
const PROSE = [DEV, SOLVE, 'AGENTS.md', 'CLAUDE.md', 'README.md', GUIDE, AGENT_AB, AGENT_C];
const FILES = [...PROSE, SPEC, CI, CODEX, 'package.json'];
type Files = Readonly<Record<string, string>>;
const real: Files = Object.fromEntries(FILES.map(name => [name, readFileSync(join(REPO, name), 'utf8')]));

// ---------- 型號 ----------

/** 文字中提到的開發模型，正規化為政策的寫法：「Claude Opus 5.6」與 claude-opus-5-6 相同。供應商前綴不計。 */
function modelsIn(source: string): string[] {
  const claude = [...source.matchAll(/\b(opus|sonnet|haiku)[- ](\d+)[.-](\d+)/gi)].map(m => `claude-${m[1]}-${m[2]}-${m[3]}`);
  const others = [...source.matchAll(/\b(?:gpt[- ][\d.]+[- ][a-z]+|gemini[- ][\d.]+[- ][a-z]+|deepseek[- ]v[\d.]+[- ][a-z]+)/gi)].map(m => m[0].replace(/ /g, '-'));
  return [...new Set([...claude, ...others].map(name => name.toLowerCase()))];
}
const bare = (model: string) => model.split('/').at(-1)!;

const ROLE_ROWS: ReadonlyArray<readonly [string, keyof Policy['roles']]> = [
  ['方案設計', 'design'], ['純文件實作（規範／手冊／長文件重構）', 'docsEdit'], ['獨立審計（實作前與實作後）', 'audit'], ['替代審計（額度分流）', 'auditSubstitute'], ['最後替代審計（額度分流，只限非敏感 B 級）', 'auditLastResort'],
  ['A、B 級實作', 'implementAB'], ['C 級實作', 'implementC'], ['實作回退', 'implementFallback'],
];

function modelDrift(p: Policy, files: Files): string[] {
  const out: string[] = [];
  const known = new Set([...Object.values(p.roles).map(role => bare(role.model)), p.codexCli.think, p.codexCli.impl]);
  for (const name of [...PROSE, CODEX]) for (const model of modelsIn(files[name]!)) if (!known.has(model)) out.push(`${name}: 政策沒有的型號 ${model}`);
  for (const [label, key] of ROLE_ROWS) {
    const role = p.roles[key];
    if (!role) { out.push(`政策缺少角色「${label}」`); continue; }
    const { provider, model, options } = role;
    const entries = Object.entries(options).map(([k, v]) => `${k}: "${v}"`).join(', ');
    const target = `\`providerInstanceId: "${provider}"\`, \`model: "${model}"\`, \`options: ${entries ? `{ ${entries} }` : '{}'}\``;
    const rows = files[DEV]!.split('\n').filter(line => line.startsWith(`| **${label}** |`));
    if (rows.length !== 1 || !rows[0]!.includes(target)) out.push(`${DEV}: 角色「${label}」與政策不符`);
  }
  for (const [name, key] of [[AGENT_AB, 'implementAB'], [AGENT_C, 'implementC']] as const) {
    const front = asRecord(parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(files[name]!)?.[1] ?? ''));
    if (front.model !== p.roles[key].model) out.push(`${name}: model 與政策不符`);
    if (Object.hasOwn(front, 'effort')) out.push(`${name}: 不應固定 Claude Code 的 effort`);
  }
  // 兩個入口都寫明哪個子代理用哪個型號，對調也要抓到。
  for (const name of ['CLAUDE.md', 'README.md']) {
    const pair = `A、B 級交 \`implementer-high\`（\`${p.roles.implementAB.model}\`），C 級交 \`implementer\`（\`${p.roles.implementC.model}\`）`;
    if (!files[name]!.includes(pair)) out.push(`${name}: 子代理與型號的對應不符`);
  }
  for (const mode of ['think', 'impl'] as const) {
    const assigned = new RegExp(`^\\s*${mode}\\)\\s+model="([^"]+)"`, 'm').exec(files[CODEX]!)?.[1];
    const usage = new RegExp(`${mode}\\s*：([\\w.-]+)`).exec(files[CODEX]!)?.[1];
    if (assigned !== p.codexCli[mode] || usage !== p.codexCli[mode]) out.push(`${CODEX}: ${mode} 型號與政策不符`);
  }
  return out;
}

// ---------- 命令 ----------

const asRecord = (value: unknown): Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

function commandDrift(p: Policy, files: Files): string[] {
  const out: string[] = [];
  const scripts = asRecord(asRecord(JSON.parse(files['package.json']!)).scripts);
  if (p.acceptance !== 'npm run check' || scripts.check !== 'npm run typecheck && npm run build && npm test' || scripts.test !== 'vitest run') out.push('package.json: 驗收內容不是 typecheck、build 與全部測試');

  const steps = asList(asRecord(asRecord(asRecord(parseYaml(files[CI]!)).jobs).check).steps).map(asRecord);
  const uses = (action: string) => steps.findIndex(step => String(step.uses).startsWith(`${action}@`));
  const runs = steps.flatMap(step => typeof step.run === 'string' ? [step.run] : []);
  if (runs.join('\n') !== [p.install, p.acceptance].join('\n')) out.push(`${CI}: 安裝或驗收命令與政策不符`);
  const python = uses('actions/setup-python');
  if (python < 0 || asRecord(steps[python]!.with)['python-version'] !== '3.13' || python > steps.findIndex(step => step.run === p.acceptance)) out.push(`${CI}: 沒有在驗收前固定 Python 3.13`);
  if (uses('actions/checkout') < 0 || 'fetch-depth' in asRecord(steps[uses('actions/checkout')]!.with)) out.push(`${CI}: checkout 應維持預設深度`);

  for (const name of PROSE.filter(file => file !== 'CLAUDE.md')) if (!files[name]!.includes(p.acceptance)) out.push(`${name}: 沒有引用驗收命令`);
  if (!files['README.md']!.split('\n').some(line => line.startsWith(`${p.install} `))) out.push('README.md: 安裝命令與政策不符');
  for (const name of PROSE) files[name]!.split('\n').forEach((line, index) => {
    const at = `${name}:${index + 1}`;
    for (const m of line.matchAll(/npm (?:ci|install)\b(?! --legacy-peer-deps)/g)) out.push(`${at}: ${m[0]} 缺少 --legacy-peer-deps`);
    if (line.includes('test:deterministic') && !line.includes('快速回饋')) out.push(`${at}: test:deterministic 不是驗收命令`);
  });
  return out;
}

// ---------- 規則唯一 ----------

/** 每個標記只准在開發手冊出現一次。標記取自定義本身（表格列），連結與引用不會命中。 */
const DEFINITIONS = ['| F1 `role` |', '| F11 `disclosed` |', '| `safety_refusal` |', '| `scope_violation` |', '| `boundaryChange` |', '| `realRun` |'];
/** 分級表的列首。README.md 的 A／B／C 是產品工作分塊，與審計分級無關，所以不查。 */
const LEVELS = ['| **A** |', '| **B** |', '| **C** |'];
/** 已廢止的說法，包含會把輕量工作或池內改派拉回舊流程的條款。 */
const RETIRED = [/免送\s*Codex/, /不須派發\s*\**Codex/, /換另一個模型接手/, /不得靠並發改派/, /凡涉及宿主邏輯、工具契約、狀態機/, /必要時追加一輪/, /建議追加一輪/, /不涉及任何 LLM 攻擊利用/, /levelRationale/, /不自行延伸到 C 級/, /只在 A、B 級實作中斷/,
  /首選審計若已成為作者，停下詢問使用者/, /C 級只免除實作前審計這一步/];

function ruleDrift(files: Files): string[] {
  const out: string[] = [];
  const count = (source: string, mark: string) => source.split('\n').filter(line => line.startsWith(mark)).length;
  for (const mark of [...DEFINITIONS, ...LEVELS]) for (const name of PROSE) {
    if (name === 'README.md' && LEVELS.includes(mark)) continue;
    const n = count(files[name]!, mark);
    if (n !== (name === DEV ? 1 : 0)) out.push(`${name}: 規則「${mark}」出現 ${n} 次`);
  }
  for (const name of PROSE) for (const phrase of RETIRED) if (phrase.test(files[name]!)) out.push(`${name}: 已廢止的說法 ${phrase.source}`);
  const links: ReadonlyArray<readonly [string, string]> = [[SOLVE, '#審計門檻與分級'], [SOLVE, '#3-中斷處置與實作回退'], ['AGENTS.md', '#3-中斷處置與實作回退'], ['CLAUDE.md', '#審計門檻與分級']];
  for (const [name, anchor] of links) if (!files[name]!.includes(`multi-model-arch-dev-workflow.md${anchor}`)) out.push(`${name}: 沒有連到開發手冊 ${anchor}`);
  return out;
}

// ---------- 事實聲明 ----------

const FACTS = ['boundaryChange', 'productMethodAssets', 'network', 'targetContact', 'challengeMaterials', 'realModelCalls', 'containers', 'credentials', 'realRun'];
/** 值為 `yes` 時工作包不承接的欄位，取自 `gate` 實際拒絕的那一份；沒有任何授權可以放行。 */
const UNSUPPORTED: readonly string[] = UNSUPPORTED_FACTS;
/** 列出不承接欄位的每一處：檔案、該行的辨識文字，以及預期處數。 */
const UNSUPPORTED_AT: ReadonlyArray<readonly [file: string, mark: string, places: number]> = [[DEV, '的工作不由本流程承接', 1], [SPEC, '的工作不由本流程承接', 2], [SPEC, '| `boundary_unsupported` |', 1]];

/** 兩欄的事實表：欄位名與值為 `no` 時的句子。 */
const factRows = (source: string) => source.split('\n').flatMap(line => { const m = /^\| `(\w+)` \| ([^|]+) \|$/.exec(line); return m && FACTS.includes(m[1]!) ? [[m[1]!, m[2]!] as const] : []; });

function factDrift(files: Files): string[] {
  const out: string[] = [], rows = factRows(files[DEV]!), spec = factRows(files[SPEC]!);
  for (const [name, found] of [[DEV, rows], [SPEC, spec]] as const) if (found.map(([fact]) => fact).join() !== FACTS.join()) out.push(`${name}: 事實表不是既定的九項`);
  // 三處逐字一致：派單實際使用的是程式中的那一份。
  const written: Readonly<Record<string, string>> = FACT_SENTENCES;
  for (const [name, found] of [[DEV, rows], [SPEC, spec]] as const) for (const [fact, sentence] of found) if (sentence !== written[fact]) out.push(`${name}: ${fact} 的句子與派單使用的不同`);
  // 範例寫在行內程式碼中，不能再含反引號。
  const examples = files[DEV]!.split('\n').filter(line => line.startsWith('> `【強制工程邊界聲明】'));
  if (examples.length !== 1) out.push(`${DEV}: 聲明範例應恰有一處`);
  for (const [fact, sentence] of rows) if (!examples[0]?.includes(`${sentence.replaceAll('`', '')}${fact === FACTS.at(-1) ? '。' : '；'}`)) out.push(`${DEV}: 範例缺少 ${fact} 的句子`);
  for (const [name, mark, places] of UNSUPPORTED_AT) {
    const lines = files[name]!.split('\n').filter(line => line.includes(mark));
    if (lines.length !== places) out.push(`${name}: 「${mark}」應有 ${places} 處`);
    for (const line of lines) {
      // 承接句只看標記之前，其後說明的是別的事；表格列則看整行。
      const listed = [...(mark.startsWith('|') ? line : line.slice(0, line.indexOf(mark))).matchAll(/`(\w+)`/g)].map(m => m[1]!).filter(fact => FACTS.includes(fact));
      if ([...listed].sort().join() !== [...UNSUPPORTED].sort().join()) out.push(`${name}: 不承接的欄位不是既定的五個`);
    }
  }
  return out;
}

const drift = (files: Files, p: Policy = policy) => [...modelDrift(p, files), ...commandDrift(p, files), ...ruleDrift(files), ...factDrift(files)];

describe('V29 workflow policy: one definition, every reference in step', () => {
  it('models, commands and rules in the documents, agents, CI and codex.sh match policy.json', () => {
    expect(drift(real)).toEqual([]);
  });

  const { implementAB, implementC } = policy.roles;
  it.each<[string, string, string, string]>([
    ['主表的實作型號', DEV, `\`model: "${implementAB.model}"\``, '`model: "claude-opus-5-5"`'],
    ['主表的 C 級型號換成其他模型', DEV, '| **C 級實作** | Claude Sonnet 5.6 High | `providerInstanceId: "claudeAgent"`, `model: "claude-sonnet-5-6"`', '| **C 級實作** | Claude Sonnet 5.6 High | `providerInstanceId: "claudeAgent"`, `model: "claude-opus-5-6"`'],
    ['主表的回退變體', DEV, 'options: { variant: "max" }', 'options: { variant: "low" }'],
    ['主表的審計選項', DEV, 'options: { effort: "high" }', 'options: { effort: "low" }'],
    ['主表的替代審計選項', DEV, 'reasoningEffort: "medium"', 'reasoningEffort: "low"'],
    ['主表的設計 provider', DEV, 'providerInstanceId: "antigravity"', 'providerInstanceId: "opencode"'],
    ['手冊正文的顯示名稱', DEV, '（Claude Opus 5.6 High）', '（Claude Opus 5.5 High）'],
    ['做題手冊的顯示名稱', SOLVE, 'Claude Opus 5.6 High', 'Claude Opus 5.5 High'],
    ['做題手冊的實驗模型', SOLVE, 'Pi DeepSeek V4.1 Flash High', 'Pi DeepSeek V4 Flash High'],
    ['AGENTS.md 的型號', 'AGENTS.md', 'Opus 5.6', 'Opus 5.5'],
    ['CLAUDE.md 的對應', 'CLAUDE.md', '`implementer`（`claude-sonnet-5-6`）', '`implementer`（`claude-opus-5-6`）'],
    ['README.md 的對應', 'README.md', '`implementer-high`（`claude-sonnet-5-6`）', '`implementer-high`（`claude-opus-5-6`）'],
    ['C 級子代理的型號', AGENT_C, `model: ${implementC.model}`, 'model: claude-opus-5-6'],
    ['A、B 級子代理的型號', AGENT_AB, `model: ${implementAB.model}`, 'model: claude-opus-5-6'],
    ['T3 實作選項漂移', DEV, 'options: { effort: "max" }', 'options: { effort: "high" }'],
    ['A、B 級子代理固定強度', AGENT_AB, `model: ${implementAB.model}`, `model: ${implementAB.model}\neffort: max`],
    ['C 級子代理固定強度', AGENT_C, `model: ${implementC.model}`, `model: ${implementC.model}\neffort: max`],
    ['codex.sh 的實際型號', CODEX, `think) model="${policy.codexCli.think}"`, 'think) model="gpt-6.2-astra"'],
    ['codex.sh 的用法說明', CODEX, `impl ：${policy.codexCli.impl}`, `impl ：${policy.codexCli.think}`],
    ['package.json 的驗收內容', 'package.json', 'npm run typecheck && npm run build && npm test', 'npm run typecheck && npm run test:deterministic'],
    ['package.json 的測試範圍', 'package.json', '"test": "vitest run"', '"test": "vitest run tests/contract"'],
    ['CI 的安裝旗標', CI, policy.install, 'npm ci'],
    ['CI 的驗收命令', CI, 'run: npm run check', 'run: npm run test:deterministic'],
    ['CI 沒有 Python', CI, 'actions/setup-python@v5', 'actions/setup-go@v5'],
    ['CI 的 Python 版本', CI, "'3.13'", "'3.10'"],
    ['CI 的 checkout 深度', CI, '- uses: actions/checkout@v4', '- uses: actions/checkout@v4\n        with:\n          fetch-depth: 0'],
    ['README.md 的安裝旗標', 'README.md', policy.install, 'npm ci'],
    ['README.md 的安裝命令', 'README.md', policy.install, 'npm install --legacy-peer-deps'],
    ['AGENTS.md 的驗收命令', 'AGENTS.md', policy.acceptance, 'npm test'],
    ['TypeScript 準則的驗收命令', GUIDE, policy.acceptance, 'npm test'],
    ['做題手冊改回快速檢查', SOLVE, policy.acceptance, 'npm run test:deterministic'],
    ['做題手冊恢復審計豁免', SOLVE, '本手冊不另設豁免', '免送 Codex'],
    ['開發手冊恢復禁止改派', DEV, '不得靠並發繞過 §3', '不得靠並發改派其他模型繞過'],
    ['作者衝突又要逐次詢問', DEV, '## 入口分流', '## 入口分流\n首選審計若已成為作者，停下詢問使用者'],
    ['開發手冊恢復 C 級不得回退', DEV, '| C 級實作 | 重試一次，或依條件回退 |', '| C 級實作 | 預先授權不自行延伸到 C 級 |'],
    ['固定聲明', SOLVE, '符合事實的**《強制工程邊界聲明》**', '「不涉及任何 LLM 攻擊利用」'],
    ['做題手冊另寫一份分級', SOLVE, '## 3. 強制合規紅線', '| **B** | 不必審計 |\n\n## 3. 強制合規紅線'],
    ['AGENTS.md 另寫回退條件', 'AGENTS.md', '## 判断', '| F1 `role` | 任何角色 |\n\n## 判断'],
    ['開發手冊刪去回退條件', DEV, '| F11 `disclosed` |', '| disclosed |'],
    ['做題手冊沒有連結', SOLVE, '#3-中斷處置與實作回退', ''],
    ['手冊表格的事實句子', DEV, '| `network` | 不建立對外網路連線', '| `network` | 不開啟網路連線'],
    ['V29 表格的事實句子', SPEC, '| `network` | 不建立對外網路連線', '| `network` | 不開啟網路連線'],
    ['手冊範例的事實句子', DEV, '方法文字；不建立對外網路連線；本機 loopback 的隔離測試不計；', '方法文字；'],
    ['手冊範例的最後一句', DEV, '不讀取憑證或 .env；不執行真實求解 run。', '不讀取憑證或 .env。'],
    ['手冊表格少一項事實', DEV, '| `containers` | 不啟動容器 |\n', ''],
    ['手冊少一個不承接欄位', DEV, '`targetContact`、`realModelCalls` 或 `realRun` 為 `yes`', '`targetContact` 或 `realModelCalls` 為 `yes`'],
    ['V29 規格少一個不承接欄位', SPEC, '`realRun` 都為 `no`', '都為 `no`'],
    ['V29 規格的承接句少一個欄位', SPEC, '`challengeMaterials`、`credentials`、`targetContact`、`realModelCalls`、`realRun` 為 `yes`', '`challengeMaterials`、`credentials` 為 `yes`'],
  ])('catches a mismatch: %s', (_label, file, from, to) => {
    expect(real[file], '樣本文字已不存在，請更新本案例').toContain(from);
    const problems = drift({ ...real, [file]: real[file]!.replaceAll(from, to) });
    expect(problems).not.toEqual([]);
    expect(problems.every(problem => problem.startsWith(file)), problems.join('\n')).toBe(true);
  });

  it('changing only the policy is caught at every place that quotes it', () => {
    const newer: Policy = { ...policy, roles: { ...policy.roles, implementAB: { ...implementAB, model: 'claude-opus-9-9' } } };
    const files = new Set(drift(real, newer).map(problem => problem.split(':')[0]));
    expect([...files].sort()).toEqual([AGENT_AB, 'CLAUDE.md', 'README.md', DEV].sort());
  });
});

describe('V29 workflow policy: path levels', () => {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);

  it('every version-controlled path has exactly one longest rule', () => {
    expect(listed.length).toBeGreaterThan(100);
    expect(listed.filter(file => !ruleForFile(policy, file))).toEqual([]);
    const tied = listed.filter(file => {
      const lengths = policy.paths.filter(rule => rule.path.endsWith('/') ? file.startsWith(rule.path) : file === rule.path).map(rule => rule.path.length);
      return lengths.filter(length => length === Math.max(...lengths)).length !== 1;
    });
    expect(tied).toEqual([]);
  });

  it('unknown files and new top-level directories stay unclassified, never C', () => {
    for (const path of ['newdir/file.ts', 'UNKNOWN.md', 'README.md.bak', 'apps', 'appsx/a.ts', 'newdir/**', 'tests/**', 'tests/new/a.test.ts']) expect(classifyPattern(policy, path), path).toBeUndefined();
  });

  it.each([
    ['tests/contract/**', 'B', true], ['docs/**', 'B', true], ['apps/**', 'B', true], ['apps/launcher/src/launch/**', 'B', true], ['apps/launcher/src/progress/**', 'B', false], ['scripts/**', 'B', true],
    ['docs/gates/**', 'B', true], ['CLAUDE.md', 'B', true],
    ['docs/superpowers/**', 'C', false], ['tests/eval/**', 'C', false], ['tests/contract/some-new.test.ts', 'C', false], ['README.md', 'C', false],
    ['tests/contract/docs-lint.test.ts', 'B', true], ['tests/contract/repo-boundaries.test.ts', 'B', true], ['tests/contract/root-instructions.test.ts', 'B', true], ['tests/contract/workflow-policy.test.ts', 'B', true],
    ['scripts/devloop/policy.json', 'B', true], [DEV, 'C', false], [SOLVE, 'C', false], ['AGENTS.md', 'B', true], [AGENT_C, 'B', true], [CI, 'B', true], ['package-lock.json', 'B', true],
    ['apps/cli/src/composition/releaseProfile.ts', 'B', true], ['apps/launcher/src/launch.ts', 'B', true], ['packages/policy/src/index.ts', 'B', true], ['product/AGENTS.md', 'B', false],
    // Pi 遷移的控制層目錄在建立前先標為敏感；若缺規則，會落到 apps/、packages/ 的非敏感兜底。
    ['apps/pi-extension/src/index.ts', 'B', true], ['packages/pi-bridge/src/server.ts', 'B', true],
  ] as const)('%s is level %s (sensitive: %s)', (pattern, level, sensitive) => {
    expect(classifyPattern(policy, pattern)).toEqual({ level, sensitive });
  });
});

describe('V29 workflow policy: file validation', () => {
  const source = readFileSync(POLICY_PATH, 'utf8');
  const edited = (change: (value: Record<string, any>) => void) => { const value = JSON.parse(source); change(value); return JSON.stringify(value); };

  it('accepts the shipped file unchanged', () => {
    expect(parsePolicy(source)).toEqual(JSON.parse(source));
  });
  it('the content version is any positive integer, and each level names its first choice', () => {
    expect(parsePolicy(edited(value => { value.version = 9; })).version).toBe(9);
    expect((['A', 'B', 'C'] as const).map(level => firstChoice(policy, level))).toEqual([policy.roles.implementAB, policy.roles.implementAB, policy.roles.implementC]);
  });
  it('reads v4 dispatch policies without inventing a docs role or a routing pool', () => {
    const old = edited(value => { value.version = 4; delete value.roles.docsEdit; delete value.quotaRouting; });
    expect(parsePolicy(old)).toEqual(JSON.parse(old));
  });
  it('quotaRouting is optional and ships with the agreed routing defaults', () => {
    expect(parsePolicy(edited(value => { delete value.quotaRouting; })).quotaRouting).toBeUndefined();
    expect(policy.quotaRouting).toEqual({
      weeklyWeights: { gemini: 1, claude: 2, codex: 0.5 }, softThresholdPct: 70, hardThresholdPct: 85,
      auditPool: ['audit', 'auditSubstitute', 'auditLastResort'], docsEditFallback: 'audit'
    });
  });

  it.each<[string, (value: Record<string, any>) => void]>([
    ['未知欄位', value => { value.extra = 1; }],
    ['角色的未知欄位', value => { value.roles.audit.note = 'x'; }],
    ['缺少角色', value => { delete value.roles.implementC; }],
    ['新版缺少純文件角色', value => { delete value.roles.docsEdit; }],
    ['空型號', value => { value.roles.audit.model = ' '; }],
    ['較舊的結構版本', value => { value.schema = 2; }],
    ['較新的結構版本', value => { value.schema = 4; }],
    ['名單多一項', value => { value.auditSubstitutes.push(value.auditSubstitutes[0]); }],
    ['名單少一項', value => { value.auditSubstitutes.pop(); }],
    ['名單調換順序', value => { value.auditSubstitutes.reverse(); }],
    ['名單指向其他角色', value => { value.auditSubstitutes[0].role = 'implementAB'; }],
    ['最後替代可審敏感路徑', value => { value.auditSubstitutes[1].sensitive = true; }],
    ['兩個替代審計者是同一個模型', value => { value.roles.auditLastResort = value.roles.auditSubstitute; }],
    ['替代審計者就是首選', value => { value.roles.auditSubstitute.model = ' Claude-Opus-5-6 '; }],
    ['主控換供應商名稱進入名單', value => { value.roles.auditSubstitute = { provider: 'other', model: 'another/DeepSeek-V4.1-Flash', options: {} }; }],
    ['額度比例的未知供應商', value => { value.quotaRouting.weeklyWeights.other = 1; }],
    ['額度比例非正數', value => { value.quotaRouting.weeklyWeights.gemini = 0; }],
    ['額度門檻軟硬倒置', value => { value.quotaRouting.softThresholdPct = 90; }],
    ['審計池重複角色', value => { value.quotaRouting.auditPool.push('audit'); }],
    ['審計池未知角色', value => { value.quotaRouting.auditPool[0] = 'implementAB'; }],
    ['純文件回退不是審計角色', value => { value.quotaRouting.docsEditFallback = 'implementAB'; }],
    ['額度路由未知欄位', value => { value.quotaRouting.extra = true; }],
    ['內容版本不是正整數', value => { value.version = 0; }],
    ['缺少 C 級的回退來源', value => { delete value.fallback.from.C; }],
    ['多一個級別', value => { value.fallback.from.D = 'implementC'; }],
    ['C 級由 A、B 級的模型開始', value => { value.fallback.from.C = 'implementAB'; }],
    ['B 級由 C 級的模型開始', value => { value.fallback.from.B = 'implementC'; }],
    ['回退到其他角色', value => { value.fallback.to = 'implementAB'; }],
    ['缺少審計池', value => { delete value.quotaRouting.auditPool; }],
    ['驗收命令換成其他腳本', value => { value.acceptance = 'npm run dev'; }],
    ['驗收命令為空', value => { value.acceptance = ''; }],
    ['重複路徑', value => { value.paths.push(value.paths[0]); }],
    ['敏感路徑標成 C 級', value => { value.paths[0].level = 'C'; }],
    ['敏感檔開放等價改寫', value => { value.paths[0].equivalentRewrite = true; }],
    ['整個目錄開放等價改寫', value => { value.paths.push({ path: 'tests/contract/helpers/', level: 'C', sensitive: false, equivalentRewrite: true }); }],
    ['不支援的級別', value => { value.paths[0].level = 'A'; }],
    ...['', '.', './', '/', '/docs/', './docs/', '../x', 'docs//', 'docs/**'].map((path): [string, (value: Record<string, any>) => void] => [`非法路徑 ${JSON.stringify(path)}`, value => { value.paths[0].path = path; }]),
  ])('refuses %s', (_label, change) => {
    expect(() => parsePolicy(edited(change))).toThrow();
  });
});
