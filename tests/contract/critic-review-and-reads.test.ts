import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { ArtifactPublisher, type ArtifactSource } from '../../apps/launcher/src/artifact-tools.js';
import {
  buildCriticHistory, ControlDenied, ControlService, CRITIC_ARTIFACT_PAGE_BYTES, CRITIC_HISTORY_MAX_BYTES, CRITIC_SETTLED_READ_GENERIC_HINT, fitCriticHistory,
  sanitizeCriticArtifactText, SOLVER_TOOLS, type CriticHistoryProjectionEntry, type RunBudget
} from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { CRITIC_HISTORY_MAX } from '../../apps/launcher/src/progress-ledger.js';
import { digest } from '../../apps/launcher/src/investigation-context.js';
import { agentPermission, createPluginHarness, readProductConfig } from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createNativeFixture } from './helpers/native-dispatch-fixture.js';
import { messageOf, jsonBytes } from './helpers/control-service-harness.js';

// Recovery Critic review and reads (V17-P2): V8-2 critic_history, bytesForRun, Critic artifact.read and sanitize; V9-2 zero-note
// Critic and V9-3 unpublished-resource hint; V14-2C opt-in settled-output reads. The zero-note reminder at challenge.assign, the r35
// hand-back signals and V5-2 Closure-to-Critic are in critic-signals-and-reminders.test.ts. Synthetic data, short local processes and
// loopback listeners only; no model, no container, no external network. Each section keeps its own fixture on purpose.
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });
const HEADER = '[CTF investigation context]\n';
const loneSurrogate = (s: string) => /[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));

// ---------------------------------------------------------------- V8-2

