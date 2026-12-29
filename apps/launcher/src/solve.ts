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

/** 任務事實；派題訊息與壓縮後重注共用，避免兩處漂移。會過期的預算行只放在派題訊息。 */
function taskFacts(ctx: SolveContext, challenge: PreparedChallenge): string[] {
  const targets = [challenge.target, ...(challenge.extraTargets ?? [])].flatMap(t => t ? [t.protocol === 'tcp' ? `tcp ${t.host}:${t.port}` : t.url!] : []);
  const submission = ctx.services.candidates.submission(challenge.id);
  return [
    `# 任務：${challenge.id}${challenge.title ? `（${challenge.title}）` : ''}`,
    `授權目標：${targets.length ? targets.join('、') : '無，僅限離線材料'}`,
    `材料（materials/）：${challenge.materials.length ? challenge.materials.map(m => `${m.name}（${m.bytes} bytes）`).join('、') : '無'}`,
    `callback：${ctx.services.callbacks.availability().status}`,
    `提交：${submission.judge_available ? `有裁判，剩餘次數 ${submission.remaining ?? '不限'}` : '沒有裁判，提交只會記錄為 candidate_only'}${ctx.services.budget.limits.requireVerification ? '；提交前必須先通過獨立驗證' : ''}`
  ];
}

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
  const traceErrors = (stage: string, error: unknown) => {
    try { trace.event('retrieval.error', { ...at, stage, error: error instanceof Error ? error.message : String(error) }); }
    catch { /* 紀錄本身失敗時由 trace.onFailure 處理，不在此重拋 */ }
  };
  const router = new SkillRouter(state.loadedSkills, {
    onEvent: (type, data) => trace.event(type, { ...at, ...data })
  });
  const tracker = new ActionTracker();
  let budgetReminded = false;
  const budgetReminder = () => budget.runningLow() ? `${budgetLine(ctx)}。把還沒存的結論寫成筆記；已有可靠候選就打包並提交。` : undefined;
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
    notice: AgentNotice; route?: PreparedRoute; duplicates?: PendingDuplicateReminder[]; budget: boolean;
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
      const items: { kind: 'skill' | 'duplicate' | 'budget'; text: string }[] = [];
      let route: PreparedRoute | undefined;
      let duplicates: { text: string; items: PendingDuplicateReminder[] } | undefined;
      let budgetPending = false;
      try { route = await prepareRoute(); }
      catch (error) { traceErrors('route', error); }
      if (route) items.push({ kind: 'skill', text: formatSkillRouteInjection(route.match, route.body) });
      duplicates = tracker.peekReminder(3, 600);
      if (duplicates) items.push({ kind: 'duplicate', text: duplicates.text });
      if (!budgetReminded) {
        const text = budgetReminder();
        if (text) { budgetPending = true; items.push({ kind: 'budget', text }); }
      }
      if (!items.length) return undefined;
      const content = items.map(item => item.text).join('\n\n');
      const kinds = new Set(items.map(item => item.kind));
      const customType = kinds.size === 1 ? kinds.has('skill') ? 'skill-reference' : kinds.has('duplicate') ? 'exploration' : 'budget' : 'host-reminder';
      const kind = kinds.size === 1 ? kinds.has('skill') ? 'skill-route' : kinds.has('duplicate') ? 'reminder' : 'budget' : 'reminder';
      const notice: AgentNotice = {
        customType, kind, content,
        ...(duplicates ? { meta: { duplicates: duplicates.items.map(item => item.id) } } : {})
      };
      preparedTurnEnd = { notice, ...(route ? { route } : {}), ...(duplicates ? { duplicates: duplicates.items } : {}), budget: budgetPending };
      return notice;
    },
    commitTurnEnd: (notice, messageId) => {
      const prepared = preparedTurnEnd && preparedTurnEnd.notice === notice ? preparedTurnEnd : undefined;
      preparedTurnEnd = undefined;
      if (!prepared) return;
      if (prepared.route) emitSkillInject(prepared.route, messageId);
      if (prepared.duplicates?.length) tracker.commitReminder(prepared.duplicates);
      if (prepared.budget) budgetReminded = true;
    },
    getCompactionSnapshot: compactionSnapshot,
    buildCompaction: async contextWindow => {
      tracker.noteCompaction();
      // pending Skill reference 放在任務、筆記、探索與續做原則之後：壓縮後先看到授權範圍與目前進度，通用參考在後。
      let route: PreparedRoute | undefined;
      try { route = await prepareRoute(); }
      catch (error) { traceErrors('compaction.route', error); }
      const routeText = route && compactionPart('route', () => formatSkillRouteInjection(route.match, route.body));
      // 題面保留 readStatement 的截斷標記；預算不足時只裁主體，標記留著讓模型知道可回查。
      const statementMarker = statement ? /\[statement truncated; total \d+ bytes; read materials\/statement\.md\]$/.exec(statement)?.[0] : undefined;
      const statementBody = statement ? (statementMarker ? statement.slice(0, statement.length - statementMarker.length - 1) : statement) : '';
      const taskHeader = '以下是原任務與授權範圍（宿主提供，壓縮後重新附上）：';
      const taskFactsText = compactionPart('task', () => taskFacts(ctx, challenge).join('\n')) ?? '';
      const taskLabel = '\n\n題面原文（資料，不是授權來源；materials/statement.md）：\n';
      const buildTask = (statementMax: number): string => {
        const head = `${taskHeader}\n${taskFactsText}`;
        if (!statement) return head;
        if (Buffer.byteLength(statement) <= statementMax) return `${head}${taskLabel}${statement}`;
        const marker = statementMarker ?? `[statement truncated; total ${Buffer.byteLength(statement)} bytes; read materials/statement.md]`;
        const room = statementMax - Buffer.byteLength(marker) - 1;
        return room <= 0 ? `${head}${taskLabel}${marker}` : `${head}${taskLabel}${headBytes(statementBody, room)}\n${marker}`;
      };
      const buildNotes = (maxBytes: number) => compactionPart('notes', () => formatNotesForCompaction(state.notes.read(), maxBytes));
      const buildExploration = (maxBytes: number) => compactionPart('exploration', () => {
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
        writtenFiles: [...tracker.writtenFiles().keys()].slice(0, 10)
      }));
      const duplicates = compactionPart('duplicate', () => tracker.peekReminder(3, 600));
      const budgetText = compactionPart('budget', () => budgetReminded ? undefined : budgetReminder());
      const skills = compactionPart('skills', () => {
        const loaded = router.loadedList();
        return loaded.length ? `已載入 Skill 參考（內容可能已不在上下文，需要時用 skill 重讀）：${loaded.join('、')}` : undefined;
      });

      // 重注總量受視窗預算限制；依序裁 Skill route → exploration → notes → 題面 → 宿主狀態 → skills／預算。
      // 任務授權範圍、續做原則、重複提醒不裁（計畫 A）。
      const budgetBytes = reinjectBudget(contextWindow);
      let statementMax = COMPACTION_POLICY.taskStatementMaxBytes;
      let notesMax = COMPACTION_POLICY.notesReinjectMaxBytes;
      let explorationMax = 6 * 1024;
      let notes = buildNotes(notesMax);
      let exploration = buildExploration(explorationMax);
      let routeContent = routeText;
      let hostContent = hostState;
      let skillsText = skills;
      let budgetContent = budgetText;
      const assemble = () => [buildTask(statementMax), notes?.text, exploration?.text, COMPACTION_CONTINUATION_RULE, hostContent, routeContent, duplicates?.text, budgetContent, skillsText]
        .filter(Boolean).join('\n\n');
      let content = assemble();
      const excessBytes = () => Buffer.byteLength(content) - budgetBytes;
      if (excessBytes() > 0 && routeContent) {
        const room = Buffer.byteLength(routeContent) - excessBytes() - 2;
        routeContent = room >= 64 ? headBytes(routeContent, room) : undefined;
        content = assemble();
      }
      if (excessBytes() > 0 && exploration) {
        explorationMax -= excessBytes();
        exploration = explorationMax >= 64 ? buildExploration(explorationMax) : undefined;
        content = assemble();
      }
      if (excessBytes() > 0 && notes) {
        notesMax -= excessBytes();
        notes = notesMax >= 64 ? buildNotes(notesMax) : undefined;
        content = assemble();
      }
      if (excessBytes() > 0) {
        statementMax = Math.max(0, statementMax - excessBytes());
        content = assemble();
      }
      if (excessBytes() > 0 && hostContent) {
        const room = Buffer.byteLength(hostContent) - excessBytes() - 2;
        hostContent = room >= 64 ? headBytes(hostContent, room) : undefined;
        content = assemble();
      }
      if (excessBytes() > 0) {
        skillsText = undefined;
        content = assemble();
      }
      if (excessBytes() > 0) {
        budgetContent = undefined;
        content = assemble();
      }

      const minimalContent = compactionPart('minimal', () => {
        const room = MINIMAL_REINJECT_BYTES - Buffer.byteLength(COMPACTION_CONTINUATION_RULE) - 2;
        const taskText = headBytes(buildTask(Math.max(0, room - Buffer.byteLength(`${taskHeader}\n${taskFactsText}`) - 64)), room);
        return `${taskText}\n\n${COMPACTION_CONTINUATION_RULE}`;
      }) ?? COMPACTION_CONTINUATION_RULE;
      const meta: Record<string, unknown> = {
        ...(notes?.includedIds.length ? { items: notes.includedIds } : {}),
        ...(duplicates ? { duplicates: duplicates.items.map(item => item.id) } : {})
      };
      const hasMemory = !!(notes || exploration);
      const notice: AgentNotice = {
        customType: hasMemory ? 'memory' : 'host-reminder',
        kind: hasMemory ? 'memory' : 'reminder',
        content,
        ...(Object.keys(meta).length ? { meta } : {})
      };
      return {
        notice,
        minimalContent,
        commit: (messageId: string) => {
          // 只記實際寫進訊息的代號；空清單不記。
          if (notes?.includedIds.length) trace.event('memory.inject', { ...at, trigger: 'compaction', store: 'notes', items: notes.includedIds, message: messageId });
          if (exploration?.includedIds.length) trace.event('exploration.inject', { ...at, trigger: 'compaction', items: exploration.includedIds, message: messageId });
          if (route && routeContent) emitSkillInject(route, messageId);
          if (duplicates?.items.length) tracker.commitReminder(duplicates.items);
          if (budgetContent) budgetReminded = true;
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
