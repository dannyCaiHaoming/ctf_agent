import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { digestOf, sha256, specDigest } from '../../../scripts/devloop/digest.js';
import { authorsBefore, boundaryClear, gate, lastAudit, scopeSensitive, type Facts } from '../../../scripts/devloop/gate.js';
import { execute } from '../../../scripts/devloop/main.js';
import { loadPolicy } from '../../../scripts/devloop/policy.js';
import { designOf, WorkRecord, type Audit, type Call, type FactName, type Signal, type State } from '../../../scripts/devloop/record.js';
import { useTempCleanup } from '../../helpers/temp-cleanup.js';

// devloop 各測試檔共用的合成紀錄、帳本與臨時倉庫。標題、呼叫與路徑全是合成值；不讀寫真實的工作包目錄。
export const HERE = dirname(fileURLToPath(import.meta.url)), REPO = resolve(HERE, '../../..'), FIXTURES = join(HERE, 'devloop-fixtures');
export const temp = useTempCleanup();
export const policy = loadPolicy();
export const NOW = new Date('2026-12-28T00:00:00Z');
export const SPEC_PATH = 'docs/superpowers/specs/example.md';

// ---------- 合成紀錄 ----------

export const h = sha256;
export type Marks = Record<string, string>;
/** 案例檔中的 `<名稱>` 換成該名稱的 SHA-256，或測試指定的實際值。 */
export function part(name: string, marks: Marks = {}): Record<string, unknown> {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8').replace(/"<([a-z0-9-]+)>"/g, (_, key: string) => JSON.stringify(marks[key] ?? (key === 'commit' ? h(key).slice(0, 40) : h(key)))));
}
export const LAYERS = { initial: ['initial'], brief: ['initial', 'brief'], full: ['initial', 'full'], blocked: ['initial', 'full', 'blocked'], accepted: ['initial', 'full', 'accepted'], observe: ['initial', 'observe'] } as const;
export type Case = keyof typeof LAYERS;
/** 每一層整欄取代前一層，不是合併修補：null 在這裡是值。 */
export function record(name: Case, marks: Marks = {}): WorkRecord {
  const layers = LAYERS[name], merge = (m: Marks) => Object.assign({}, ...layers.map(layer => part(layer, m))) as WorkRecord;
  const first = merge(marks);
  return merge({ ...(first.scope ? { scope: digestOf(first.scope) } : {}), design: digestOf(designOf(first)), ...marks });
}
export type Edit<T = WorkRecord> = (value: T) => void;
type Dispatch = Call['dispatch'];
const pinned = new WeakMap<Call, Partial<Dispatch>>();
/** 指定派單快照中的欄位；其餘仍由 `sync` 推算。要測的正是這些欄位時才用。 */
export const pin = (c: Call, over: Partial<Dispatch>): Call => { pinned.set(c, { ...pinned.get(c), ...over }); return c; };
/** 依案例的其餘內容推算每筆呼叫的派單快照，讓每個案例仍只有一個變因。`before` 是修改前的根源結論摘要。 */
export function sync(r: WorkRecord, before = digestOf(designOf(r))): WorkRecord {
  const now = digestOf(designOf(r)), levelA = r.level === 'A' || (r.scope !== null && (['boundaryChange', 'network', 'containers'] as const).some(name => r.scope!.facts[name] === 'yes'));
  for (const x of [...r.audits, ...r.calls]) if (x.designDigest === before) x.designDigest = now;
  for (const c of r.calls) {
    const implement = c.role === 'implement', bound = r.authorizations.filter(a => a.kind === 'boundary_change' && c.specDigest !== null && a.binds.specDigest === c.specDigest && a.binds.scopeDigest === c.scopeDigest && a.at <= c.startedAt);
    c.dispatch = {
      historyLength: Math.max(1, r.history.filter(x => x.at <= c.startedAt).length), specPath: c.specDigest === null ? null : r.spec?.path ?? SPEC_PATH, promptDigest: h('prompt'),
      level: r.level, scopeSensitive: r.scope !== null && scopeSensitive(policy, r.scope), boundaryClear: r.scope === null || boundaryClear(policy, r.scope), auditRequired: implement && r.level !== 'C' && !(r.level === 'B' && c.specDigest === null),
      audit: implement ? lastAudit(r, 'design', c.seq)?.id ?? null : null, confirms: r.audits.find(a => a.callSeq === c.seq)?.confirms ?? null, auditAuthorization: null,
      boundaryAuthorization: levelA && c.role !== 'design' ? bound.at(-1)?.id ?? null : null, fallbackAuthorizations: [], ...pinned.get(c)
    };
  }
  return r;
}
/** 案例預設審計與派單都看過修改後的內容：仍帶著原 `designDigest` 的審計與呼叫跟著更新。要測之後才改，另行修改結果。 */
export const edited = (name: Case, edit: Edit): WorkRecord => {
  const value = record(name), before = digestOf(designOf(value));
  edit(value);
  return sync(value, before);
};
/** 把事實改為 `yes`，並附上必要的實際內容。 */
export const yes = (r: WorkRecord, ...names: FactName[]) => { for (const fact of names) { r.scope!.facts[fact] = 'yes'; r.scope!.factDetails.push({ fact, detail: '合成內容' }); } };
export const codesOf = (value: unknown): string[] => { const parsed = WorkRecord.safeParse(value); return parsed.success ? [] : parsed.error.issues.map(issue => issue.message); };
export const at = (minute: number) => `2026-12-26T00:${String(minute).padStart(2, '0')}:00Z`;
export const moved = (r: WorkRecord, minute: number, ...states: State[]) => { for (const to of states) { r.history.push({ at: at(minute), from: r.state, to, reason: '合成' }); r.state = to; } };
export const SPEC = h('spec'), POLICY = h('policy');

