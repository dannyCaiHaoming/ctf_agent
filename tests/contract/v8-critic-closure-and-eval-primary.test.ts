import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArtifactPublisher, type ArtifactSource } from '../../apps/launcher/src/artifact-tools.js';
import {
  buildCriticHistory, ControlService, CRITIC_ARTIFACT_PAGE_BYTES, CRITIC_HISTORY_MAX_BYTES, fitCriticHistory, sanitizeCriticArtifactText, SOLVER_TOOLS,
  type CriticHistoryProjectionEntry
} from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { CRITIC_HISTORY_MAX } from '../../apps/launcher/src/progress-ledger.js';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { createCtfAgentHooks } from '../../apps/opencode-plugin/src/index.js';

// V8 dispatch 2 (§2.3, §2.4 items 3-4). Synthetic data only; no model, no container, no network.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HEADER = '[CTF investigation context]\n';
const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'v8-p2-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');
const loneSurrogate = (s: string) => /[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));

function fixture({ workbook = true, store = true, loaded = ['X', 'Y'], redactions = [] as string[] } = {}) {
  const root = tempDir();
  const experienceStore = store ? new ExperienceStore(join(root, 'experience.sqlite')) : undefined;
  if (experienceStore) cleanups.push(() => experienceStore.close());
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
  cleanups.push(() => service.stopAll('test'));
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
    const f = fixture();
    await f.fact();
    const before = await f.prepare('critic');
    expect(before.body.mode).toBe('full');
    expect(before.body).not.toHaveProperty('critic_history');
    // Without history (and without other extras) the version stays the bare workbook hash.
    const bases = (f.service as any).coordinatorBases.get('critic').get(before.res.version);
    expect(bases.base.hash).toBe(before.res.version);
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
    const f = fixture(options);
    await f.criticNote({ challenge: 'X' });
    for (const placement of [undefined, 'compacting']) expect((await f.prepare('critic', undefined, placement)).res).toEqual({});
    expect(presented(f.service)).toEqual([]);
  });

  it('keeps the newest four notes per active challenge plus one bucket of notes naming none, in seq order with the fixed entry shape', async () => {
    const f = fixture({ loaded: ['X', 'Y', 'Z'] });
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
    const f = fixture();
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
    const f = fixture();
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
    const f = fixture();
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
    const f = fixture();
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
    const f = fixture();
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
    const publisher = new ArtifactPublisher(), dir = join(tempDir(), 'published');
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
    const f = fixture();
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
    const f = fixture();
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
    const f = fixture();
    const { ref } = await f.publish('x');
    const otherRun = await f.publish('x', 'X', 'B'), otherChallenge = await f.publish('x', 'Q');
    for (const args of [{ ref: otherRun.ref }, { ref: otherChallenge.ref }, { ref: 'missing' }, {}, { ref: 7 }, { ref, limit: 1 }, { ref, challenge: 'X' },
      { ref, cursor: '-1' }, { ref, cursor: '1.5' }, { ref, cursor: '' }, { ref, cursor: 0 }, { ref, cursor: null }, { ref, cursor: '1'.repeat(16) }, { ref, cursor: '0x1' }])
      await expect(f.read(args), JSON.stringify(args)).rejects.toThrow('artifact source');
    expect(f.service.resourceSnapshot().every(r => r.state === 'settled' && r.result === 'artifact source')).toBe(true);
    const none = fixture({ loaded: [] });
    const p = await none.publish('x');
    await expect(none.read({ ref: p.ref })).rejects.toThrow('artifact source');
  });

  it('binary content returns only the fixed summary: no byte, text or hex prefix', async () => {
    const f = fixture();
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
    const f = fixture();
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
    const f = fixture({ store, redactions: ['RUN-REDACTION-VALUE'] });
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
    const hooks = createCtfAgentHooks({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'x'.repeat(40), tools: ['artifact.read'] });
    const text = hooks.tool!.ctf_artifact_read!.description;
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
    cleanups.push(() => real.close());
    for (const unit of ['flag{', 'cookie="', 'password=\\"', '"', '\\', 'secret ', 'Bearer ', 'cookie=']) {
      const started = performance.now();
      sanitizeCriticArtifactText(unit.repeat(Math.floor((1 << 20) / unit.length)), real, ['nothing']);
      expect(performance.now() - started, JSON.stringify(unit)).toBeLessThan(5000);
    }
  });
});