function historyFixture({ workbook = true, store = true, loaded = ['X', 'Y'], redactions = [] as string[] } = {}) {
  const root = temp.tempDir('v8-p2-');
  const experienceStore = store ? new ExperienceStore(join(root, 'experience.sqlite')) : undefined;
  if (experienceStore) temp.register(() => experienceStore.close());
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const service = new ControlService({
    client: client as never, runId: 'A', ...(experienceStore ? { experienceStore } : {}), workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), redactions,
    context: { workbook }, expiresAt: Date.now() + 30 * 60_000 + 30_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000 },
    challenges: loaded.map(id => {
      const materialsDir = join(root, id, 'materials');
      mkdirSync(materialsDir, { recursive: true });
      return { id, title: null, target: null, reachability: null, materials: [], materialsDir };
    })
  });
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  const bind = (sessionID: string, role: any, challengeId?: string) => {
    service.bindings.set(sessionID, { sessionID, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 20 * 60_000, state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {}) });
    if (challengeId) (service as any).executions.set(`ex-${sessionID}`, { ref: `ex-${sessionID}`, childID: sessionID, role, state: 'running', run: 'A', parent: 'root', challengeId, delivered: true, source: { status: 'conflict' } });
  };
  bind('critic', 'recovery-critic');
  for (const id of loaded) bind(`solver-${id}`, 'domain-solver', id);
  let n = 0;
  const call = (session: string, name: string, args: Record<string, unknown> = {}) =>
    service.handle(session, 'tool.execute', { tool: name, callID: `c${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  const fact = (challenge = 'X', text = 'seed fact') => call(`solver-${challenge}`, 'recon.note', { slot: 'facts', text });
  const criticNote = (extra: Record<string, unknown> = {}) => call('critic', 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'critic checked', ...extra });
  const prepare = async (session: string, visible?: string, placement?: string) => {
    const res = await service.handle(session, 'context.prepare', placement === 'compacting' ? { placement, ...(visible ? { visibleVersion: visible } : {}) }
      : visible ? { placement: 'tool.execute.after', callID: `p${++n}`, visibleVersion: visible } : { placement: 'chat.message', messageID: `p${++n}` }) as any;
    return { res, body: res.text === undefined ? undefined : JSON.parse((res.text as string).slice(HEADER.length)) };
  };
  const publishedDir = join(root, 'published-store');
  const publications = (service as any).publications as ArtifactPublisher;
  const publish = (bytes: Buffer | string, challenge = 'X', run = 'A') => publications.publish(publishedDir, source(run, challenge), Buffer.from(bytes), true, {}, () => {});
  const read = (args: Record<string, unknown>) => call('critic', 'artifact.read', args);
  return { root, service, store: experienceStore, call, fact, criticNote, prepare, publish, read, publishedDir };
}
const source = (run: string, challenge: string): ArtifactSource => ({ kind: 'job', run, challenge, sessionID: `solver-${challenge}`, execution: 'ex' });
const presented = (service: ControlService) => service.audit.filter(a => a.op === 'context.presented').map(a => a.detail as any);

describe('V8-2 critic_history projection', () => {
  it('is omitted without an applicable Critic note, with an unchanged version shape, and never reaches the Coordinator', async () => {
    const f = historyFixture();
    await f.fact();
    const before = await f.prepare('critic');
    expect(before.body.mode).toBe('full');
    expect(before.body).not.toHaveProperty('critic_history');
    // Without history the version covers the workbook and (V18) the host_facts block only: no history hash is part of it.
    const bases = (f.service as any).coordinatorBases.get('critic').get(before.res.version);
    expect(Object.keys(bases).sort()).toEqual(['base', 'hostFactsHash']);
    expect(before.res.version).toBe(digest({ workbook: bases.base.hash, host_facts: bases.hostFactsHash }));
    expect(bases).not.toHaveProperty('criticHistoryHash');

    await f.criticNote({ challenge: 'X' });
    // Coordinator notes and denied Critic notes are not history.
    await f.call('root', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'coordinator decision', challenge: 'X' });
    await expect(f.criticNote({ challenge: 'nope', summary: 'denied note' })).rejects.toThrow('challenge outside run');
    const coordinator = await f.prepare('root');
    expect(coordinator.body).not.toHaveProperty('critic_history');
    const critic = await f.prepare('critic', undefined, 'compacting');
    expect(critic.body.critic_history).toHaveLength(1);
    expect(JSON.stringify(critic.body.critic_history)).not.toMatch(/coordinator decision|denied note/);
  });

  it.each([['no workbook', { workbook: false }], ['no experience store', { store: false }]])('%s keeps the empty Critic projection', async (_name, options) => {
    const f = historyFixture(options);
    await f.criticNote({ challenge: 'X' });
    for (const placement of [undefined, 'compacting']) expect((await f.prepare('critic', undefined, placement)).res).toEqual({});
    expect(presented(f.service)).toEqual([]);
  });

  it('keeps the newest four notes per active challenge plus one bucket of notes naming none, in seq order with the fixed entry shape', async () => {
    const f = historyFixture({ loaded: ['X', 'Y', 'Z'] });
    (f.service as any).executions.delete('ex-solver-Z'); // no execution and no workbook entry: not in the projection
    await f.fact('X'); await f.fact('Y');
    for (let i = 0; i < 6; i++) {
      await f.criticNote({ challenge: 'X', summary: `x${i}`, ...(i === 5 ? { reviewed_ids: [9, 3], required_checks: ['check one'], blocker: 'b', nextAction: 'n' } : {}) });
      await f.criticNote({ summary: `none${i}`, route: 'continue' });
    }
    await f.criticNote({ challenge: 'Y', summary: 'y0' });
    await f.criticNote({ challenge: 'Z', summary: 'inactive challenge' });
    const history = (await f.prepare('critic')).body.critic_history as CriticHistoryProjectionEntry[];
    expect(history.map(e => e.summary)).toEqual(['x2', 'none2', 'x3', 'none3', 'x4', 'none4', 'x5', 'none5', 'y0']);
    expect(history.map(e => e.seq)).toEqual([...history.map(e => e.seq)].sort((a, b) => a - b));
    const x5 = history.find(e => e.summary === 'x5')!, none5 = history.find(e => e.summary === 'none5')!;
    expect(x5).toEqual({ seq: expect.any(Number), challenge: 'X', stage: 'recovery', route: 'redirect', summary: 'x5', reviewed_ids: [3, 9], required_checks: ['check one'] });
    expect(none5).toEqual({ seq: expect.any(Number), stage: 'recovery', route: 'continue', summary: 'none5' });
    expect(CRITIC_HISTORY_MAX).toBe(4);
  });

  it('history-only change: delta with critic_history and no workbook; unchanged afterwards; unknown base and compacting are full', async () => {
    const f = historyFixture();
    await f.fact();
    await f.criticNote({ challenge: 'X', summary: 'first' });
    const first = await f.prepare('critic');
    expect(first.body).toMatchObject({ mode: 'full', critic_history: [{ summary: 'first' }] });
    await expect(f.prepare('critic', first.res.version)).resolves.toMatchObject({ res: { version: first.res.version, unchanged: true } });

    // A Critic note also moves the workbook's own review provenance; pin that provenance to isolate a history-only change.
    const workbookHash = () => [...(f.service as any).coordinatorBases.get('critic').values()].at(-1).base.hash;
    const hash = workbookHash();
    const provenance = vi.spyOn(f.service as any, 'auditProvenance').mockReturnValue((f.service as any).auditProvenance('A', 'X', f.store!.allRecords('A', 'X')));
    await f.criticNote({ challenge: 'X', summary: 'second' });
    const delta = await f.prepare('critic', first.res.version);
    expect(workbookHash()).toBe(hash);
    expect(delta.body).toEqual({ mode: 'delta', version: delta.res.version, base_version: first.res.version,
      critic_history: [expect.objectContaining({ summary: 'first' }), expect.objectContaining({ summary: 'second' })] });
    provenance.mockRestore();

    for (const full of [await f.prepare('critic', 'unknown-version'), await f.prepare('critic', undefined, 'compacting')]) {
      expect(full.body.mode).toBe('full');
      expect(full.body.workbook).toBeDefined();
      expect(full.body.critic_history).toEqual(delta.body.critic_history);
    }
    // Compacting always resends, even against the current version.
    const current = await f.prepare('critic');
    expect((await f.prepare('critic', current.res.version, 'compacting')).body).toMatchObject({ mode: 'full', critic_history: delta.body.critic_history });
  });

  it('a workbook-only change does not repeat the history; a vanished history falls back to full', async () => {
    const f = historyFixture();
    await f.fact();
    await f.criticNote({ challenge: 'X' });
    const base = await f.prepare('critic');
    await f.fact('X', 'another fact');
    const delta = await f.prepare('critic', base.res.version);
    expect(delta.body.mode).toBe('delta');
    expect(delta.body.workbook).toBeDefined();
    expect(delta.body).not.toHaveProperty('critic_history');
    for (const a of f.service.audit) if (a.op === 'progress.note') (a as any).allow = false;
    const gone = await f.prepare('critic', delta.res.version);
    expect(gone.body.mode).toBe('full');
    expect(gone.body.workbook).toBeDefined();
    expect(gone.body).not.toHaveProperty('critic_history');
  });

  it('audits only a count, and only when the history was sent', async () => {
    const f = historyFixture();
    await f.fact();
    await f.criticNote({ challenge: 'X', summary: 'AUDIT-MARKER-SUMMARY' });
    const base = await f.prepare('critic', undefined, 'compacting');
    expect(presented(f.service).at(-1)).toMatchObject({ mode: 'full', critic_history_count: 1 });
    await f.fact('X', 'workbook only');
    const version = (await f.prepare('critic', base.res.version)).res.version;
    const prepared = [...(f.service as any).contextPrepared.get('critic').values()].at(-1) as any;
    expect(prepared).toMatchObject({ version, mode: 'delta' });
    expect(prepared).not.toHaveProperty('critic_history_count');
    expect(JSON.stringify(presented(f.service))).not.toContain('AUDIT-MARKER-SUMMARY');
  });

  it('cleans every text again at presentation, so a secret registered after the note is masked before clipping', async () => {
    const f = historyFixture();
    const late = 'LATE-RUN-SECRET-VALUE';
    await f.fact();
    await f.criticNote({ challenge: 'X', summary: `${'a'.repeat(150)}${late}`, required_checks: [`${'b'.repeat(110)}${late}`, 'flag{synthetic_marker}'] });
    f.store!.addRedactions([late]);
    const { res, body } = await f.prepare('critic');
    expect(res.text).not.toMatch(/LATE-RUN|synthetic_marker/);
    expect(Array.from(body.critic_history[0].summary as string)).toHaveLength(160);
    expect(body.critic_history[0].required_checks.every((c: string) => Array.from(c).length <= 120)).toBe(true);
    expect(body.critic_history[0].required_checks[1]).toBe('<redacted-flag>');
  });

  it('clips by code point without splitting surrogate pairs', () => {
    const audit = [{ seq: 1, t: 0, at: 0, sessionID: 'k', op: 'progress.note', allow: true, role: 'recovery-critic', detail: { stage: 'recovery', route: 'continue', summary: '\u{1F600}'.repeat(300), required_checks: ['\u{1F680}'.repeat(200)] } }];
    const [entry] = buildCriticHistory(audit as never, ['X'], t => t)!;
    expect(Array.from(entry!.summary).length).toBeLessThanOrEqual(160);
    expect(Array.from(entry!.required_checks![0]!).length).toBeLessThanOrEqual(120);
    expect(loneSurrogate(JSON.stringify(entry))).toBe(false);
  });

  it('fits 1,536 UTF-8 bytes of JSON in the fixed order: oldest entries, required_checks tail, reviewed_ids tail, then summary', () => {
    const entry = (seq: number, extra: Partial<CriticHistoryProjectionEntry> = {}): CriticHistoryProjectionEntry => ({ seq, challenge: 'X', stage: 'recovery', route: 'redirect', summary: `s${seq}`, ...extra });
    expect(CRITIC_HISTORY_MAX_BYTES).toBe(1536);
    const exact = [entry(1)];
    expect(fitCriticHistory(exact, jsonBytes(exact))).toEqual(exact);
    // Oldest first, newest kept whole.
    const wide = [1, 2, 3, 4].map(i => entry(i, { summary: '漢'.repeat(160) }));
    expect(fitCriticHistory(wide).map(e => e.seq)).toEqual([3, 4]);
    expect(wide).toHaveLength(4);
    // One oversized entry: checks, then ids, then the summary.
    const ids = Array.from({ length: 32 }, (_, i) => 9007199254740900 + i);
    const big = entry(9, { summary: '字'.repeat(160), reviewed_ids: ids, required_checks: ['一'.repeat(120), '二'.repeat(120), '三'.repeat(120)] });
    const sizeOf = (e: CriticHistoryProjectionEntry) => jsonBytes([e]);
    const { required_checks: checks, reviewed_ids: _ids, ...bare } = big;
    expect(fitCriticHistory([big], sizeOf({ ...big, required_checks: checks!.slice(0, 1) }))).toEqual([{ ...big, required_checks: checks!.slice(0, 1) }]);
    expect(fitCriticHistory([big], sizeOf({ ...bare, reviewed_ids: ids.slice(0, 5) }))).toEqual([{ ...bare, reviewed_ids: ids.slice(0, 5) }]);
    expect(fitCriticHistory([big], sizeOf(bare))).toEqual([bare]);
    const short = fitCriticHistory([big], sizeOf(bare) - 1);
    expect(short[0]).not.toHaveProperty('required_checks');
    expect(short[0]).not.toHaveProperty('reviewed_ids');
    expect(short[0]!.summary).toBe(`${'字'.repeat(158)}…`);
    expect(big.required_checks).toHaveLength(3);
    // JSON escapes and astral characters count at their serialized size.
    for (const unit of ['\u0001', '"', '\\', '\u{1F600}', '漢', '\uD800']) {
      const e = entry(1, { challenge: unit.repeat(64), summary: unit.repeat(160), reviewed_ids: ids, required_checks: Array(3).fill(unit.repeat(120)) });
      const fitted = fitCriticHistory([entry(0), e]);
      expect(jsonBytes(fitted)).toBeLessThanOrEqual(1536);
      expect(fitted).toHaveLength(1);
      expect(fitted[0]!.seq).toBe(1);
      if (unit !== '\uD800') expect(loneSurrogate(fitted[0]!.summary)).toBe(false);
    }
  });

  it('two-challenge worst case: workbook <= 12,000 characters and critic_history <= 1,536 bytes are separate budgets', async () => {
    const f = historyFixture();
    for (const id of ['X', 'Y']) {
      const note = (args: Record<string, unknown>, i: number) => f.store!.note({ run: 'A', challenge: id, session: `solver-${id}`, role: 'domain-solver', call: `w${id}${args.slot}${i}`, message: 'm' }, args, () => true);
      for (let i = 0; i < 30; i++) note({ slot: 'facts', text: `fact ${i} `.padEnd(300, 'f'), scope: 's'.repeat(160) }, i);
      for (let i = 0; i < 10; i++) note({ slot: 'hypotheses', status: 'open', text: `hypothesis ${i} `.padEnd(300, 'h'), scope: 's'.repeat(160), test: 't'.repeat(200) }, i);
      for (let i = 0; i < 4; i++) await f.criticNote({ challenge: id, summary: `"\\漢\u{1F600}`.repeat(100), reviewed_ids: Array.from({ length: 32 }, (_, k) => 1000 + k), required_checks: Array(3).fill('"檢查\u{1F680}'.repeat(30)) });
    }
    for (const placement of [undefined, 'compacting']) {
      const { body } = await f.prepare('critic', undefined, placement);
      expect(JSON.stringify(body.workbook).length).toBeGreaterThan(8000);
      expect(JSON.stringify(body.workbook).length).toBeLessThanOrEqual(12_000);
      expect(body.workbook.coverage.max_chars).toBe(12_000);
      expect(body.critic_history.length).toBeGreaterThanOrEqual(1);
      expect(jsonBytes(body.critic_history)).toBeLessThanOrEqual(1536);
      expect(body.critic_history.at(-1).challenge).toBe('Y');
    }
  });
});

