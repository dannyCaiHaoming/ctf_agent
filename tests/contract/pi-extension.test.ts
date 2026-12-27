import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Contracts from '@ctf/pi-bridge';
import {
  CALLBACK_ARG_HINTS, classifyCallbackCreateArgError, COMPACTION_RETENTION_RULES, createPiHostExtension, createCtfPiController,
  MANAGED_TOOL_DESCRIPTIONS, MANAGED_TOOL_NAMES, managedArguments, managedToolId, managedToolRule, STRICT_TOOLS, toolDescription
} from '../../apps/pi-extension/src/index.js';
import type * as Local from '../../apps/pi-extension/src/types.js';
import { completionText, syncText } from '../../apps/pi-extension/src/display.js';
import { acceptsArgs, requiredKeys, schemaKeys } from './helpers/pi-contract-harness.js';
import { CALLBACK_ARG_HINTS as HOST_CALLBACK_HINTS, ControlDenied } from '../../apps/launcher/src/control/policy.js';
import { DESCRIPTION_BUDGET, DESCRIBED_TOOLS, GENERIC_DESCRIPTION_TOOLS, MANAGED_TOOL_NAMES_EXPECTED, STRICT_TOOLS_EXPECTED } from './helpers/contract-expectations.js';
import {
  CONTROL_TOKEN, createExtensionHarness, createSessionHarness, createTrackedControl, denied, fakeContext, isSummaryRequest, RawReply, requestText,
  textReply, toolCallReply, zeroUsage, type ControlCall, type ExtensionHarness, type ExtensionHarnessOptions, type Reply, type SessionHarness
} from './helpers/pi-extension-test-harness.js';
import { deferred, sleep } from './helpers/async-utils.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// WP-3：Pi Host Foundation Extension。控制面是 127.0.0.1 假服務；不連外、不呼叫模型。資料皆為合成。

