/** Background execution facts only: never persist text, reasoning or error payloads. */
export interface ChildSource {
  status: 'unknown' | 'associated' | 'conflict'; userMessageID: string | null;
  observedAt: number | null; reason: string;
}
export interface ChildResult {
  userMessageID: string | null; assistantMessageID: string | null;
  finish: string | null; completed: boolean; textChars: number; hasError: boolean;
  completeness: 'complete' | 'incomplete' | 'unknown'; reason: string; observedAt: number;
  /** V18: `finish=length` steps of this result (ignored empty intermediate steps plus the chosen one); present only when intermediate steps were ignored. */
  lengthSteps?: number;
}
export type ChildMessage = {
  info: { id?: string; sessionID?: string; role: string; parentID?: string; finish?: string; error?: unknown; time?: { created?: number; completed?: number };
    /** V19-A3：bridge 依 `idle` 記錄計算的 execution 段號；只有 bridge 能填，原始訊息的同名欄位不被採用。 */
    readonly executionSegment?: number;
    /** V19-A3：bridge 依原始 `type` 標記的 trigger 類別，只出現在 user/synthetic 投影上。 */
    readonly triggerKind?: 'user' | 'synthetic' };
  parts?: Array<{
    type: string; text?: string; id?: string; tool?: string; callID?: string;
    metadata?: Record<string, unknown>;
    state?: { status: string; metadata?: Record<string, unknown> };
  }>;
};
export const unknownChildResult = (source: ChildSource, reason: string): ChildResult => ({userMessageID:source.userMessageID,assistantMessageID:null,finish:null,completed:false,textChars:0,hasError:false,completeness:'unknown',reason,observedAt:Date.now()});
const finiteTime = (value: number | null): value is number => typeof value === 'number' && Number.isFinite(value);
const isSegmentNo = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Decision-relevant projection: actual text and tool facts, plus the bridge's segment/trigger facts, so duplicate IDs
 * outside the selected parent can never hide a contradiction. Never filter conflicts away or choose by SDK array order.
 */
function projectChildMessage(m: ChildMessage) {
  const id = typeof m.info.id === 'string' && m.info.id.length > 0 ? m.info.id : null;
  return {
    id, sessionID:m.info.sessionID??null, role:m.info.role, parentID:m.info.parentID??null,
    executionSegment:m.info.executionSegment??null, triggerKind:m.info.triggerKind??null,
    finish:m.info.finish??null, created:m.info.time?.created??null, completed:m.info.time?.completed??null,
    hasError:!!m.info.error, text:(m.parts??[]).filter(p=>p.type==='text').map(p=>p.text??'').join(''),
    tools:(m.parts??[]).filter(p=>p.type==='tool').map(p=>({
      id:p.id??null, tool:p.tool??null, callID:p.callID??null, status:p.state?.status??null,
      providerExecuted:p.metadata?.providerExecuted??false, interrupted:p.state?.metadata?.interrupted??false,
    })),
  };
}
type ProjectedMessage = ReturnType<typeof projectChildMessage>;

/**
 * 比較用的序列化：原生 JSON.stringify 會把 NaN/Infinity 變成 null，使非法時間與缺值看似相同；
 * 這裡為每個純量加上型別標記，數字、字串與 bigint 不會互相撞形。
 */
const projectionKey = (p: ProjectedMessage): string => JSON.stringify(p, (_key, value: unknown) =>
  typeof value === 'number' ? `n:${value}` : typeof value === 'string' ? `s:${value}` : typeof value === 'bigint' ? `b:${value}` : value);

type Selection =
  | { kind: 'direct' }
  | { kind: 'unknown'; reason: string }
  | { kind: 'expanded'; assistants: ProjectedMessage[]; lastTriggerID: string };
const DIRECT: Selection = { kind: 'direct' };
const refuse = (reason: string): Selection => ({ kind: 'unknown', reason });

