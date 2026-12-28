/**
 * 一道題的完整流程：開求解會話 → 送出任務 → 需要時請它繼續 → 依裁判回執判定結果。
 * 驗證由求解者透過工具觸發，在這裡開一個獨立會話執行；兩邊的交接內容完整寫入紀錄。
 */
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { openAgent, type Agent, type Reply } from './agent.js';
import { CookieJar } from './http-tools.js';
import { Notes } from './memory.js';
import type { ModelGateway } from './model-stream.js';
import type { PreparedRun } from './prepare.js';
import type { PreparedChallenge } from './run-prep.js';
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

function open(ctx: SolveContext, binding: SessionBinding, tools: Parameters<typeof openAgent>[0]['tools'], extra: Pick<Parameters<typeof openAgent>[0], 'afterCompaction' | 'reminder'> = {}): Promise<Agent> {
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

function taskMessage(ctx: SolveContext, challenge: PreparedChallenge): string {
  const targets = [challenge.target, ...(challenge.extraTargets ?? [])].flatMap(t => t ? [t.protocol === 'tcp' ? `tcp ${t.host}:${t.port}` : t.url!] : []);
  const submission = ctx.services.candidates.submission(challenge.id);
  return [
    `# 任務：${challenge.id}${challenge.title ? `（${challenge.title}）` : ''}`,
    `授權目標：${targets.length ? targets.join('、') : '無，僅限離線材料'}`,
    `材料（materials/）：${challenge.materials.length ? challenge.materials.map(m => `${m.name}（${m.bytes} bytes）`).join('、') : '無'}`,
    `callback：${ctx.services.callbacks.availability().status}`,
    `提交：${submission.judge_available ? `有裁判，剩餘次數 ${submission.remaining ?? '不限'}` : '沒有裁判，提交只會記錄為 candidate_only'}${ctx.services.budget.limits.requireVerification ? '；提交前必須先通過獨立驗證' : ''}`,
    budgetLine(ctx), '',
    '從 materials/statement.md（若有）開始，找出答案並提交。'
  ].join('\n');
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
  const state: ChallengeState = { challenge, notes: new Notes(), jar: new CookieJar(), httpBodies: new Map() };
  const binding = await bind(ctx, state, 'solver', `${challenge.id}-solver`);
  const active = () => { if (ctx.stopped()) throw new ToolRefused('run stopped'); };
  let verifications = 0;
  const agent = await open(ctx, binding, solverTools(services, binding, { active, verify: (version, call) => verify(ctx, binding, ++verifications, version, call) }), {
    afterCompaction: () => {
      const notes = state.notes.read();
      return notes.length ? { items: notes.map(n => n.id), text: `先前的對話已壓縮。這是你自己寫的有效筆記：\n${notes.map(n => `- ${n.id} [${n.kind}] ${n.text}${n.evidence.length ? `（證據：${n.evidence.join('、')}）` : ''}`).join('\n')}` } : undefined;
    },
    reminder: () => budget.runningLow() ? `${budgetLine(ctx)}。把還沒存的結論寫成筆記；已有可靠候選就打包並提交。` : undefined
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