const temp = useTempCleanup();
beforeEach(() => { vi.stubEnv('PI_OFFLINE', '1'); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const ALL_TOOLS = [...MANAGED_TOOL_NAMES_EXPECTED];
const UUID = '123e4567-e89b-12d3-a456-426614174000';

const extension = (options: ExtensionHarnessOptions = {}) => createExtensionHarness(temp, options);
/** coordinator 或指定角色的 session，assistant id 已登記。 */
async function session(h: ExtensionHarness, sessionID = 'A', agent = 'domain-solver', messageID = 'msg_a1') {
  await h.start(sessionID, agent);
  h.assistant(sessionID, messageID);
}
const facts = (over: Partial<Local.ModelCallFacts> = {}): Local.ModelCallFacts => ({
  requestKind: 'primary', attempt: 0, providerID: 'p', modelID: 'm', messageID: 'msg_u1', requestMessageIDs: ['msg_u1'],
  engineMaxTokens: 4_000, requestMaxTokensObserved: 4_000, ...over
});
const assistantMessage = (over: Record<string, unknown> = {}) => ({
  role: 'assistant', api: 'openai-completions', provider: 'p', model: 'm', content: [{ type: 'text', text: 'x' }], stopReason: 'stop',
  usage: { input: 10, output: 8, reasoning: 3, cacheRead: 1, cacheWrite: 2, totalTokens: 21 }, timestamp: 1_000, ...over
});
/** 一次准入的主呼叫加上它的終態與 `message_end`。 */
async function respond(h: ExtensionHarness, sessionID: string, message: Record<string, unknown>, outcome: Partial<Local.GateRequestOutcome> = {}, admitNo = 1, attempt = 0) {
  h.gate.onRequestSettled(sessionID, { admitNo, attempt, requestKind: 'primary', status: message.stopReason === 'error' || message.stopReason === 'aborted' ? 'failed' : 'completed', ...outcome });
  await h.emit('message_end', sessionID, { message: assistantMessage(message) });
}
const modelEvents = async (h: { flush: (id: string) => Promise<void>; control: ExtensionHarness['control'] }, sessionID: string) => {
  await h.flush(sessionID);
  return h.control.calls.filter(call => call.operation === 'model.event' && call.sessionID === sessionID).map(call => call.input);
};

// -----------------------------------------------------------------------------------------------------------------
// 工具註冊與參數契約
// -----------------------------------------------------------------------------------------------------------------

/** 每個宣告欄位都有合法值的完整參數，供逐欄變異與既有 Effect schema 比對。 */
const FULL: Record<string, Array<Record<string, unknown>>> = {
  'recon.note': [{ kind: 'decision', related_ids: [1], evidence_refs: ['ref'], observation: 'o', assessment: 'a', next_action: 'n', next_reason: 'r', slot: 'facts',
    text: 't', status: 'open', scope: 's', test: 't', prediction: 'p', filter: 'f', supersedes: 1, missing_primitives: ['x'],
    premises: [{ statement: 's', status: 'tested', refs: ['r'] }], invalidates: [1], challenge: 'c' }],
  'recon.read': [{ kind: 'tool', after_id: 0, ids: [1], step_id: 's', cursor: '1:2', start_sequence: 0, end_sequence: 1, limit: 1 }],
  'experience.search': [{ query: 'q', tags: ['t'], kind: 'lesson', limit: 1 }],
  'experience.read': [{ kind: 'lesson', id: 'i', version: 1, cursor: 'c' }],
  'progress.read': [{ limit: 1 }],
  'progress.note': [{ stage: 'solve', route: 'continue', summary: 's', blocker: 'b', repeatedRoute: 'r', nextAction: 'n', capabilityGap: { kind: 'tool', detail: 'd' },
    challenge: 'c', reviewed_ids: [1], required_checks: ['c'], skip_review_reason: 's', stop_reason_code: 'solved', unverified_risks: ['u'], review_mode: 'triage' }],
  'completion.request': [{ challenge: 'c', version: 'v', result: 'r' }],
  'verification.report': [
    { judgment: 'verified', mode: 'reproduce', rationale: 'r', sourceFlow: 's', premises: [{ statement: 's', status: 'assumed' }], issues: ['i'],
      requirements: { continuousIntegrity: true, declaredDependenciesOnly: false },
      evidence: [{ kind: 'job', job: 'j', stream: 'stdout', start: 0, end: 1, necessary: true, context: 'c' }, { kind: 'artifact', ref: 'r', start: 0, end: 1, necessary: false, context: 'c' }],
      comparison: { evidence: 0, start: 0, end: 1 } },
    { judgment: 'rejected', mode: 'llm', rationale: 'r', sourceFlow: 's', comparison: { evidence: 0, match: 'exact' } }
  ],
  'verification.read': [{ challenge: 'c', version: 'v', result: 'r', cursor: 'c' }],
  'package.prepare': [{}],
  'package.publish': [{ candidate: { ref: 'r', start: 0, end: 1 }, files: [{ kind: 'artifact', ref: 'r', path: 'p', purpose: 'script' }, { kind: 'material', name: 'm', path: 'p', purpose: 'input' }],
    argv: ['a'], extraction: 'x', premises: ['p'] }],
  'package.read': [{ version: 'v', component: 'manifest', path: 'p', cursor: 'c' }],
  'artifact.publish': [{ source: 'file', path: 'p', job: 'j', stream: 'stdout', resource: 'r', start: 0, end: 1 }],
  'artifact.read': [{ ref: 'r', cursor: 'c', challenge: 'c', stream: 'stdout' }],
  'challenge.assign': [{ role: 'recon', challenge: 'c', version: 'v', focus_ids: [1] }],
  'challenge.unassign': [{ role: 'recon' }],
  'workspace.list': [{ path: 'work' }],
  'workspace.read': [{ path: 'work/a', cursor: 'c' }],
  'workspace.view': [{ path: 'work/a.png' }],
  'workspace.search': [{ path: 'work', needle: 'n', needles: ['n'] }],
  'workspace.diff': [{ a: 'work/a', b: 'published/b' }],
  'workspace.write': [{ path: 'work/a', content: 'c', encoding: 'utf8' }],
  'task.stop': [{ task_id: 't' }],
  'job.run': [{ preparation: 'p', argv: ['a'], timeout_ms: 1, wait_ms: 0 }],
  'job.read': [{ job: UUID, stream: 'stdout', cursor: 'c' }],
  'job.cancel': [{ job: UUID }],
  'http.request': [{ url: 'http://127.0.0.1/', method: 'GET', body: 'b', body_base64: '', body_path: 'work/a', headers: { h: 'v' }, follow_redirects: true, use_cookies: false,
    timeout_ms: 1, body_pacing: { chunk_bytes: 1, interval_ms: 100 } }],
  'http.batch': [{ requests: [{ url: 'http://127.0.0.1/', method: 'GET', body: 'b', body_base64: '', body_path: 'work/a', headers: {}, follow_redirects: true, use_cookies: true }, { url: 'http://127.0.0.1/' }], timeout_ms: 1 }],
  'callback.create': [{ protocol: 'tcp', label: 'l', responses: ['r'], tcp_framing: { mode: 'chunk', delimiter_base64: 'd', frame_bytes: 1, send_first_on_connect: true, close_after_last: false },
    http_routes: [{ path: '/a', status: 200, content_type: 't', body_base64: '' }], http_response: { status: 404, content_type: 't', body_base64: '' } }],
  'callback.poll': [{ channel: UUID, cursor: '1', limit: 1, wait_ms: 0 }],
  'callback.close': [{ channel: UUID }],
  'challenge.list': [{}],
  'challenge.read': [{ id: 'i', path: 'statement.md', cursor: '1' }]
};
const REMOVE = Symbol('remove');
const MUTATIONS: unknown[] = [REMOVE, undefined, null, 0, 1, -1, 1.5, 2 ** 53, 8193, 65537, 600001, '', 'x', '42', 'true', 'x'.repeat(161), 'x'.repeat(301),
  'x'.repeat(5000), 'work/../a', true, [], ['x'], [1], Array(9).fill('x'), Array(41).fill(1), {}];
type Path = Array<string | number>;
const nodePaths = (value: unknown, path: Path = []): Path[] => {
  if (!value || typeof value !== 'object') return [path];
  const entries = Array.isArray(value) ? value.map((item, index) => [index, item] as const) : Object.entries(value);
  return [...(path.length ? [path] : []), ...entries.flatMap(([key, item]) => nodePaths(item, [...path, key]))];
};
const mutate = (value: Record<string, unknown>, path: Path, replacement: unknown): unknown => {
  const copy = structuredClone(value) as any;
  let target = copy;
  for (const step of path.slice(0, -1)) target = target[step];
  const last = path.at(-1)!;
  if (replacement === REMOVE) { if (Array.isArray(target)) target.splice(Number(last), 1); else delete target[last]; }
  else target[last] = structuredClone(replacement);
  return copy;
};
const accepts = (tool: string, input: unknown) => managedToolRule(tool)!.check(input, '') === undefined;

const FROZEN_RETENTION_RULES = [
  'Retention rules from the host for this summary. Put everything into the sections of the template you were given; do not add headings or sections.',
  'Keep, one item per line and only as facts: routes already tried that failed, each with its reason; exact values still needed (identifiers, offsets, hashes, parameters, commands); artifact refs; workbook entry ids; jobs not yet finished (job id and purpose).',
  'State uncertainty plainly. Do not invent results.',
  'Keep the entire summary under 4,000 tokens. When updating a longer previous summary, consolidate and drop superseded progress narration instead of copying it verbatim, but never drop failed routes with their reasons, still-needed exact values, artifact refs, workbook entry ids, or unfinished jobs.'
].join('\n');

describe('WP-3 工具註冊與參數契約', () => {
  it('33 個受管工具、skill 與 coordinator 專用 subagent；名稱、描述與凍結期望一致', async () => {
    const image = { toolInventory: '/opt/tools.txt', toolSummary: 'synthetic summary' };
    const h = await extension({ tools: ALL_TOOLS, ...image });
    expect([...MANAGED_TOOL_NAMES].sort()).toEqual([...MANAGED_TOOL_NAMES_EXPECTED]);
    expect([...h.pi.tools.keys()].sort()).toEqual([...ALL_TOOLS.map(managedToolId), 'skill'].sort());
    await h.start('solver', 'domain-solver');
    expect(h.pi.tools.has('subagent')).toBe(false);
    await h.start('root', 'coordinator');
    expect(h.pi.tools.has('subagent')).toBe(true);
    for (const name of ALL_TOOLS) {
      const definition = h.pi.tools.get(managedToolId(name))!;
      expect(definition.description, name).toBe(toolDescription(name, image));
      expect(definition.label).toBe(managedToolId(name));
      expect(definition.constrainedSampling, name).toBeUndefined();
      expect(definition.executionMode, name).toBeUndefined();
      if ((GENERIC_DESCRIPTION_TOOLS as readonly string[]).includes(name)) expect(definition.description, name).toMatch(/^CTF managed /);
      else expect(MANAGED_TOOL_DESCRIPTIONS[name], name).toBe(definition.description.replace(/ Installed tools.*$/s, ''));
    }
    expect(h.pi.tools.get('ctf_job_run')!.description).toContain('listed in /opt/tools.txt');
    expect(Object.isFrozen(MANAGED_TOOL_DESCRIPTIONS)).toBe(true);
    expect(Object.keys(MANAGED_TOOL_DESCRIPTIONS).sort()).toEqual([...DESCRIBED_TOOLS].sort());
    for (const name of GENERIC_DESCRIPTION_TOOLS) expect(toolDescription(name, {})).toMatch(/^CTF managed /);
    expect([...STRICT_TOOLS].sort()).toEqual([...STRICT_TOOLS_EXPECTED]);
    const described = DESCRIBED_TOOLS.reduce((total, name) => total + Buffer.byteLength(toolDescription(name, {}), 'utf8'), 0);
    expect(described).toBeLessThanOrEqual(DESCRIPTION_BUDGET.describedTotalMaxBytes);
    expect(COMPACTION_RETENTION_RULES).toBe(FROZEN_RETENTION_RULES);
    expect(COMPACTION_RETENTION_RULES).not.toContain('Additional Context');
    // schema 判得出的短碼句子與宿主一致（宿主另有只能由語義判定的短碼）。
    expect(HOST_CALLBACK_HINTS).toMatchObject(CALLBACK_ARG_HINTS);
  });

  it('只註冊受管清單內的工具；未知工具名或非 loopback 控制面一律拒絕建立', async () => {
    const h = await extension({ tools: ['workspace.read'] });
    expect([...h.pi.tools.keys()].sort()).toEqual(['ctf_workspace_read', 'skill']);
    const options = { controlUrl: 'http://127.0.0.1:1/', controlToken: CONTROL_TOKEN, tools: [], skillRoot: '/nonexistent', subagentPort: h.dispatch.port, sessionHooks: h.host.hooks };
    expect(() => createPiHostExtension(options)).not.toThrow();
    for (const bad of [{ controlUrl: 'https://127.0.0.1:1/' }, { controlUrl: 'http://localhost:1/' }, { controlUrl: 'http://192.0.2.1:1/' }, { controlToken: 'short' }]) {
      expect(() => createPiHostExtension({ ...options, ...bad })).toThrow('invalid authenticated loopback control service');
    }
    expect(() => createPiHostExtension({ ...options, tools: ['workspace.read', 'shell'] })).toThrow('tool is not in the managed tool manifest');
  });

  it('只掛約定的事件：不攔 input、不改 provider 請求、不替換 assistant 訊息', async () => {
    const h = await extension();
    expect([...h.pi.handlers.keys()].sort()).toEqual(['agent_settled', 'agent_start', 'context', 'message_end', 'message_start', 'session_shutdown', 'session_start',
      'tool_call', 'tool_execution_end', 'tool_execution_start', 'tool_result']);
    await session(h);
    await h.gate.beforeModelCall('A', facts());
    h.gate.onRequestSettled('A', { admitNo: 1, attempt: 0, requestKind: 'primary', status: 'completed' });
    await expect(h.emit('message_end', 'A', { message: assistantMessage() })).resolves.toBeUndefined();
  });

  it('TypeBox 參數每一層物件都封閉，欄位與必填和既有 schema 相同', async () => {
    const h = await extension({ tools: ALL_TOOLS });
    const closed = (node: any, where: string) => {
      if (node?.type === 'object' && node.properties) expect(node.additionalProperties, where).toBe(false);
      for (const [key, value] of Object.entries(node?.properties ?? {})) closed(value, `${where}.${key}`);
      if (node?.items) closed(node.items, `${where}[]`);
      for (const [index, value] of (node?.anyOf ?? []).entries()) closed(value, `${where}|${index}`);
    };
    for (const name of ALL_TOOLS) {
      const parameters = h.pi.tools.get(managedToolId(name))!.parameters as any;
      closed(parameters, name);
      expect(Object.keys(parameters.properties).sort(), name).toEqual(schemaKeys(name));
      expect([...parameters.required ?? []].sort(), name).toEqual(requiredKeys(name));
    }
    expect(Object.keys(FULL).sort()).toEqual([...MANAGED_TOOL_NAMES].sort());
    for (const [name, variants] of Object.entries(FULL)) {
      expect([...new Set(variants.flatMap(variant => Object.keys(variant)))].sort(), name).toEqual(schemaKeys(name));
    }
  });

  it.each(Object.keys(FULL))('%s：逐欄變異與既有嚴格判定一致（不含未知鍵）', (tool) => {
    for (const full of FULL[tool]!) {
      expect(accepts(tool, full), JSON.stringify(full)).toBe(true);
      expect(acceptsArgs(tool, full)).toBe(true);
      for (const path of nodePaths(full)) {
        if (!path.length) continue;
        for (const replacement of MUTATIONS) {
          const input = mutate(full, path, replacement);
          expect(accepts(tool, input), `${tool} ${path.join('.')} <- ${String(replacement === REMOVE ? 'removed' : JSON.stringify(replacement))?.slice(0, 40)}`).toBe(acceptsArgs(tool, input));
        }
      }
    }
  });

  it('零強制轉型：型別錯誤、null、陣列、未知鍵一律拒絕，訊息不回顯輸入', async () => {
    const h = await extension({ tools: ALL_TOOLS });
    const prepare = (tool: string) => h.pi.tools.get(managedToolId(tool))!.prepareArguments!;
    const reject = (tool: string, input: unknown) => {
      let message = '';
      try { prepare(tool)(input); } catch (error) { message = (error as Error).message; }
      expect(message, `${tool} ${JSON.stringify(input)}`).toMatch(/^denied: argument/);
      expect(message).not.toContain('SECRET_MARKER');
    };
    reject('http.request', { url: 'http://127.0.0.1/', follow_redirects: 'true' });
    reject('http.request', { url: 'http://127.0.0.1/', use_cookies: 1 });
    reject('http.request', { url: 'http://127.0.0.1/', timeout_ms: '42' });
    reject('job.run', { argv: ['a'], wait_ms: '42' });
    reject('workspace.read', { path: 42 });
    reject('workspace.read', { path: null });
    reject('workspace.read', {});
    reject('workspace.read', null);
    reject('workspace.read', ['work/a']);
    reject('workspace.read', 'work/a');
    reject('workspace.read', { path: 'work/a', SECRET_MARKER: 'x' });
    reject('http.batch', { requests: [{ url: 'http://127.0.0.1/', SECRET_MARKER: 1 }, { url: 'http://127.0.0.1/' }] });
    reject('progress.note', { stage: 'solve', route: 'continue', summary: 's', capabilityGap: { kind: 'tool', detail: 'd', SECRET_MARKER: 1 } });
    reject('http.request', { url: 'http://127.0.0.1/', headers: { SECRET_MARKER: 1 } });
    reject('workspace.view', { path: 'materials/../SECRET_MARKER' });
    reject('workspace.diff', { a: 'callbacks/a', b: 'work/b' });
    reject('package.publish', { candidate: { ref: 'r', start: 0 }, extraction: 'x' });
    reject('verification.report', { judgment: 'SECRET_MARKER', mode: 'llm', rationale: 'r', sourceFlow: 's' });
    // 合法輸入回淺拷貝；省略等同 {}。
    const input = { path: 'work/a' };
    const prepared = prepare('workspace.read')(input);
    expect(prepared).toEqual(input);
    expect(prepared).not.toBe(input);
    expect(prepare('package.prepare')(undefined)).toEqual({});
    expect(() => prepare('package.prepare')(null)).toThrow('denied: argument');
  });

  it('callback.create 先回固定短碼，顯式 null 不當成省略，訊息只含代碼與固定句', () => {
    const prepare = managedArguments('callback.create');
    const cases: Array<[unknown, keyof typeof CALLBACK_ARG_HINTS]> = [
      [null, 'invalid_shape'], [[], 'invalid_shape'], [{ extra_SECRET: 1 }, 'unknown_key'], [{ protocol: 'udp' }, 'invalid_protocol'],
      [{ protocol: null }, 'invalid_protocol'], [{ label: null }, 'invalid_label'], [{ label: 'x'.repeat(121) }, 'invalid_label'],
      [{ responses: Array(9).fill('x') }, 'responses_bounds'], [{ tcp_framing: { mode: 'x' } }, 'tcp_framing_mode_fields'],
      [{ http_response: { status: 201, body_base64: '' } }, 'http_response_fields'], [{ http_routes: [] }, 'http_routes_fields'],
      [{ label: null, protocol: 'udp' }, 'invalid_protocol']
    ];
    for (const [input, code] of cases) {
      expect(() => prepare(input), JSON.stringify(input)).toThrow(`denied: argument. callback_arg=${code}: ${CALLBACK_ARG_HINTS[code]}`);
      expect(() => prepare(input)).not.toThrow(/SECRET/);
    }
    expect(prepare({ protocol: 'tcp' })).toEqual({ protocol: 'tcp' });
    expect(prepare(undefined)).toEqual({});
    // 短碼分類逐欄變異：有短碼時 prepareArguments 必須以同一代碼與固定句拒絕；無短碼時必須通過嚴格檢查。
    const full = FULL['callback.create']![0]!;
    for (const path of nodePaths(full)) {
      if (!path.length) continue;
      for (const replacement of MUTATIONS) {
        const input = mutate(full, path, replacement);
        const code = classifyCallbackCreateArgError(input);
        if (code === undefined) expect(() => prepare(input), String(path)).not.toThrow();
        else {
          expect(Object.hasOwn(CALLBACK_ARG_HINTS, code)).toBe(true);
          expect(() => prepare(input), String(path)).toThrow(`denied: argument. callback_arg=${code}: ${CALLBACK_ARG_HINTS[code]}`);
        }
      }
    }
  });

  it('prepareArguments 拒絕的呼叫不審批、不執行；subagent 另回報 task.event', async () => {
    const h = await extension({ tools: ['workspace.view'] });
    await session(h, 'root', 'coordinator');
    const view = await h.callTool('root', 'ctf_workspace_view', 'c1', { path: 'materials/../x' });
    expect(view).toMatchObject({ isError: true, text: expect.stringMatching(/^denied: argument/) });
    const sub = await h.callTool('root', 'subagent', 'c2', { agent: 'recon', description: 'd', prompt: 'p', extra: 1 });
    expect(sub.isError).toBe(true);
    await h.flush('root');
    expect(h.control.ops('tool.before')).toEqual([]);
    expect(h.control.ops('tool.execute')).toEqual([]);
    expect(h.control.inputs('task.event')).toEqual([{ callID: 'c2', state: 'error', error: expect.stringMatching(/^denied: argument/) }]);
    expect(h.dispatch.requests).toEqual([]);
    expect(h.state('root').openCalls.size).toBe(0);
    expect(h.state('root').trusted.size).toBe(0);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 受信任呼叫
// -----------------------------------------------------------------------------------------------------------------

describe('WP-3 受信任呼叫：審批、單次消費與收尾', () => {
  it('以（session, assistant id, callID）綁定並只能消費一次；execute 帶宿主身份', async () => {
    const h = await extension({ tools: ['workspace.read'], handler: call => call.operation === 'tool.execute' ? { echo: call.sessionID } : undefined });
    await session(h, 'A');
    await session(h, 'B');
    const input = { path: 'materials/a' };
    expect(await h.approve('A', 'ctf_workspace_read', 'c1', input)).toBeUndefined();
    expect(await h.approve('B', 'ctf_workspace_read', 'c1', input)).toBeUndefined();
    await expect(h.approve('A', 'ctf_workspace_read', 'c1', input)).resolves.toEqual({ block: true, reason: 'denied: duplicate call' });
    const first = await h.execute('A', 'ctf_workspace_read', 'c1', input);
    expect(first.content).toEqual([{ type: 'text', text: '{"echo":"A"}' }]);
    await expect(h.execute('A', 'ctf_workspace_read', 'c1', input)).rejects.toThrow('denied: missing trusted call');
    // 換一則 assistant 訊息就是另一個呼叫身份。
    h.assistant('B', 'msg_b2');
    await expect(h.execute('B', 'ctf_workspace_read', 'c1', input)).rejects.toThrow('denied: missing trusted call');
    h.assistant('B', 'msg_a1');
    await h.execute('B', 'ctf_workspace_read', 'c1', input);
    expect(h.control.inputs('tool.execute')).toEqual([
      { tool: 'workspace.read', args: input, callID: 'c1', messageID: 'msg_a1' }, { tool: 'workspace.read', args: input, callID: 'c1', messageID: 'msg_a1' }
    ]);
    expect(h.control.inputs('tool.before')[0]).toEqual({ tool: 'ctf_workspace_read', callID: 'c1', args: input });
  });

  it('併發重複註冊、參數摘要不符與缺 assistant id 一律拒絕', async () => {
    const gate = deferred();
    const h = await extension({ tools: ['workspace.read'], handler: async call => { if (call.operation === 'tool.before') await gate.promise; return undefined; } });
    await h.start('A', 'domain-solver');
    await expect(h.approve('A', 'ctf_workspace_read', 'c0', { path: 'work/a' })).resolves.toEqual({ block: true, reason: 'denied: missing trusted call' });
    h.assistant('A', 'msg_a1');
    const pending = h.approve('A', 'ctf_workspace_read', 'c1', { path: 'work/a' });
    await sleep(20);
    await expect(h.approve('A', 'ctf_workspace_read', 'c1', { path: 'work/a' })).resolves.toEqual({ block: true, reason: 'denied: duplicate call' });
    gate.resolve();
    expect(await pending).toBeUndefined();
    await expect(h.execute('A', 'ctf_workspace_read', 'c1', { path: 'work/b' })).rejects.toThrow('denied: missing trusted call');
    await expect(h.execute('A', 'ctf_workspace_read', 'c1', { path: 'work/a' })).rejects.toThrow('denied: missing trusted call');
    expect(h.control.ops('tool.execute')).toEqual([]);
  });

  it('重複呼叫的拒絕不清掉原呼叫的狀態', async () => {
    const h = await extension({ tools: ['workspace.read'] });
    await session(h);
    const args = { path: 'work/a' };
    await h.emit('tool_execution_start', 'A', { toolCallId: 'c1', toolName: 'ctf_workspace_read', args });
    await h.approve('A', 'ctf_workspace_read', 'c1', { ...args });
    await h.emit('tool_execution_start', 'A', { toolCallId: 'c1', toolName: 'ctf_workspace_read', args });
    expect(await h.approve('A', 'ctf_workspace_read', 'c1', { ...args })).toMatchObject({ block: true });
    await h.emit('tool_execution_end', 'A', { toolCallId: 'c1', toolName: 'ctf_workspace_read', isError: true, result: { content: [{ type: 'text', text: 'denied: duplicate call' }] } });
    await expect(h.execute('A', 'ctf_workspace_read', 'c1', args)).resolves.toBeDefined();
  });

  it('控制面拒絕審批時 block 並沿用控制面訊息；審批回覆的 rpcTimeoutMs 只收 1..609000 整數', async () => {
    let approval: unknown = denied('denied: tool not permitted');
    const h = await extension({ tools: ['workspace.read'], handler: call => call.operation === 'tool.before' ? approval : undefined });
    await session(h);
    await expect(h.approve('A', 'ctf_workspace_read', 'c1', { path: 'work/a' })).resolves.toEqual({ block: true, reason: 'denied: tool not permitted' });
    for (const [index, rpcTimeoutMs] of [0, -1, 1.5, 609001, '1000', null].entries()) {
      approval = { rpcTimeoutMs };
      await expect(h.approve('A', 'ctf_workspace_read', `t${index}`, { path: 'work/a' })).resolves.toEqual({ block: true, reason: 'denied: control reply' });
    }
    expect(h.state('A').trusted.size).toBe(0);
  });

  it('execute 以核准的 rpcTimeoutMs 逾時，並轉送中止訊號', async () => {
    const hang = deferred();
    const h = await extension({ tools: ['workspace.read'], handler: async call => {
      if (call.operation === 'tool.before') return { rpcTimeoutMs: call.input.callID === 'slow' ? 40 : 10_000 };
      if (call.operation === 'tool.execute') await hang.promise;
      return undefined;
    } });
    await session(h);
    await h.approve('A', 'ctf_workspace_read', 'slow', { path: 'work/a' });
    await expect(h.execute('A', 'ctf_workspace_read', 'slow', { path: 'work/a' })).rejects.toThrow('denied: control unavailable');
    await h.approve('A', 'ctf_workspace_read', 'abort', { path: 'work/a' });
    const controller = new AbortController();
    const running = h.execute('A', 'ctf_workspace_read', 'abort', { path: 'work/a' }, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await expect(running).rejects.toThrow('denied: control unavailable');
    hang.resolve();
  });

  it('過期的信任標記被清掉；session 結束或中斷讓在途審批作廢', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const gate = deferred();
    let hold = false;
    const h = await extension({ tools: ['workspace.read'], handler: async call => { if (hold && call.operation === 'tool.before') await gate.promise; return undefined; } });
    await session(h);
    await h.approve('A', 'ctf_workspace_read', 'old', { path: 'work/a' });
    now += 15 * 60_000 + 1;
    await h.approve('A', 'ctf_workspace_read', 'new', { path: 'work/a' });
    await expect(h.execute('A', 'ctf_workspace_read', 'old', { path: 'work/a' })).rejects.toThrow('missing trusted call');
    clock.mockRestore();

    await h.emit('agent_settled', 'A', { aborted: true });
    await expect(h.execute('A', 'ctf_workspace_read', 'new', { path: 'work/a' })).rejects.toThrow('missing trusted call');

    hold = true;
    const pending = h.approve('A', 'ctf_workspace_read', 'late', { path: 'work/a' });
    await sleep(20);
    await h.emit('session_shutdown', 'A', { reason: 'quit' });
    gate.resolve();
    expect(await pending).toEqual({ block: true, reason: 'denied: session stopped' });
    expect(h.state('A').trusted.size).toBe(0);
  });

  it('reload 不清 session 狀態，其他結束原因清掉', async () => {
    const h = await extension({ tools: ['workspace.read'] });
    await session(h);
    const before = h.state('A');
    await h.emit('session_shutdown', 'A', { reason: 'reload' });
    expect(h.state('A')).toBe(before);
    await h.emit('session_shutdown', 'A', { reason: 'quit' });
    expect(before.closed).toBe(true);
    expect(h.state('A')).not.toBe(before);
  });

  it('tool.after 回報後依序附加同步結果事實與新的 context 投影；同版本不重附、supplement 例外', async () => {
    const decisionFacts = { remainingMs: 61_000, turnMs: 1_000, dispatches: {}, packaged: false };
    const display = { ref: 'r', role: 'recon', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 1, source: 'associated', decisionFacts };
    let projection: unknown = { version: 'v1', text: '[CTX v1]' };
    const h = await extension({ tools: ['recon.note'], handler: call => call.operation === 'tool.after' ? { ok: true, syncDisplay: display }
      : call.operation === 'context.prepare' ? projection : undefined });
    await session(h);
    const first = await h.callTool('A', 'ctf_recon_note', 'c1', { text: 'x' });
    expect(first.content.map(part => part.text)).toEqual(['{}', syncText(display), '[CTX v1]']);
    expect(h.control.inputs('tool.after')[0]).toEqual({ tool: 'ctf_recon_note', callID: 'c1', metadata: {}, output: '{}' });
    expect(h.control.inputs('context.prepare')[0]).toEqual({ placement: 'tool.execute.after', callID: 'c1' });
    projection = { version: 'v1', text: '[CTX again]' };
    const second = await h.callTool('A', 'ctf_recon_note', 'c2', {});
    expect(second.content.map(part => part.text)).toEqual(['{}', syncText(display)]);
    expect(h.control.inputs('context.prepare')[1]).toEqual({ placement: 'tool.execute.after', callID: 'c2', visibleVersion: 'v1' });
    projection = { version: 'v1', text: '[SUPPLEMENT]', supplement: true };
    const third = await h.callTool('A', 'ctf_recon_note', 'c3', {});
    expect(third.content.at(-1)).toEqual({ type: 'text', text: '[SUPPLEMENT]' });
    expect(h.state('A').pendingContext).toEqual([
      { version: 'v1', placement: 'tool.execute.after', callID: 'c1' }, { version: 'v1', placement: 'tool.execute.after', callID: 'c3' }
    ]);
  });

  it('tool.after 或 context.prepare 失敗時結果改為錯誤（Pi 會吞掉 handler 例外）', async () => {
    for (const failing of ['tool.after', 'context.prepare']) {
      const h = await extension({ tools: ['recon.note'], handler: call => call.operation === failing ? denied('denied: synthetic refusal') : undefined });
      await session(h);
      const outcome = await h.callTool('A', 'ctf_recon_note', 'c1', {});
      expect(outcome, failing).toMatchObject({ isError: true, content: [{ type: 'text', text: 'denied: synthetic refusal' }] });
    }
  });

  it('workspace.view 的 data URL 轉成 ImageContent；其他附件一律拒絕', async () => {
    const png = Buffer.from('synthetic-image').toString('base64');
    let attachments: unknown = [{ mime: 'image/png', url: `data:image/png;base64,${png}` }];
    const h = await extension({ tools: ['workspace.view'], handler: call => call.operation === 'tool.execute' ? { output: 'image', attachments } : undefined });
    await session(h);
    const ok = await h.callTool('A', 'ctf_workspace_view', 'c0', { path: 'work/a.png' });
    expect(ok.content).toEqual([{ type: 'text', text: 'image' }, { type: 'image', data: png, mimeType: 'image/png' }]);
    const bad = [
      [{ mime: 'image/png', url: 'file:///etc/hosts' }], [{ mime: 'image/png', url: `data:image/jpeg;base64,${png}` }], [{ mime: 'text/html', url: `data:text/html;base64,${png}` }],
      [{ mime: 'image/png', url: 'data:image/png;base64,abc' }], [{ mime: 'image/png', url: `data:image/png;base64,${Buffer.alloc(1024 * 1024 + 1).toString('base64')}` }],
      [{ mime: 'image/png', url: `data:image/png;base64,${png}`, filename: 1 }], 'not-a-list', [null]
    ];
    for (const [index, value] of bad.entries()) {
      attachments = value;
      const outcome = await h.callTool('A', 'ctf_workspace_view', `c${index + 1}`, { path: 'work/a.png' });
      expect(outcome, JSON.stringify(value).slice(0, 60)).toMatchObject({ isError: true, text: 'denied: control reply' });
    }
  });

  it('過程記錄：running 帶輸入、完成只有非受管工具帶輸出、錯誤帶訊息', async () => {
    const h = await extension({ tools: ['workspace.read'] });
    await session(h);
    await h.callTool('A', 'ctf_workspace_read', 'c1', { path: 'work/a' });
    await h.emit('tool_execution_start', 'A', { toolCallId: 'r1', toolName: 'read', args: { path: '/x' } });
    await h.emit('tool_execution_end', 'A', { toolCallId: 'r1', toolName: 'read', isError: false, result: { content: [{ type: 'text', text: 'body' }] } });
    await h.callTool('A', 'ctf_workspace_read', 'c2', { path: 1 });
    await h.flush('A');
    const part = (callID: string, tool: string, state: object) => ({ part: { type: 'tool', sessionID: 'A', messageID: 'msg_a1', callID, tool, state } });
    expect(h.control.inputs('process.event')).toEqual([
      part('c1', 'ctf_workspace_read', { status: 'running', input: { path: 'work/a' } }),
      part('c1', 'ctf_workspace_read', { status: 'completed', input: { path: 'work/a' } }),
      part('r1', 'read', { status: 'running', input: { path: '/x' } }),
      part('r1', 'read', { status: 'completed', input: { path: '/x' }, output: 'body' }),
      part('c2', 'ctf_workspace_read', { status: 'running', input: { path: 1 } }),
      part('c2', 'ctf_workspace_read', { status: 'error', input: { path: 1 }, error: expect.stringMatching(/^denied: argument/) })
    ]);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 控制面客戶端
// -----------------------------------------------------------------------------------------------------------------

describe('WP-3 控制面 RPC', () => {
  it('帶 Bearer 與 JSON body；超過 60 秒的請求要求 heartbeat；空白 keepalive 不影響解析', async () => {
    const h = await extension({ tools: ['workspace.read'], handler: call => call.operation === 'tool.before' ? { rpcTimeoutMs: call.input.callID === 'long' ? 70_000 : 5_000 }
      : call.operation === 'tool.execute' ? new RawReply(200, '\n\n\n{"result":"ok"}') : undefined });
    await session(h);
    await h.approve('A', 'ctf_workspace_read', 'long', { path: 'work/a' });
    await expect(h.execute('A', 'ctf_workspace_read', 'long', { path: 'work/a' })).resolves.toMatchObject({ content: [{ type: 'text', text: '"ok"' }] });
    const [before, execute] = h.control.calls;
    expect(before!.headers.authorization).toBe(`Bearer ${CONTROL_TOKEN}`);
    expect(before!.headers['content-type']).toBe('application/json');
    expect(before!.headers['x-ctf-heartbeat']).toBeUndefined();
    expect(execute!.headers['x-ctf-heartbeat']).toBe('1');
  });

  it('拒絕、非 JSON、缺 result、連線中斷與不可達全部 fail closed', async () => {
    let reply: unknown;
    const h = await extension({ tools: ['workspace.read'], handler: call => { if (call.input.callID === 'drop') throw new Error('drop'); return reply; } });
    await session(h);
    const block = async (callID: string) => (await h.approve('A', 'ctf_workspace_read', callID, { path: 'work/a' }))?.reason;
    reply = denied('denied: run stopped');
    expect(await block('c1')).toBe('denied: run stopped');
    reply = denied('x'.repeat(401));
    expect(await block('c2')).toBe('denied: control reply');
    reply = new RawReply(200, 'not json');
    expect(await block('c3')).toBe('denied: control reply');
    reply = new RawReply(200, '{"ok":true}');
    expect(await block('c4')).toBe('denied: control reply');
    expect(await block('drop')).toBe('denied: control unavailable');

    const closed = createServer();
    await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>(resolve => closed.close(() => resolve()));
    const unreachable = createCtfPiController({ controlUrl: `http://127.0.0.1:${port}/`, controlToken: CONTROL_TOKEN, tools: [], skillRoot: h.skillRoot,
      subagentPort: h.dispatch.port, sessionHooks: h.host.hooks });
    h.host.agents.set('A', 'domain-solver');
    await expect(unreachable.runtime.gatePort.beforeModelCall('A', facts())).rejects.toThrow('denied: control unavailable');
  });
});

// -----------------------------------------------------------------------------------------------------------------
// subagent 與 skill
// -----------------------------------------------------------------------------------------------------------------

describe('WP-3 subagent 工具', () => {
  it('派發請求沿用控制面改寫的 description、prompt 原樣；tool.after 帶子 session id', async () => {
    const h = await extension({ handler: call => call.operation === 'tool.before' ? { allowed: true, taskDescription: '[ctf:synthetic-ref] recon', taskBackground: true } : undefined });
    await session(h, 'root', 'coordinator');
    const outcome = await h.callTool('root', 'subagent', 'c1', { agent: 'recon', description: 'look', prompt: 'synthetic prompt' });
    expect(outcome).toMatchObject({ isError: false, details: { sessionID: 'ses_child_1' } });
    expect(outcome.text).toContain('ses_child_1');
    expect(h.dispatch.requests).toEqual([{ parentID: 'root', callID: 'c1', agent: 'recon', description: '[ctf:synthetic-ref] recon', prompt: 'synthetic prompt' }]);
    expect(h.control.inputs('tool.before')[0]).toMatchObject({ tool: 'subagent', callID: 'c1', args: { agent: 'recon', prompt: 'synthetic prompt' } });
    expect(h.control.inputs('tool.after')[0]).toEqual({ tool: 'subagent', callID: 'c1', metadata: { sessionID: 'ses_child_1' }, output: outcome.text });
    await h.callTool('root', 'subagent', 'c2', { agent: 'recon', description: 'again', prompt: 'more', sessionID: 'ses_child_1' });
    expect(h.dispatch.requests[1]).toMatchObject({ sessionID: 'ses_child_1' });
    expect(h.control.ops('task.event')).toEqual([]);
  });

  it('非 coordinator 不可見也不可執行', async () => {
    const h = await extension();
    await session(h, 'child', 'domain-solver');
    expect(h.pi.tools.has('subagent')).toBe(false);
    await session(h, 'root', 'coordinator');
    h.host.agents.set('root', 'domain-solver');
    expect(await h.approve('root', 'subagent', 'c1', { agent: 'recon', description: 'd', prompt: 'p' }))
      .toEqual({ block: true, reason: 'denied: subagent is only available to the coordinator' });
    expect(h.control.ops('tool.before')).toEqual([]);
    expect(h.dispatch.requests).toEqual([]);
  });

  it('審批被拒、派發失敗與中止都回報一次 task.event(error)', async () => {
    const h = await extension({ handler: call => call.operation === 'tool.before' && call.input.callID === 'refused' ? denied('denied: dispatch') : undefined });
    await session(h, 'root', 'coordinator');
    const args = { agent: 'recon', description: 'd', prompt: 'p' };
    await h.callTool('root', 'subagent', 'refused', args);
    h.dispatch.port.dispatch.mockRejectedValueOnce(new Error('synthetic dispatch failure'));
    const failed = await h.callTool('root', 'subagent', 'broken', args);
    expect(failed.isError).toBe(true);
    // Pi 在審批後、執行前中止：只有 tool_execution_end。
    await h.emit('tool_execution_start', 'root', { toolCallId: 'aborted', toolName: 'subagent', args });
    await h.approve('root', 'subagent', 'aborted', { ...args });
    await h.emit('tool_execution_end', 'root', { toolCallId: 'aborted', toolName: 'subagent', isError: true, result: { content: [{ type: 'text', text: 'Operation aborted' }] } });
    await h.flush('root');
    expect(h.control.inputs('task.event')).toEqual([
      { callID: 'refused', state: 'error', error: 'denied: dispatch' },
      { callID: 'broken', state: 'error', error: 'synthetic dispatch failure' },
      { callID: 'aborted', state: 'error', error: 'Operation aborted' }
    ]);
  });
});

describe('WP-3 skill 工具', () => {
  it('SKILL.md 以 skill 審批並列出參考檔；參考檔以 read 路徑檢查審批', async () => {
    const h = await extension();
    await session(h);
    const loaded = await h.callTool('A', 'skill', 'c1', { name: 'alpha' });
    expect(loaded.isError).toBe(false);
    const dir = join(h.skillRoot, 'alpha');
    expect(loaded.text).toContain('synthetic skill body');
    expect(loaded.text).toContain(`Base directory for this skill: ${dir}`);
    expect(loaded.text).toContain(join(dir, 'references', 'first.md'));
    expect(loaded.text).not.toContain('notes.txt');
    const reference = await h.callTool('A', 'skill', 'c2', { name: 'alpha', file: 'references/first.md' });
    expect(reference.text).toContain('synthetic reference one');
    const absolute = await h.callTool('A', 'skill', 'c3', { name: 'alpha', file: join(dir, 'references', 'second.md') });
    expect(absolute.text).toContain('synthetic reference two');
    expect(h.control.inputs('tool.before').map(input => [input.tool, input.args])).toEqual([
      ['skill', { name: 'alpha' }], ['read', { filePath: join(dir, 'references', 'first.md') }], ['read', { filePath: join(dir, 'references', 'second.md') }]
    ]);
    expect(h.control.inputs('tool.after').map(input => input.tool)).toEqual(['skill', 'read', 'read']);
    await h.flush('A');
    expect(h.control.inputs('process.event').filter(input => input.part.state.status === 'completed').map(input => input.part.tool)).toEqual(['skill', 'read', 'read']);
  });

  it('拒絕穿越、外部 symlink、未知 skill、非參考檔與過大檔案，且不進審批', async () => {
    const h = await extension();
    await session(h);
    const outside = temp.tempDir('pi-ext-outside-');
    writeFileSync(join(outside, 'SKILL.md'), 'outside');
    symlinkSync(outside, join(h.skillRoot, 'linked'));
    symlinkSync(join(outside, 'SKILL.md'), join(h.skillRoot, 'alpha', 'references', 'escape.md'));
    symlinkSync(join(h.skillRoot, 'beta', 'SKILL.md'), join(h.skillRoot, 'alpha', 'references', 'sibling.md'));
    writeFileSync(join(h.skillRoot, 'alpha', 'references', 'large.md'), 'x'.repeat(256 * 1024 + 1));
    const bad = [
      { name: '../alpha' }, { name: 'alpha/..' }, { name: 'missing' }, { name: 'linked' },
      { name: 'alpha', file: '../beta/SKILL.md' }, { name: 'alpha', file: 'references/../SKILL.md' }, { name: 'alpha', file: 'notes.txt' },
      { name: 'alpha', file: join(outside, 'SKILL.md') }, { name: 'alpha', file: '/etc/hosts' },
      { name: 'alpha', file: 'references/escape.md' }, { name: 'alpha', file: 'references/sibling.md' }, { name: 'alpha', file: 'references/large.md' },
      { name: 'alpha', file: 'references/absent.md' }
    ];
    for (const [index, args] of bad.entries()) {
      const outcome = await h.callTool('A', 'skill', `c${index}`, args);
      expect(outcome.isError, JSON.stringify(args)).toBe(true);
      expect(outcome.text).toMatch(/^denied: (argument|skill path)/);
    }
    expect(h.control.ops('tool.before')).toEqual([]);
    expect(h.control.ops('tool.after')).toEqual([]);
  });

  it('審批後路徑指向改變就拒絕讀取；控制面拒絕 read 時不讀檔', async () => {
    const h = await extension({ handler: call => call.operation === 'tool.before' && call.input.tool === 'read' && call.input.callID === 'refused' ? denied('denied: read path') : undefined });
    await session(h);
    const file = join(h.skillRoot, 'alpha', 'references', 'first.md');
    await h.approve('A', 'skill', 'swap', { name: 'alpha', file: 'references/first.md' });
    rmSync(file);
    symlinkSync(join(h.skillRoot, 'alpha', 'references', 'second.md'), file);
    await expect(h.execute('A', 'skill', 'swap', { name: 'alpha', file: 'references/first.md' })).rejects.toThrow('denied: skill path');
    const refused = await h.callTool('A', 'skill', 'refused', { name: 'alpha', file: 'references/second.md' });
    expect(refused).toMatchObject({ isError: true, text: 'denied: read path' });
    await expect(h.execute('A', 'skill', 'unapproved', { name: 'alpha' })).rejects.toThrow('denied: missing trusted call');
  });
});

// -----------------------------------------------------------------------------------------------------------------
// gate port 與模型事件
// -----------------------------------------------------------------------------------------------------------------

describe('WP-3 gate port：准入、重試與觀測', () => {
  it('model.call 帶宿主事實與待回報投影，准入後才清掉；壓縮請求不帶 messageID', async () => {
    let refuse = true;
    const h = await extension({ handler: call => call.operation === 'context.prepare' ? { version: 'v1', text: '[CTX]' }
      : call.operation === 'model.call' && refuse ? denied('denied: synthetic quota') : undefined });
    await session(h);
    await h.messages.onIncomingMessage('A', { agent: 'domain-solver', messageID: 'msg_u1', parts: [{ type: 'text', text: 'go' }], synthetic: false });
    await expect(h.gate.beforeModelCall('A', facts())).rejects.toThrow('denied: synthetic quota');
    refuse = false;
    await expect(h.gate.beforeModelCall('A', facts())).resolves.toEqual({ admitNo: 1, maxOutputTokens: 1_000 });
    await h.gate.beforeModelCall('A', facts({ requestKind: 'compaction', messageID: undefined, requestMaxTokensObserved: 1_000 }));
    const delivery = { version: 'v1', placement: 'chat.message', messageID: 'msg_u1' };
    const primary = { agent: 'domain-solver', provider: 'p', model: 'm', messageID: 'msg_u1', requestMessageIDs: ['msg_u1'], contextDeliveries: [delivery],
      requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 4_000 };
    const { messageID: _omit, ...compaction } = primary;
    expect(h.control.inputs('model.call')).toEqual([primary, primary, { ...compaction, contextDeliveries: [], requestKind: 'compaction', engineMaxTokens: 1_000 }]);
  });

  it('缺角色或回覆不合法時拒絕；非法上限標記為 invalid；model.call 自帶逾時', async () => {
    let reply: unknown = { maxOutputTokens: 0, admitNo: 1 };
    const h = await extension({ requestTimeoutMs: 60, handler: async call => {
      if (call.operation !== 'model.call') return undefined;
      if (reply === 'hang') await new Promise(() => undefined);
      return reply;
    } });
    await expect(h.gate.beforeModelCall('nobody', facts())).rejects.toThrow('denied: unbound session');
    expect(h.control.calls).toEqual([]);
    await session(h);
    for (const bad of [{ maxOutputTokens: 0, admitNo: 1 }, { maxOutputTokens: 10 }, { maxOutputTokens: 10, admitNo: 0 }, null]) {
      reply = bad;
      await expect(h.gate.beforeModelCall('A', facts())).rejects.toThrow('denied: control reply');
    }
    reply = { maxOutputTokens: 10, admitNo: 1 };
    await h.gate.beforeModelCall('A', facts({ engineMaxTokens: Number.NaN }));
    expect(h.control.inputs('model.call').at(-1)).toMatchObject({ engineMaxTokens: null, engineMaxTokensInvalid: true });
    reply = 'hang';
    const started = Date.now();
    await expect(h.gate.beforeModelCall('A', facts())).rejects.toThrow('denied: control unavailable');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('Pi 重試沿用 admitNo 並回報 retry_part；沒有失敗或身份不同回 undefined', async () => {
    const h = await extension();
    await session(h);
    await h.gate.beforeModelCall('A', facts());
    const retry = facts({ attempt: 1 });
    expect(h.gate.retryAdmission('A', retry)).toBeUndefined();
    await respond(h, 'A', { stopReason: 'error', errorMessage: '429 rate limit exceeded', content: [] }, { httpStatusCode: 429 });
    for (const mismatch of [{ messageID: 'msg_u2' }, { modelID: 'other' }, { providerID: 'other' }, { attempt: 0 }, { requestKind: 'compaction' as const }]) {
      expect(h.gate.retryAdmission('A', { ...retry, ...mismatch }), JSON.stringify(mismatch)).toBeUndefined();
    }
    expect(h.gate.retryAdmission('A', retry)).toEqual({ admitNo: 1, maxOutputTokens: 1_000 });
    expect(await modelEvents(h, 'A')).toEqual([
      { kind: 'retry_part', attempt: 1, errorName: 'APIError', statusCode: 429, hint: 'rate_limit' },
      { kind: 'status', status: 'retry', attempt: 1, statusCode: 429, hint: 'rate_limit' }
    ]);
    expect(h.control.ops('model.call')).toHaveLength(1);
    h.gate.endAdmission('A', 99);
    await respond(h, 'A', { stopReason: 'error', errorMessage: 'overloaded', content: [] }, {}, 1, 1);
    expect(h.gate.retryAdmission('A', facts({ attempt: 2 }))).toBeDefined();
    h.gate.endAdmission('A', 1);
    expect(h.gate.retryAdmission('A', facts({ attempt: 3 }))).toBeUndefined();
  });

  it('串流事件只算目前嘗試：第一次推理與輸出立即回報，活動節流', async () => {
    const h = await extension();
    await session(h);
    await h.gate.beforeModelCall('A', facts());
    const event = (part: Local.GateStreamPart, attempt = 0, admitNo = 1) => h.gate.onStreamEvent('A', { admitNo, attempt, requestKind: 'primary', part });
    event('text', 1);
    event('text', 0, 2);
    event('first-token');
    event('reasoning');
    event('reasoning');
    event('text');
    event('tool-call');
    await sleep(260);
    expect(await modelEvents(h, 'A')).toEqual([
      { kind: 'stream_activity', partType: 'first-token', admitNo: 1, attempt: 0 },
      { kind: 'stream_phase', phase: 'reasoning', admitNo: 1, attempt: 0 },
      { kind: 'stream_phase', phase: 'output', admitNo: 1, attempt: 0 },
      { kind: 'stream_activity', partType: 'tool-call-delta', admitNo: 1, attempt: 0 }
    ]);
    await h.gate.beforeModelCall('A', facts({ requestKind: 'compaction' }));
    await sleep(210);
    h.gate.onStreamEvent('A', { admitNo: 2, attempt: 0, requestKind: 'compaction', part: 'text' });
    expect((await modelEvents(h, 'A')).at(-1)).toEqual({ kind: 'stream_activity', partType: 'compaction-delta', admitNo: 2, attempt: 0 });
  });

  it('重試丟掉節流中的舊活動；舊嘗試與舊准入的遲到終態不影響目前呼叫', async () => {
    const h = await extension();
    await session(h);
    await h.gate.beforeModelCall('A', facts());
    for (const part of ['first-token', 'tool-call'] as const) h.gate.onStreamEvent('A', { admitNo: 1, attempt: 0, requestKind: 'primary', part });
    await respond(h, 'A', { stopReason: 'error', errorMessage: 'overloaded', content: [] });
    expect(h.gate.retryAdmission('A', facts({ attempt: 1 }))).toBeDefined();
    await sleep(260);
    expect((await modelEvents(h, 'A')).filter(event => event.kind === 'stream_activity').map(event => event.partType)).toEqual(['first-token']);
    const messages = async () => (await modelEvents(h, 'A')).filter(event => event.kind === 'message');
    const late = (admitNo: number, attempt: number) => h.gate.onRequestSettled('A', { admitNo, attempt, requestKind: 'primary', status: 'completed' });
    late(1, 0);
    await h.emit('message_end', 'A', { message: assistantMessage() });
    h.gate.endAdmission('A', 1);
    await h.gate.beforeModelCall('A', facts({ messageID: 'msg_u2' }));
    late(1, 1);
    await h.emit('message_end', 'A', { message: assistantMessage() });
    expect(await messages()).toEqual([]);
    late(2, 0);
    await h.emit('message_end', 'A', { message: assistantMessage() });
    expect(await messages()).toEqual([expect.objectContaining({ parentID: 'msg_u2', finish: 'stop' })]);
  });

  it('成功回應回報 finish 與去重後的用量並等它送達；缺值不以 0 代替；沒有准入的回應不回報訊息事實', async () => {
    const h = await extension();
    await session(h);
    await h.gate.beforeModelCall('A', facts());
    await respond(h, 'A', { stopReason: 'toolUse' });
    expect(h.control.inputs('model.event')).toEqual([
      { kind: 'message', messageID: 'msg_a1', parentID: 'msg_u1', created: 1_000, completed: expect.any(Number), finish: 'tool-calls',
        tokens: { input: 10, output: 5, reasoning: 3, cache: { read: 1, write: 2 } } }
    ]);
    h.gate.endAdmission('A', 1);
    await h.gate.beforeModelCall('A', facts());
    h.assistant('A', 'msg_a2');
    await respond(h, 'A', { stopReason: 'length', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } }, {}, 2);
    expect((await modelEvents(h, 'A')).at(-1)).toEqual({ kind: 'message', messageID: 'msg_a2', parentID: 'msg_u1', created: 1_000, completed: expect.any(Number), finish: 'length' });
    const before = h.control.calls.length;
    await h.emit('message_end', 'A', { message: assistantMessage({ stopReason: 'error', errorMessage: 'gate_pending_failure' }) });
    await h.flush('A');
    expect(h.control.calls).toHaveLength(before);
  });

  it.each<[string, Record<string, unknown>, Partial<Local.GateRequestOutcome>, Record<string, unknown>]>([
    ['認證錯誤', { errorMessage: '401 unauthorized' }, { httpStatusCode: 401 }, { errorName: 'ProviderAuthError', statusCode: 401, hint: 'auth' }],
    ['gate 計時到期', { errorMessage: 'gate_deadline' }, { httpStatusCode: 200, timeoutSource: 'stream_idle_timeout' }, { errorName: 'APIError', hint: 'timeout', timeoutHint: true }],
    ['准入後被 gate 拒絕', { errorMessage: 'gate_cap_violation' }, { refusalCode: 'gate_cap_violation' }, { errorName: 'APIError', hint: 'unknown' }],
    ['內容過濾', { errorMessage: 'content_filter triggered' }, {}, { errorName: 'ContentFilterError', hint: 'unknown' }],
    ['中止', { stopReason: 'aborted', errorMessage: 'Request was aborted' }, {}, { errorName: 'MessageAbortedError' }]
  ])('放棄重試時回報失敗訊息與 session_error：%s', async (_label, message, outcome, expected) => {
    const h = await extension();
    await session(h);
    await h.gate.beforeModelCall('A', facts());
    await respond(h, 'A', { stopReason: 'error', content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, ...message }, outcome);
    expect(await modelEvents(h, 'A')).toEqual([]);
    await h.emit('agent_settled', 'A', { aborted: message.stopReason === 'aborted' });
    await h.emit('agent_settled', 'A', { aborted: false });
    expect(await modelEvents(h, 'A')).toEqual([
      { kind: 'message', messageID: 'msg_a1', parentID: 'msg_u1', created: 1_000, completed: expect.any(Number), ...expected },
      { kind: 'session_error', ...expected },
      { kind: 'status', status: 'idle' }
    ]);
  });

  it('重試退避中被中止回報中止而不是供應商錯誤；之後的新呼叫先回報前一個定案失敗', async () => {
    const h = await extension();
    await session(h);
    await h.gate.beforeModelCall('A', facts());
    await respond(h, 'A', { stopReason: 'error', errorMessage: 'overloaded', content: [] });
    await h.emit('agent_settled', 'A', { aborted: true });
    expect((await modelEvents(h, 'A')).filter(event => event.kind !== 'status')).toEqual([{ kind: 'session_error', errorName: 'MessageAbortedError' }]);

    await h.gate.beforeModelCall('A', facts());
    await respond(h, 'A', { stopReason: 'error', errorMessage: 'synthetic bad request', content: [] }, { httpStatusCode: 400 }, 2);
    await h.gate.beforeModelCall('A', facts({ messageID: 'msg_u2' }));
    const calls = h.control.calls.map(call => `${call.operation}:${call.input.kind ?? ''}`);
    expect(calls.lastIndexOf('model.event:session_error')).toBeLessThan(calls.lastIndexOf('model.call:'));
  });

  it('context overflow：恢復壓縮確認成功後不再當成最終錯誤；壓縮准入被拒仍回報原錯誤', async () => {
    let refuseCompaction = false;
    const h = await extension({ handler: call => call.operation === 'model.call' && refuseCompaction && call.input.requestKind === 'compaction' ? denied('denied: synthetic') : undefined });
    await session(h);
    const overflow = { stopReason: 'error', errorMessage: 'prompt is too long: 9000 tokens > 8000 maximum', content: [] };
    await h.gate.beforeModelCall('A', facts());
    await respond(h, 'A', overflow, { httpStatusCode: 400 });
    await h.gate.beforeModelCall('A', facts({ requestKind: 'compaction' }));
    h.compaction.reportCompaction('A', { status: 'ended' });
    await h.emit('agent_settled', 'A', { aborted: false });
    expect((await modelEvents(h, 'A')).map(event => event.kind)).toEqual(['compaction', 'status']);

    refuseCompaction = true;
    await h.emit('agent_start', 'A');
    const { admitNo } = await h.gate.beforeModelCall('A', facts());
    await respond(h, 'A', overflow, { httpStatusCode: 400 }, admitNo);
    await expect(h.gate.beforeModelCall('A', facts({ requestKind: 'compaction' }))).rejects.toThrow();
    await h.emit('agent_settled', 'A', { aborted: false });
    expect((await modelEvents(h, 'A')).filter(event => event.kind === 'session_error')).toEqual([expect.objectContaining({ errorName: 'ContextOverflowError' })]);
  });

  it('溢出失敗保留到壓縮確認或下一次主請求准入；恢復中被中止回報中止', async () => {
    const h = await extension();
    await session(h);
    const overflow = { stopReason: 'error', errorMessage: 'prompt is too long: 9000 tokens > 8000 maximum', content: [] };
    /** 一次溢出的主呼叫接上已准入的恢復壓縮；`then` 決定壓縮之後發生什麼，回傳這次執行新增的 `session_error`。 */
    const recover = async (then: () => Promise<unknown> | void, aborted = false) => {
      const before = (await modelEvents(h, 'A')).filter(event => event.kind === 'session_error').length;
      await h.emit('agent_start', 'A');
      const { admitNo } = await h.gate.beforeModelCall('A', facts());
      await respond(h, 'A', overflow, { httpStatusCode: 400 }, admitNo);
      await h.gate.beforeModelCall('A', facts({ requestKind: 'compaction' }));
      await then();
      await h.emit('agent_settled', 'A', { aborted });
      return (await modelEvents(h, 'A')).filter(event => event.kind === 'session_error').slice(before).map(event => event.errorName);
    };

    expect(await recover(() => h.compaction.reportCompaction('A', { status: 'failed', errorName: 'summarization_failed' }))).toEqual(['ContextOverflowError']);
    expect(await recover(() => h.compaction.reportCompaction('A', { status: 'ended' }))).toEqual([]);
    expect(await recover(() => h.gate.beforeModelCall('A', facts()))).toEqual([]);
    expect(await recover(() => h.compaction.reportCompaction('A', { status: 'failed', errorName: 'compaction_aborted' }), true)).toEqual(['MessageAbortedError']);
  });

  it('沒有准入的錯誤回應：結算送一筆不帶狀態碼的 session_error 並作廢在途審批；中止仍報中止，之後的准入代表已越過', async () => {
    const h = await extension();
    await session(h);
    const refused = () => h.emit('message_end', 'A', { message: assistantMessage({ stopReason: 'error', errorMessage: 'gate_pending_failure', content: [] }) });
    const errors = async () => (await modelEvents(h, 'A')).filter(event => event.kind === 'session_error');
    const run = async (body: () => Promise<unknown>, aborted = false) => {
      await h.emit('agent_start', 'A');
      await body();
      await h.emit('agent_settled', 'A', { aborted });
    };

    const epoch = h.state('A').epoch;
    await run(refused);
    await h.emit('agent_settled', 'A', { aborted: false });
    expect(await errors()).toEqual([{ kind: 'session_error', errorName: 'UnknownError' }]);
    expect(h.state('A').epoch).toBe(epoch + 1);
    await run(refused, true);
    expect((await errors()).at(-1)).toEqual({ kind: 'session_error', errorName: 'MessageAbortedError' });
    expect(await errors()).toHaveLength(2);
    await run(async () => {
      await refused();
      const { admitNo } = await h.gate.beforeModelCall('A', facts());
      await respond(h, 'A', {}, {}, admitNo);
    });
    expect(await errors()).toHaveLength(2);
    // 准入後的錯誤照舊由失敗事實回報，不另送一筆。
    await run(async () => {
      const { admitNo } = await h.gate.beforeModelCall('A', facts());
      await respond(h, 'A', { stopReason: 'error', errorMessage: 'overloaded', content: [] }, {}, admitNo);
      await refused();
    });
    expect((await errors()).slice(2)).toEqual([expect.objectContaining({ errorName: 'APIError' })]);
  });

  it('取不到 assistant id 時失敗事實仍記下（沒有可指名的訊息），成功回應不回報', async () => {
    const tracked = createTrackedControl();
    const h = await extension({ handler: tracked.handler });
    await session(h);
    await h.gate.beforeModelCall('A', facts());
    h.host.assistant.delete('A');
    await respond(h, 'A', {});
    expect(await modelEvents(h, 'A')).toEqual([]);
    h.gate.endAdmission('A', 1);
    await h.gate.beforeModelCall('A', facts());
    await respond(h, 'A', { stopReason: 'error', errorMessage: '401 unauthorized', content: [] }, { httpStatusCode: 401 }, 2);
    await h.emit('agent_settled', 'A', { aborted: false });
    expect(await modelEvents(h, 'A')).toEqual([
      { kind: 'session_error', errorName: 'ProviderAuthError', statusCode: 401, hint: 'auth' },
      { kind: 'status', status: 'idle' }
    ]);
    expect(tracked.tracker.check({}, Date.now())).toBe('provider_error');
  });

  it('生命週期：message_start 回報 busy，每次執行只回報一次 idle', async () => {
    const h = await extension();
    await session(h);
    await h.emit('agent_start', 'A');
    await h.emit('message_start', 'A', { message: assistantMessage() });
    await h.emit('message_start', 'A', { message: { role: 'user', content: 'x' } });
    await h.emit('agent_settled', 'A', { aborted: false });
    await h.emit('agent_settled', 'A', { aborted: false });
    expect(await modelEvents(h, 'A')).toEqual([{ kind: 'status', status: 'busy' }, { kind: 'status', status: 'idle' }]);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// compaction port 與重新錨定
// -----------------------------------------------------------------------------------------------------------------

const summaryMessage = { role: 'compactionSummary', summary: 'synthetic summary', tokensBefore: 10, timestamp: 5 };
const userMessage = { role: 'user', content: 'kept', timestamp: 6 };
const compactedBranch = (id = 'cmp1') => [{ type: 'compaction', id, usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10 } }, { type: 'message', id: 'e2' }];
const runContext = (h: ExtensionHarness, sessionID: string, branch = compactedBranch(), messages: unknown[] = [summaryMessage, userMessage]) =>
  h.emit('context', sessionID, { messages }, { branch });
const incoming = (messageID: string, text = 'dispatch', synthetic = false) => ({ agent: 'domain-solver', messageID, parts: [{ type: 'text' as const, text }], synthetic });

describe('WP-3 compaction port', () => {
  it('context 停用時拒絕壓縮；指令為投影加固定保留規則', async () => {
    const disabled = await extension({ tools: [] });
    await expect(disabled.compaction.prepareCompaction('A')).rejects.toThrow('denied: compaction disabled');
    expect(disabled.control.calls).toEqual([]);
    let projection: unknown = { version: 'v1', text: '[PROJECTION]' };
    const h = await extension({ handler: call => call.operation === 'context.prepare' ? projection : undefined });
    await expect(h.compaction.prepareCompaction('A')).resolves.toEqual({ instructions: `[PROJECTION]\n\n${COMPACTION_RETENTION_RULES}` });
    projection = null;
    await expect(h.compaction.prepareCompaction('A')).resolves.toEqual({ instructions: COMPACTION_RETENTION_RULES });
    expect(h.control.inputs('context.prepare')).toEqual([{ placement: 'compacting' }, { placement: 'compacting' }]);
    projection = denied('denied: synthetic');
    await expect(h.compaction.prepareCompaction('A')).rejects.toThrow('denied: synthetic');
  });

  it('壓縮終態以控制面認得的類別回報', async () => {
    const h = await extension();
    h.compaction.reportCompaction('A', { status: 'ended' });
    h.compaction.reportCompaction('A', { status: 'failed', errorName: 'compaction_aborted' });
    h.compaction.reportCompaction('A', { status: 'failed', errorName: 'summarization_failed', statusCode: 401 });
    h.compaction.reportCompaction('A', { status: 'failed', errorName: 'summarization_failed', statusCode: 503 });
    h.compaction.reportCompaction('A', { status: 'failed', errorName: 'gate_deadline', timeoutSource: 'header_timeout' });
    h.compaction.reportCompaction('A', { status: 'failed', errorName: 'context_prepare_failed' });
    expect(await modelEvents(h, 'A')).toEqual([
      { kind: 'compaction', status: 'ended' },
      { kind: 'compaction', status: 'failed', errorName: 'MessageAbortedError' },
      { kind: 'compaction', status: 'failed', errorName: 'ProviderAuthError', statusCode: 401 },
      { kind: 'compaction', status: 'failed', errorName: 'APIError', statusCode: 503 },
      { kind: 'compaction', status: 'failed', errorName: 'APIError', hint: 'timeout', timeoutHint: true },
      { kind: 'compaction', status: 'failed', errorName: 'UnknownError' }
    ]);
  });

  it('只有沒有錨定的 ended 才丟掉可見版本', async () => {
    const h = await extension({ handler: call => call.operation === 'context.prepare' ? { version: 'v1', text: '[CTX]' } : undefined });
    await session(h);
    await runContext(h, 'A');
    expect(h.state('A').visibleContext).toBe('v1');
    h.compaction.reportCompaction('A', { status: 'ended' });
    expect(h.state('A').visibleContext).toBe('v1');
    h.compaction.reportCompaction('A', { status: 'ended' });
    expect(h.state('A').visibleContext).toBeUndefined();
  });
});

describe('WP-3 壓縮後重新錨定', () => {
  it('摘要之後附一則固定錨定訊息：派工原文加完整投影，每個 compaction 只算一次並回報一次用量', async () => {
    let version = 0;
    const h = await extension({ handler: call => call.operation === 'context.prepare' ? { version: `v${++version}`, text: `[CTX ${version}]` } : undefined });
    await session(h);
    await h.messages.onIncomingMessage('A', incoming('msg_u1', 'synthetic dispatch text'));
    await h.messages.onIncomingMessage('A', incoming('msg_n1', '<background-result kind="subagent" sessionID="s">\nx\n</background-result>', true));
    const first = await runContext(h, 'A');
    const anchor = first.messages[1];
    expect(anchor).toMatchObject({ role: 'custom', customType: 'ctf_reanchor', display: false, timestamp: 5 });
    expect(anchor.content[0].text).toBe('[CTF host re-anchor after context compaction]\n\nLatest dispatch text of this session, verbatim:\nsynthetic dispatch text\n\n[CTX 3]');
    expect(first.messages).toEqual([summaryMessage, anchor, userMessage]);
    const second = await runContext(h, 'A');
    expect(second.messages[1]).toEqual(anchor);
    expect(h.control.inputs('context.prepare').filter(input => input.messageID === 'cmp1')).toEqual([{ placement: 'chat.message', messageID: 'cmp1' }]);
    expect((await modelEvents(h, 'A')).filter(event => event.kind === 'compaction')).toEqual([
      { kind: 'compaction', status: 'ended', tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } }
    ]);
    await expect(runContext(h, 'B', [{ type: 'message', id: 'e1' }] as never)).resolves.toBeUndefined();
  });

  it('併發請求共用一次投影；下一次壓縮以最新派工重新錨定', async () => {
    const gate = deferred();
    const h = await extension({ handler: async call => {
      if (call.operation !== 'context.prepare') return undefined;
      if (call.input.messageID === 'cmp1') await gate.promise;
      return { version: `v-${call.input.messageID}`, text: `[${call.input.messageID}]` };
    } });
    await session(h);
    await h.messages.onIncomingMessage('A', incoming('msg_u1', 'first dispatch'));
    const both = Promise.all([runContext(h, 'A'), runContext(h, 'A')]);
    await sleep(20);
    gate.resolve();
    const [one, two] = await both;
    expect(one.messages[1]).toEqual(two.messages[1]);
    expect(h.control.inputs('context.prepare').filter(input => input.messageID === 'cmp1')).toHaveLength(1);
    await h.messages.onIncomingMessage('A', incoming('msg_u2', 'second dispatch'));
    const next = (await runContext(h, 'A', compactedBranch('cmp2'))).messages[1].content[0].text;
    expect(next).toContain('second dispatch');
    expect(next).not.toContain('first dispatch');
    expect(next).toContain('[cmp2]');
  });

  it('過長的派工原文標明截斷位元組；沒有派工文字也照常錨定', async () => {
    const h = await extension({ tools: ['workspace.read'] });
    await session(h);
    const long = '界'.repeat(4_000);
    await h.messages.onIncomingMessage('A', incoming('msg_u1', long));
    const text = (await runContext(h, 'A')).messages[1].content[0].text;
    expect(text).toContain(`Latest dispatch text of this session, verbatim (cut to 8192 of 12000 bytes):\n${'界'.repeat(2730)}`);
    expect(text).not.toContain('界'.repeat(2731));
    await session(h, 'B');
    expect((await runContext(h, 'B')).messages[1].content[0].text).toBe('[CTF host re-anchor after context compaction]\n\nNo dispatch text is recorded for this session.');
  });

  it('錨定失敗登記 pendingFailure；下一則訊息先重試，再失敗才拒絕該訊息', async () => {
    let broken = true;
    const h = await extension({ handler: call => call.operation === 'context.prepare' && call.input.messageID === 'cmp1' && broken ? denied('denied: synthetic') : undefined });
    await session(h);
    await h.emit('agent_start', 'A');
    await expect(runContext(h, 'A')).resolves.toBeUndefined();
    expect(h.gate.hasPendingFailure('A')).toBe(true);
    await h.emit('agent_settled', 'A', { aborted: false });
    await expect(h.messages.onIncomingMessage('A', incoming('msg_u2'))).rejects.toThrow('denied: compaction re-anchor failed');
    expect(h.control.ops('chat.message')).toEqual([]);
    expect(h.state('A').pendingFailure).toBe('anchor');
    broken = false;
    await h.messages.onIncomingMessage('A', incoming('msg_u3'));
    expect(h.gate.hasPendingFailure('A')).toBe(false);
    expect((await runContext(h, 'A')).messages[1].customType).toBe('ctf_reanchor');
  });

  it('之後又有新壓縮時，不再補舊的錨定', async () => {
    const h = await extension({ handler: call => call.operation === 'context.prepare' && call.input.messageID === 'cmp1' ? denied('denied: synthetic') : undefined });
    await session(h);
    await runContext(h, 'A');
    h.compaction.reportCompaction('A', { status: 'ended' });
    await h.messages.onIncomingMessage('A', incoming('msg_u2'));
    expect(h.gate.hasPendingFailure('A')).toBe(false);
    expect(h.control.inputs('context.prepare').filter(input => input.messageID === 'cmp1')).toHaveLength(1);
  });

  it('請求裡沒有壓縮摘要就視為錨定失敗', async () => {
    const h = await extension();
    await session(h);
    await expect(runContext(h, 'A', compactedBranch(), [userMessage])).resolves.toBeUndefined();
    expect(h.gate.clearPendingFailure('A')).toBe('anchor');
    expect(h.gate.clearPendingFailure('A')).toBeUndefined();
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 訊息 port
// -----------------------------------------------------------------------------------------------------------------

describe('WP-3 訊息 port', () => {
  const display = { ref: 'r1', role: 'recon', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated' };

  it('chat.message 帶 synthetic 旗標；完成通知顯示在前、context 投影在後；同一 messageID 只受理一次', async () => {
    const h = await extension({ handler: call => call.operation === 'chat.message' ? { completionDisplays: [display] }
      : call.operation === 'context.prepare' ? { version: 'v1', text: '[CTX]' } : undefined });
    await session(h);
    const notice = incoming('msg_n1', 'notice', true);
    const [first, second] = await Promise.all([h.messages.onIncomingMessage('A', notice), h.messages.onIncomingMessage('A', notice)]);
    const expected = { suffix: [completionText(display), '[CTX]'] };
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
    expect(await h.messages.onIncomingMessage('A', notice)).toEqual(expected);
    expect(h.control.inputs('chat.message')).toEqual([{ agent: 'domain-solver', messageID: 'msg_n1', parts: [{ type: 'text', text: 'notice', synthetic: true }] }]);
    expect(h.control.inputs('context.prepare')).toEqual([{ placement: 'chat.message', messageID: 'msg_n1' }]);
    expect(h.state('A').lastDispatch).toBeUndefined();
    await h.messages.onIncomingMessage('A', incoming('msg_u1', 'user text'));
    expect(h.control.inputs('chat.message').at(-1)).toEqual({ agent: 'domain-solver', messageID: 'msg_u1', parts: [{ type: 'text', text: 'user text' }] });
  });

  it('控制面拒絕時 reject、不記派工文字並登記最早的失敗來源；重送只補未完成的步驟', async () => {
    let failing: 'chat.message' | 'context.prepare' | undefined = 'chat.message';
    const h = await extension({ handler: call => call.operation === failing ? denied('denied: agent mismatch') : undefined });
    await session(h);
    await expect(h.messages.onIncomingMessage('A', incoming('msg_u1'))).rejects.toThrow('denied: agent mismatch');
    expect(h.state('A')).toMatchObject({ pendingFailure: 'chat_message', lastDispatch: undefined });
    failing = 'context.prepare';
    await h.emit('agent_start', 'A');
    await expect(h.messages.onIncomingMessage('A', incoming('msg_u1'))).rejects.toThrow('denied: agent mismatch');
    // 同一次執行內不清除，也不覆寫最早的來源。
    expect(h.state('A').pendingFailure).toBe('chat_message');
    await h.emit('agent_settled', 'A', { aborted: false });
    failing = undefined;
    await h.messages.onIncomingMessage('A', incoming('msg_u1'));
    expect(h.gate.hasPendingFailure('A')).toBe(false);
    expect(h.control.ops('chat.message')).toHaveLength(2);
  });

  /** 控制面拒收完成通知的回覆（重複、對不上派工、交給可靠性隔離），文字由控制面自己的拒絕類別產生。 */
  const REFUSALS = [new ControlDenied('duplicate completion').message, new ControlDenied('completion correlation', 'synthetic detail').message,
    new ControlDenied('completion superseded').message];

  it.each(REFUSALS)('完成通知被明確拒收（%s）不登記 pendingFailure，也不動執行中既有的記號', async denial => {
    const h = await extension({ handler: call => call.operation === 'chat.message' ? denied(denial) : undefined });
    await session(h);
    await h.emit('agent_start', 'A');
    await expect(h.messages.onIncomingMessage('A', incoming('msg_n1', 'notice', true))).rejects.toThrow(denial);
    expect(h.gate.hasPendingFailure('A')).toBe(false);
    h.gate.setPendingFailure('A', 'context_prepare');
    await expect(h.messages.onIncomingMessage('A', incoming('msg_n2', 'notice', true))).rejects.toThrow(denial);
    expect(h.state('A').pendingFailure).toBe('context_prepare');
  });

  it('完成通知排在其他 session 已送出的觀測事件之後才到控制面', async () => {
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const h = await extension({ handler: async call => {
      if (call.operation === 'model.event') { await held; order.push(`event:${call.sessionID}`); }
      if (call.operation === 'chat.message') order.push(`message:${call.sessionID}`);
      return undefined;
    } });
    await session(h);
    await h.emit('agent_start', 'A');
    await h.emit('agent_settled', 'A', { aborted: true });
    const delivered = h.messages.onIncomingMessage('root', incoming('msg_n1', 'notice', true));
    await sleep(50);
    expect(order).toEqual([]);
    release();
    await delivered;
    expect(order.at(-1)).toBe('message:root');
    expect(order.slice(0, -1).every(entry => entry === 'event:A')).toBe(true);
  });

  it('其他失敗照常登記：非完成通知、其他拒絕碼、只是相似的文字與傳輸失敗', async () => {
    let reply = '';
    const h = await extension({ handler: call => {
      if (call.operation !== 'chat.message') return undefined;
      if (reply === 'disconnect') throw new Error('synthetic disconnect');
      return denied(reply);
    } });
    await session(h);
    // [控制面回覆, 訊息是否 synthetic, 送訊入口拋出的訊息]
    const cases: Array<[string, boolean, string]> = [
      ...REFUSALS.map((denial): [string, boolean, string] => [denial, false, denial]),
      ['denied: run stopped', true, 'denied: run stopped'],
      ['denied: agent mismatch', true, 'denied: agent mismatch'],
      [`${REFUSALS[0]} (synthetic)`, true, REFUSALS[0]!],
      [`retry after ${REFUSALS[1]}`, true, REFUSALS[1]!],
      ['disconnect', true, 'denied: control unavailable'],
    ];
    for (const [index, [next, synthetic, thrown]] of cases.entries()) {
      reply = next;
      h.gate.clearPendingFailure('A');
      await expect(h.messages.onIncomingMessage('A', incoming(`msg_${index}`, 'x', synthetic)), next).rejects.toThrow(thrown);
      expect(h.state('A').pendingFailure, `${next} synthetic=${synthetic}`).toBe('chat_message');
    }
  });

  it('執行中不清 pendingFailure；閒置受理時清掉；壓縮失敗沒重試成功就拒絕', async () => {
    const h = await extension();
    await session(h);
    h.gate.setPendingFailure('A', 'context_prepare');
    await h.emit('agent_start', 'A');
    await h.messages.onIncomingMessage('A', incoming('msg_u1'));
    expect(h.gate.hasPendingFailure('A')).toBe(true);
    await h.emit('agent_settled', 'A', { aborted: false });
    await h.messages.onIncomingMessage('A', incoming('msg_u2'));
    expect(h.gate.hasPendingFailure('A')).toBe(false);
    h.compaction.setPendingFailure('A', 'compaction');
    await expect(h.messages.onIncomingMessage('A', incoming('msg_u3'))).rejects.toThrow('denied: compaction failed');
    expect(h.compaction.hasPendingFailure('A')).toBe(true);
    expect(h.control.ops('chat.message')).toHaveLength(2);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 收尾：session_shutdown 送完觀測事件
// -----------------------------------------------------------------------------------------------------------------

describe('WP-5B 收尾：session_shutdown 送完觀測事件', () => {
  /** 一次被中止的執行：結算排入 `session_error` 與閒置兩筆事件。 */
  const abortedRun = async (h: ExtensionHarness) => {
    await session(h);
    await h.emit('agent_start', 'A');
    await h.emit('agent_settled', 'A', { aborted: true });
  };

  it('已排入的事件全部送達才返回；reload 不等', async () => {
    const release = deferred();
    const h = await extension({ handler: call => call.operation === 'model.event' ? release.promise.then(() => ({})) : undefined });
    await abortedRun(h);
    await h.emit('session_shutdown', 'A', { reason: 'reload' });
    let done = false;
    const shutdown = h.emit('session_shutdown', 'A', { reason: 'quit' }).then(() => { done = true; });
    await sleep(100);
    expect(done).toBe(false);
    release.resolve();
    await shutdown;
    expect(h.control.inputs('model.event')).toEqual([{ kind: 'session_error', errorName: 'MessageAbortedError' }, { kind: 'status', status: 'idle' }]);
  });

  it('控制面不回應時約一秒後放行，不超過宿主 Worker 的收尾期限', async () => {
    const release = deferred();
    temp.register(() => release.resolve());
    const h = await extension({ handler: call => call.operation === 'model.event' ? release.promise : undefined });
    await abortedRun(h);
    const started = performance.now();
    await h.emit('session_shutdown', 'A', { reason: 'quit' });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(2_500);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 契約相容與真實 Pi 引擎
// -----------------------------------------------------------------------------------------------------------------

type Same<A, B> = [A] extends [B] ? [B] extends [A] ? [keyof A] extends [keyof B] ? [keyof B] extends [keyof A] ? true : false : false : false : false;

describe('WP-3 與凍結契約相容', () => {
  it('本地型別與 contracts.ts 一一對應（typecheck 驗證）', () => {
    const same: [
      Same<Local.PiHostExtensionOptions, Contracts.PiHostExtensionOptions>, Same<Local.PiHostExtensionRuntime, Contracts.PiHostExtensionRuntime>,
      Same<Local.GateHookPort, Contracts.GateHookPort>, Same<Local.HostCompactionPort, Contracts.HostCompactionPort>,
      Same<Local.IncomingMessagePort, Contracts.IncomingMessagePort>, Same<Local.SubagentDispatchPort, Contracts.SubagentDispatchPort>,
      Same<Local.HostSessionHooks, Contracts.HostSessionHooks>, Same<Local.ModelCallFacts, Contracts.ModelCallFacts>,
      Same<Local.GateRequestOutcome, Contracts.GateRequestOutcome>, Same<Local.GateStreamEvent, Contracts.GateStreamEvent>,
      Same<Local.IncomingMessage, Contracts.IncomingMessage>, Same<Local.SubagentDispatchRequest, Contracts.SubagentDispatchRequest>,
      Same<Local.CompactionReport, Contracts.CompactionReport>, Same<Local.PendingFailureSource, Contracts.PendingFailureSource>
    ] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true];
    const module: Contracts.PiHostExtensionModule = { createPiHostExtension };
    expect(same.every(Boolean)).toBe(true);
    expect(typeof module.createPiHostExtension).toBe('function');
  });
});

describe('WP-3 真實 Pi AgentSession（腳本化供應商）', () => {
  const operations = (calls: ControlCall[]) => calls.filter(call => call.operation !== 'process.event')
    .map(call => call.operation === 'model.event' ? `event:${call.input.kind}` : call.operation)
    .filter(name => !['event:stream_activity', 'event:stream_phase'].includes(name));

  it('工具回合：訊息事實先於審批送達，准入、執行、回報與閒置依序發生', async () => {
    const h = await createSessionHarness(temp, { tools: ['workspace.read'], activeTools: ['ctf_workspace_read'],
      handler: call => call.operation === 'tool.execute' ? { content: 'synthetic file' } : undefined,
      reply: (_context, n) => n === 1 ? toolCallReply({ id: 'call_1', name: 'ctf_workspace_read', arguments: { path: 'materials/a' } }) : textReply('done') });
    await h.send('synthetic task');
    await h.flush();
    expect(operations(h.control.calls)).toEqual(['chat.message', 'model.call', 'event:status', 'event:message', 'tool.before', 'tool.execute', 'tool.after',
      'model.call', 'event:status', 'event:message', 'event:status']);
    expect(h.control.inputs('tool.execute')[0]).toEqual({ tool: 'workspace.read', args: { path: 'materials/a' }, callID: 'call_1', messageID: 'msg_assistant1' });
    expect(h.control.inputs('model.call')[0]).toMatchObject({ agent: 'coordinator', provider: 'alpha', model: 'alpha-chat', requestKind: 'primary', requestMaxTokensObserved: true });
    expect(h.control.events('message').map(event => [event.messageID, event.finish])).toEqual([['msg_assistant1', 'tool-calls'], ['msg_assistant2', 'stop']]);
    expect(h.control.events('message')[0].tokens).toEqual({ input: 100, output: 15, reasoning: 5, cache: { read: 0, write: 0 } });
    expect(h.toolResults()[0]!.content).toEqual([{ type: 'text', text: '{"content":"synthetic file"}' }]);
    expect(h.gate.ledger.requests.map(record => [record.admitNo, record.attempt, record.status])).toEqual([[1, 0, 'completed'], [2, 0, 'completed']]);
  });

  it('寬鬆轉型誘餌與 callback 顯式 null 在 prepareArguments 就拒絕（不審批、不執行）', async () => {
    const h = await createSessionHarness(temp, { tools: ['http.request', 'callback.create'], activeTools: ['ctf_http_request', 'ctf_callback_create'],
      reply: (_context, n) => n === 1 ? toolCallReply(
        { id: 'call_1', name: 'ctf_http_request', arguments: { url: 'http://127.0.0.1/', follow_redirects: 'true' } },
        { id: 'call_2', name: 'ctf_callback_create', arguments: { label: null } }) : textReply('done') });
    await h.send('synthetic task');
    expect(h.control.ops('tool.before')).toEqual([]);
    expect(h.control.ops('tool.execute')).toEqual([]);
    const results = h.toolResults().map(result => [result.toolCallId, result.isError, (result.content[0] as { text: string }).text]);
    expect(results).toEqual([
      ['call_1', true, expect.stringMatching(/^denied: argument\. follow_redirects/)],
      ['call_2', true, `denied: argument. callback_arg=invalid_label: ${CALLBACK_ARG_HINTS.invalid_label}`]
    ]);
  });

  it('coordinator 可派發 subagent（描述改寫、續跑）；其他角色沒有這個工具', async () => {
    const h = await createSessionHarness(temp, { agent: 'coordinator', activeTools: ['subagent'],
      handler: call => call.operation === 'tool.before' ? { allowed: true, taskDescription: '[ctf:synthetic] recon' } : undefined,
      reply: (_context, n) => n === 1 ? toolCallReply({ id: 'call_1', name: 'subagent', arguments: { agent: 'recon', description: 'look', prompt: 'p' } }) : textReply('done') });
    expect(h.session.getActiveToolNames()).toContain('subagent');
    await h.send('synthetic task');
    expect(h.dispatch.requests).toEqual([{ parentID: h.sessionID, callID: 'call_1', agent: 'recon', description: '[ctf:synthetic] recon', prompt: 'p' }]);
    expect(h.control.inputs('tool.after')[0]).toMatchObject({ tool: 'subagent', metadata: { sessionID: 'ses_child_1' } });
    const child = await createSessionHarness(temp, { agent: 'domain-solver', activeTools: ['subagent'] });
    expect(child.session.getActiveToolNames()).not.toContain('subagent');
  });

  it('model.call 被拒時 gate 不送任何請求', async () => {
    const h = await createSessionHarness(temp, { handler: call => call.operation === 'model.call' ? denied('denied: synthetic quota') : undefined });
    await h.send('synthetic task');
    expect(h.calls).toEqual([]);
    expect(h.lastAssistant()).toMatchObject({ stopReason: 'error', errorMessage: 'gate_refused' });
    await h.flush();
    expect(h.control.events('message')).toEqual([]);
  });

  it.each([
    ['明確拒收', new ControlDenied('duplicate completion').message, 2, { stopReason: 'stop' }],
    ['一般拒絕', 'denied: agent mismatch', 1, { stopReason: 'error', errorMessage: 'gate_pending_failure' }],
  ])('父執行中送達的完成通知被%s（%s）：下一次模型呼叫照 pendingFailure 放行或拒絕', async (_kind, denial, requests, last) => {
    let h!: SessionHarness;
    let refusal: unknown;
    h = await createSessionHarness(temp, { tools: ['workspace.read'], activeTools: ['ctf_workspace_read'],
      handler: async call => {
        if (call.operation === 'chat.message' && call.input.messageID === 'msg_notice') return denied(denial);
        if (call.operation !== 'tool.execute') return undefined;
        // 通知在父執行中到達：送訊入口此時不清記號，一旦登記就擋住同一次執行的下一次模型呼叫。
        refusal = await h.controller.runtime.messagePort.onIncomingMessage(h.sessionID, incoming('msg_notice', 'synthetic notice', true))
          .then(() => undefined, (error: unknown) => error);
        return { content: 'synthetic file' };
      },
      reply: (_context, n) => n === 1 ? toolCallReply({ id: 'call_1', name: 'ctf_workspace_read', arguments: { path: 'materials/a' } }) : textReply('done') });
    await h.send('synthetic task');
    expect(refusal).toMatchObject({ message: denial });
    expect(h.calls).toHaveLength(requests);
    expect(h.lastAssistant()).toMatchObject(last);
  });

  it('Pi 重試沿用准入：一次 model.call、兩次嘗試，只回報 retry_part', async () => {
    const h = await createSessionHarness(temp, { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
      reply: (_context, n) => n === 1 ? { stopReason: 'error', errorMessage: 'overloaded', content: [] } : textReply('done') });
    await h.send('synthetic task');
    await h.flush();
    expect(h.control.ops('model.call')).toHaveLength(1);
    expect(h.gate.ledger.requests.map(record => [record.admitNo, record.attempt, record.status])).toEqual([[1, 0, 'failed'], [1, 1, 'completed']]);
    expect(h.control.events('retry_part')).toEqual([{ kind: 'retry_part', attempt: 1, errorName: 'APIError', hint: 'server_error' }]);
    expect(h.control.events('session_error')).toEqual([]);
    expect(h.control.events('message')).toHaveLength(1);
  });

  it('宿主壓縮經本套件 port；下一個請求帶錨定文字（等待投影完成）', async () => {
    const LONG = 'synthetic filler line. '.repeat(120);
    const h = await createSessionHarness(temp, { keepRecentTokens: 10,
      handler: async call => {
        if (call.operation !== 'context.prepare') return undefined;
        if (call.input.placement === 'compacting') return { version: 'c', text: '[COMPACTING PROJECTION]' };
        // 人為延遲錨定投影：請求仍須帶著它。
        await sleep(80);
        return { version: 'v', text: call.input.messageID?.startsWith('msg_') ? '' : '[ANCHOR PROJECTION]' };
      },
      reply: context => isSummaryRequest(context) ? textReply('SUMMARY of synthetic history') : textReply('answer') });
    await h.send(`first ${LONG}`);
    await h.send(`second ${LONG}`);
    await h.session.compact();
    await h.send('third synthetic dispatch');
    await h.flush();
    const summaries = h.calls.filter(call => isSummaryRequest(call.context));
    expect(summaries).toHaveLength(1);
    expect(requestText(summaries[0]!.context)).toContain('[COMPACTING PROJECTION]');
    expect(requestText(summaries[0]!.context)).toContain('Retention rules from the host');
    // 只證明軟上限指令隨摘要請求送出；模型是否遵守不在無模型驗證範圍。
    expect(requestText(summaries[0]!.context)).toContain('under 4,000 tokens');
    expect(h.control.inputs('model.call').filter(input => input.requestKind === 'compaction').length).toBeGreaterThan(0);
    expect(h.control.events('compaction').length).toBeGreaterThan(0);
    expect(h.control.events('compaction').every(event => event.status === 'ended')).toBe(true);
    const last = requestText(h.calls.at(-1)!.context);
    expect(last).toContain('[CTF host re-anchor after context compaction]');
    expect(last).toContain('third synthetic dispatch');
    expect(last).toContain('[ANCHOR PROJECTION]');
    expect(h.sessionManager.getEntries().some(entry => entry.type === 'custom_message')).toBe(false);
  });

  it('錨定失敗時 gate 不送請求；下一則訊息受理時先補錨定', async () => {
    const LONG = 'synthetic filler line. '.repeat(120);
    let broken = true;
    const h = await createSessionHarness(temp, { keepRecentTokens: 10,
      handler: call => broken && call.operation === 'context.prepare' && call.input.placement === 'chat.message' && !call.input.messageID.startsWith('msg_')
        ? denied('denied: synthetic anchor') : undefined,
      reply: context => isSummaryRequest(context) ? textReply('SUMMARY of synthetic history') : textReply('answer') });
    await h.send(`first ${LONG}`);
    await h.send(`second ${LONG}`);
    await h.session.compact();
    const sent = h.calls.length;
    await h.send('third');
    expect(h.calls).toHaveLength(sent);
    expect(h.lastAssistant()).toMatchObject({ stopReason: 'error', errorMessage: 'gate_pending_failure' });
    broken = false;
    await h.send('fourth');
    expect(h.calls).toHaveLength(sent + 1);
    expect(requestText(h.calls.at(-1)!.context)).toContain('[CTF host re-anchor after context compaction]');
  });

  it('skill 工具經真實引擎載入', async () => {
    const h = await createSessionHarness(temp, { activeTools: ['skill'],
      reply: (_context, n) => n === 1 ? toolCallReply({ id: 'call_1', name: 'skill', arguments: { name: 'alpha' } }) : textReply('done') });
    await h.send('synthetic task');
    expect(h.control.inputs('tool.before')[0]).toEqual({ tool: 'skill', callID: 'call_1', args: { name: 'alpha' } });
    expect((h.toolResults()[0]!.content[0] as { text: string }).text).toContain('synthetic skill body');
  });

  it('中止：回報 MessageAbortedError 與閒置', async () => {
    const hang = deferred();
    const h = await createSessionHarness(temp, { tools: ['workspace.read'], activeTools: ['ctf_workspace_read'],
      handler: async call => { if (call.operation === 'tool.execute') await hang.promise; return undefined; },
      reply: () => toolCallReply({ id: 'call_1', name: 'ctf_workspace_read', arguments: { path: 'materials/a' } }) });
    const running = h.send('synthetic task');
    await vi.waitFor(() => expect(h.control.ops('tool.execute')).toHaveLength(1));
    await h.session.abort();
    hang.resolve();
    await running;
    await h.flush();
    expect(h.control.events('session_error')).toEqual([{ kind: 'session_error', errorName: 'MessageAbortedError' }]);
    expect(h.control.events('status').at(-1)).toEqual({ kind: 'status', status: 'idle' });
    expect(h.calls).toHaveLength(1);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 失敗執行不可記成完成（真實 Pi 引擎 + 真實 ModelReliabilityTracker）
// -----------------------------------------------------------------------------------------------------------------

describe('WP-3 失敗執行不可記成完成', () => {
  const LONG = 'synthetic filler line. '.repeat(120);
  const OVERFLOW: Reply = { stopReason: 'error', errorMessage: 'prompt is too long: 20000 tokens > 10000 maximum', content: [] };
  const SUMMARY = textReply('SUMMARY of synthetic history');
  const BROKEN_SUMMARY: Reply = { stopReason: 'error', errorMessage: 'synthetic summary failure', content: [] };

  /** 兩回合加一次成功的顯式壓縮：tracker 對同一 session 的第二次起的壓縮事件一律忽略，只剩 `session_error` 能記下失敗。 */
  async function compactedSession(reply: (context: Parameters<typeof isSummaryRequest>[0]) => Reply) {
    const tracked = createTrackedControl(call => call.operation === 'tool.execute' ? { content: 'synthetic file' } : undefined);
    const h = await createSessionHarness(temp, { keepRecentTokens: 10, tools: ['recon.note', 'workspace.read'], activeTools: ['ctf_workspace_read'],
      handler: tracked.handler, reply: context => reply(context) });
    await h.send(`first ${LONG}`);
    await h.send(`second ${LONG}`);
    await h.session.compact();
    await h.flush();
    const compactions = () => tracked.tracker.snapshot().filter(record => record.requestKind === 'compaction');
    expect(compactions().map(record => record.outcome)).toEqual(compactions().map(() => 'completed'));
    expect(compactions().length).toBeGreaterThan(0);
    return { h, tracker: tracked.tracker, compactions, earlier: compactions().length };
  }

  it('溢出後摘要失敗：原溢出失敗保留到結算，tracker 判 provider_error', async () => {
    let failing = false;
    const { h, tracker, compactions, earlier } = await compactedSession(context => isSummaryRequest(context)
      ? failing ? BROKEN_SUMMARY : SUMMARY : failing ? OVERFLOW : textReply('answer'));
    failing = true;
    await h.send(`third ${LONG}`);
    await h.flush();
    expect(compactions()).toHaveLength(earlier + 1);
    expect(h.control.events('session_error')).toEqual([expect.objectContaining({ errorName: 'ContextOverflowError' })]);
    expect(tracker.check({}, Date.now())).toBe('provider_error');
    expect(compactions().at(-1)).toMatchObject({ outcome: 'provider_error' });
  });

  it('中途壓縮失敗後 gate 拒絕下一步：沒有准入的錯誤回應仍記本次失敗；下一次執行成功不再回報', async () => {
    let failing = false, hungry = false;
    const usage = { ...zeroUsage(), input: 199_500, output: 10, totalTokens: 199_510 };
    const { h, tracker, compactions, earlier } = await compactedSession(context => {
      if (isSummaryRequest(context)) return failing ? BROKEN_SUMMARY : SUMMARY;
      if (!hungry) return textReply('answer');
      hungry = false;
      return { ...toolCallReply({ id: 'call_1', name: 'ctf_workspace_read', arguments: { path: 'materials/a' } }), usage };
    });
    failing = hungry = true;
    await h.send(`third ${LONG}`);
    await h.flush();
    expect(h.lastAssistant()).toMatchObject({ stopReason: 'error', errorMessage: 'gate_pending_failure' });
    expect(compactions()).toHaveLength(earlier + 1);
    expect(h.control.events('session_error')).toEqual([{ kind: 'session_error', errorName: 'UnknownError' }]);
    expect(tracker.check({}, Date.now())).toBe('provider_error');
    expect(compactions().at(-1)).toMatchObject({ outcome: 'provider_error' });

    failing = false;
    await h.send('fourth');
    await h.flush();
    expect(h.lastAssistant()).toMatchObject({ stopReason: 'stop' });
    expect(h.control.events('session_error')).toHaveLength(1);
  });

  it('溢出恢復成功不誤報：沒有 session_error，tracker 沒有任何失敗呼叫', async () => {
    let overflow = false;
    const { h, tracker, compactions, earlier } = await compactedSession(context => {
      if (isSummaryRequest(context)) return SUMMARY;
      if (!overflow) return textReply('answer');
      overflow = false;
      return OVERFLOW;
    });
    overflow = true;
    await h.send(`third ${LONG}`);
    await h.flush();
    expect(h.lastAssistant()).toMatchObject({ stopReason: 'stop' });
    expect(compactions()).toHaveLength(earlier + 1);
    expect(h.control.events('session_error')).toEqual([]);
    expect(tracker.check({}, Date.now())).toBeUndefined();
    expect(tracker.summary('running', null).failedCalls).toBe(0);
    expect(tracker.snapshot().at(-1)).toMatchObject({ requestKind: 'primary', outcome: 'completed' });
  });
});
