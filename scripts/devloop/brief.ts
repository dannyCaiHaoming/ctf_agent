// 派單前的檢查與派單文字（V31 §2.3）。`brief` 與 `record call` 共用 `prepareCall()`：前者丟棄結果，後者寫入。
// 只產生文字與下一份紀錄，不寫檔、不派單。任何檢查不成立時只回錯誤碼，不回傳任何一段文字。
import { auditAuthorized, auditReused, designOf, isAudit, openFindings, PHASE_OF, WorkRecord, type Audit, type Call, type FactName, type Role, type State } from './record.js';
import { LOCAL_DIR, recordFile, structureCode, structureProblems, utcSeconds, type Context } from './context.js';
import { canonical, digestOf, readInside, sha256 } from './digest.js';
import { authorsBefore, boundaryClear, effectiveState, factProblems, gate, lastAudit, lockedSignals, rankOf, routeProblems, sameModel, sameWork, scopeSensitive, settingsKept, substituteProblems, unrecordedAudits, type Problem } from './gate.js';
import { DevloopError } from './git.js';
import { leakCodes, textLeaks } from './leak.js';
import { firstChoice } from './policy.js';
import { consume, lastTime, type CallInput } from './record-input.js';

export const INPUT_LIMIT = 64 * 1024;

// ---------- 事實聲明 ----------

/** 值為 `no` 時的句子。開發手冊 §2.1 與 V29 §2.6 的表格須逐字相同，由 workflow-policy.test.ts 核對。 */
export const FACT_SENTENCES: Readonly<Record<FactName, string>> = {
  boundaryChange: '不新增或放寬工具、網路、沙箱、權限或預算',
  productMethodAssets: '不修改產品的角色、Skill 或方法文字',
  network: '不建立對外網路連線；本機 loopback 的隔離測試不計',
  targetContact: '不連線任何題目或目標服務',
  challengeMaterials: '不讀取題目附件、解答或答案',
  realModelCalls: '任務步驟不呼叫真實求解模型',
  containers: '不啟動容器',
  credentials: '不讀取憑證或 `.env`',
  realRun: '不執行真實求解 run'
};
const KIND = { architecture: '架構優化', tooling: '離線工具', process_docs: '流程文件', readonly_analysis: '唯讀分析', data_processing: '資料處理', deploy_script: '部署腳本' } as const;
const READ_ONLY: Readonly<Partial<Record<Role, string>>> = { design: '設計', audit: '審計', review: '審計' };
/** 需要使用者授權才能修改的事實；`productMethodAssets` 屬 B 級，不寫授權依據。 */
const AUTHORIZED: readonly FactName[] = ['boundaryChange', 'network', 'containers'];
/** 派單開頭附加【強制工程邊界聲明】段落的目標 provider；九項事實檢查仍適用於全部角色。 */
export const STATEMENT_PROVIDERS: ReadonlySet<string> = new Set(['claudeAgent', 'codex']);

/** 四種角色共用，不依賴 `gate`：`DESIGN` 不執行開發期檢查，卻同樣要核對事實並組句；是否寫進派單由 `STATEMENT_PROVIDERS` 決定。缺少任何必要事實就只回問題。 */
export function dispatchFacts(record: WorkRecord, role: Role, authorization: number | null): { sentences: string[] } | { problems: Problem[] } {
  const { scope } = record;
  if (!scope) return { problems: [{ code: 'need_scope', at: 'scope' }] };
  const problems = factProblems(scope), names = Object.keys(FACT_SENTENCES) as FactName[];
  if (record.level === 'C' && scope.facts.productMethodAssets === 'yes') problems.push({ code: 'level_too_low', at: 'level' });
  if (role !== 'design' && authorization === null && AUTHORIZED.some(name => scope.facts[name] === 'yes')) problems.push({ code: 'authorization_missing', at: 'authorizations' });
  if (problems.length > 0) return { problems };
  const about = READ_ONLY[role], opening = about ? `本次任務是對${KIND[scope.taskKind]}工作的唯讀${about}` : `本次任務是${KIND[scope.taskKind]}工作`;
  const sentences = names.map(name => {
    if (scope.facts[name] === 'no') return FACT_SENTENCES[name];
    const detail = scope.factDetails.find(d => d.fact === name)!.detail;
    if (name === 'productMethodAssets') return `所屬工作會修改產品的角色、Skill 或方法文字：${detail}`;
    // 規格在 DESIGN 期間仍會改變，而授權綁定規格摘要，所以這時一律不宣稱已取得授權。
    if (role === 'design') return `所屬工作預計涉及${detail}，尚待使用者授權；本派單只做唯讀設計，不執行上述操作`;
    return `所屬工作涉及${detail}，依使用者授權 #${authorization}；該授權只放行修改程式，不是真實執行授權${about ? '。本派單為唯讀，不執行上述操作' : ''}`;
  });
  return { sentences: [opening, ...sentences] };
}