export type Authorization = WorkRecord['authorizations'][number];
export const authorization = (r: WorkRecord, kind: Authorization['kind'], over: Partial<Omit<Authorization, 'binds'>> & { binds?: Partial<Authorization['binds']> } = {}): Authorization => ({
  id: 1, kind, at: at(kind === 'boundary_change' ? 2 : 6), grantedBy: 'user', evidence: '使用者確認', covers: kind === 'fallback' ? ['boundary'] : [], consumedAt: null,
  run: kind === 'real_run' ? { purpose: '驗證', object: '合成對象', environment: '本機', provider: 'synthetic', model: 'synthetic', tokenBudget: 1, maxRuns: 1 } : null, substitute: null, ...over,
  binds: { workPackage: r.id, specDigest: r.spec?.digest ?? null, scopeDigest: digestOf(r.scope), callSeq: kind === 'fallback' ? 2 : null, ...over.binds }
});

// ---------- 審計 ----------

export const finding = (disposition: Audit['findings'][number]['disposition'], over: Partial<Audit['findings'][number]> = {}): Audit['findings'][number] =>
  ({ id: 'B1', severity: 'blocker', ref: 'scope', claim: '合成', disposition, reason: ['rejected', 'deferred'].includes(disposition) ? '理由' : null, ...over });
/** 手寫的審計照工具收錄時的方式補上先前的實作者與已知作者；預設為最後一筆。 */
export const credit = (r: WorkRecord, id = r.audits.length) => {
  const audit = r.audits[id - 1]!;
  audit.authors = [...new Set([...audit.authors, ...authorsBefore(r, audit.callSeq).map(a => a.model)])];
};
/** 第二筆起各有自己的審計呼叫：重用同一次呼叫不是有效紀錄。 */
export const audits = (r: WorkRecord, ...list: Array<Partial<Audit>>) => {
  const first = r.audits[0]!;
  r.audits = list.map((over, i) => ({ ...first, id: i + 1, callSeq: i === 0 ? first.callSeq : auditCall(r).seq, ...over }));
  list.forEach((over, i) => { if (i > 0 && !over.authors) credit(r, i + 1); });
};

// ---------- 帳本 ----------

export type Event = Signal['events'][number];
export type Effect = Extract<Event, { type: 'patch' }>['effect'];
export const SIG = 'SIG-synthetic-gap', WP1 = 'WP-20261226-01', WP2 = 'WP-20261226-02';
export const patch = (key: string, order: number, effect: Effect = 'adds_visibility', workPackage: string | null = null): Event => ({ type: 'patch', key, order, at: '2026-12-24', workPackage, commits: [], effect, summary: '合成' });
export const run = (productCommit = 'a'.repeat(40)) => ({ date: '2026-12-25', productCommit, ordinal: 1, configDigest: null, source: 'control-audit.json' as const, fields: ['op'] });
export const exposure = (key: string, order: number, patchKeys: string[], eligible: number, recurred: number, commit?: string): Event => ({ type: 'exposure', key, order, at: '2026-12-25', patchKeys, eligible, recurred, runs: eligible ? [run(commit)] : [] });
export const review = (key: string, order: number, workPackage: string, refs: string[] | null): Event => ({ type: 'review', key, order, at: '2026-12-25', workPackage, class: 'design_direction', newEvidence: refs && { text: '合成', refs } });
export const signal = (...events: Event[]): Signal => ({ schema: 1, id: SIG, title: '合成', definition: { signal: '合成', denominator: '合成' }, events });
export const V1 = patch('V1/a', 10), V2 = patch('V2/b', 20);
/** 完整審查的案例在帳本中應有的事件。 */
export const reviewed = (...events: Event[]) => signal(review(`${WP1}/review-1`, 1, WP1, null), ...events);
/** 同上，但結論取自紀錄本身；供改動了 `newEvidence` 的案例使用。 */
export const reviewedAs = (r: WorkRecord, ledger: Signal): Signal => r.root?.mode !== 'full' ? ledger
  : { ...ledger, events: [{ type: 'review', key: `${WP1}/review-1`, order: 1, at: '2026-12-25', workPackage: WP1, class: r.root.class, newEvidence: r.root.newEvidence }, ...ledger.events] };

