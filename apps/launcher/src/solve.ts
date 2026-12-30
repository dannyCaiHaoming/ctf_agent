/**
 * 一道題的完整流程：開求解會話 → 送出任務 → 需要時請它繼續 → 依裁判回執判定結果。
 * 驗證由求解者透過工具觸發，在這裡開一個獨立會話執行；兩邊的交接內容完整寫入紀錄。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { openAgent, type Agent, type AgentNotice, type Reply } from './agent.js';
import { COMPACTION_CONTINUATION_RULE, COMPACTION_POLICY, formatNotesForCompaction, formatReinjectHostState, headBytes, MINIMAL_REINJECT_BYTES, reinjectBudget, type CompactionHostSnapshot } from './compaction.js';
import { ActionTracker, ExplorationLedger, formatExplorationContext, type PendingDuplicateReminder } from './exploration.js';
import { CookieJar } from './http-tools.js';
import { Notes } from './memory.js';
import type { ModelGateway } from './model-stream.js';
import type { PreparedRun } from './prepare.js';
import type { PreparedChallenge } from './run-prep.js';
import { extractScanObservations, formatSkillRouteInjection, readRouteReference, SkillRouter, type SkillRouteMatch } from './skill-routing.js';
import { solverTools, ToolRefused, verifierTools, type ChallengeState, type Services, type SessionBinding, type ToolCall } from './tools.js';

const CHILD_TEXT_BYTES = 16 * 1024;
const CONTINUE = '你停下來了，但這題還沒有被裁判接受。若仍有可行的下一步，直接執行；若沒有，請用一段文字說明目前的證據、已排除的方向與缺口，不要呼叫工具。';

export type Outcome = 'solved' | 'candidate_only' | 'unknown' | 'unsolved';
export interface ChallengeResult { challenge: string; outcome: Outcome; endReason: string; finalText: string; notes: Notes }

export interface SolveContext {
  prepared: PreparedRun; services: Services; gateway: ModelGateway;
  stopped(): string | undefined;
  /** run 停止時會中止所有登記的會話。 */
  register(agent: Agent): () => void;
  fatal(error: Error): void;
}

async function bind(ctx: SolveContext, state: ChallengeState, role: SessionBinding['role'], session: string): Promise<SessionBinding> {
  const base = dirname(state.challenge.materialsDir), callbacks = role === 'solver' && ctx.services.callbacks.availability().status === 'available';
  const roots = {
    materialsDir: state.challenge.materialsDir, workDir: join(base, 'work', session), publishedDir: join(base, 'published'),
    // callback 內容由宿主寫入，放在容器可寫的 work/ 之外。
    ...(callbacks ? { callbacksDir: join(base, 'callbacks', session) } : {})
  };
  for (const dir of [roots.workDir, roots.publishedDir, ...(roots.callbacksDir ? [roots.callbacksDir] : [])]) await mkdir(dir, { recursive: true });
  return { session, role, execution: randomUUID(), roots, state };
}

type AgentExtras = Pick<Parameters<typeof openAgent>[0], 'onToolBatch' | 'peekTurnEnd' | 'commitTurnEnd' | 'buildCompaction' | 'getCompactionSnapshot' | 'onSessionEnd' | 'afterCompaction' | 'reminder'>;

function open(ctx: SolveContext, binding: SessionBinding, tools: Parameters<typeof openAgent>[0]['tools'], extra: AgentExtras = {}): Promise<Agent> {
  const { prepared, gateway } = ctx, { role, session } = binding;
  return openAgent({
    gateway, session, role, challenge: binding.state.challenge.id, directory: join(prepared.engineDir, session), model: prepared.pi.agents[role] ?? prepared.pi.model,
    systemPrompt: prepared.prompts[role], tools, maxRetries: ctx.services.budget.limits.maxProviderRetries, onFatal: error => ctx.fatal(error), ...extra
  });
}