describe('V8-2 ArtifactPublisher.bytesForRun', () => {
  it('returns bytes, the public record and the challenge only for an allowed challenge of the same run; everything else is refused', async () => {
    const publisher = new ArtifactPublisher(), dir = join(temp.tempDir('v8-p2-'), 'published');
    const { ref } = await publisher.publish(dir, source('A', 'X'), Buffer.from('body'), true, {}, () => {});
    const found = await publisher.bytesForRun('A', ref, new Set(['X', 'Y']));
    expect(found).toMatchObject({ challenge: 'X', record: { ref, size: 4, snapshotFixed: true } });
    expect(found.bytes.toString()).toBe('body');
    expect(found.record).not.toHaveProperty('source');
    for (const [run, r, allowed] of [['A', ref, []], ['A', ref, ['Y']], ['B', ref, ['X']], ['A', 'missing', ['X']], ['A', undefined, ['X']], ['A', { ref }, ['X']]] as const)
      await expect(publisher.bytesForRun(run, r, new Set<string>(allowed))).rejects.toThrow('artifact source');
    writeFileSync(join(dir, `${ref}.bin`), 'BODY');
    await expect(publisher.bytesForRun('A', ref, new Set(['X']))).rejects.toThrow('artifact source');
  });
});

describe('V8-2 Recovery Critic artifact.read', () => {
  it('reads any challenge of this run without a challenge binding, creates no workspace, and settles its run-scoped resource', async () => {
    const f = historyFixture();
    for (const id of ['X', 'Y']) {
      const p = await f.publish(`body of ${id}`, id);
      await expect(f.service.handle('critic', 'tool.before', { tool: 'ctf_artifact_read', callID: `b${id}`, args: { ref: p.ref } })).resolves.toMatchObject({ allowed: true });
      expect(await f.read({ ref: p.ref })).toEqual({ ...p, challenge: id, encoding: 'utf8', sanitized: true, binary: false, data: `body of ${id}`, cleanedBytes: 9, offset: 0, nextCursor: null, done: true });
    }
    const mine = f.service.resourceSnapshot().filter(r => r.sessionID === 'critic');
    expect(mine).toHaveLength(2);
    for (const r of mine) { expect(r).toMatchObject({ tool: 'artifact.read', state: 'settled', result: 'completed' }); expect(r.challengeId).toBeUndefined(); }
    expect(f.service.httpLedgerSnapshot().challenges).toEqual([]);
    for (const dir of ['X/work', 'Y/work', 'X/published', 'Y/published']) expect(existsSync(join(f.root, dir))).toBe(false);
    await f.service.stopAll('test');
    expect(f.service.resourceSnapshot().every(r => r.state === 'settled')).toBe(true);
  });

  it('keeps every other solver tool and every other unbound role closed', async () => {
    const f = historyFixture();
    const { ref } = await f.publish('x');
    for (const name of SOLVER_TOOLS.filter(t => t !== 'artifact.read')) {
      await expect(f.call('critic', name), name).rejects.toThrow('tool not permitted');
      await expect(f.service.handle('critic', 'tool.before', { tool: `ctf_${name.replaceAll('.', '_')}`, callID: `n-${name}`, args: {} }), name).rejects.toThrow('tool not permitted');
    }
    await expect(f.call('root', 'artifact.read', { ref })).rejects.toThrow('tool not permitted');
    // The solver keeps its single-challenge, unsanitized base64 read.
    expect(await f.call('solver-X', 'artifact.read', { ref })).toMatchObject({ encoding: 'base64', data: 'eA==' });
    await expect(f.call('solver-Y', 'artifact.read', { ref })).rejects.toThrow('artifact source');
  });

  it('refuses another run, a challenge not loaded into this run, an unknown ref, unknown keys and malformed cursors; the refusal settles', async () => {
    const f = historyFixture();
    const { ref } = await f.publish('x');
    const otherRun = await f.publish('x', 'X', 'B'), otherChallenge = await f.publish('x', 'Q');
    for (const args of [{ ref: otherRun.ref }, { ref: otherChallenge.ref }, { ref: 'missing' }, {}, { ref: 7 }, { ref, limit: 1 }, { ref, challenge: 'X' },
      { ref, cursor: '-1' }, { ref, cursor: '1.5' }, { ref, cursor: '' }, { ref, cursor: 0 }, { ref, cursor: null }, { ref, cursor: '1'.repeat(16) }, { ref, cursor: '0x1' }])
      await expect(f.read(args), JSON.stringify(args)).rejects.toThrow('artifact source');
    expect(f.service.resourceSnapshot().every(r => r.state === 'settled' && r.result === 'artifact source')).toBe(true);
    const none = historyFixture({ loaded: [] });
    const p = await none.publish('x');
    await expect(none.read({ ref: p.ref })).rejects.toThrow('artifact source');
  });

  it('binary content returns only the fixed summary: no byte, text or hex prefix', async () => {
    const f = historyFixture();
    const secret = 'flag{synthetic-binary-prefix}';
    const samples = {
      nul: Buffer.concat([Buffer.from(secret), Buffer.from([0])]),
      invalidUtf8: Buffer.concat([Buffer.from(secret), Buffer.from([0xff, 0xfe])]),
      truncatedUtf8: Buffer.from('漢字').subarray(0, 5),
      control: Buffer.concat([Buffer.from(secret), Buffer.alloc(20, 0x01)])
    };
    for (const [name, bytes] of Object.entries(samples)) {
      const p = await f.publish(bytes);
      const page = await f.read({ ref: p.ref });
      expect(page, name).toEqual({ ...p, challenge: 'X', encoding: 'summary', sanitized: true, binary: true, summary: 'binary artifact omitted for recovery-critic (read-only sanitized view)', offset: 0, nextCursor: null, done: true });
      const text = JSON.stringify(page);
      for (const leak of ['synthetic-binary', bytes.subarray(0, 4).toString('hex'), bytes.subarray(0, 6).toString('base64')]) expect(text, name).not.toContain(leak);
      expect(await f.read({ ref: p.ref, cursor: '0' })).toEqual(page);
      for (const cursor of ['1', '00', String(bytes.length)]) await expect(f.read({ ref: p.ref, cursor }), name).rejects.toThrow('artifact source');
    }
    // Exactly 30% control bytes, and any amount of tab / CR / LF, is still text.
    const edge = await f.publish(Buffer.concat([Buffer.from('abcdefg'), Buffer.alloc(3, 0x1b)]));
    expect(await f.read({ ref: edge.ref })).toMatchObject({ binary: false, cleanedBytes: 10 });
    const blanks = await f.publish('\t\r\n\t\r\n');
    expect(await f.read({ ref: blanks.ref })).toMatchObject({ binary: false, data: '\t\r\n\t\r\n' });
  });

  it('pages at code point boundaries; EOF and the empty file are done; past the end and inside a character are refused', async () => {
    const f = historyFixture();
    const text = 'a' + '漢\u{1F600}é'.repeat(2500), total = Buffer.byteLength(text);
    const { ref } = await f.publish(text);
    let cursor: string | undefined, joined = '', pages = 0;
    for (;;) {
      const page = await f.read({ ref, ...(cursor === undefined ? {} : { cursor }) });
      expect(Buffer.byteLength(page.data)).toBeLessThanOrEqual(CRITIC_ARTIFACT_PAGE_BYTES);
      expect(page.data).not.toContain('\uFFFD');
      expect(page).toMatchObject({ cleanedBytes: total, offset: Number(cursor ?? 0), done: page.nextCursor === null });
      joined += page.data; pages++;
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(joined).toBe(text);
    expect(pages).toBe(3);
    expect(await f.read({ ref, cursor: String(total) })).toMatchObject({ data: '', offset: total, nextCursor: null, done: true });
    for (const bad of ['2', '3', '5', String(total + 1), '999999999999999']) await expect(f.read({ ref, cursor: bad }), bad).rejects.toThrow('artifact source');
    expect(await f.read({ ref, cursor: '4' })).toMatchObject({ offset: 4 });
    const empty = await f.publish('');
    expect(await f.read({ ref: empty.ref })).toMatchObject({ encoding: 'utf8', binary: false, data: '', cleanedBytes: 0, nextCursor: null, done: true });
    await expect(f.read({ ref: empty.ref, cursor: '1' })).rejects.toThrow('artifact source');
    const exact = await f.publish('z'.repeat(CRITIC_ARTIFACT_PAGE_BYTES));
    expect(await f.read({ ref: exact.ref })).toMatchObject({ nextCursor: null, done: true });
  });

  it.each([['with a store', true], ['without a store', false]])('%s: secrets and flags across a page boundary are masked before paging', async (_name, store) => {
    const f = historyFixture({ store, redactions: ['RUN-REDACTION-VALUE'] });
    f.store?.addRedactions(['STORE-ONLY-VALUE']);
    for (const [secret, parts] of [['flag{synthetic-spans-page-boundary}', ['synthetic-spans', 'boundary']], ['RUN-REDACTION-VALUE', ['RUN-RED', 'VALUE']],
      ['Authorization: Bearer abcdef.ghijkl', ['abcdef', 'ghijkl']], ...(store ? [['STORE-ONLY-VALUE', ['STORE-', 'VALUE']] as const] : [])] as const) {
      for (const back of [1, 5, 12]) {
        const { ref } = await f.publish(`${'.'.repeat(CRITIC_ARTIFACT_PAGE_BYTES - back)}${secret}\n${'-'.repeat(CRITIC_ARTIFACT_PAGE_BYTES)}`);
        let joined = '';
        for (let cursor: string | null = '0'; cursor !== null;) { const page: any = await f.read({ ref, cursor }); joined += page.data; cursor = page.nextCursor; }
        for (const part of parts) expect(joined, `${secret} ${back}`).not.toContain(part);
        expect(joined).toContain('<redacted');
      }
    }
    expect(JSON.stringify(f.service.audit)).not.toMatch(/synthetic-spans|abcdef/);
  });

  it('the plugin description names the Critic view and keeps the required phrases', () => {
    const text = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'x'.repeat(40), tools: ['artifact.read'] }).description('artifact.read');
    for (const phrase of ['Recovery Critic', 'sanitized', 'binary omitted', 'ref-looking', 'refused', 'nextCursor']) expect(text).toContain(phrase);
  });
});