describe('V8-3 eval-primary example profile', () => {
  const read = (name: string) => JSON.parse(readFileSync(join(REPO, 'config', name), 'utf8'));
  const BUDGET = {
    wallClockMs: 1_800_000, maxObservableTokens: 3_000_000, maxSteps: 300, maxToolJobs: 64, solverClosureAfterTurnMs: 660_000, solverClosureGraceCalls: 4, solverClosureGraceMs: 180_000, solverClosureReserveMs: 300_000,
    solverClosureNoCandidateReserveMs: 120_000, modelRequestTimeoutMs: 360_000, modelHeaderTimeoutMs: 90_000, modelStreamIdleTimeoutMs: 90_000, maxProviderRetries: 3,
    maxChildReliabilityStops: 6, allowHttpBatch: true, allowHttpBodyPacing: false, allowCallbackRespond: true, allowCallbackHttpStatic: true, callbackMaxActivePerSession: 6, requireVerification: false
  };
  it('carries the V8 budget, matches the schema budget keys and bounds, and loads', async () => {
    const raw = read('release-profile.eval-primary.example.json'), schema = read('release-profile.schema.json');
    expect(raw.profileId).toBe('eval-primary-local-docker');
    expect(raw.budget).toEqual({ ...BUDGET, solverStagnationThreshold: 4 });
    expect(raw.budget).not.toHaveProperty('solverClosureAfterModelCalls');
    for (const key of schema.required) expect(raw).toHaveProperty(key);
    for (const key of Object.keys(raw)) expect(Object.keys(schema.properties)).toContain(key);
    const budget = schema.properties.budget;
    expect(budget.additionalProperties).toBe(false);
    for (const key of budget.required) expect(raw.budget).toHaveProperty(key);
    for (const [key, value] of Object.entries(raw.budget)) {
      const rule = budget.properties[key];
      expect(rule, key).toBeDefined();
      if (rule.type === 'integer') { expect(Number.isInteger(value), key).toBe(true); expect(value as number, key).toBeGreaterThanOrEqual(rule.minimum ?? 0); expect(value as number, key).toBeLessThanOrEqual(rule.maximum ?? Infinity); }
      else expect(typeof value, key).toBe(rule.type);
    }
    expect((await loadReleaseProfile(join(REPO, 'config', 'release-profile.eval-primary.example.json'))).budget).toMatchObject(BUDGET);
  });
  it('shares every other field with eval-baseline and is documented as a template, not an authorization', () => {
    const strip = ({ profileId: _p, budget: _b, ...rest }: Record<string, unknown>) => rest;
    expect(strip(read('release-profile.eval-primary.example.json'))).toEqual(strip(read('release-profile.eval-baseline.example.json')));
    const row = readFileSync(join(REPO, 'config', 'README.md'), 'utf8').split('\n').find(l => l.startsWith('| `release-profile.eval-primary.example.json`'))!;
    expect(row).toContain('3,000,000');
    expect(row).toContain('僅為範本、非執行授權');
  });
});

describe('V8-3 post-fix-verify report', () => {
  const script = join(REPO, 'tests', 'manual', 'post-fix-verify.py');
  it('passes its own self-test', () => {
    expect(execFileSync('python3', ['-B', '-I', script, '--self-test'], { encoding: 'utf8' })).toContain('self-test ok');
  });
  it('keeps the existing keys and adds status, stopReason, usage and revision from a launcher-shaped run.json', () => {
    const run = join(tempDir(), 'r1');
    for (const d of ['state', 'evidence']) mkdirSync(join(run, d), { recursive: true });
    writeFileSync(join(run, 'evidence', 'completion-results.json'), '[]');
    writeFileSync(join(run, 'state', 'run.json'), JSON.stringify({ status: 'deadline_exceeded', stopReason: 'deadline', configSha256: 'c'.repeat(64), productRevision: { commit: 'a'.repeat(40), productDirty: true },
      usageTotal: { availability: 'reported', input_tokens: 10, output_tokens: 5, reasoning_tokens: 1, lowerBound: true } }));
    const check = (format: string) => execFileSync('python3', ['-B', '-I', script, 'check', run, '--format', format], { encoding: 'utf8' });
    const [r] = JSON.parse(check('json')).runs;
    expect(Object.keys(r)).toEqual(expect.arrayContaining(['run', 'hasAudit', 'hasProgress', 'solved', 'submissions', 'stopReason', 'critic', 'closures', 'dispatches', 'skillDelivery', 'testedNonExec', 'tools', 'denialsByReason', 'transport']));
    expect(r).toMatchObject({ solved: false, status: 'deadline_exceeded', stopReason: 'deadline', usage: { availability: 'reported', observableTokens: 16, lowerBound: true },
      revision: { commit: 'a'.repeat(40), productDirty: true, configSha256: 'c'.repeat(64) } });
    expect(check('md')).toContain(`| unsolved | deadline_exceeded / deadline | >=16 (lb) | ${'a'.repeat(12)}* |`);
  });
});