/** Multi-message selection requires the caller's trusted ordinary-completed boundary. */
export function classifyChildResult(messages: readonly ChildMessage[], childID: string, source: ChildSource, ordinaryCompleted = false): ChildResult {
  const result = unknownChildResult(source, 'missing_user');
  if (source.status !== 'associated' || !source.userMessageID) return unknownChildResult(source, source.status === 'conflict' ? 'source_conflict' : 'missing_source');
  const selection = selectSegment(messages, childID, source.userMessageID, ordinaryCompleted);
  if (selection.kind === 'unknown') return { ...result, reason: selection.reason };
  if (selection.kind === 'direct') return classifyDirect(messages, childID, source.userMessageID, ordinaryCompleted, result);
  // V19-A3：跨 parent 時終態只能屬於最後一個 trigger；最後 trigger 沒有合法終態時不回頭採用較早 parent 的 stop/length。
  const chosen = selectV18Terminal(selection.assistants);
  if (!chosen || chosen.assistant.parentID !== selection.lastTriggerID) return { ...result, reason: 'multiple_assistants' };
  return finalize(result, chosen.assistant, chosen.intermediate.size);
}

/**
 * V19-A3：決定是否在同一 execution segment 內跨 parent 歸因。
 *
 * - 來源沒有段號（舊資料、舊 bridge）→ 直接路徑；時間無法證明執行連續性，因此不以時間推測跨段。
 * - 來源有段號時，明確屬於其他段、卻掛在來源上的 assistant 不能成為直接結果。
 * - `ordinaryCompleted !== true` → 直接路徑；execution 狀態與 report 完整度是兩個獨立事實。
 * - 同段出現第二個普通 user、未知 trigger 類別或未歸屬 assistant → unknown，不把可疑終態靜默排除。
 * - 同段沒有 bridge 明確標記的 synthetic → 直接路徑；有則進入擴展驗證，失敗一律 unknown、不回退直接結果。
 */
function selectSegment(messages: readonly ChildMessage[], childID: string, sourceID: string, ordinaryCompleted: boolean): Selection {
  const projected = messages.map(projectChildMessage);
  const sourceCopies = projected.filter(p => p.id === sourceID);
  const anchor = sourceCopies.find(p => p.executionSegment !== null);
  if (!anchor) return DIRECT;
  // 先比對來源的所有副本，避免段號取決於 SDK 陣列順序。
  if (new Set(sourceCopies.map(projectionKey)).size > 1) return refuse('message_conflict');
  const segment = anchor.executionSegment;
  if (!isSegmentNo(segment)) return refuse('message_identity');
  if (projected.some(p => p.role === 'assistant' && p.parentID === sourceID && p.executionSegment !== null && p.executionSegment !== segment)) return refuse('message_identity');
  if (ordinaryCompleted !== true) return DIRECT;

  const members = projected.filter(p => p.executionSegment === segment);
  // 先判定同 ID 副本是否矛盾（含其他 parent、segment、session），再看段內是否可疑，結果不受陣列順序影響。
  if (hasConflictingCopies(projected, new Set(members.map(p => p.id)))) return refuse('message_conflict');
  const synthetic = members.filter(p => p.id !== sourceID && p.role === 'user' && p.triggerKind === 'synthetic');
  const triggerIDs = new Set<string>([sourceID]);
  for (const p of synthetic) if (p.id) triggerIDs.add(p.id);
  // parts.synthetic 不能證明原始訊息類別；只有 bridge 的 triggerKind 算數。
  const suspicious = members.some(p => p.id !== sourceID && (p.role === 'user'
    ? p.triggerKind !== 'synthetic'
    : p.role !== 'assistant' || p.parentID === null || !triggerIDs.has(p.parentID)));
  if (suspicious) return refuse('multiple_assistants');
  if (!synthetic.length) return DIRECT;
  return expandSegment(projected, members, childID, sourceID, segment);
}