// ---------- gate ----------

export function facts(over: Partial<Facts> = {}, ledger: Signal = reviewed(V1)): Facts {
  return {
    policy, policyDigest: POLICY, policies: new Map([[POLICY, policy], [h('policy-2'), policy]]), landedContent: () => ({ digest: h('tree-1') }), specDigest: SPEC, baseAncestry: 'yes', containsLanded: () => 'yes', signals: new Map([[SIG, ledger]]), committedEvents: new Map(), committed: null, others: [],
    workspace: { acceptance: h('tree-1'), own: ['apps/launcher/src/workbook.ts'], baselineChanged: [], testsReduced: [] }, ...over
  };
}
/** 結構必須先通過：gate 只處理有效紀錄，案例若本身無效就沒有測到 gate。 */
export function check(r: WorkRecord, f: Facts = facts(), entering = true): string[] {
  expect(codesOf(r), '案例本身不是有效紀錄').toEqual([]);
  return gate(r, f, entering).map(problem => problem.at === undefined ? problem.code : `${problem.code}:${problem.at}`);
}
/** 依需要把驗收完成的案例退回較早的狀態；history 只保留到該狀態。 */
export function until(state: State, edit: Edit = () => {}): WorkRecord {
  return edited('accepted', r => {
    r.history = r.history.slice(0, r.history.findIndex(x => x.to === state) + 1);
    r.state = state;
    edit(r);
  });
}
/** 接在最後一筆呼叫之後，不重疊；同一秒交接是合法的。 */
export function append(r: WorkRecord, like: Call, over: Partial<Call>): Call {
  const startedAt = [at(6), r.calls.at(-1)!.endedAt ?? at(6)].sort().at(-1)!, next = { ...structuredClone(like), seq: r.calls.length + 1, startedAt, endedAt: [at(7), startedAt].sort().at(-1)!, ...over };
  r.calls.push(next);
  return next;
}
export const call = (r: WorkRecord, over: Partial<Call>) => append(r, r.calls.find(c => c.role === 'implement')!, over);
export const auditCall = (r: WorkRecord, over: Partial<Call> = {}) => append(r, r.calls.find(c => c.role === 'audit')!, over);

// ---------- 臨時倉庫 ----------