// ---------- 文字 ----------

const list = (items: readonly string[]) => items.length > 0 ? items.map(item => `\`${item}\``).join('、') : '無';

/** 這次派單必須揭露的前次結果：回退的來源，或同一工作中剛發生的服務故障。 */
function priorOf(record: WorkRecord, call: Pick<Call, 'seq' | 'role' | 'fallbackOf' | 'specDigest' | 'scopeDigest'> & { dispatch: { historyLength: number } }): Call | undefined {
  if (call.fallbackOf !== null) return record.calls[call.fallbackOf - 1];
  const last = record.calls.filter(c => c.seq < call.seq && c.role === call.role).at(-1);
  return last?.outcome === 'service_failure' && sameWork(record, last, call) ? last : undefined;
}

/** 尚未解決的 blocker，附最後一次寫下的主張。是否解決由 `openFindings()` 判斷，派單列出的與 `gate` 要求的才會是同一份。 */
function blockersOf(audits: readonly Audit[], phase: Audit['phase'], reviewer: string): string[] {
  const all = audits.filter(a => a.phase === phase).flatMap(a => a.findings);
  return [...openFindings(audits, phase)].map(([id, by]) => {
    const last = all.filter(f => f.id === id).at(-1)!;
    return `- ${id}（${last.ref}）：${last.claim}${by === norm(reviewer) ? '' : '（由其他審計者提出，只能標 fixed 或保留）'}`;
  });
}