/** V19-A3：同段跨 parent 的完整驗證；任何資料不完整都 fail-closed。 */
function expandSegment(projected: readonly ProjectedMessage[], members: readonly ProjectedMessage[], childID: string, sourceID: string, segment: number): Selection {
  if (members.some(p => !p.id)) return refuse('message_identity');
  // 同 ID 副本已在 selectSegment 證明完全相同；完全相同的 assistant 投影才可去重，不重複計入 lengthSteps。
  const unique = new Map<string, ProjectedMessage>();
  for (const p of members) if (p.id) unique.set(p.id, p);
  const counts = new Map<string, number>();
  for (const p of projected) if (p.id) counts.set(p.id, (counts.get(p.id) ?? 0) + 1);
  const values = [...unique.values()];
  const triggers = values.filter(p => p.role === 'user');
  // Trigger 重複即使內容相同也不去重：bridge 已因重複 ID 拒絕綁定 parent，不能在這裡恢復。
  if (triggers.some(t => counts.get(t.id ?? '') !== 1)) return refuse('multiple_assistants');
  if (values.some(p => p.sessionID !== childID)) return refuse('message_identity');
  const source = unique.get(sourceID);
  if (!source || source.role !== 'user') return refuse('missing_user');
  if (source.triggerKind !== 'user') return refuse('multiple_assistants');

  // 可信時間區間：T0 = 來源，T1..Tn = synthetic；來源早於所有 synthetic，trigger 嚴格遞增。
  const synthetic = triggers.filter(t => t !== source);
  if (![source, ...synthetic].every(t => finiteTime(t.created))) return refuse('multiple_assistants');
  const chain = [source, ...synthetic.sort((a, b) => (a.created ?? 0) - (b.created ?? 0))];
  const created = chain.map(t => t.created ?? NaN);
  for (let i = 1; i < created.length; i++) if (!((created[i - 1] ?? NaN) < (created[i] ?? NaN))) return refuse('multiple_assistants');
  const triggerIndex = new Map<string | null, number>(chain.map((t, i) => [t.id, i]));
  // 混合 metadata：掛在合法 trigger 上卻不在本段的 assistant 不能被忽略。
  if (projected.some(p => p.role === 'assistant' && p.parentID !== null && triggerIndex.has(p.parentID) && p.executionSegment !== segment)) return refuse('multiple_assistants');

  const assistants = values.filter(p => p.role === 'assistant');
  for (const a of assistants) {
    const index = triggerIndex.get(a.parentID);
    const start = index === undefined ? undefined : created[index];
    const next = index === undefined ? undefined : created[index + 1];
    if (start === undefined || !finiteTime(a.created) || !finiteTime(a.completed) || a.created < start || a.created > a.completed) return refuse('multiple_assistants');
    // 舊 parent 的 assistant 必須在下一個 trigger 之前完成，否則它其實落在新 trigger 的區間內。
    if (next !== undefined && !(a.completed < next)) return refuse('multiple_assistants');
  }
  // 跨 parent 的 assistant 必須能由時間唯一排序：拒絕並列與重疊；陣列順序不決定終態。
  const ordered = [...assistants].sort((a, b) => (a.created ?? 0) - (b.created ?? 0));
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1], cur = ordered[i];
    if (!prev || !cur || !((prev.created ?? NaN) < (cur.created ?? NaN)) || !((prev.completed ?? NaN) <= (cur.created ?? NaN))) return refuse('multiple_assistants');
  }
  const last = chain.at(-1);
  if (!last?.id) return refuse('message_identity');
  return { kind: 'expanded', assistants, lastTriggerID: last.id };
}

/** Any two copies of one of `ids` (anywhere in the list) whose full projection differs. */
function hasConflictingCopies(projected: readonly ProjectedMessage[], ids: ReadonlySet<string | null>): boolean {
  const keys = new Map<string, string>();
  for (const p of projected) {
    if (!p.id || !ids.has(p.id)) continue;
    const key = projectionKey(p), prior = keys.get(p.id);
    if (prior !== undefined && prior !== key) return true;
    keys.set(p.id, key);
  }
  return false;
}