const budgetLine = (ctx: SolveContext) => {
  const left = ctx.services.budget.remaining();
  return `剩餘共用預算：模型呼叫 ${left.modelCalls}、tokens ${left.tokens}、job ${left.jobs}、時間 ${left.seconds} 秒`;
};

/**
 * 任務事實分行命名；派題訊息、摘要快照與壓縮後重注共用，避免漂移。會過期的預算行只放在派題訊息。
 * `short` 是重注超量時的整行替代文字：寧可整行省略並說明，不截出半個代號或目標。
 */
function taskFactLines(ctx: SolveContext, challenge: PreparedChallenge) {
  const targets = [challenge.target, ...(challenge.extraTargets ?? [])].flatMap(t => t ? [t.protocol === 'tcp' ? `tcp ${t.host}:${t.port}` : t.url!] : []);
  const submission = ctx.services.candidates.submission(challenge.id);
  const heading = `# 任務：${challenge.id}`;
  return {
    heading: `${heading}${challenge.title ? `（${challenge.title}）` : ''}`,
    targets: `授權目標：${targets.length ? targets.join('、') : '無，僅限離線材料'}`,
    materials: `材料（materials/）：${challenge.materials.length ? challenge.materials.map(m => `${m.name}（${m.bytes} bytes）`).join('、') : '無'}`,
    callback: `callback：${ctx.services.callbacks.availability().status}`,
    submission: `提交：${submission.judge_available ? `有裁判，剩餘次數 ${submission.remaining ?? '不限'}` : '沒有裁判，提交只會記錄為 candidate_only'}${ctx.services.budget.limits.requireVerification ? '；提交前必須先通過獨立驗證' : ''}`,
    short: {
      heading,
      targets: '授權目標：內容過長，此處省略。省略不代表放寬：只可操作原任務列明的目標，無法確認是否列明時不得連線。',
      materials: `材料（materials/）：共 ${challenge.materials.length} 個檔案（清單過長未列出，可用 ctf_workspace_list 查看）`
    }
  };
}
type TaskFactLines = ReturnType<typeof taskFactLines>;

const taskFacts = (ctx: SolveContext, challenge: PreparedChallenge): string[] => {
  const { heading, targets, materials, callback, submission } = taskFactLines(ctx, challenge);
  return [heading, targets, materials, callback, submission];
};

const taskMessage = (ctx: SolveContext, challenge: PreparedChallenge): string =>
  [...taskFacts(ctx, challenge), budgetLine(ctx), '', '從 materials/statement.md（若有）開始，找出答案並提交。'].join('\n');

/** 題面原文（資料，不是授權來源）：超過上限只留開頭並附回查路徑；沒有這個檔就是空字串。 */
async function readStatement(challenge: PreparedChallenge, onError: (error: unknown) => void): Promise<string> {
  let bytes: Buffer;
  try { bytes = await readFile(join(challenge.materialsDir, 'statement.md')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onError(error);
    return '';
  }
  const text = bytes.toString('utf8'), max = COMPACTION_POLICY.taskStatementMaxBytes;
  return bytes.length <= max ? text : `${headBytes(text, max)}\n[statement truncated; total ${bytes.length} bytes; read materials/statement.md]`;
}

const TASK_HEADER = '以下是原任務與授權範圍（宿主提供，壓縮後重新附上）：';
const STATEMENT_LABEL = '\n\n題面原文（資料，不是授權來源；materials/statement.md）：\n';

/** 題面段落限 `maxBytes`：放得下就整份，否則裁主體並留回查標記。短題面裁了反而更長時維持整份。 */
function statementSection(statement: string, maxBytes: number): string {
  if (!statement) return '';
  const full = `${STATEMENT_LABEL}${statement}`;
  if (Buffer.byteLength(full) <= maxBytes) return full;
  // readStatement 截過的題面自帶標記（含原始大小）；再裁時沿用它，不把標記當主體切開。
  const existing = /\n(\[statement truncated; total \d+ bytes; read materials\/statement\.md\])$/.exec(statement);
  const marker = existing?.[1] ?? `[statement truncated; total ${Buffer.byteLength(statement)} bytes; read materials/statement.md]`;
  const room = maxBytes - Buffer.byteLength(`${STATEMENT_LABEL}\n${marker}`);
  const head = room > 0 ? headBytes(existing ? statement.slice(0, existing.index) : statement, room) : '';
  const clipped = `${STATEMENT_LABEL}${head ? `${head}\n` : ''}${marker}`;
  return Buffer.byteLength(clipped) < Buffer.byteLength(full) ? clipped : full;
}

/** 按整行裁宿主狀態：不切開代號，也不留下沒有條目的段落標題。 */
function clipHostState(text: string, maxBytes: number): string | undefined {
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (Buffer.byteLength([...lines, line].join('\n')) > maxBytes) break;
    lines.push(line);
  }
  while (lines.length && !lines.at(-1)?.startsWith('- ')) lines.pop();
  return lines.length ? lines.join('\n') : undefined;
}