describe('V8-2 sanitizeCriticArtifactText', () => {
  const store = { clean: (v: unknown) => String(v).split('STORE-SECRET').join('<redacted>') };
  it('applies the fixed masks with or without a store', () => {
    for (const s of [undefined, store]) {
      const out = sanitizeCriticArtifactText([
        'x FLAG{synthetic-m4rk-1} myctf{synthetic-m4rk-2}', `flag{${'synthetic-m4rk-3'.repeat(100)}}`, 'truncated flag{synthetic-m4rk-4',
        'Authorization: Basic bTRyaw==', 'h: bearer m4rk-5~x',
        'Cookie: sid=m4rk-6; other=m4rk-7; q="m4rk-8"; last=m4rk-9', 'Set-Cookie: sid=m4rk-10; Path=/', 'password=m4rk-11&user=bob', '{"password": "m4rk 12 \\" m4rk-13", "user": "bob"}',
        '{\\"api_key\\":\\"m4rk-14\\",\\"n\\":1}', "SECRET_KEY = 'm4rk-15'", 'secret: m4rk-16', 'api-key=m4rk-17', 'access_token: m4rk-18', "{'cookie': 'sid=m4rk-19'}", 'RUN-VALUE'
      ].join('\n'), s, ['RUN-VALUE']);
      expect(out).not.toMatch(/m4rk|bTRyaw|RUN-VALUE/);
      expect(out).toContain('"user": "bob"');
      expect(out).toContain('<redacted-auth>');
      expect(out.split('\n')).toHaveLength(16);
      expect(sanitizeCriticArtifactText(out, s, ['RUN-VALUE'])).toBe(out);
    }
    expect(sanitizeCriticArtifactText('a STORE-SECRET b', store)).toBe('a <redacted> b');
  });
  it('leaves ordinary text alone', () => {
    const text = 'HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/html\r\n\r\n{"ok": true, "items": [1, 2]}\nfunction f() { return "x"; }\n';
    expect(sanitizeCriticArtifactText(text, undefined)).toBe(text);
  });
  it('stays linear on 1 MiB of adversarial repetition, through the real store as well', () => {
    const real = new ExperienceStore(':memory:');
    temp.register(() => real.close());
    for (const unit of ['flag{', 'cookie="', 'password=\\"', '"', '\\', 'secret ', 'Bearer ', 'cookie=']) {
      const started = performance.now();
      sanitizeCriticArtifactText(unit.repeat(Math.floor((1 << 20) / unit.length)), real, ['nothing']);
      expect(performance.now() - started, JSON.stringify(unit)).toBeLessThan(5000);
    }
  });
});