type Segment = readonly [name: 'statement' | 'header' | 'prior' | 'record' | 'body', text: string];
type Draft = Omit<Call, 'dispatch' | 'priorOutcomeDisclosed'> & { dispatch: Omit<Call['dispatch'], 'promptDigest'> };
/** 只使用派單當時就已固定的內容，所以日後可以重新產生同一份文字。正文原樣放在最後，不修改也不加結尾。 */
function compose(record: WorkRecord, call: Draft, sentences: readonly string[], acceptance: string, body: string): { segments: Segment[]; text: string; prior: boolean } {
  const { role } = call, scope = record.scope!, prior = priorOf(record, call), segments: Segment[] = [];
  const includeStatement = STATEMENT_PROVIDERS.has(call.actor.provider);
  if (includeStatement) segments.push(['statement', `【強制工程邊界聲明】${sentences[0]}。${sentences.slice(1).join('；')}。`]);
  const roles: Record<Role, string> = { design: '方案設計', audit: '實作前設計審計', implement: call.fallbackOf === null ? '實作' : '實作回退', review: '實作後審計' };
  // 沒有聲明段時，操作邊界只能由「限制」行承載；值為 `yes` 的事實另在下方「邊界例外」列出。
  const limits = role !== 'implement'
    ? '唯讀：不修改任何檔案；不啟動容器或模型 run；不再轉派給其他代理。'
    : includeStatement
      ? '只修改下列可寫入範圍；不執行 git commit 或 git push；不啟動真實求解 run；範圍不足時停下回報，不自行擴大；不再轉派給其他代理。'
      : '只修改下列可寫入範圍；不執行 git commit 或 git push；不連線目標、不讀取憑證或 `.env`、不讀取題目材料、不呼叫真實求解模型、不啟動真實求解 run，未於下方列明者不修改產品的角色、Skill 或方法文字，不建立對外網路連線、不啟動容器、不新增或放寬工具、網路、沙箱、權限或預算；範圍不足時停下回報，不自行擴大；不再轉派給其他代理。';
  segments.push(['header', `工作包：${record.id}\n角色：${roles[role]}\n級別：${record.level}\n限制：${limits}`]);
  if (prior) segments.push(['prior', `前次結果：${prior.outcome}\n理由摘要：${prior.outcomeEvidence ?? '無'}\n你可以拒絕；拒絕時請說明理由。`]);
  const lines = [`規格：${call.dispatch.specPath === null ? '無' : `\`${call.dispatch.specPath}\``}`, `可寫入：${list(scope.write)}`, `可讀取：${list(scope.read)}`, `禁止碰觸：${list(scope.forbidden)}`, `主控整合驗收命令：\`${acceptance}\``];
  if (role === 'implement') {
    if (!includeStatement) {
      // `sentences.slice(1)` 與 `FACT_SENTENCES` 鍵序一一對應。省略聲明時，實際涉及的內容與「授權不是執行授權」的界線仍須保留。
      const names = Object.keys(FACT_SENTENCES) as FactName[], yesSentences = sentences.slice(1).filter((_, i) => scope.facts[names[i]!] === 'yes');
      if (yesSentences.length > 0) lines.push(`邊界例外：${yesSentences.join('；')}。`);
    }
    lines.push('開發檢查：程式或測試改動跑 `npm run typecheck` 與受影響測試（含相關慢檔），建置或載入入口改動加跑 `npm run build`。純文件跑相關 lint。回報結果與未驗證項。');
    lines.push('已有充分保障可沿用並指出位置，只補具體缺口，保留原反例及必要負向保護。');
    if (record.level === 'C' && scope.write.some(path => path.startsWith('tests/'))) {
      lines.push('既有測試僅限手冊 §4 的單檔試點可等價改寫，須交代前後情境與斷言。其餘刪改、搬移或等價性不明時停下回報。');
    }
  } else if (role === 'design') {
    lines.push('防禦性設計：凡提議新增機制、條件分支、配置欄位或測試，按變更合併簡答防止哪類錯誤、現有機制能否承接、是否重複責任、能否直改原邏輯、是否新增長期維護責任、有無可同步退休的舊責任（不適用者一句帶過）。');
    lines.push('驗證計畫：指出要辨識的失敗、可沿用的保障及缺口，選能可信驗證的最低成本層次。');
  }
  if (isAudit(role)) {
    lines.push('雙向審計：查正確性缺陷（含漏測）、安全與權限風險、重複責任、過度抽象、過度防禦、不必要的測試（含重複驗證與鎖定私有細節）與無實際消費者的新介面。阻塞項須指明具體失敗條件與影響；補測須指出失敗模式、既有缺口、影響及層次，精簡須指出保障由何處承接。無具體風險的設計偏好、未確認推測與額外優化建議列非阻塞；涉及安全、正確性、授權、隔離、預算、資料完整性或可信結果且證據不足以放行時仍可阻塞（須指明缺少的證據與可能後果）。');
    const phase = PHASE_OF[role], open = blockersOf(record.audits.filter(a => a.callSeq < call.seq), phase, call.actor.model);
    lines.push(`審計階段：${phase === 'design' ? '實作前' : '實作後'}`, `確認對象：${call.dispatch.confirms === null ? '無，本次為一般審計' : `第 ${call.dispatch.confirms} 筆審計`}`);
    lines.push(open.length > 0 ? `未解決的 blocker，須以同一編號逐項回覆：\n${open.join('\n')}` : '未解決的 blocker：無');
    lines.push('回覆欄位：每項意見的 `id`、`severity`（blocker／major／note）、`ref`、`claim`、`disposition`（open／fixed／rejected／deferred）、`reason`，以及沒有檢查的部分 `notChecked`。');
  }
  segments.push(['record', lines.join('\n')], ['body', body]);
  return { segments, text: segments.map(([, text]) => text).join('\n\n'), prior: prior !== undefined };
}

// ---------- 檢查 ----------

export interface Refused { code: 1 | 2; problems: Problem[] }
const refuse = (problems: Problem[], code: 1 | 2 = 1): Refused => ({ code, problems });
const at = (seq: number) => `calls.${seq - 1}`;
const norm = (name: string) => name.trim().toLowerCase();

const STATE_OF: Readonly<Record<Role, State>> = { design: 'DESIGN', audit: 'AUDIT', implement: 'IMPLEMENT', review: 'POST_AUDIT' };

/** 目前規格檔的路徑與摘要；檔案不存在時沒有可引用的內容。 */
export function currentSpec(ctx: Context, record: WorkRecord): { path: string; digest: string } | null {
  if (!record.spec) return null;
  try { return { path: record.spec.path, digest: ctx.spec(record.spec.path) }; } catch (error) {
    if (error instanceof DevloopError && error.code === 'file_missing') return null;
    throw error;
  }
}