/** 可依 byte 上限重建的段落（筆記、探索）；不給上限時用該段預設值。 */
type RebuildSection = (maxBytes?: number) => { text: string; includedIds: string[] } | undefined;

interface ReinjectSections {
  facts: TaskFactLines | undefined;
  statement: string;
  notes?: RebuildSection;
  exploration?: RebuildSection;
  hostState?: string | undefined;
  route?: string | undefined;
  duplicates?: string | undefined;
  budget?: string | undefined;
  skills?: string | undefined;
}

/**
 * 把重注收進 `maxBytes`（UTF-8 bytes，含段落分隔）；一般與最小重注共用。依實際超量讓位：
 * 整份 Skill 參考 → 過長的材料清單與標題 → 探索 → 筆記 → 題面 → 宿主狀態 → 已載入索引 → 預算 → 重複提醒。
 * 任務事實只整行換短或省略。回傳裡沒有的段落就是沒送出，呼叫端不得標記。
 */
function fitReinjection(input: ReinjectSections, maxBytes: number) {
  const lines = input.facts && { ...input.facts };
  const task = () => [TASK_HEADER, lines?.heading, lines?.targets, lines?.materials, lines?.callback, lines?.submission].filter(Boolean).join('\n');
  let statement = statementSection(input.statement, Buffer.byteLength(STATEMENT_LABEL) + COMPACTION_POLICY.taskStatementMaxBytes);
  let notes = input.notes?.(), exploration = input.exploration?.();
  let { hostState, route, duplicates, budget, skills } = input;
  const render = () => [task() + statement, notes?.text, exploration?.text, COMPACTION_CONTINUATION_RULE, hostState, route, duplicates, budget, skills].filter(Boolean).join('\n\n');
  const excess = () => Buffer.byteLength(render()) - maxBytes;

  // Skill 參考只整份送；放不下就留在 pending，之後由 turn_end 補送。
  if (excess() > 0) route = undefined;

  // 任務事實加續做原則是底線；`extra` 用來試算某段連同底線是否放得下。
  const floor = (extra?: string) => Buffer.byteLength([task(), COMPACTION_CONTINUATION_RULE, extra].filter(Boolean).join('\n\n'));
  if (lines && excess() > 0) {
    // 先縮長清單和標題，免得為它們丟掉筆記與探索。
    if (Buffer.byteLength(lines.materials) > maxBytes / 4) lines.materials = lines.short.materials;
    if (excess() > 0 && Buffer.byteLength(lines.heading) > maxBytes / 4) lines.heading = lines.short.heading;
    if (floor() > maxBytes) {
      lines.materials = '';
      lines.heading = lines.short.heading;
      // 只有連任務代號和換行都讓出後仍放不下，才省略整行授權目標。
      if (floor() - Buffer.byteLength(lines.heading) - 1 > maxBytes) lines.targets = lines.short.targets;
      if (floor() > maxBytes) lines.heading = '';
    }
  }
  // 連同底線都放不下的重複提醒一開始就排除（維持 pending），免得為它白丟其他段落。
  if (duplicates && floor(duplicates) > maxBytes) duplicates = undefined;

  // 以目前實際大小扣掉超量重建；建不出任何條目就整段拿掉，不留空標頭。
  const shrink = (section: ReturnType<RebuildSection>, rebuild: RebuildSection | undefined) => {
    const over = excess();
    if (!section || over <= 0) return section;
    const room = Buffer.byteLength(section.text) - over;
    const next = room > 0 ? rebuild?.(room) : undefined;
    return next?.includedIds.length ? next : undefined;
  };
  exploration = shrink(exploration, input.exploration);
  notes = shrink(notes, input.notes);
  if (excess() > 0 && statement) statement = statementSection(input.statement, Buffer.byteLength(statement) - excess());
  if (excess() > 0 && hostState) hostState = clipHostState(hostState, Buffer.byteLength(hostState) - excess());
  if (excess() > 0) skills = undefined;
  if (excess() > 0) budget = undefined;
  // 最後才放掉題面回查標記；重複提醒若留到這裡，必定放得下。
  if (excess() > 0) statement = '';
  return { content: render(), notes, exploration, route, duplicates, budget };
}

