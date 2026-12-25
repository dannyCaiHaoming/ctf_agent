// progress.md 的人工可讀渲染，含終態證據段落。
import { ledgerNote } from './audit-projection.js';
import { object } from './redaction.js';
import { countOf, criticReviews, foldActiveWorkbookEntries, isRefutationRecord, isRefutationReviewed } from './review.js';
import { repeated, stagnationEntries } from './stagnation.js';
import type { FinalSummary, LedgerNote, ProgressEvent } from './types.js';
import { CAPABILITY_GAPS, PROGRESS_NOTE_STAGES, PROGRESS_ROUTES } from './vocabulary.js';

// Fixed vocabularies for the terminal-evidence section: anything outside them is rendered as `unknown`, never echoed.
const STOP_REASONS = new Set(['completed', 'budget', 'deadline', 'error', 'user_cancelled', 'model_request_timeout', 'model_stream_stalled', 'provider_error']);
const RUN_STATUSES = new Set(['completed', 'failed', 'budget_exceeded', 'deadline_exceeded', 'cancelled']);
const VERIFICATION_JUDGMENTS = new Set(['verified', 'rejected', 'inconclusive']);
const COMPLETION_OUTCOMES = new Set(['accepted', 'rejected', 'duplicate', 'invalid_state', 'closed']);