/** Pre-V19 direct-parent classification, unchanged: only assistants whose parent is the frozen user are considered. */
function classifyDirect(messages: readonly ChildMessage[], childID: string, sourceID: string, ordinaryCompleted: boolean, result: ChildResult): ChildResult {
  const relevant = messages.filter(m=>m.info.id===sourceID || m.info.role==='assistant'&&m.info.parentID===sourceID);
  const selectedIDs = new Set(relevant.map(m=>m.info.id));
  const unique = new Map<string, ProjectedMessage>();
  const keys = new Map<string, string>();
  for (const m of messages.filter(m=>selectedIDs.has(m.info.id))) {
    const p=projectChildMessage(m);
    if (!p.id) return {...result,reason:'message_identity'};
    const key=projectionKey(p), prior=keys.get(p.id);
    if(prior!==undefined && prior!==key) return {...result,reason:'message_conflict'};
    keys.set(p.id,key);unique.set(p.id,p);
  }
  if([...unique.values()].some(m=>m.sessionID!==null && m.sessionID!==childID))return {...result,reason:'message_identity'};
  const user=unique.get(sourceID);
  if(!user || user.role!=='user') return result;
  const assistants=[...unique.values()].filter(m=>m.role==='assistant'&&m.parentID===sourceID);
  const [only] = assistants;
  if(!only) return {...result,reason:'missing_assistant'};
  if(assistants.length===1) return finalize(result, only, 0);
  if(!ordinaryCompleted) return {...result,reason:'multiple_assistants'};
  const chosen=selectV18Terminal(assistants);
  return chosen ? finalize(result, chosen.assistant, chosen.intermediate.size) : {...result,reason:'multiple_assistants'};
}

/**
 * V18 terminal rule shared by the direct and the V19 cross-parent paths: the last strictly ordered no-tool terminal
 * decides; earlier terminals must be empty `length` steps; every other message must be a settled, host-visible tool step
 * (with or without body text) that completed no later than the chosen terminal started.
 */
function selectV18Terminal(assistants: readonly ProjectedMessage[]): { assistant: ProjectedMessage; intermediate: ReadonlySet<ProjectedMessage> } | undefined {
  const terminals=assistants.filter(m=>!m.tools.length && !m.hasError && finiteTime(m.completed) && (m.finish==='stop'||m.finish==='length'));
  // V18: earlier empty `length` steps are intermediate only when every terminal is strictly ordered (no tie, no overlap); the last one decides.
  const ordered=[...terminals].sort((a,b)=>(a.created??0)-(b.created??0));
  if(ordered.some(m=>!finiteTime(m.created) || !finiteTime(m.completed) || m.created>m.completed)) return undefined;
  for(let i=1;i<ordered.length;i++) if(!((ordered[i-1]?.completed??NaN) < (ordered[i]?.created??NaN))) return undefined;
  if(ordered.slice(0,-1).some(m=>m.finish!=='length' || m.text.trim()!=='')) return undefined;
  const assistant=ordered.at(-1);
  if(!assistant || !finiteTime(assistant.created)) return undefined;
  const terminalStart=assistant.created;
  const intermediate=new Set(ordered.slice(0,-1));
  for(const step of assistants) {
    if(step===assistant || intermediate.has(step)) continue;
    if(step.hasError || !step.tools.length || !['tool-calls','stop','length'].includes(step.finish??'') ||
      !finiteTime(step.created) || !finiteTime(step.completed) || step.created>step.completed || step.completed>terminalStart ||
      step.tools.some(t=>!['completed','error'].includes(t.status??'') || t.providerExecuted!==false || t.interrupted!==false)) return undefined;
  }
  return { assistant, intermediate };
}

function finalize(result: ChildResult, assistant: ProjectedMessage, intermediateCount: number): ChildResult {
  result.assistantMessageID=assistant.id;result.finish=assistant.finish;
  result.completed=finiteTime(assistant.completed);
  result.textChars=assistant.text.length;result.hasError=assistant.hasError;
  if(intermediateCount>0)result.lengthSteps=intermediateCount+(assistant.finish==='length'?1:0);
  if(result.hasError){result.completeness='incomplete';result.reason='error';}
  else if(!result.completed)result.reason='not_completed';
  // Even a single stop-with-tools message is still a tool step, not a report.
  else if(assistant.tools.length)result.reason='tool_message';
  else if(result.finish==='length'){result.completeness='incomplete';result.reason='length';}
  else if(result.finish==='stop'){result.completeness=assistant.text.trim()?'complete':'incomplete';result.reason=assistant.text.trim()?'stop':'missing_text';}
  else result.reason='unknown_finish';
  return result;
}