/** 開一個只看得到固定候選包的驗證會話，等它登記報告後回傳宿主重查過的結果。 */
async function verify(ctx: SolveContext, parent: SessionBinding, number: number, version: string, call: ToolCall): Promise<unknown> {
  const { candidates, trace, run } = ctx.services, { state } = parent, challenge = state.challenge.id;
  const active = () => { call.signal.throwIfAborted(); if (ctx.stopped()) throw new ToolRefused('run stopped'); };
  const child = await bind(ctx, state, 'verifier', `${challenge}-verifier-${number}`);
  const manifest = await candidates.packages.manifest(run, challenge, version, active);
  const verification = await candidates.open({ execution: child.execution, session: child.session, challenge, version, workDir: child.roots.workDir }, active);
  const { preparation: p } = verification;
  const text = [
    `# 驗證任務：${challenge}`, `version：${version}`,
    `準備目錄：${p.workspaceDirectory}（job 的 cwd）；manifest：${p.workspaceManifestPath}；候選原始 bytes：${p.workspaceCandidatePath}`,
    `候選：${manifest.candidate.size} bytes，sha256 ${manifest.candidate.sha256}`,
    `提取方式（求解者的說法）：${manifest.extraction}`, `前提（求解者的說法）：${manifest.premises.length ? manifest.premises.join('；') : '無'}`,
    `建議重現指令：${manifest.argv.length ? JSON.stringify(manifest.argv) : '無'}`,
    `包內檔案：${manifest.files.length ? manifest.files.map(f => `${f.path}（${f.purpose}）`).join('、') : '無'}`,
    budgetLine(ctx), '', '判斷這個候選能否被重現或由硬證據支持，然後以 ctf_verification_report 登記一次結果。'
  ].join('\n');
  const handoff = `${child.session}`;
  trace.event('handoff.dispatch', { handoff, from: parent.session, to: child.session, challenge, toolCallId: call.id, version, text });
  let agent: Agent | undefined, reply: Reply | undefined, failure: string | undefined, unregister = () => {};
  const abort = () => { void agent?.abort(); };
  try {
    agent = await open(ctx, child, verifierTools(ctx.services, child, verification, active));
    unregister = ctx.register(agent);
    call.signal.addEventListener('abort', abort, { once: true });
    if (call.signal.aborted) abort();
    reply = await agent.ask(text, 'task');
    if (!verification.result && !reply.error && !ctx.stopped()) reply = await agent.ask('你還沒有登記 ctf_verification_report。請依目前證據登記一次；無法判斷就用 judgment "inconclusive"。', 'continue');
  } catch (error) { failure = String(error instanceof Error ? error.message : error); }
  finally { call.signal.removeEventListener('abort', abort); unregister(); agent?.close(); await ctx.services.jobs.cancelAll(child.session); }

  const full = reply?.text ?? '', bytes = Buffer.from(full), truncated = bytes.length > CHILD_TEXT_BYTES;
  const verifierText = truncated ? `${new TextDecoder().decode(bytes.subarray(0, CHILD_TEXT_BYTES))}\n[truncated]` : full;
  const error = failure ?? reply?.error;
  const returned = verification.result
    ? { ...await candidates.summary(challenge, version, verification.result), verifierText }
    : { result: null, effectiveJudgment: 'none', reason: error ? 'the verifier session failed before reporting' : 'the verifier ended without a report', verifierText };
  trace.event('handoff.return', { handoff, from: child.session, to: parent.session, challenge, toolCallId: call.id, status: ctx.stopped() || call.signal.aborted ? 'cancelled' : error ? 'failed' : 'completed',
    ...(error ? { error } : {}), childText: full, childTextTruncated: truncated, returned });
  return returned;
}