function cell(value: unknown): string {
  return String(value ?? '—').replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function notesOf(events: readonly ProgressEvent[], kind: 'critic' | 'decision'): Array<{ event: ProgressEvent; note: LedgerNote }> {
  return events.filter(event => event.kind === kind).map(event => ({ event, note: ledgerNote(object(event.facts), []) }));
}

function vocab(value: unknown, allowed: ReadonlySet<string>): string {
  return typeof value === 'string' && allowed.has(value) ? value : 'unknown';
}

function seqOf(event: ProgressEvent | undefined): string {
  return event && Number.isSafeInteger(event.seq) && event.seq >= 0 ? String(event.seq) : 'unavailable';
}

/**
 * Workbook exit statistics: the active entries after folding workbook.entry events (an entry superseded by a later event leaves the count), as fixed
 * vocabulary and counts only. Statuses outside the vocabulary are counted as `unknown`, never echoed.
 */
function workbookExits(live: readonly ProgressEvent[]): string {
  const all = foldActiveWorkbookEntries(live);
  const entries = all.filter(e => !e.invalidatedBy.length);
  const count = (slot: string, status?: string) => entries.filter(e => e.slot === slot && (status === undefined || e.status === status)).length;
  const split = (slot: string, statuses: readonly string[]) => statuses.map(status => `${status}=${count(slot, status)}`).join('／');
  const known: Record<string, readonly string[]> = { hypotheses: ['open', 'supported', 'refuted'], questions: ['open', 'answered', 'dropped'], candidate: ['proposed', 'withdrawn'] };
  const unknown = entries.filter(e => e.slot in known ? !known[e.slot]!.includes(e.status) : !['facts', 'refuted'].includes(e.slot)).length;
  const refuted = entries.filter(e => e.slot === 'refuted' || (e.slot === 'hypotheses' && e.status === 'refuted'));
  const premises = (key: 'tested' | 'assumed') => refuted.reduce((sum, e) => sum + e[key], 0);
  const nonExec = refuted.reduce((sum, e) => sum + (e.testedNonExec ?? 0), 0);
  const reviews = criticReviews(live);
  const allRefuted = all.filter(isRefutationRecord);
  const unreviewed = allRefuted.filter(e => !isRefutationReviewed({ id: e.id, challenge: e.challenge, seq: e.effectiveSeq, ...(e.activeInvalidators.length ? { activeInvalidators: e.activeInvalidators } : {}) }, reviews)).length;
  const invalidated = all.filter(e => e.invalidatedBy.length > 0).length;
  // Open ids (questions/hypotheses open, candidates proposed) and hypothesis-test writes: the host states what was left, the report need not copy it.
  const openIds = (slot: string, status: string) => {
    const ids = entries.filter(e => e.slot === slot && e.status === status).map(e => e.id).sort((a, b) => a - b);
    return `${slot}=[${ids.slice(0, OPEN_IDS_MAX).join(',')}${ids.length > OPEN_IDS_MAX ? `,…+${ids.length - OPEN_IDS_MAX}` : ''}]`;
  };
  const testWrites = live.filter(event => event.op === 'workbook.entry' && event.facts?.slot === 'hypotheses' && event.facts?.has_test === true).length;
  const testActive = entries.filter(e => e.slot === 'hypotheses' && e.hasTest).length;
  return `facts=${count('facts')}; hypotheses ${split('hypotheses', known.hypotheses!)}; refuted=${count('refuted')}（premises tested=${premises('tested')}／assumed=${premises('assumed')}，含 refuted hypotheses）; `
    + `questions ${split('questions', known.questions!)}; candidate ${split('candidate', known.candidate!)}${unknown ? `; unknown=${unknown}` : ''}${nonExec > 0 ? `; tested_non_exec=${nonExec}` : ''}; unreviewed_refutations=${unreviewed}; `
    + `open_ids ${openIds('questions', 'open')}／${openIds('hypotheses', 'open')}／${openIds('candidate', 'proposed')}; hypotheses_test_writes=${testWrites}（現行 has_test=${testActive}）`
    + `${invalidated > 0 ? `; invalidated_refutations=${invalidated}` : ''}`;
}
const OPEN_IDS_MAX = 32;

/** V21: the host's own end record, rendered apart from any role claim; a run from before V21 has no `run.end` and says so. */
function hostEnd(end: ProgressEvent | undefined, complete: boolean): string {
  if (!complete) return 'unavailable';
  if (!end) return 'none（V21 之前的 run，或未寫入 run.end）';
  const facts = object(end.facts), n = (key: string) => typeof facts[key] === 'number' ? String(facts[key]) : 'unknown';
  return `endReason=${typeof facts.endReason === 'string' ? facts.endReason : 'unknown'}（seq ${seqOf(end)}）; 宿主回合=${n('rounds')}; 連續無進展=${n('noProgressRounds')}; 已結算實驗=${n('experiments')}`;
}

/** Terminal evidence (design §3.6): fixed vocabulary, counts and seq only; never echoes note or candidate free text. */
function terminalEvidence(events: readonly ProgressEvent[], summary: FinalSummary): string[] {
  const live = events.filter(event => event.status !== 'denied');
  const stop = live.findLast(event => event.op === 'stop_marked');
  const complete = stop !== undefined;
  const last = (op: string) => complete ? live.findLast(event => event.op === op) : undefined;
  const notesBy = (kind: 'critic' | 'decision') => live.filter(event => event.kind === kind && event.op === 'progress.note');
  const coordinator = notesBy('decision'), critic = notesBy('critic');

  const lastDecision = coordinator.at(-1);
  const decisionFacts = object(lastDecision?.facts);
  const route = !complete ? 'unavailable' : lastDecision ? `route=${vocab(decisionFacts.route, PROGRESS_ROUTES)}, stage=${vocab(decisionFacts.stage, PROGRESS_NOTE_STAGES)}（seq ${seqOf(lastDecision)}）` : 'route=none, stage=none';
  const attribution = (label: string, notes: readonly ProgressEvent[]) => {
    const note = notes.at(-1);
    if (!complete) return `${label}=unavailable`;
    if (!note) return `${label}: notes=0, kind=none`;
    return `${label}: notes=${notes.length}, kind=${vocab(object(object(note.facts).capabilityGap).kind, CAPABILITY_GAPS)}（seq ${seqOf(note)}）`;
  };

  const trusted = summary.trustedResults;
  const candidates: number | 'unavailable' | 'unknown' = complete ? live.filter(event => event.op === 'package.published').length : 'unavailable';
  const verifications: number | 'unavailable' | 'unknown' = trusted ? countOf(trusted.verifications) : 'unavailable';
  const completions: number | 'unavailable' | 'unknown' = trusted ? countOf(trusted.completions) : 'unavailable';
  const counts = [candidates, verifications, completions];
  const num = (value: number | string) => typeof value === 'number' ? value : 0;
  const stage = counts.includes('unavailable') ? 'unavailable' : counts.includes('unknown') ? 'unknown'
    : num(completions) > 0 ? 'completion' : num(verifications) > 0 ? 'verification' : num(candidates) > 0 ? 'candidate' : 'no_candidate';
  const counted = (value: number | string, op: string) => typeof value === 'string' ? value : value === 0 ? '0' : `${value}（最後 seq ${seqOf(last(op))}）`;
  // Only a known zero supports claiming no result when the event is missing.
  const fromEvent = (event: ProgressEvent | undefined, count: number | string, read: (facts: Record<string, unknown>) => string) =>
    event ? read(object(event.facts)) : complete && count === 0 ? 'none' : 'unavailable';
  const seqFor = (event: ProgressEvent | undefined, count: number | string) =>
    event ? seqOf(event) : complete && count === 0 ? 'none' : 'unavailable';
  const verification = last('verification.registered'), completion = last('completion.saved');
  const judgment = fromEvent(verification, verifications, facts => vocab(facts.effectiveJudgment, VERIFICATION_JUDGMENTS));
  const outcome = fromEvent(completion, completions, facts => vocab(facts.businessOutcome, COMPLETION_OUTCOMES));
  const solved = fromEvent(completion, completions, facts => typeof facts.solved === 'boolean' ? String(facts.solved) : 'unknown');

  return ['## 終態證據', '', '> 宿主事實與角色判斷分欄記錄，不合併成單一結論；只列固定詞彙、計數與 seq，不輸出 note 或候選自由文字。`root_idle` 不在事件流中，以 state/run.json 為準。',
    '> 缺值三分：`0` 是來源完整而無事件；`unavailable` 是來源缺失；`unknown` 是有事件但無法判定。', '',
    `- Host 終態: reason=${complete ? `${vocab(object(stop.facts).reason, STOP_REASONS)}（seq ${seqOf(stop)}）` : 'unavailable'}; status=${vocab(summary.status, RUN_STATUSES)}`,
    `- Host run 生命週期（宿主事實）: ${hostEnd(complete ? live.findLast(event => event.op === 'run.end') : undefined, complete)}`,
    `- Coordinator 路由（角色決策，非宿主事實）: decisions=${complete ? coordinator.length : 'unavailable'}; 最後一筆 ${route}`,
    `- 角色歸因（各角色自述的 capabilityGap，未經驗證）: ${attribution('Coordinator', coordinator)}; ${attribution('Critic', critic)}`,
    `- 已到達階段（宿主事實，取最高者）: **${stage}**; candidates=${counted(candidates, 'package.published')}; verifications=${counted(verifications, 'verification.registered')}; completions=${counted(completions, 'completion.saved')}`,
    `- 工作簿出口（現行條目，由 workbook.entry 事件摺疊；只列計數）: ${complete ? workbookExits(live) : 'unavailable'}`,
    `- 最後驗證 effectiveJudgment=${judgment}（seq ${seqFor(verification, verifications)}）; 最後完成 businessOutcome=${outcome}, solved=${solved}（seq ${seqFor(completion, completions)}）`, ''];
}

/** Review binding of a note as host-recorded identity: challenge and reviewed ids (both optional; legacy notes have neither). */
function noteBinding(note: LedgerNote): string {
  const parts = [...(note.challenge ? [`challenge=\`${note.challenge}\``] : []), ...(note.review_mode ? [`review_mode=${note.review_mode}`] : []), ...(note.reviewed_ids ? [`reviewed_ids=[${note.reviewed_ids.join(',')}]`] : [])];
  return parts.length ? `［${parts.join('; ')}］` : '';
}
function noteChecks(note: LedgerNote): string {
  return note.required_checks?.length ? `；必查項：${note.required_checks.map((c, i) => `(${i + 1}) ${c}`).join(' ')}` : '';
}
function noteSkipReview(note: LedgerNote): string {
  return note.skip_review_reason ? `；跳過復核理由：${note.skip_review_reason}` : '';
}
/** V18: the closed stop reason code (a role claim, not a host fact) and the cleaned unverified risks. */
function noteStopFacts(note: LedgerNote): string {
  return `${note.stop_reason_code ? `；停止原因碼（角色自述）：${note.stop_reason_code}${note.stopReasonSupported === undefined ? '' : note.stopReasonSupported ? '（宿主核對：相符）' : '（宿主核對：不符）'}` : ''}${note.unverified_risks?.length ? `；未驗證風險：${note.unverified_risks.map((r, i) => `(${i + 1}) ${r}`).join(' ')}` : ''}`;
}

export function renderProgressMarkdown(events: readonly ProgressEvent[], summary: FinalSummary): string {
  const lines: string[] = ['# CTF Agent run progress', '', '> 本檔是去敏的人工入口；完整原始訊息仍在 `evidence/`。事件只表示宿主可定位的事實，Critic 判斷不是 solved 依據。', ''];
  lines.push('## Run 摘要', '', `- Status: **${summary.status}**`, `- Model: \`${summary.model}\``,
    `- Budget: ${summary.budget.maxModelCalls} model calls / ${summary.budget.maxObservableTokens} observable tokens`,
    `- Observed: ${summary.usage.availability}, ${summary.usage.observableTokens} tokens${summary.usage.lowerBound ? '（下限／不完整）' : ''}`, '');
  if (summary.rootResult) {
    const r = summary.rootResult;
    lines.push(`- Report completeness: **${r.completeness}** (${r.reason})`,
      `- Report source: user=${r.userMessageID ?? 'unknown'}, assistant=${r.assistantMessageID ?? 'unknown'}; finish=${r.finish ?? 'unknown'}; completed=${r.completed}; textChars=${r.textChars}; hasError=${r.hasError}`,
      `- Report metadata: created=${r.assistantCreated ?? 'unknown'}, completed=${r.assistantCompleted ?? 'unknown'}; evidence: ${r.evidence ?? 'unavailable'}; 判定來源見 state/run.json（收束前觀測凍結，非原子最終快照）; observedAt=${r.observedAt ?? 'unknown'}; exportedSourceMatches=${r.exportedSourceMatches ?? 'unknown'}`,
      '- complete 只表示報告正常結束且有文字，不表示內容正確或 solved。', '');
  }
  if (summary.trustedResults) lines.push(`- 可信產物記錄數量：publications=${summary.trustedResults.publications}, verifications=${summary.trustedResults.verifications}, completions=${summary.trustedResults.completions}；記錄位於 evidence/publications.json、evidence/verification-results.json、evidence/completion-results.json；數量不代表 verified 或 solved。`, '');
  lines.push(...terminalEvidence(events, summary));
  const latestByChallenge = new Map<string, ProgressEvent>();
  for (const event of events) if (event.challenge) latestByChallenge.set(event.challenge, event);
  lines.push('## Challenge 進度', '');
  if (!latestByChallenge.size) lines.push('- 尚未建立 challenge 綁定。');
  else for (const [challenge, event] of latestByChallenge) {
    const shutdownAfterCompletion = summary.status === 'completed' && event.kind === 'session' && /^(aborted|stop_|revoke|usage\.)/.test(event.op);
    if (!shutdownAfterCompletion) {
      lines.push(`- \`${challenge}\`: 最後事件 \`${event.op}\` — ${event.summary}`);
      continue;
    }
    const lastSubstantive = [...events].reverse().find(candidate => candidate.challenge === challenge &&
      !(candidate.kind === 'session' && /^(aborted|stop_|revoke|usage\.)/.test(candidate.op)));
    lines.push(`- \`${challenge}\`: run 正常完成；session 在收束時結束${lastSubstantive ? `。最後非收束事件 \`${lastSubstantive.op}\` — ${lastSubstantive.summary}` : ''}`);
  }
  lines.push('', '## 停滯／重複訊號', '', '> 以下只列重複動作，不自行判定死循環；語義判斷見 Recovery Critic。', '');
  const groups = repeated(events);
  if (!groups.length) lines.push('- 尚無相同工具參數 fingerprint 的重複。');
  else for (const group of groups) lines.push(`- \`${group.tool}\` 重複 ${group.count} 次；fingerprint \`${group.fingerprint.slice(0, 16)}\`；摘要：\`${JSON.stringify(group.summary)}\``);
  lines.push('', '> 結果指紋（outcomeFingerprint）只是宿主對已捕獲結果的機械雜湊，不含參數或原文；連續相同結果不等於死循環，非語義判定。', '');
  const signals = stagnationEntries(events);
  if (!signals.length) lines.push('- 尚無 http.request／job.run 結果指紋。');
  else for (const { signal, hasOutcomes } of signals) {
    const closureNote = signal.closuresSinceReview > 0 ? `；自上次 Critic／候選後觸發探索 closure ${signal.closuresSinceReview} 次` : '';
    const httpNote = signal.jobsSinceLastHttpCall !== undefined ? `；距上次 HTTP 呼叫完成或逾時以來，結束或逾時的 job.run 共 ${signal.jobsSinceLastHttpCall} 次` : '';
    const directionNote = signal.hypothesisWritten
      ? `；距上次 hypotheses 寫入以來，完成或逾時的 HTTP／job 呼叫共 ${signal.callsSinceLastHypothesis} 次`
      : signal.callsSinceLastHypothesis > 0 ? `；尚未寫入 hypotheses（已完成或逾時的 HTTP／job 呼叫共 ${signal.callsSinceLastHypothesis} 次）` : '';
    if (!hasOutcomes) lines.push(`- \`${signal.challenge}\`: 無工具結果指紋${closureNote}${httpNote}${directionNote}`);
    else lines.push(`- \`${signal.challenge}\`: 最近連續相同結果 ${signal.consecutiveSameOutcome} 次${signal.lastRepeatedTool ? `（\`${signal.lastRepeatedTool}\`）` : ''}；距上次工作簿條目／新產物發布已執行 ${signal.toolsSinceWorkbookChange} 次${signal.repeatedOutcomes.length ? `；重複結果：${signal.repeatedOutcomes.map(g => `\`${g.tool}\` \`${g.outcomeFingerprint}\` ×${g.count}`).join('、')}` : ''}${closureNote}${httpNote}${directionNote}`);
  }
  lines.push('', '## Recovery Critic 判斷', '');
  const critic = notesOf(events, 'critic');
  if (!critic.length) lines.push('- 尚無 Recovery Critic 結構化判斷。');
  else for (const { note } of critic) lines.push(`- **${note.route}**（${note.stage}）${noteBinding(note)}${note.summary}${note.blocker ? `；卡點：${note.blocker}` : ''}${note.repeatedRoute ? `；重複路線：${note.repeatedRoute}` : ''}${note.nextAction ? `；下一步：${note.nextAction}` : ''}${noteChecks(note)}${noteStopFacts(note)}`);
  lines.push('', '## Coordinator 決策', '');
  const decisions = notesOf(events, 'decision');
  if (!decisions.length) lines.push('- 尚無 Coordinator 結構化決策。');
  else for (const { note } of decisions) lines.push(`- **${note.route}**（${note.stage}）${noteBinding(note)}${note.summary}${note.nextAction ? `；下一步：${note.nextAction}` : ''}${noteChecks(note)}${noteSkipReview(note)}${noteStopFacts(note)}`);
  lines.push('', '## 能力缺口候選', '');
  const gaps = [...critic, ...decisions].flatMap(({ note }) => note.capabilityGap ? [note.capabilityGap] : []);
  if (!gaps.length) lines.push('- 尚無已記錄的能力缺口。');
  else for (const gap of gaps) lines.push(`- \`${gap.kind}\`: ${gap.detail}`);
  lines.push('', '## 事件時間線', '', '| seq | elapsed | role | challenge | event | status | summary |', '| ---: | ---: | --- | --- | --- | --- | --- |');
  const shown = events.length > 500 ? events.slice(-500) : events;
  if (events.length > shown.length) lines.push('', `> 只顯示最後 ${shown.length} 個事件；完整時間線見 \`progress.jsonl\`。`);
  for (const event of shown) lines.push(`| ${event.seq} | ${event.elapsedMs}ms | ${cell(event.role)} | ${cell(event.challenge)} | \`${cell(event.op)}\` | ${cell(event.status)} | ${cell(event.summary)} |`);
  lines.push('', '## 證據索引', '', '- `progress.jsonl`: 本次 run 的完整去敏事件流。', '- `evidence/control-audit.json`: 原始控制審計。',
    '- `evidence/tool-resources.json`: 工具資源終態。', '- `evidence/task-executions.json`: 子任務生命週期。', '- `evidence/sessions.json`: 會話與 usage 摘要。',
    '- `evidence/messages-*.json`: 完整訊息；可能含候選，只供受控復盤。', '- `evidence/verification-results.json`／`completion-results.json`: 驗證與可信完成結果。', '');
  return lines.join('\n');
}