/** `body` 以原始位元組計算摘要，不去除空白、不轉換換行；所以必須先確認它能無損地解碼。 */
function readBody(ctx: Context, path: string): { digest: string; text: string } | undefined {
  let bytes: Buffer;
  // 檔名由使用者給定，讀取失敗時不回顯。
  try { bytes = readInside(ctx.root, LOCAL_DIR, path, INPUT_LIMIT); } catch (error) { throw new DevloopError(error instanceof DevloopError ? error.code : 'file_unreadable', LOCAL_DIR); }
  try { return { digest: sha256(bytes), text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }; } catch { return undefined; }
}

/**
 * 所選回退授權的問題。每一筆都必須不可缺少：至少涵蓋一項這次確實需要、而其他已選授權都沒有涵蓋的項目，
 * 否則會順便消耗使用者留作他用的授權。`consumedAt` 是預期值：派單前為 null，重新取得時為派單時間。
 */
function authorizationProblems(record: WorkRecord, call: Pick<Call, 'fallbackOf' | 'specDigest' | 'scopeDigest'>, clear: boolean, ids: readonly number[], when: string, consumedAt: string | null): Problem[] {
  const origin = call.fallbackOf === null ? undefined : record.calls[call.fallbackOf - 1], chosen = ids.map(id => record.authorizations[id - 1]);
  const needed = [...(clear ? [] : ['boundary' as const]), ...(origin && !settingsKept(origin) ? ['settings' as const] : [])];
  return chosen.flatMap((a, i) => {
    const valid = a !== undefined && origin !== undefined && a.kind === 'fallback' && a.consumedAt === consumedAt && a.binds.workPackage === record.id && a.binds.callSeq === call.fallbackOf
      && a.binds.specDigest === call.specDigest && a.binds.scopeDigest === call.scopeDigest && origin.endedAt !== null && origin.endedAt <= a.at && a.at <= when
      && needed.some(item => a.covers.includes(item) && !chosen.some((other, j) => j !== i && other?.covers.includes(item)));
    return valid ? [] : [{ code: 'call_authorization', at: `fallbackAuthorizations.${i}` }];
  });
}

/** 派單檢查所需的部分。派單前還沒有完整的呼叫，重新取得時則取自已保存的那一筆。 */
type Planned = Pick<Call, 'seq' | 'role' | 'startedAt' | 'actor' | 'specDigest' | 'scopeDigest'> & { dispatch: Pick<Call['dispatch'], 'confirms' | 'auditAuthorization' | 'level' | 'scopeSensitive'> };

/**
 * 替代審計的授權能否用在這筆派單。`consumedAt` 只在第一次派單時寫入：第一筆派單前必須為 null，重新取得時必須等於它的派單時間；
 * 之後的重試與確認則必須早已消耗。
 */
function substituteDispatch(ctx: Context, record: WorkRecord, call: Planned, saved: boolean): Problem[] {
  const id = call.dispatch.auditAuthorization;
  if (id === null) return [];
  const a = record.authorizations[id - 1], where = 'auditAuthorization', cited = record.calls.some(c => c.seq < call.seq && c.dispatch.auditAuthorization === id);
  if (!a?.substitute) return [{ code: 'call_authorization', at: where }];
  const consumed = cited ? a.consumedAt !== null && a.consumedAt <= call.startedAt : a.consumedAt === (saved ? call.startedAt : null);
  return [
    ...(consumed && auditAuthorized(record, call) ? [] : [{ code: 'call_authorization', at: where }]), ...(auditReused(record.calls, call) ? [{ code: 'authorization_reused', at: where }] : []),
    ...substituteProblems(record, ctx.policy, a.substitute, { level: call.dispatch.level, sensitive: call.dispatch.scopeSensitive }).map(code => ({ code, at: where }))
  ];
}

/** 派出後必然無法收錄或必然無效的審計，在派單前就拒絕；否則「先收錄才能繼續」會使工作包停住。 */
function auditProblems(ctx: Context, record: WorkRecord, call: Planned & { role: 'audit' | 'review' }, spec: ReturnType<typeof currentSpec>, saved: boolean): Problem[] {
  const { role, seq: before, dispatch: { confirms }, actor: { model } } = call, out = substituteDispatch(ctx, record, call, saved), last = lastAudit(record, PHASE_OF[role], before);
  if (confirms !== null && (last?.id !== confirms || norm(last.reviewer) !== norm(model))) out.push({ code: 'call_confirms', at: 'confirms' });
  if (!record.spec) out.push({ code: 'audit_spec_missing', at: 'spec' });
  else if (record.spec.digest !== spec?.digest) out.push({ code: 'spec_changed', at: 'spec.digest' });
  out.push(...authorsBefore(record, before).filter(a => norm(a.model) === norm(model)).map(a => ({ code: 'audit_self', at: a.at })));
  return out;
}