export function outcomeOf(ctx: SolveContext, challenge: string): Outcome {
  const records = ctx.services.candidates.records().filter(r => r.challenge === challenge);
  if (records.some(r => r.solved)) return 'solved';
  if (records.some(r => ['intent', 'sent', 'unknown'].includes(r.state))) return 'unknown';
  return records.some(r => r.state === 'candidate_only') ? 'candidate_only' : 'unsolved';
}

export async function solve(ctx: SolveContext, challenge: PreparedChallenge): Promise<ChallengeResult> {
  const { services } = ctx, { budget, trace } = services;
  const state: ChallengeState = {
    challenge, notes: new Notes(), jar: new CookieJar(), httpBodies: new Map(), loadedSkills: new Set(), exploration: new ExplorationLedger()
  };
  const binding = await bind(ctx, state, 'solver', `${challenge.id}-solver`);
  const active = () => { if (ctx.stopped()) throw new ToolRefused('run stopped'); };
  const at = { session: binding.session, role: 'solver' as const, challenge: challenge.id };
  trace.event('host.answer_format', { ...at, armed: challenge.answerFormat !== null, prefix: challenge.answerFormat?.prefix ?? null });
  const traceErrors = (stage: string, error: unknown) => {
    try { trace.event('retrieval.error', { ...at, stage, error: error instanceof Error ? error.message : String(error) }); }
    catch { /* 紀錄本身失敗時由 trace.onFailure 處理，不在此重拋 */ }
  };
  const router = new SkillRouter(state.loadedSkills, {
    onEvent: (type, data) => trace.event(type, { ...at, ...data })
  });
  const tracker = new ActionTracker();
  let budgetReminded = false, halfwayReminded = false;
  const budgetReminder = () => budget.runningLow() ? `${budgetLine(ctx)}。把還沒存的結論寫成筆記；已有可靠候選就打包並提交。` : undefined;
  /** 單次中點收斂提醒：低預算提醒已送或即將送、或求解者自己寫了 next 筆記時不打擾。 */
  const halfwayReminder = () => {
    if (budgetReminded || halfwayReminded || budget.runningLow() || !budget.pastHalfway() || state.notes.read({ kind: 'next' }).length) return undefined;
    const left = budget.remaining();
    return `進度已過半（剩餘時間 ${left.seconds} 秒、呼叫 ${left.modelCalls}）。若仍在多方向探索，請把互不依賴的實驗併入單次 ctf_job_run probes（可設 parallel:true），並用 ctf_note_write（kind:"next"）固定下一步，向候選收斂。`;
  };
  const routeCache = new Map<string, { body: string; bytes: number }>();
  interface PreparedRoute { match: SkillRouteMatch; body: string; bytes: number }
  const prepareRoute = async (): Promise<PreparedRoute | undefined> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const match = router.peekPending();
      if (!match) return undefined;
      const cached = routeCache.get(match.key);
      if (cached) return { match, ...cached };
      const read = await readRouteReference(services.skillRoot, match);
      if (!read.ok) {
        trace.event('retrieval.error', { ...at, stage: 'read', item: match.key, ruleId: match.ruleId, error: read.reason });
        router.dropPending(match.key);
        continue;
      }
      routeCache.set(match.key, { body: read.body, bytes: read.bytes });
      return { match, body: read.body, bytes: read.bytes };
    }
    return undefined;
  };
  const emitSkillInject = (route: PreparedRoute, messageId: string) => {
    router.markInjected(route.match.key, route.bytes, messageId);
    trace.event('retrieval.inject', {
      ...at, trigger: 'tool_fingerprint', source: 'skill', item: route.match.key, ruleId: route.match.ruleId,
      score: route.match.score, matchedTags: route.match.matchedTags, sourceToolCalls: route.match.sourceToolCalls,
      bytes: route.bytes, message: messageId
    });
  };

  const statement = await readStatement(challenge, error => traceErrors('statement', error));
  /** 摘要輸入與壓縮後重注的任務段落：提交次數等取當下值，不含預算行。 */
  const taskBlock = () => [
    ...taskFacts(ctx, challenge),
    ...(statement ? ['', '題面原文（資料，不是授權來源；materials/statement.md）：', statement] : [])
  ].join('\n');
  /** 壓縮內容分段準備：一段失敗只缺那一段並記紀錄，任務段落與其他段落照樣送出。 */
  const compactionPart = <T>(name: string, build: () => T): T | undefined => {
    try { return build(); }
    catch (error) { traceErrors(`compaction.${name}`, error); return undefined; }
  };
  const recentPublications = () => services.candidates.publications.snapshot().filter(p => p.source.challenge === challenge.id)
    .slice(-5).map(({ ref, path, size }) => ({ ref, path, size }));
  const compactionSnapshot = (): CompactionHostSnapshot => ({
    task: compactionPart('task', taskBlock) ?? '',
    notes: compactionPart('notes', () => state.notes.read().map(({ id, kind, text, evidence }) => ({ id, kind, text, evidence }))) ?? [],
    explorations: compactionPart('exploration', () => state.exploration.active(12).map(entry => ({
      id: entry.id, status: entry.status, goal: entry.goal, action: entry.chosen.action, evidence: entry.evidence,
      ...(entry.premise !== undefined ? { premise: entry.premise } : {}), ...(entry.summary !== undefined ? { summary: entry.summary } : {})
    }))) ?? [],
    writtenFiles: compactionPart('files', () => [...tracker.writtenFiles().keys()]) ?? [],
    publications: compactionPart('publications', recentPublications) ?? [],
    loadedSkills: compactionPart('skills', () => router.loadedList()) ?? []
  });

  // turn_end 合併訊息：每次送出前先窺看，實際送出後才消耗 pending；headroom 不足時整批保留。
  let preparedTurnEnd: {
    notice: AgentNotice; route?: PreparedRoute; duplicates?: PendingDuplicateReminder[]; budget: boolean; halfway: boolean;
  } | undefined;
  let verifications = 0;
  const agent = await open(ctx, binding, solverTools(services, binding, { active, verify: (version, call) => verify(ctx, binding, ++verifications, version, call) }), {
    onToolBatch: ({ records }) => {
      let crossedCompactionDuplicates: number | undefined;
      try {
        const events = tracker.ingest(records.map(record => ({
          tool: record.tool, toolCallId: record.toolCallId, args: record.args, isError: record.isError,
          value: record.outcome?.value, ...(record.outcome?.audit ? { audit: record.outcome.audit } : {})
        })));
        crossedCompactionDuplicates = events.filter(event => event.compaction).length;
        for (const event of events) {
          const { type: _type, ...data } = event;
          trace.event('exploration.duplicate', { ...at, ...data });
        }
      } catch (error) { traceErrors('duplicate', error); }
      try {
        const observations = extractScanObservations(records.map(record => ({
          tool: record.tool, toolCallId: record.toolCallId, args: record.args, isError: record.isError, value: record.outcome?.value
        })), tracker.writtenPaths());
        router.observe(observations);
      } catch (error) { traceErrors('scan', error); }
      // 追蹤失敗就是沒有觀察到，不回報 0。
      return crossedCompactionDuplicates === undefined ? undefined : { crossedCompactionDuplicates };
    },
    peekTurnEnd: async () => {
      preparedTurnEnd = undefined;
      const items: { kind: 'skill' | 'duplicate' | 'budget' | 'halfway'; text: string }[] = [];
      let route: PreparedRoute | undefined;
      let duplicates: { text: string; items: PendingDuplicateReminder[] } | undefined;
      let budgetPending = false, halfwayPending = false;
      try { route = await prepareRoute(); }
      catch (error) { traceErrors('route', error); }
      if (route) items.push({ kind: 'skill', text: formatSkillRouteInjection(route.match, route.body) });
      duplicates = tracker.peekReminder(3, 600);
      if (duplicates) items.push({ kind: 'duplicate', text: duplicates.text });
      if (!budgetReminded) {
        const text = budgetReminder();
        if (text) { budgetPending = true; items.push({ kind: 'budget', text }); }
      }
      const halfway = halfwayReminder();
      if (halfway) { halfwayPending = true; items.push({ kind: 'halfway', text: halfway }); }
      if (!items.length) return undefined;
      const content = items.map(item => item.text).join('\n\n');
      const kinds = new Set(items.map(item => item.kind));
      const customType = kinds.size === 1 ? kinds.has('skill') ? 'skill-reference' : kinds.has('duplicate') ? 'exploration' : 'budget' : 'host-reminder';
      // 中點提醒走 budget 訊息類型，但紀錄上是一般提醒，不與低預算提醒混淆。
      const kind = kinds.size === 1 ? kinds.has('skill') ? 'skill-route' : kinds.has('budget') ? 'budget' : 'reminder' : 'reminder';
      const notice: AgentNotice = {
        customType, kind, content,
        ...(duplicates ? { meta: { duplicates: duplicates.items.map(item => item.id) } } : {})
      };
      preparedTurnEnd = { notice, ...(route ? { route } : {}), ...(duplicates ? { duplicates: duplicates.items } : {}), budget: budgetPending, halfway: halfwayPending };
      return notice;
    },
    commitTurnEnd: (notice, messageId) => {
      const prepared = preparedTurnEnd && preparedTurnEnd.notice === notice ? preparedTurnEnd : undefined;
      preparedTurnEnd = undefined;
      if (!prepared) return;
      if (prepared.route) emitSkillInject(prepared.route, messageId);
      if (prepared.duplicates?.length) tracker.commitReminder(prepared.duplicates);
      if (prepared.budget) budgetReminded = true;
      if (prepared.halfway) halfwayReminded = true;
    },
    getCompactionSnapshot: compactionSnapshot,
    buildCompaction: async contextWindow => {
      tracker.noteCompaction();
      // pending Skill reference 放在任務、筆記、探索與續做原則之後：壓縮後先看到授權範圍與目前進度，通用參考在後。
      let route: PreparedRoute | undefined;
      try { route = await prepareRoute(); }
      catch (error) { traceErrors('compaction.route', error); }
      const routeText = route && compactionPart('route', () => formatSkillRouteInjection(route.match, route.body));
      const task = { facts: compactionPart('task', () => taskFactLines(ctx, challenge)), statement };
      const buildNotes: RebuildSection = maxBytes => compactionPart('notes', () => formatNotesForCompaction(state.notes.read(), maxBytes));
      const buildExploration: RebuildSection = maxBytes => compactionPart('exploration', () => {
        const entries = state.exploration.active(12);
        return entries.length ? formatExplorationContext(entries, 12, maxBytes) : undefined;
      });
      const hostState = compactionPart('host', () => formatReinjectHostState({
        publications: recentPublications(),
        runningJobs: services.jobs.running(binding.session),
        submission: (() => {
          const s = services.candidates.submission(challenge.id);
          return { unknown: s.unknown_pending === true, inFlight: s.in_flight === true };
        })(),
        writtenFiles: [...tracker.writtenFiles().keys()]
      }));
      const duplicates = compactionPart('duplicate', () => tracker.peekReminder(3, 600));
      const budgetText = compactionPart('budget', () => budgetReminded ? undefined : budgetReminder());
      const skills = compactionPart('skills', () => {
        const loaded = router.loadedList();
        return loaded.length ? `已載入 Skill 參考（內容可能已不在上下文，需要時用 skill 重讀）：${loaded.join('、')}` : undefined;
      });

      const fitted = fitReinjection({
        ...task, notes: buildNotes, exploration: buildExploration, hostState, route: routeText,
        duplicates: duplicates?.text, budget: budgetText, skills
      }, reinjectBudget(contextWindow));
      const { notes, exploration } = fitted;
      // 沒放進訊息的提醒與 Skill 參考維持 pending。
      const sentDuplicates = fitted.duplicates ? duplicates : undefined;

      const minimalContent = compactionPart('minimal', () => fitReinjection(task, MINIMAL_REINJECT_BYTES).content) ?? COMPACTION_CONTINUATION_RULE;
      const meta: Record<string, unknown> = {
        ...(notes?.includedIds.length ? { items: notes.includedIds } : {}),
        ...(sentDuplicates ? { duplicates: sentDuplicates.items.map(item => item.id) } : {})
      };
      const hasMemory = !!(notes || exploration);
      const notice: AgentNotice = {
        customType: hasMemory ? 'memory' : 'host-reminder',
        kind: hasMemory ? 'memory' : 'reminder',
        content: fitted.content,
        ...(Object.keys(meta).length ? { meta } : {})
      };
      return {
        notice,
        minimalContent,
        commit: (messageId: string) => {
          // 只記實際寫進訊息的代號；空清單不記。
          if (notes?.includedIds.length) trace.event('memory.inject', { ...at, trigger: 'compaction', store: 'notes', items: notes.includedIds, message: messageId });
          if (exploration?.includedIds.length) trace.event('exploration.inject', { ...at, trigger: 'compaction', items: exploration.includedIds, message: messageId });
          if (route && fitted.route) emitSkillInject(route, messageId);
          if (sentDuplicates?.items.length) tracker.commitReminder(sentDuplicates.items);
          if (fitted.budget) budgetReminded = true;
        }
      };
    },
    onSessionEnd: () => { router.deferPending('session_end'); }
  });
  const unregister = ctx.register(agent);
  trace.event('retrieval.inject', { session: binding.session, role: 'solver', challenge: challenge.id, trigger: 'session_start', source: 'skill-index', note: 'skill names and descriptions are part of the system prompt' });
  let reply: Reply, endReason: string, continuations = 0;
  try {
    reply = await agent.ask(taskMessage(ctx, challenge), 'task');
    for (;;) {
      const outcome = outcomeOf(ctx, challenge.id), stopped = ctx.stopped();
      if (outcome === 'solved' || outcome === 'candidate_only') endReason = outcome;
      else if (stopped) endReason = stopped;
      else if (reply.error) endReason = `model_error: ${reply.error}`;
      else if (outcome === 'unknown') endReason = 'submission_outcome_unknown';
      else if (continuations > 0 && reply.toolCalls === 0 && reply.finishReason !== 'length') endReason = 'agent_stopped';
      else if (continuations >= budget.limits.maxContinuations) endReason = 'continuations_exhausted';
      else { continuations++; reply = await agent.ask(CONTINUE, 'continue'); continue; }
      break;
    }
  } finally { unregister(); agent.close(); }
  await services.jobs.cancelAll(binding.session);
  const outcome = outcomeOf(ctx, challenge.id);
  trace.event('challenge.end', { challenge: challenge.id, outcome, endReason, finalText: reply.text, continuations, verifications, notes: state.notes.read({ includeSuperseded: true }).length });
  return { challenge: challenge.id, outcome, endReason, finalText: reply.text, notes: state.notes };
}