export const GIT_ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
export const git = (repo: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=synthetic', '-c', 'user.email=synthetic@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8', env: GIT_ENV }).trim();
export const put = (repo: string, path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
export const WORKBOOK = 'apps/launcher/src/workbook.ts', RECORD = `docs/superpowers/work/${WP1}.json`, LEDGER = `docs/superpowers/work/signals/${SIG}.json`;
/** 題名來源的合成版本：寫入與派單都要先讀得到名單，否則一律拒絕。 */
export const CHALLENGE = 'zebra-lantern', NAME_FILES: Record<string, string> = {
  'docs/local-challenges.md': ['# 合成題目', '', '| 題目 | 映像 | 類別 | 端口 | 狀態 | 記錄 |', '| --- | --- | --- | --- | --- | --- |', '| quartz_harbor | `x` | misc | 1 | 未跑 | 無 |', '',
    '| 題目（`alibabactf-` 之後） | 難度 | 服務:端口 | 首次跑 | 首次解出 | 狀態 | 記錄 |', '| --- | --- | --- | --- | --- | --- | --- |', `| 1001-misc-${CHALLENGE} | 1 | x:1 | 無 | 無 | 未跑 | 甲\\|乙 |`, '| `1002-web-orb`（說明） | 1 | x:1 | 無 | 無 | 未跑 | 無 |', '',
    '| 題目（`alibabactf-` 之後） | 類別 | 難度 | 形態（服務:容器端口） | 備註 |', '| --- | --- | --- | --- | --- |', '| 1003-crypto-velvet-meadow(x) | crypto | 1 | x:1 | 無 |', '| 1004-misc-marble-gate1 至 gate3（3 題） | misc | 1 | x:1 | 無 |', ''].join('\n'),
  'tests/tools/product-assets.test.ts': "const LOCAL_CHALLENGE_NAMES = [\n  'Copper_Finch', 'jade'\n];\n"
};
export const FILES: Record<string, string> = {
  ...NAME_FILES,
  '.gitignore': 'node_modules\n.devloop/\n', 'package.json': '{ "type": "module" }\n', [SPEC_PATH]: '# 合成\n\n**狀態（2026-12-26）：定稿。**\n\n## 1. 規則\n\n正文。\n\n## 2. 實作與驗收結果\n\n無。\n', [WORKBOOK]: 'export const a = 1;\n',
  'tests/contract/workbook.test.ts': 'one\ntwo\n', 'tests/contract/helpers/data.json': '{\n}\n', 'tests/eval/x.test.ts': 'one\ntwo\n', 'docs/other.md': '其他\n', 'docs/gates/old/evidence.txt': 'old\n',
  'vitest.config.ts': 'export default {};\n', 'tsconfig.build.json': '{}\n', 'fixtures/data.txt': 'x\n'
};
export function repository(): string {
  const repo = temp.tempDir('devloop-');
  for (const [path, text] of Object.entries(FILES)) put(repo, path, text);
  cpSync(join(REPO, 'scripts/devloop'), join(repo, 'scripts/devloop'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  return repo;
}
export const devloop = (repo: string, ...argv: string[]) => execute(argv, { root: repo, now: NOW });
export interface Digests { acceptance: string; policy: string; base: NonNullable<WorkRecord['base']>; spec?: string | null; scope?: string | null; design?: string | null; body?: string }
export function digest(repo: string, ...argv: string[]): Digests {
  const result = devloop(repo, 'digest', ...argv);
  expect(result.code, result.lines.join('\n')).toBe(0);
  return JSON.parse(result.lines[0]!) as Digests;
}
export const save = (repo: string, r: WorkRecord) => put(repo, RECORD, JSON.stringify(r, null, 2));
/** 以倉庫實際內容組成紀錄：先擷取基準，再改範圍內的檔案，最後收錄驗收。 */
export function accepted(repo: string, options: { base?: Digests['base']; edit?: Edit; change?: boolean } = {}): WorkRecord {
  const base = options.base ?? digest(repo).base;
  if (options.change !== false) put(repo, WORKBOOK, 'export const a = 2;\n');
  const now = digest(repo), r = record('accepted', { spec: specDigest(readFileSync(join(repo, SPEC_PATH), 'utf8')), policy: now.policy, 'tree-1': now.acceptance });
  r.base = base;
  options.edit?.(r);
  sync(r);
  put(repo, LEDGER, JSON.stringify(reviewed(V1)));
  save(repo, r);
  return r;
}
export const enter = (repo: string, state: State) => devloop(repo, 'gate', WP1, state);

// ---------- 程序 ----------

/** 檔案內容、權限與 index 的完整快照；`.git` 內只看會被唯讀命令意外更新的部分。 */
export function snapshot(dir: string, at = ''): string[] {
  return readdirSync(join(dir, at), { withFileTypes: true }).flatMap(entry => {
    const path = at ? `${at}/${entry.name}` : entry.name, full = join(dir, path);
    if (entry.isSymbolicLink()) return [`${path} -> ${readlinkSync(full)}`];
    return entry.isDirectory() ? [path, ...snapshot(dir, path)] : [`${path} ${lstatSync(full).mode} ${h(readFileSync(full))}`];
  }).sort();
}
export function installed(repo: string, packages: string[] = ['tsx', 'zod', 'esbuild', '@esbuild', 'get-tsconfig', 'resolve-pkg-maps']): string {
  mkdirSync(join(repo, 'node_modules'));
  for (const name of packages) if (existsSync(join(REPO, 'node_modules', name))) symlinkSync(join(REPO, 'node_modules', name), join(repo, 'node_modules', name));
  return repo;
}
export const cli = (repo: string, args: string[], env: Record<string, string> = {}) => {
  const result = spawnSync(process.execPath, [join(repo, 'scripts/devloop/run.mjs'), ...args], { encoding: 'utf8', cwd: temp.tempDir('devloop-cwd-'), env: { PATH: process.env.PATH ?? '', HOME: temp.tempDir('devloop-home-'), ...env } });
  return { code: result.status, out: result.stdout, err: result.stderr };
};