/** 派單前後都要成立的條件，不含完整的結構與 `gate`。只看編號較小的呼叫：這一筆自己不能成為拒絕自己的理由。 */
function dispatchProblems(ctx: Context, record: WorkRecord, call: Planned, spec: ReturnType<typeof currentSpec>, saved: boolean): Problem[] {
  const { role, seq: before, dispatch: { confirms } } = call, out: Problem[] = record.state === STATE_OF[role] ? [] : [{ code: 'brief_state', at: 'state' }];
  if (isAudit(role)) out.push(...auditProblems(ctx, record, { ...call, role }, spec, saved));
  else if (confirms !== null) out.push({ code: 'call_confirms', at: 'confirms' });
  if (role !== 'design') out.push(...unrecordedAudits(record, ['audit', 'review'], before).map(c => ({ code: 'audit_unrecorded', at: at(c.seq) })));
  return out;
}
/** 這次審計由誰執行，以及順位更高的審計者是否被排除。只供主控查看，不寫進派單文字：文字送給審計者，而且日後要能逐字重現。 */
export function auditorOf(policy: Context['policy'], record: WorkRecord, call: Call): { authorization: number | null; higherRanked: Array<{ role: string; model: string; eligible: boolean }> } | null {
  if (!isAudit(call.role)) return null;
  const { auditAuthorization: authorization } = call.dispatch, excluded = new Set(authorsBefore(record, call.seq).map(a => norm(a.model)));
  const higher = authorization === null ? [] : rankOf(policy, call.actor)!.higher;
  return { authorization, higherRanked: higher.map(({ role, actor: { model } }) => ({ role, model, eligible: !excluded.has(norm(model)) })) };
}

/**
 * 把分流要求換成授權編號。同一工作、階段與模型沿用原編號，確認審計沿用原審計的編號，重建紀錄才不會重置重試上限；
 * 否則在副本上建立一筆 `grantedBy: policy`。能不能用由派單檢查與 `gate` 判斷，沒有通過時副本整份丟棄。
 */
function routeAudit(policy: Context['policy'], record: WorkRecord, input: CallInput, specDigest: string | undefined, when: string): { record: WorkRecord; authorization: number | null } {
  const { role, confirms, auditRoute: route } = input, { scope } = record;
  // 沒有範圍或規格就沒有可綁定的內容；原有檢查會回報缺了什麼。
  if (!route || !isAudit(role) || !scope || specDigest === undefined) return { record, authorization: input.auditAuthorization };
  const actor = policy.roles[route.role], here = { specDigest, scopeDigest: digestOf(scope), dispatch: { historyLength: record.history.length } };
  const mine = (c: Call) => c.role === role && sameModel(c.actor, actor) && c.dispatch.auditAuthorization !== null;
  const prior = confirms === null ? record.calls.find(c => mine(c) && sameWork(record, c, here)) : record.calls[(record.audits[confirms - 1]?.callSeq ?? 0) - 1];
  if (prior && mine(prior)) return { record, authorization: prior.dispatch.auditAuthorization };
  // 較高順位的審計者在這項工作中服務故障時，由宿主接上最後那一次，不由輸入指定。
  const { higher } = rankOf(policy, actor)!, broke = record.calls.filter(c => c.role === role && c.outcome === 'service_failure' && higher.some(h => sameModel(h.actor, c.actor)) && sameWork(record, c, here)).at(-1);
  const id = record.authorizations.length + 1;
  return { authorization: id, record: { ...record, authorizations: [...record.authorizations, {
    id, kind: 'audit_substitute', at: when, grantedBy: 'policy', evidence: route.evidence, covers: [], run: null, consumedAt: null,
    substitute: { phase: PHASE_OF[role], actor, reason: route.reason, after: broke?.seq ?? null },
    binds: { workPackage: record.id, specDigest, scopeDigest: here.scopeDigest, callSeq: null }
  }] } };
}