// ---------------------------------------------------------------- V9-2 / V9-3

function criticFixture({ workbook = true, store = true, ids = ['X', 'Y'] as readonly string[], target = null as string | null, budget = {} as Record<string, unknown> } = {}) {
  const root = temp.tempDir('v9-');
  const experienceStore = store ? new ExperienceStore(join(root, 'experience.sqlite')) : undefined;
  if (experienceStore) temp.register(() => experienceStore.close());
  const agents = new Map<string, string>();
  let service!: ControlService;
  const client = { session: {
    get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
    // Native task parts of the root: each registered dispatch `dispatch-<sid>` names its child session.
    messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: service.audit.filter(r => r.op === 'dispatch.register')
      .map(r => { const callID = (r.detail as { callID: string }).callID; return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice('dispatch-'.length) } } }; }) }] }),
    children: async () => ({ data: [] }),
    abort: async () => ({ data: true })
  } };
  service = new ControlService({
    client: client as never, runId: 'A', ...(experienceStore ? { experienceStore } : {}), workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    context: { workbook }, expiresAt: Date.now() + 30 * 60_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, modelRequestTimeoutMs: 1000, ...budget },
    challenges: ids.map(id => {
      const materialsDir = join(root, id, 'materials');
      mkdirSync(materialsDir, { recursive: true });
      return { id, title: null, target: target ? { protocol: 'http', url: target, host: '127.0.0.1', port: Number(new URL(target).port) } : null, reachability: null, materials: [], materialsDir };
    })
  } as never);
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const id of ids) {
    const sessionID = `solver-${id}`;
    service.bindings.set(sessionID, { sessionID, role: 'domain-solver', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 20 * 60_000, state: 'active', boundAt: Date.now(), challengeId: id });
    (service as any).executions.set(`ex-${sessionID}`, { ref: `ex-${sessionID}`, childID: sessionID, role: 'domain-solver', state: 'running', run: 'A', parent: 'root', challengeId: id, delivered: true, source: { status: 'conflict' } });
  }
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown> = {}) =>
    service.handle(session, 'tool.execute', { tool, callID: `c${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  const closure = (challenge: string, trigger: 'turn_model_calls' | 'turn_wall_clock' | 'stagnation' | 'time_reserve' = 'turn_wall_clock') =>
    (service as any).record(`solver-${challenge}`, 'solver.closure', true, undefined, { challengeId: challenge, execution: `ex-solver-${challenge}`, trigger });
  /** Dispatches a Recovery Critic through the native admission path (no challenge binding). */
  const critic = async (sid = 'critic', background = false) => {
    agents.set(sid, 'recovery-critic');
    await service.handle('root', 'tool.before', { tool: 'task', callID: `dispatch-${sid}`, args: { subagent_type: 'recovery-critic', background } });
    await service.handle(sid, 'chat.message', { agent: 'recovery-critic', messageID: `u-${sid}` });
  };
  const execution = (sid: string) => [...(service as any).executions.values()].find((e: any) => e.childID === sid) as any;
  const facts = (sid = 'critic') => (service as any).decisionFacts(execution(sid)) as Record<string, unknown>;
  const note = (sid: string, extra: Record<string, unknown> = {}) => call(sid, 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'critic checked', ...extra });
  return { root, service, call, closure, critic, execution, facts, note, store: experienceStore };
}

describe('V9-2 Recovery Critic that ended without a note', () => {
  it('reports criticNotesWritten=0 with the maximum pending closures over the challenges that still need a review', async () => {
    const f = criticFixture();
    f.closure('X');
    f.closure('Y', 'stagnation'); f.closure('Y', 'turn_model_calls');
    await f.critic();
    expect(f.execution('critic').challengeId).toBeUndefined();
    expect(f.facts()).toMatchObject({ criticNotesWritten: 0, closuresSinceReview: 2, criticReviewRecommended: true, dispatches: { 'recovery-critic': 1 } });
    // A higher count on a challenge that no longer needs a review (active proposed candidate) is not the maximum.
    const g = criticFixture();
    await g.call('solver-Y', 'recon.note', { slot: 'candidate', text: 'synthetic candidate', status: 'proposed' });
    g.closure('X'); g.closure('Y'); g.closure('Y');
    await g.critic();
    expect((g.service as any).closuresSinceReview('Y')).toBe(2);
    expect(g.facts()).toMatchObject({ criticNotesWritten: 0, closuresSinceReview: 1, criticReviewRecommended: true });
  });

  it('reports only criticNotesWritten=0 when no challenge needs a review', async () => {
    const check = async (f: ReturnType<typeof criticFixture>) => {
      await f.critic();
      const facts = f.facts();
      expect(facts).toMatchObject({ criticNotesWritten: 0 });
      for (const key of ['closuresSinceReview', 'criticReviewRecommended']) expect(facts).not.toHaveProperty(key);
    };
    await check(criticFixture());
    { const f = criticFixture(); f.closure('X', 'time_reserve'); await check(f); }
    { const f = criticFixture({ workbook: false }); f.closure('X'); await check(f); }
    { const f = criticFixture({ store: false }); f.closure('X'); await check(f); }
  });

  it('keeps the previous shape once this Critic session wrote an admitted note, even while another challenge is still pending', async () => {
    const f = criticFixture();
    f.closure('X'); f.closure('Y');
    await f.critic();
    const before = Object.keys(f.facts());
    expect(before).toEqual(expect.arrayContaining(['criticNotesWritten', 'closuresSinceReview', 'criticReviewRecommended']));
    await f.note('critic', { challenge: 'X' });
    expect(Object.keys(f.facts()).sort()).toEqual(['dispatches', 'packaged', 'remainingMs', 'turnMs']);
  });

  it('counts neither a refused note, nor the note of another Critic session or of the Coordinator', async () => {
    const f = criticFixture();
    f.closure('X');
    await f.critic('critic-a');
    await f.note('critic-a', { challenge: 'Y' });
    f.execution('critic-a').state = 'completed';
    await f.critic('critic-b');
    await f.note('root', { route: 'continue', challenge: 'Y' });
    await expect(f.note('critic-b', { challenge: 'outside' })).rejects.toThrow('challenge outside run');
    expect(f.facts('critic-a')).not.toHaveProperty('criticNotesWritten');
    expect(f.facts('critic-b')).toMatchObject({ criticNotesWritten: 0, closuresSinceReview: 1, criticReviewRecommended: true });
  });

  it('a Critic execution that never got a child session also wrote nothing; other roles never carry the field', async () => {
    const f = criticFixture();
    f.closure('X');
    const solver = (f.service as any).decisionFacts(f.execution('solver-X'));
    expect(solver).toMatchObject({ closuresSinceReview: 1, criticReviewRecommended: true });
    expect(solver).not.toHaveProperty('criticNotesWritten');
    const unstarted = { ...f.execution('solver-X'), role: 'recovery-critic', childID: undefined, challengeId: undefined };
    expect((f.service as any).decisionFacts(unstarted)).toMatchObject({ criticNotesWritten: 0, closuresSinceReview: 1 });
  });

  it.each([false, true])('a reliability isolation hands the facts back to the Coordinator (background=%s), and a fresh Critic can be dispatched', async background => {
    const f = criticFixture();
    f.closure('X');
    await f.critic('critic', background);
    await f.service.handle('critic', 'model.call', { agent: 'recovery-critic', messageID: 'u-critic' });
    const hit = f.service.checkModelReliabilityDetailed({}, Date.now() + 1500, { rootSessionId: 'root' });
    expect(hit).toMatchObject({ action: 'isolate_child', sessionID: 'critic' });
    await f.service.isolateChildReliabilityStop(hit!.sessionID!, hit!.reason);
    const expected = { role: 'recovery-critic', completeness: 'unknown', reason: 'child_model_request_timeout',
      decisionFacts: { criticNotesWritten: 0, closuresSinceReview: 1, criticReviewRecommended: true } };
    if (background) {
      const text = `<task id="critic" state="error">\n<summary>Background task failed: [ctf:${f.execution('critic').ref}]</summary>`;
      expect(await f.service.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'notice', parts: [{ type: 'text', synthetic: true, text }] })).toMatchObject({ completionDisplays: [expected] });
    } else {
      expect(await f.service.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-critic', metadata: { sessionId: 'critic', parentSessionId: 'root' }, output: '<task id="critic" state="error">aborted</task>' }))
        .toMatchObject({ syncDisplay: expected });
    }
    await f.critic('critic-2');
    await f.note('critic-2', { challenge: 'X' });
    expect(f.facts('critic-2')).not.toHaveProperty('criticNotesWritten');
    expect((f.service as any).decisionFacts(f.execution('solver-X'))).not.toHaveProperty('criticReviewRecommended');
  });

  it('the plugin renders critic_notes_written=0 before the review signals, and nothing for any other value', async () => {
    const fact = { role: 'recovery-critic', completeness: 'unknown', reason: 'child_model_stream_stalled', finish: null, textChars: null, source: 'associated' };
    const base = { remainingMs: 760000, turnMs: 785000, dispatches: { 'recovery-critic': 1 }, packaged: false };
    const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=recovery-critic×1, packaged=no';
    for (const [decisionFacts, expected] of [
      [{ ...base, remainingJobs: 3, criticNotesWritten: 0, closuresSinceReview: 2, criticReviewRecommended: true }, `${line}, jobs_left=3, critic_notes_written=0, closures_since_review=2, critic_review_recommended=true`],
      [{ ...base, criticNotesWritten: 0 }, `${line}, critic_notes_written=0`],
      [{ ...base, criticNotesWritten: 1 }, line],
      [{ ...base, criticNotesWritten: '0' }, line],
      [base, line]
    ] as const) {
      const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ result: body.operation === 'chat.message' ? { completionDisplays: [{ ref: 'ref', ...fact, decisionFacts }] } : { syncDisplay: { callID: 'call', ...fact, decisionFacts } } }), { status: 200 });
      });
      try {
        const h = createPluginHarness();
        // The prompt hook appends each fact block after a blank line; the last block is this fact.
        const text = (await h.prompt({ sessionID: 'root', messageID: 'notice', text: '' })).split('\n\n').at(-1)!;
        expect(text.endsWith('\n' + expected)).toBe(true);
        const after = await h.toolAfter({ tool: 'task', sessionID: 'root', callID: 'call', output: 'native', metadata: {} });
        expect(after.output.endsWith('\n' + expected)).toBe(true);
      } finally { mocked.mockRestore(); }
    }
  });

  // V16-1: the fixed wording of the Coordinator's zero-note re-dispatch line is no longer locked here. What the host guarantees
  // stays tested above (the fact `critic_notes_written=0` reaches the Coordinator; a fresh Critic can be dispatched after an
  // isolation) and in critic-signals-and-reminders (`challenge.assign` names the zero-note Critic). The permission that the re-dispatch needs (the Coordinator
  // alone may dispatch, recovery-critic is enabled) moved to opencode-config.test.ts in V17-P1. Whether the model re-dispatches once is
  // guidance: V16 P2 manual review and V16-4 observation.
});

describe('V9-3 Recovery Critic artifact.read of an unpublished resource', () => {
  const HINT = 'denied: artifact source. ref is an unpublished http/job resource, not a published artifact; recovery-critic artifact.read only reads published artifact refs (artifact.publish).';
  const GENERIC = new ControlDenied('artifact source').message;
  const source = (kind: ArtifactSource['kind'], run: string, challenge: string): ArtifactSource => ({ kind, run, challenge, sessionID: `solver-${challenge}`, execution: 'ex' });
  const messageOf = (work: Promise<unknown>) => work.then(() => { throw new Error('expected a refusal'); }, (e: Error) => e.message);

  it('keeps the bare audit form, fits the plugin error limit, and is limited to this code', () => {
    const denied = new ControlDenied('artifact source', undefined, 'fixed hint');
    expect(denied.message).toBe('denied: artifact source. fixed hint');
    expect(denied.auditMessage).toBe('denied: artifact source');
    expect(GENERIC).toContain('ref must be a value actually returned by a prior artifact.publish');
    expect(HINT.length).toBeLessThanOrEqual(400);
    expect(new ControlDenied('stale parent', undefined, 'ignored').message).not.toContain('ignored');
  });

  it('a real http capture and a real job of this run get the specific hint; their published artifact stays readable', async () => {
    const server = createServer((_q, res) => { res.end('captured body'); });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    temp.register(() => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }));
    const target = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const f = criticFixture({ ids: ['X'], target, budget: { maxToolJobs: 4 } });
    await f.critic();
    await f.call('solver-X', 'http.request', { url: `${target}/` });
    await f.call('solver-X', 'job.run', { argv: [process.execPath, '-e', "console.log('job output')"], timeout_ms: 10_000 });
    const outputs = [...(f.service as any).outputSources.entries()] as Array<[string, { source: ArtifactSource }]>;
    expect(outputs.map(([, o]) => o.source.kind).sort()).toEqual(['http', 'job']);
    for (const [ref] of outputs) expect(await messageOf(f.call('critic', 'artifact.read', { ref }))).toBe(HINT);

    // Audit and the settled resource keep the bare code; neither carries the hint.
    const denials = f.service.audit.filter(a => a.sessionID === 'critic' && !a.allow);
    expect(denials.map(a => a.reason)).toEqual(['denied: artifact source', 'denied: artifact source']);
    expect(JSON.stringify(f.service.audit)).not.toContain('unpublished http/job resource');
    expect(f.service.resourceSnapshot().filter(r => r.sessionID === 'critic').map(r => [r.state, r.result])).toEqual([['settled', 'artifact source'], ['settled', 'artifact source']]);

    const [httpRef] = outputs.find(([, o]) => o.source.kind === 'http')!;
    const published = await f.call('solver-X', 'artifact.publish', { source: 'http', resource: httpRef });
    expect(await f.call('critic', 'artifact.read', { ref: published.ref })).toMatchObject({ challenge: 'X', data: 'captured body', done: true });
    // A malformed call on the same resource is refused before the ref is looked at.
    for (const args of [{ ref: httpRef, cursor: '-1' }, { ref: httpRef, limit: 1 }]) expect(await messageOf(f.call('critic', 'artifact.read', args))).toBe(GENERIC);
    // Only the Critic view has the hint.
    expect(await messageOf(f.call('solver-X', 'artifact.read', { ref: httpRef }))).toBe(GENERIC);
  }, 20_000);

  it('another run, a challenge outside this run, an unknown ref and any other failure keep the same generic refusal', async () => {
    const f = criticFixture({ ids: ['X'] });
    await f.critic();
    const outputs = (f.service as any).outputSources as Map<string, unknown>;
    const add = (ref: string, s: ArtifactSource) => outputs.set(ref, { source: s, settled: true, seq: 1 });
    add('same-run', source('job', 'A', 'X'));
    add('other-run', source('http', 'B', 'X'));
    add('other-challenge', source('http', 'A', 'Q'));
    add('other-kind', source('file', 'A', 'X'));
    expect(await messageOf(f.call('critic', 'artifact.read', { ref: 'same-run' }))).toBe(HINT);
    for (const ref of ['other-run', 'other-challenge', 'other-kind', 'missing', '', 7, null, ['same-run'], { ref: 'same-run' }, undefined])
      expect(await messageOf(f.call('critic', 'artifact.read', { ref })), JSON.stringify(ref)).toBe(GENERIC);

    // A published artifact whose stored bytes changed is refused generically, not described as unpublished.
    const dir = join(f.root, 'published-store'), publications = (f.service as any).publications as ArtifactPublisher;
    const { ref } = await publications.publish(dir, source('job', 'A', 'X'), Buffer.from('body'), true, {}, () => {});
    writeFileSync(join(dir, `${ref}.bin`), 'BODY');
    expect(await messageOf(f.call('critic', 'artifact.read', { ref }))).toBe(GENERIC);
    // An unrelated failure is never turned into the hint.
    vi.spyOn(publications, 'bytesForRun').mockRejectedValue(new Error('synthetic failure'));
    expect(await messageOf(f.call('critic', 'artifact.read', { ref: 'same-run' }))).not.toContain('artifact source');

    const none = criticFixture({ ids: [] });
    await none.critic();
    (none.service as any).outputSources.set('same-run', { source: source('job', 'A', 'X'), settled: true, seq: 1 });
    expect(await messageOf(none.call('critic', 'artifact.read', { ref: 'same-run' }))).toBe(GENERIC);
  });

  // V16-1: the fixed wording of the Critic's `nextCursor` line is no longer locked here. The refusal itself and its hint (which
  // tells the Critic to have the resource published) are host text and stay tested above; the V14 opt-in read of settled output
  // (`allowCriticSettledOutputRead`) is covered by the V14-2C section of this file. Below: the Critic can read but cannot
  // publish, so publishing has to be requested. Not retrying is guidance: V16 P2 manual review and V16-4 observation.
  it('the Critic may read artifacts but neither publish nor run anything: by effective permission and at the host', async () => {
    const config = readProductConfig();
    expect(agentPermission(config, 'recovery-critic', 'ctf_artifact_read')).toBe('allow');
    for (const tool of ['ctf_artifact_publish', 'ctf_package_publish', 'ctf_job_run', 'ctf_http_request']) expect(agentPermission(config, 'recovery-critic', tool), tool).not.toBe('allow');
    const f = criticFixture({ ids: ['X'] });
    expect((f.service as any).options.budget).not.toHaveProperty('allowCriticSettledOutputRead');
    await f.critic();
    await expect(f.service.handle('critic', 'tool.before', { tool: 'ctf_artifact_read', callID: 'b-read', args: {} })).resolves.toMatchObject({ allowed: true });
    for (const tool of ['ctf_artifact_publish', 'ctf_job_run'])
      await expect(f.service.handle('critic', 'tool.before', { tool, callID: `b-${tool}`, args: {} }), tool).rejects.toThrow('tool not permitted');
  });
});

// ---------------------------------------------------------------- V14-2C opt-in settled-output reads

const SETTLED_RUN = 'critic-run', SECRET = 'synthetic-v14-secret-0123456789';

/** Loopback target: /hold never answers, /binary is not text, /status/<n> sets the status, /long is several pages, the rest echoes a marker. */
async function settledTarget() {
  const server = createServer((req, res) => {
    const [, first, value] = req.url!.split('/');
    if (first === 'hold') return;
    if (first === 'status') res.statusCode = Number(value);
    res.end(first === 'binary' ? Buffer.from([0, 255, 254, 1]) : first === 'long' ? '旗'.repeat(30_000) : `body ${first} ${SECRET}`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  temp.register(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Native dispatch path: `dispatch` registers the task call that names the child session, then the child's first message binds it. */
function settledFixture({ budget = {} as Partial<RunBudget>, url = null as string | null, promptAsync = async (_input: any): Promise<unknown> => ({ data: undefined }) } = {}) {
  const f = createNativeFixture(temp, { runId: SETTLED_RUN, budget, url, ids: ['X', 'Y'], redactions: [SECRET], isolationNoticeAckMs: 1000, promptAsync });
  return { ...f, notice: f.failedNotice };
}

describe('V14-2C Recovery Critic reads of settled output: off', { timeout: 20_000 }, () => {
  const V9_HINT = 'denied: artifact source. ref is an unpublished http/job resource, not a published artifact; recovery-critic artifact.read only reads published artifact refs (artifact.publish).';

  it('by default every V9-3 refusal and its text stays, with or without the new arguments', async () => {
    for (const budget of [{}, { allowCriticSettledOutputRead: false }]) {
      const f = settledFixture({ url: await settledTarget(), budget });
      await f.dispatch('s'); await f.dispatch('critic', { role: 'recovery-critic' });
      const ref = await f.http('s', 'plain');
      expect(await messageOf(f.read({ ref }))).toBe(V9_HINT);
      expect(await messageOf(f.read({ ref: 'missing' }))).toBe(new ControlDenied('artifact source').message);
      expect(await messageOf(f.read({ ref, challenge: 'X' }))).toBe(new ControlDenied('artifact source').message);
      expect(await f.exec('critic', 'progress.read', {})).not.toHaveProperty('criticSettledOutputRead');
    }
  });
});

describe('V14-2C Recovery Critic reads of settled output: on', { timeout: 20_000 }, () => {
  const budget = { allowCriticSettledOutputRead: true }, GENERIC = `denied: artifact source. ${CRITIC_SETTLED_READ_GENERIC_HINT}`;
  async function critic(extra: Partial<RunBudget> = {}) {
    const f = settledFixture({ url: await settledTarget(), budget: { ...budget, ...extra } });
    await f.dispatch('s'); await f.dispatch('critic', { role: 'recovery-critic' });
    return f;
  }

  it('reads a settled http body and both job streams, sanitized and marked as unpublished', async () => {
    const f = await critic();
    const ref = await f.http('s', 'plain');
    const page = await f.read({ ref, challenge: 'X' });
    expect(page).toMatchObject({ ref, challenge: 'X', published: false, sourceKind: 'http', snapshotFixed: false, originalComplete: true, encoding: 'utf8', sanitized: true, done: true, nextCursor: null });
    expect(page.data).toContain('body plain');
    const { job } = await f.job('s', `process.stdout.write('out ${SECRET}');process.stderr.write('err')`);
    expect(await f.read({ ref: job, challenge: 'X', stream: 'stdout' })).toMatchObject({ sourceKind: 'job', stream: 'stdout', published: false, snapshotFixed: false, data: expect.stringMatching(/^out /) });
    expect(await f.read({ ref: job, challenge: 'X', stream: 'stderr' })).toMatchObject({ stream: 'stderr', data: 'err' });
    const replies = JSON.stringify([page, await f.read({ ref: job, challenge: 'X', stream: 'stdout' })]);
    expect(replies).not.toContain(SECRET);
    expect(await f.exec('critic', 'progress.read', {})).toMatchObject({ criticSettledOutputRead: true });
  });

  it('pages text at codepoint boundaries and summarizes binary output without its bytes', async () => {
    const f = await critic();
    const ref = await f.http('s', 'long');
    let text = '', cursor: string | null = '0', pages = 0;
    while (cursor !== null && pages < 20) {
      const page: any = await f.read({ ref, challenge: 'X', cursor });
      expect(page.data).not.toContain('�');
      text += page.data; cursor = page.nextCursor; pages++;
    }
    expect(text).toBe('旗'.repeat(30_000));
    expect(pages).toBeGreaterThan(1);
    const binary = await f.read({ ref: await f.http('s', 'binary'), challenge: 'X' });
    expect(binary).toMatchObject({ published: false, encoding: 'summary', binary: true, done: true });
    expect(binary).not.toHaveProperty('data');
  });

  it('an ended job with a non-zero exit or its own time limit is readable; its published copy reads as a publication', async () => {
    const f = await critic();
    const failed = await f.job('s', "process.stdout.write('why');process.exitCode = 2");
    expect(await f.read({ ref: failed.job, challenge: 'X', stream: 'stdout' })).toMatchObject({ data: 'why', originalComplete: true });
    const { ref } = await f.exec('s', 'artifact.publish', { source: 'job', job: failed.job, stream: 'stdout' });
    for (const args of [{ ref }, { ref, challenge: 'X' }]) {
      const page = await f.read(args);
      expect(page).toMatchObject({ ref, challenge: 'X', data: 'why' });
      expect(page).not.toHaveProperty('published', false);
    }
  });

  it('items of a batch that ran to its end are readable; those of an aborted batch are not, although one had answered', async () => {
    const f = await critic({ allowHttpBatch: true });
    const url = (f.c as any).options.challenges[0].target.url as string;
    const batch = (paths: string[], timeout_ms: number) => f.exec('s', 'http.batch', { requests: paths.map(path => ({ url: `${url}/${path}` })), timeout_ms });
    const whole = await batch(['one', 'two'], 10_000);
    expect(await f.read({ ref: whole.results[1].resource, challenge: 'X' })).toMatchObject({ sourceKind: 'http', data: expect.stringContaining('body two') });
    const partial = await batch(['three', 'hold'], 600);
    expect(partial.results.map((r: any) => r.ok)).toEqual([true, false]);
    expect(f.c.resourceSnapshot().filter(r => r.tool === 'http.batch').map(r => r.result)).toEqual(['completed', 'timeout']);
    expect(await messageOf(f.read({ ref: partial.results[0].resource, challenge: 'X' }))).toBe(GENERIC);
  });

  it('every failure gets one text, so a refusal never tells which refs exist', async () => {
    const f = await critic({ allowAsyncJobs: true });
    const http = await f.http('s', 'plain');
    const { job } = await f.job('s', "process.stdout.write('x')");
    const { job: running } = await f.job('s', 'setInterval(() => {}, 1000)', { wait_ms: 0 });
    const outputs = (f.c as any).outputSources as Map<string, any>;
    outputs.set('other-run', { ...outputs.get(http), source: { ...outputs.get(http).source, run: 'another' } });
    outputs.set('other-kind', { ...outputs.get(http), source: { ...outputs.get(http).source, kind: 'file' } });
    outputs.set('outside', { ...outputs.get(http), source: { ...outputs.get(http).source, challenge: 'Q' } });
    const artifact = await f.write('s', 'work/a.txt', 'artifact body').then(() => f.exec('s', 'artifact.publish', { source: 'file', path: 'work/a.txt' }));
    const cases: Array<[string, unknown]> = [
      ['unknown ref', { ref: 'missing', challenge: 'X' }], ['no challenge', { ref: http }], ['wrong challenge', { ref: http, challenge: 'Y' }], ['challenge outside the run', { ref: 'outside', challenge: 'Q' }],
      ['another run', { ref: 'other-run', challenge: 'X' }], ['another kind', { ref: 'other-kind', challenge: 'X' }], ['running job', { ref: running, challenge: 'X', stream: 'stdout' }],
      ['job without stream', { ref: job, challenge: 'X' }], ['job with another stream', { ref: job, challenge: 'X', stream: 'both' }], ['http with stream', { ref: http, challenge: 'X', stream: 'stdout' }],
      ['negative cursor', { ref: http, challenge: 'X', cursor: '-1' }], ['cursor past the end', { ref: http, challenge: 'X', cursor: '999999' }], ['numeric cursor', { ref: http, challenge: 'X', cursor: 0 }],
      ['extra argument', { ref: http, challenge: 'X', limit: 1 }], ['non-string ref', { ref: [http], challenge: 'X' }], ['non-string challenge', { ref: http, challenge: ['X'] }], ['no ref', {}],
      ['published ref of another challenge', { ref: artifact.ref, challenge: 'Y' }], ['published ref with stream', { ref: artifact.ref, stream: 'stdout' }]
    ];
    for (const [name, args] of cases) expect(await messageOf(f.read(args as object)), name).toBe(GENERIC);
    // A published artifact whose stored bytes changed is refused as well.
    expect(await f.read({ ref: artifact.ref })).toMatchObject({ data: 'artifact body' });
    writeFileSync(join(f.root, 'X', artifact.path), 'changed body!');
    expect(await messageOf(f.read({ ref: artifact.ref }))).toBe(GENERIC);
    // The audit keeps the bare code and its class, never the hint or the ref.
    const denials = f.c.audit.filter(r => r.sessionID === 'critic' && r.op === 'tool.execute' && !r.allow);
    expect(new Set(denials.map(r => r.reason))).toEqual(new Set(['denied: artifact source']));
    expect(new Set(denials.map(r => (r.detail as any).denialCategory))).toEqual(new Set(['artifact_source']));
    expect(GENERIC.length).toBeLessThanOrEqual(400);
  });

  it('a cleanup that was ever unknown, or a cancelled call, leaves the output unreadable even after a late confirmation', async () => {
    const f = await critic({ allowAsyncJobs: true });
    const { job } = await f.job('s', 'setInterval(() => {}, 1000)', { wait_ms: 0 });
    const resource = [...(f.c as any).resources.values()].find((r: any) => r.job === job);
    (f.c as any).settleResource(resource, 'cleanup_unknown');
    expect(await messageOf(f.read({ ref: job, challenge: 'X', stream: 'stdout' }))).toBe(GENERIC);
    await f.exec('s', 'job.cancel', { job });
    await vi.waitFor(() => expect(resource.state).toBe('settled'));
    expect(await messageOf(f.read({ ref: job, challenge: 'X', stream: 'stdout' }))).toBe(GENERIC);
  });

  it('gives a solver nothing new: it keeps its own reads and may not pass the new arguments', async () => {
    const f = await critic();
    const ref = await f.http('s', 'plain');
    expect(await messageOf(f.exec('s', 'artifact.read', { ref, challenge: 'X' }))).toBe('denied: artifact arguments');
    expect(await messageOf(f.exec('s', 'artifact.read', { ref }))).toBe(new ControlDenied('artifact source').message);
  });
});