const leaks = (ctx: Context, segments: readonly Segment[]): Problem[] => segments.flatMap(([name, text]) => textLeaks(text, ctx.names()).map(code => ({ code: 'brief_leak', at: `${name}:${code}` })));

export interface Prepared { next: WorkRecord; call: Call; text: string }
/** 在副本上加入呼叫並模擬授權消耗。摘要與揭露旗標取自實際文字，所以先組文字、再做完整檢查；通過之前文字不離開這個函式。 */
export function prepareCall(ctx: Context, source: WorkRecord, input: CallInput, now: Date): Prepared | Refused {
  const { role, fallbackOf, confirms } = input, { policy } = ctx, when = utcSeconds(now), seq = source.calls.length + 1, spec = currentSpec(ctx, source);
  if (lastTime(source) > when) return refuse([{ code: 'clock_backwards', at: 'history' }]);
  // 政策分流只在副本上建立授權；之後的檢查與手填授權編號相同。
  const { record, authorization } = routeAudit(policy, source, input, spec?.digest, when);
  const { scope } = record, substitute = authorization === null ? undefined : record.authorizations[authorization - 1]?.substitute?.actor;
  const actor = role === 'design' ? input.actor ?? policy.roles.design : isAudit(role) ? substitute ?? policy.roles[input.auditRoute?.role ?? 'audit'] : fallbackOf === null ? firstChoice(policy, record.level) : policy.roles[policy.fallback.to];
  const planned = { level: record.level, scopeSensitive: scope !== null && scopeSensitive(policy, scope), auditAuthorization: authorization, confirms };
  const problems = dispatchProblems(ctx, record, { seq, role, startedAt: when, actor, specDigest: spec?.digest ?? null, scopeDigest: scope ? digestOf(scope) : '', dispatch: planned }, spec, false);
  if (input.actor && role !== 'design') problems.push({ code: 'call_actor', at: 'actor' });
  if (!scope) return refuse([...problems, { code: 'need_scope', at: 'scope' }]);
  const clear = boundaryClear(policy, scope), digests = { specDigest: spec?.digest ?? null, scopeDigest: digestOf(scope), policyDigest: ctx.policyDigest, designDigest: digestOf(designOf(record)) };
  problems.push(...authorizationProblems(record, { fallbackOf, ...digests }, clear, input.fallbackAuthorizations, when, null));
  // 屬 A 級的工作由宿主選取最後一筆綁定目前內容的授權；不由輸入指定，也不消耗。
  const levelA = record.level === 'A' || AUTHORIZED.some(name => scope.facts[name] === 'yes');
  const boundary = levelA && role !== 'design' ? record.authorizations.filter(a => a.kind === 'boundary_change' && digests.specDigest !== null && a.binds.specDigest === digests.specDigest && a.binds.scopeDigest === digests.scopeDigest && a.at <= when).at(-1) : undefined;
  const facts = dispatchFacts(record, role, boundary?.id ?? null);
  if ('problems' in facts) problems.push(...facts.problems);
  if (problems.length > 0 || 'problems' in facts) return refuse(problems);
  const body = readBody(ctx, input.body);
  if (!body) return refuse([{ code: 'input_invalid', at: 'body' }], 2);

  const implement = role === 'implement', draft: Draft = {
    seq, role, startedAt: when, endedAt: null, actor, ...digests, bodyDigest: body.digest, fallbackOf, outcome: 'pending', outcomeEvidence: null, termination: null,
    // 執行中的設定變化還不知道；結果收錄時才由主控填寫。
    settings: { switchPrompt: 'unknown', globalConfigChanged: 'unknown' }, workspace: { before: ctx.acceptance(), after: null, residue: null }, usage: { availability: 'unavailable' },
    dispatch: {
      historyLength: record.history.length, specPath: spec?.path ?? null, boundaryClear: clear, auditRequired: implement && (record.level !== 'C' || lockedSignals(record, ctx.signals.valid).length > 0),
      audit: implement ? lastAudit(record, 'design', seq)?.id ?? null : null, ...planned, boundaryAuthorization: boundary?.id ?? null, fallbackAuthorizations: [...input.fallbackAuthorizations]
    }
  };
  const { segments, text, prior } = compose(record, draft, facts.sentences, policy.acceptance, body.text);
  const call: Call = { ...draft, priorOutcomeDisclosed: prior, dispatch: { ...draft.dispatch, promptDigest: sha256(text) } };
  // 沿用舊使用者授權時，gate 只能看見原來源。仍須核對本次政策請求，避免拒絕後自動續派。
  if (input.auditRoute && authorization !== null && record.authorizations[authorization - 1]?.grantedBy === 'user') {
    const issues = routeProblems(record, call, policy, input.auditRoute.reason);
    if (issues.length) return refuse(issues.map(code => ({ code, at: at(seq) })));
  }
  const next = consume({ ...record, calls: [...record.calls, call] }, [...input.fallbackAuthorizations, ...(authorization === null ? [] : [authorization])], when);
  const parsed = WorkRecord.safeParse(next);
  if (!parsed.success) return refuse(structureProblems(parsed.error, recordFile(record.id)), structureCode(parsed.error));
  const found = [...gate(parsed.data, ctx.facts(parsed.data), false), ...leaks(ctx, segments)];
  if (found.length === 0) found.push(...leakCodes(JSON.stringify(next, null, 2), ctx.names()).map(code => ({ code: 'record_leak', at: code })));
  return found.length > 0 ? refuse(found) : { next, call, text };
}

/** 已保存的派單在今天仍能送出時，重新產生同一份文字。輸出同樣可以直接送出，所以重新通過派單檢查，不只比對文字。 */
export function refetchCall(ctx: Context, record: WorkRecord, seq: number, path: string): Prepared | Refused {
  const call = record.calls[seq - 1], where = at(seq), changed = (what: string) => ({ code: 'brief_changed', at: `${where}.${what}` });
  if (!call) return refuse([{ code: 'brief_changed', at: where }]);
  const { dispatch, role } = call, spec = currentSpec(ctx, record), scope = record.scope!;
  const problems: Problem[] = call.outcome === 'pending' ? [] : [changed('outcome')];
  const since = record.history.slice(dispatch.historyLength), state = record.history[dispatch.historyLength - 1]!.to;
  // 派單之後只容許停下詢問再回到原處；其他轉移都表示工作已經往前或重來。
  if (since.some(h => h.to !== 'BLOCKED_USER' && !(h.from === 'BLOCKED_USER' && h.to === state)) || effectiveState(record) !== state) problems.push(changed('history'));
  problems.push(...dispatchProblems(ctx, record, call, spec, true), ...authorizationProblems(record, call, dispatch.boundaryClear, dispatch.fallbackAuthorizations, call.startedAt, call.startedAt));
  const facts = dispatchFacts(record, role, dispatch.boundaryAuthorization);
  if ('problems' in facts) problems.push(...facts.problems);
  // 審計設定不符由下面的 `actor` 回報，不再列一次缺少授權。
  const auditor = isAudit(role) && dispatch.auditAuthorization === null ? ctx.policy.roles.audit : call.actor, swapped = canonical(call.actor) !== canonical(auditor);
  problems.push(...gate(record, ctx.facts(record), false).filter(p => !(swapped && p.code === 'authorization_missing' && p.at === where)));
  const now: Array<[string, unknown, unknown]> = [
    ['specDigest', call.specDigest, spec?.digest ?? null], ['specPath', dispatch.specPath, spec?.path ?? null], ['scopeDigest', call.scopeDigest, digestOf(scope)],
    ['policyDigest', call.policyDigest, ctx.policyDigest], ['designDigest', call.designDigest, digestOf(designOf(record))]
  ];
  // `gate` 已核對每一筆審計呼叫，包括這一筆；上面濾掉它的 `authorization_missing`，在這裡改以 `brief_changed` 的 `actor` 回報，同一問題只列一次。
  if (swapped) now.push(['actor', false, true]);
  // 工作區已改變，表示派單可能已開始執行，或內容已不同；兩者都不該再送一次。
  if (role === 'implement') now.push(['workspace', call.workspace.before, ctx.acceptance()]);
  problems.push(...now.filter(([, was, is]) => was !== is).map(([what]) => changed(what)));
  if (problems.length > 0 || 'problems' in facts) return refuse(problems);
  const body = readBody(ctx, path);
  if (!body || body.digest !== call.bodyDigest) return refuse([changed('bodyDigest')]);
  const { segments, text } = compose(record, call, facts.sentences, ctx.policy.acceptance, body.text);
  if (sha256(text) !== dispatch.promptDigest) return refuse([changed('promptDigest')]);
  const found = leaks(ctx, segments);
  return found.length > 0 ? refuse(found) : { next: record, call, text };
}
