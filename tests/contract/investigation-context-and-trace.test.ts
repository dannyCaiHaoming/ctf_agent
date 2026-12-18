import {describe,expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {mkdirSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {prepareEpisodeInput} from '../../apps/launcher/src/episode-learning.js';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {investigationView} from '../../apps/launcher/src/investigation-context.js';
import {loadReleaseProfile, effectiveContext} from '../../apps/cli/src/composition/releaseProfile.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { parseContext as body, prepareContext as prepare } from './helpers/control-service-harness.js';

// Investigation context and trace (V17-P4): Recon investigation context (design §4), index summary and context run settings, the complete
// Recon trace, step recording for every solving role (design §3) and event-first argument backfill (r17). Synthetic data only.
const {DatabaseSync} = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const HEADER = '[CTF investigation context]\n';

// Per-case cleanup registry (V17 §4); a test may close a store itself, so cleanup closes only stores that are still open.
const cleanup = useTempCleanup();
const openStore = (path: string) => { const store = new ExperienceStore(path); cleanup.register(() => { if (store.db.isOpen) store.close(); }); return store; };

// ---- Recon investigation context (moved from investigation-context in V17-P4) ----
function investigationFixture() {
  const root = cleanup.tempDir('recon-context-'), materials = join(root, 'workspace/X/materials');
  mkdirSync(materials, {recursive: true});
  const store = openStore(join(root, 'experience.sqlite'));
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({context: {index: 'full', workbook: true}, client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 60000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3}, challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]});
  service.bindRoot('root');
  for (const id of ['recon', 'recon-b']) {
    service.bindings.set(id, {sessionID: id, role: 'recon', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: 'X'});
    (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role: 'recon', state: 'running', run: 'A', parent: 'root', challengeId: 'X', delivered: true, source: {status: 'conflict'}});
  }
  return {root, store, service};
}
function seed(store: ExperienceStore, count: number, size = 16, session = 'recon') {
  for (let i = 0; i < count; i++) {
    const scope = {run: 'A', challenge: 'X', session, call: `${session}-c${i}`, message: `${session}-m${i}`};
    store.start(scope, 'workspace.read', {path: `materials/f${i}`});
    store.finish(scope, 'completed', {data: `r${i}:` + 'x'.repeat(size)});
  }
}

describe('Recon investigation context (design §4)', () => {
  it('walks the complete mechanical index through the store cursor', () => {
    const {store} = investigationFixture();
    seed(store, 45);
    const seen: number[] = [];
    let cursor: string | undefined, pages = 0;
    do {
      const page = investigationView(store, 'A', 'X', {cursor, limit: 7});
      pages++;
      expect(page.coverage.returned).toBeLessThanOrEqual(7);
      for (const entry of page.index) expect(entry).toMatchObject({step_id: expect.any(String), cursor: `${entry.sequence}:${entry.id}`, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), result_complete: expect.any(Boolean)});
      seen.push(...page.index.map((entry: any) => entry.id));
      cursor = page.coverage.next_cursor ?? undefined;
    } while (cursor);
    const ids = store.records('A', 'X').index.map(entry => entry.id);
    expect(pages).toBe(7);
    expect(seen).toEqual(ids);
    // Index cursors are the same tokens recon.read accepts.
    expect(store.records('A', 'X', {cursor: investigationView(store, 'A', 'X', {limit: 7}).coverage.next_cursor!}).records[0]!.id).toBe(ids[7]);
    store.close();
  });

  it('projects every step without recency, decision or byte-budget selection', async () => {
    const {store, service} = investigationFixture();
    seed(store, 60, 7000);
    for (let i = 0; i < 10; i++) store.note({run: 'A', challenge: 'X', session: 'recon', call: `note${i}`}, {kind: 'decision', assessment: `judgment ${i}`}, () => true);
    const first = await prepare(service, 'recon', {messageID: 'u1', placement: 'chat.message'});
    const payload = body(first.text);
    expect(payload.mode).toBe('full');
    expect(payload.index.entries.map((entry: any) => entry.id)).toEqual(store.records('A', 'X').index.map(entry => entry.id));
    expect(payload.index.coverage).toMatchObject({total: 70, complete: true});
    expect(first.text).not.toContain('"preview"');
    expect(first.text).not.toContain('"truncated":true');
    // Recent complete steps are a fixed tail rule and carry complete call arguments with complete results.
    const stored = store.allRecords('A', 'X');
    for (const step of payload.recent) {
      const row = stored.find(r => r.id === step.id)!;
      expect(step.status).not.toBe('running');
      if (step.kind === 'tool') { expect(step.args).toEqual(row.args_json); expect(step.result).toEqual(row.result_json); }
    }
    store.close();
  });

  it('pages an oversized index mechanically and keeps earlier steps reachable', async () => {
    const {store, service} = investigationFixture();
    seed(store, 260);
    const payload = body((await prepare(service, 'recon', {messageID: 'u1', placement: 'chat.message'})).text);
    const ids = store.records('A', 'X').index.map(entry => entry.id);
    const shown = payload.index.entries.map((entry: any) => entry.id);
    expect(shown).toEqual(ids.slice(ids.length - shown.length));
    expect(payload.index.coverage).toMatchObject({total: 260, complete: false, earlier: ids.length - shown.length});
    const reached: number[] = [];
    let cursor: string | undefined;
    do { const page = investigationView(store, 'A', 'X', {cursor, limit: 200}); reached.push(...page.index.map((e: any) => e.id)); cursor = page.coverage.next_cursor ?? undefined; } while (cursor);
    expect(reached).toEqual(ids);
    store.close();
  });

  it('keeps in-flight calls out of recent pairs and exposes current state', async () => {
    const {store, service} = investigationFixture();
    seed(store, 3);
    store.start({run: 'A', challenge: 'X', session: 'recon', call: 'running', message: 'mr'}, 'job.run', {argv: ['true']});
    const payload = body((await prepare(service, 'recon', {messageID: 'u1', placement: 'chat.message'})).text);
    const running = store.allRecords('A', 'X').find(r => r.call_id === 'running')!;
    expect(payload.recent.map((step: any) => step.id)).not.toContain(running.id);
    for (const step of payload.recent) expect(step).toHaveProperty('result');
    expect(payload.state.in_flight.record_ids).toEqual([running.id]);
    expect(payload.state).toMatchObject({publications: expect.any(Array), budget: expect.objectContaining({max_model_calls: 50}), closure: expect.any(Object), handoff: expect.any(Object), process_storage: {state: 'available'}});
    expect(payload.state.gaps).toContain('decision not recorded');
    expect(payload).toHaveProperty('current_question');
    expect(payload).toHaveProperty('experience');
    store.close();
  });

  it('appends only the state delta relative to the visible version and skips the same version', async () => {
    const {store, service} = investigationFixture();
    seed(store, 5);
    const first = await prepare(service, 'recon', {messageID: 'u1', placement: 'chat.message'});
    const same = await prepare(service, 'recon', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c', visibleVersion: first.version});
    expect(same).toEqual({version: first.version, unchanged: true});
    seed(store, 1, 16, 'later');
    const next = await prepare(service, 'recon', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c', visibleVersion: first.version});
    expect(next.version).not.toBe(first.version);
    const delta = body(next.text);
    expect(delta).toMatchObject({mode: 'delta', base_version: first.version});
    expect(delta.index.entries.map((entry: any) => entry.session_id)).toEqual(['later']);
    expect(delta.index.coverage.total).toBe(6);
    // An unknown visible version (e.g. after compaction or restart) yields the full projection.
    expect(body((await prepare(service, 'recon', {messageID: 'u2', placement: 'chat.message', visibleVersion: 'unknown'})).text).mode).toBe('full');
    store.close();
  });

  it('delta carries only changed state fields and publication items; merged deltas equal the full projection', async () => {
    const {store, service} = investigationFixture();
    seed(store, 3);
    const pubs: any[] = [{ref: 'pub:a', source: {run: 'A', challenge: 'X', kind: 'file', sessionID: 'recon'}, sha256: 'a'.repeat(64), size: 1}, {ref: 'pub:b', source: {run: 'A', challenge: 'X', kind: 'file', sessionID: 'recon'}, sha256: 'b'.repeat(64), size: 2}];
    (service as any).publicationSnapshot = () => pubs;
    const mergeState = (state: any, change: any) => {
      const next = {...state};
      for (const [k, v] of Object.entries<any>(change)) {
        if (k === 'publications') {
          const byRef = new Map<string, any>(state.publications.map((p: any) => [p.ref, p]));
          for (const r of v.removed) byRef.delete(r);
          for (const p of v.upserted) byRef.set(p.ref, p);
          next.publications = [...byRef.values()];
        } else next[k] = v;
      }
      return next;
    };
    const first = await prepare(service, 'recon', {messageID: 'u1', placement: 'chat.message'});
    const fullFirst = body(first.text);
    let state = fullFirst.state, visible = first.version;
    // Only the budget changes (a model call is admitted): the delta state holds budget alone, no experience block.
    (service as any).admitted += 1;
    let next = await prepare(service, 'recon', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c1', visibleVersion: visible});
    let delta = body(next.text);
    expect(Object.keys(delta.state)).toEqual(['budget']);
    expect(delta).not.toHaveProperty('experience');
    state = mergeState(state, delta.state); visible = next.version;
    // One publication added, one changed, then one removed.
    pubs.push({ref: 'pub:c', source: {run: 'A', challenge: 'X', kind: 'file', sessionID: 'recon'}, sha256: 'c'.repeat(64), size: 3});
    pubs[0] = {...pubs[0], sha256: 'd'.repeat(64)};
    next = await prepare(service, 'recon', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c2', visibleVersion: visible});
    delta = body(next.text);
    expect(Object.keys(delta.state)).toEqual(['publications']);
    expect(delta.state.publications.upserted.map((p: any) => p.ref)).toEqual(['pub:a', 'pub:c']);
    expect(delta.state.publications.removed).toEqual([]);
    state = mergeState(state, delta.state); visible = next.version;
    pubs.splice(1, 1);
    next = await prepare(service, 'recon', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c3', visibleVersion: visible});
    delta = body(next.text);
    expect(delta.state.publications).toEqual({upserted: [], removed: ['pub:b']});
    state = mergeState(state, delta.state);
    const full = body((await prepare(service, 'recon', {messageID: 'u2', placement: 'chat.message'})).text);
    expect(full.mode).toBe('full');
    expect(state).toEqual(full.state);
    expect(full.experience).not.toHaveProperty('signals');
    expect(full.experience).toHaveProperty('lessons');
    store.close();
  });

  it('sends the experience block only when the presented lesson set changes; signals go to the audit', async () => {
    const {store, service} = investigationFixture();
    seed(store, 2);
    let set = [{id: 'L1', version: 1}];
    (store as any).search = () => ({results: set.map(l => ({id: l.id, version: l.version}))});
    (store as any).lessonSummary = (id: string, version: number) => ({id, version, title: `card ${id}`});
    store.note({run: 'A', challenge: 'X', session: 'recon', call: 'n0'}, {kind: 'decision', assessment: 'probing alpha endpoint'}, () => true);
    const first = await prepare(service, 'recon', {messageID: 'u1', placement: 'chat.message'});
    expect(body(first.text).experience.lessons.map((l: any) => l.id)).toEqual(['L1']);
    // New observations/decisions change retrieval signals but not the lesson set: no experience block.
    store.note({run: 'A', challenge: 'X', session: 'recon', call: 'n1'}, {kind: 'decision', assessment: 'testing bravo parameter'}, () => true);
    let next = await prepare(service, 'recon', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c1', visibleVersion: first.version});
    expect(body(next.text)).not.toHaveProperty('experience');
    expect(next.text).not.toContain('"signals"');
    // Lesson set changes: the next delta carries the new block.
    set = [{id: 'L1', version: 1}, {id: 'L2', version: 1}];
    store.note({run: 'A', challenge: 'X', session: 'recon', call: 'n2'}, {kind: 'decision', assessment: 'trying charlie cookie'}, () => true);
    next = await prepare(service, 'recon', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c2', visibleVersion: next.version});
    expect(body(next.text).experience.lessons.map((l: any) => l.id)).toEqual(['L1', 'L2']);
    const detail = (service as any).contextPrepared.get('recon');
    const last = [...detail.values()].at(-1);
    expect(last.experience_refs).toEqual(['lesson:L1@1', 'lesson:L2@1']);
    expect(last.retrieval).toMatchObject({query: expect.any(String), signals: expect.any(Array)});
    store.close();
  });

  it('blocks the outbound model request after a projection failure until a projection succeeds', async () => {
    const {store, service} = investigationFixture();
    seed(store, 2);
    store.db.exec('ALTER TABLE recon_turns RENAME TO recon_turns_hidden');
    await expect(prepare(service, 'recon', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c'})).rejects.toThrow();
    await expect(service.handle('recon', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'u1', contextDeliveries: []})).rejects.toThrow(/context projection/);
    store.db.exec('ALTER TABLE recon_turns_hidden RENAME TO recon_turns');
    // Another session is not affected by this session's failure.
    await expect(service.handle('recon-b', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'b1', contextDeliveries: []})).resolves.toHaveProperty('maxOutputTokens');
    const ok = await prepare(service, 'recon', {messageID: 'u2', placement: 'chat.message'});
    await expect(service.handle('recon', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'u2', contextDeliveries: [{version: ok.version, placement: 'chat.message', messageID: 'u2'}]})).resolves.toHaveProperty('maxOutputTokens');
    store.close();
  });

  it('audits actual delivery with reconstructable identity, hash, bytes and range', async () => {
    const {store, service} = investigationFixture();
    seed(store, 4);
    const projection = await prepare(service, 'recon', {messageID: 'u1', placement: 'chat.message'});
    const payload = body(projection.text);
    expect(service.audit.some(a => a.op === 'context.presented')).toBe(false); // prepared is not presented
    await service.handle('recon', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'u1', contextDeliveries: [{version: projection.version, placement: 'chat.message', messageID: 'u1'}]});
    const presented = service.audit.filter(a => a.op === 'context.presented');
    expect(presented).toHaveLength(1);
    expect(presented[0]).toMatchObject({sessionID: 'recon', allow: true, detail: {
      session: 'recon', messageID: 'u1', challenge: 'X', version: projection.version, mode: 'full', placement: 'chat.message',
      record_ids: payload.index.entries.map((entry: any) => entry.id), recent_ids: payload.recent.map((step: any) => step.id),
      coverage: payload.index.coverage, sha256: createHash('sha256').update(projection.text).digest('hex'), bytes: Buffer.byteLength(projection.text, 'utf8')}});
    // Another session cannot claim delivery of this session's projection.
    await expect(service.handle('recon-b', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'b1', contextDeliveries: [{version: projection.version, placement: 'chat.message', messageID: 'b1'}]})).rejects.toThrow(/context delivery/);
    // Compaction context is recorded as handed to native compaction when prepared for it.
    await prepare(service, 'recon', {placement: 'compacting'});
    expect(service.audit.filter(a => a.op === 'context.presented').at(-1)).toMatchObject({detail: {placement: 'compacting', mode: 'full', delivery: 'compaction_context'}});
    store.close();
  });

  it('product plugin hooks and host service: append-only, audited, isolated and fail-closed end to end', async () => {
    const {vi} = await import('vitest');
    const {createPluginHarness} = await import('./helpers/v2-plugin-test-harness.js');
    const {store, service} = investigationFixture();
    seed(store, 3);
    const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const b = JSON.parse(String(init?.body));
      try { return new Response(JSON.stringify({result: await service.handle(b.sessionID, b.operation, b.input)}), {status: 200}); }
      catch (error) { return new Response(JSON.stringify({error: String((error as Error).message)}), {status: 403}); }
    });
    try {
      const h = createPluginHarness({tools: ['recon.note', 'recon.read']});
      // The prompt text the engine sends: the original text, then each appended block after a blank line.
      const message = async (sessionID: string, id: string) => { const text = await h.prompt({sessionID, agent: 'recon', messageID: id, text: 'dispatch'}); expect(text.startsWith('dispatch\n\n')).toBe(true); return text.slice('dispatch\n\n'.length); };
      const params = (sessionID: string, id: string) => h.context({sessionID, agent: 'recon', messageID: id, model: {providerID: 'stub', id: 'scripted'}});
      const appended = await message('recon', 'u1');
      expect(body(appended)).toMatchObject({mode: 'full', index: {coverage: {total: 3, complete: true}}});
      // The time facts are in the text actually appended to the outbound message, not only in hook results.
      // The investigationFixture execution has no dispatch time, so elapsed is unknown (null) while the call count is known (0).
      expect(body(appended).state.budget).toEqual(expect.objectContaining({remaining_min: expect.any(Number), turn_elapsed_min: null, turn_model_calls: 0}));
      seed(store, 1, 16, 'job');
      const toolOutput = await h.toolAfter({sessionID: 'recon', tool: 'ctf_workspace_read', callID: 'c1', output: 'native', metadata: {}});
      expect(toolOutput.content[0]).toEqual({type: 'text', text: 'native'});
      const delta = toolOutput.output.slice('native\n'.length);
      expect(body(delta)).toMatchObject({mode: 'delta', index: {entries: [expect.objectContaining({session_id: 'job'})]}});
      await params('recon', 'u1');
      const presented = service.audit.filter(a => a.op === 'context.presented').map(a => a.detail as any);
      expect(presented.map(d => [d.placement, d.mode, d.sha256, d.bytes])).toEqual([
        ['chat.message', 'full', createHash('sha256').update(appended).digest('hex'), Buffer.byteLength(appended)],
        ['tool.execute.after', 'delta', createHash('sha256').update(delta).digest('hex'), Buffer.byteLength(delta)]]);
      // Session B sees its own full projection regardless of A's visible version.
      expect(body(await message('recon-b', 'b1')).mode).toBe('full');
      // Ordinary request messages are not touched by the context hook even with Recon tools enabled.
      const history = [{role: 'user', content: [{type: 'text', text: 'dispatch\n\n' + appended}]}];
      const snapshot = structuredClone(history);
      expect((await h.context({sessionID: 'recon', agent: 'recon', messageID: 'u1', messages: history})).messages).toBe(history);
      expect(history).toEqual(snapshot);
      // Projection failure: the hook throws and the next outbound request is refused, only for that session.
      store.db.exec('ALTER TABLE recon_turns RENAME TO recon_turns_hidden');
      await expect(h.toolAfter({sessionID: 'recon', tool: 'ctf_workspace_read', callID: 'c2', output: 'native', metadata: {}})).rejects.toThrow();
      await expect(params('recon', 'u1')).rejects.toThrow(/context projection/);
      await expect(params('recon-b', 'b1')).resolves.toMatchObject({options: {maxTokens: expect.any(Number)}});
      store.db.exec('ALTER TABLE recon_turns_hidden RENAME TO recon_turns');
    } finally { mocked.mockRestore(); store.close(); }
  });

  it('budget carries whole-minute time facts and per-turn model calls of the running execution only', async () => {
    for (const mode of ['background', 'sync'] as const) {
      const {store, service} = investigationFixture();
      const s = service as any, t = Date.now();
      s.options.expiresAt = t + 21.5 * 60000;
      for (const id of ['recon', 'recon-b']) Object.assign(s.executions.get(`ex-${id}`), {mode, dispatchedAt: t - 3.5 * 60000});
      const budget = async (session: string) => body((await prepare(service, session, {messageID: 'u1', placement: 'chat.message'})).text).state.budget;
      expect(await budget('recon')).toMatchObject({remaining_min: 21, turn_elapsed_min: 3, turn_model_calls: 0, expires_at: s.options.expiresAt});
      await service.handle('recon', 'model.call', {agent: 'recon'});
      await service.handle('recon', 'model.call', {agent: 'recon'});
      await service.handle('recon-b', 'model.call', {agent: 'recon'});
      // Another child's calls are not counted; the global counter still sees all three.
      expect(await budget('recon')).toMatchObject({turn_model_calls: 2, admitted_model_calls: 3});
      expect(await budget('recon-b')).toMatchObject({turn_model_calls: 1});
      // Continuation of the same child is a new execution: the turn restarts and the old count is not carried.
      s.executions.get('ex-recon').state = 'completed';
      s.executions.set('ex-recon-2', {...s.executions.get('ex-recon'), ref: 'ex-recon-2', state: 'running', dispatchedAt: Date.now(), modelCalls: undefined});
      expect(await budget('recon')).toMatchObject({turn_elapsed_min: 0, turn_model_calls: 0});
      await service.handle('recon', 'model.call', {agent: 'recon'});
      expect(await budget('recon')).toMatchObject({turn_model_calls: 1});
      expect(s.executions.get('ex-recon').modelCalls).toBe(2);
      // No running execution, or an ambiguous one: unknown, never 0.
      s.executions.get('ex-recon-2').state = 'completed';
      expect(await budget('recon')).toMatchObject({remaining_min: 21, turn_elapsed_min: null, turn_model_calls: null});
      s.executions.set('ex-recon-3', {...s.executions.get('ex-recon-b'), ref: 'ex-recon-3'});
      expect(await budget('recon-b')).toMatchObject({turn_elapsed_min: null, turn_model_calls: null});
      store.close();
    }
  });

  it('time facts do not change the context version within the same minute', async () => {
    const {store, service} = investigationFixture();
    const s = service as any;
    // Mid-minute values on both clocks, so the 20 ms below cannot cross a minute boundary.
    s.options.expiresAt = Date.now() + 10.5 * 60000;
    s.executions.get('ex-recon').dispatchedAt = Date.now() - 30000;
    const first = await prepare(service, 'recon', {messageID: 'u1', placement: 'chat.message'});
    await new Promise(r => setTimeout(r, 20));
    expect(await prepare(service, 'recon', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c1', visibleVersion: first.version})).toEqual({version: first.version, unchanged: true});
    store.close();
  });

  it('keeps R3 recon.read navigation intact', async () => {
    const {store, service} = investigationFixture();
    seed(store, 30);
    const page = await service.handle('recon', 'tool.execute', {tool: 'recon.read', callID: 'r', messageID: 'm', args: {limit: 5}}) as any;
    expect(page.index).toHaveLength(30);
    expect(page.next_cursor).toBe(page.index[4].cursor);
    store.close();
  });
});

// ---- Index summary and context run settings (moved from index-summary in V17-P4) ----
// Recon redesign §4 "索引按需讀取": index summary, repeat hints and the context run settings. Synthetic data only.
type IndexContext = {index: 'summary' | 'full'; workbook: boolean};
function indexSummaryFixture(context?: IndexContext) {
  const root = cleanup.tempDir('index-summary-'), materials = join(root, 'workspace/X/materials');
  mkdirSync(materials, {recursive: true});
  const store = openStore(join(root, 'experience.sqlite'));
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({...(context ? {context} : {}), client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    expiresAt: Date.now() + 30 * 60000 + 30000, budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3},
    challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]});
  service.bindRoot('root');
  for (const [id, role] of Object.entries({recon: 'recon', 'solver-a': 'domain-solver', 'solver-b': 'domain-solver'})) {
    service.bindings.set(id, {sessionID: id, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: 'X'});
    (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: 'X', delivered: true, source: {status: 'conflict'}});
  }
  let n = 0;
  const step = (session: string, tool: string, args: unknown, role = session === 'recon' ? 'recon' : 'domain-solver') => {
    const scope = {run: 'A', challenge: 'X', session, role, call: `${session}-c${++n}`, message: `${session}-m${n}`};
    store.start(scope, tool, args);
    store.finish(scope, 'completed', {data: `r${n}`});
  };
  const note = (session: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool: 'recon.note', callID: `n${++n}`, messageID: `nm${n}`, args}) as Promise<any>;
  return {root, store, service, step, note};
}

describe('context run settings', () => {
  const profile = (context?: unknown) => {
    const dir = cleanup.tempDir('profile-'), path = join(dir, 'p.json');
    writeFileSync(path, JSON.stringify({profileId: 'p', opencode: {configPath: 'oc.json'}, reference: {enabled: false}, os: {platform: 'macos'},
      budget: {wallClockMs: 1, maxSteps: 1, maxToolJobs: 1, maxObservableTokens: 1}, ...(context === undefined ? {} : {context})}));
    return loadReleaseProfile(path);
  };
  it('defaults to summary with the workbook on and accepts explicit values', async () => {
    expect(effectiveContext((await profile()).context)).toEqual({index: 'summary', workbook: true, methodIndex: true, priorSkills: true, skillReferences: true});
    expect(effectiveContext((await profile({index: 'full', workbook: false})).context)).toEqual({index: 'full', workbook: false, methodIndex: true, priorSkills: true, skillReferences: true});
    expect(effectiveContext((await profile({workbook: false, methodIndex: false, priorSkills: false})).context)).toEqual({index: 'summary', workbook: false, methodIndex: false, priorSkills: false, skillReferences: true});
    expect(effectiveContext((await profile({methodIndex: false})).context)).toEqual({index: 'summary', workbook: true, methodIndex: false, priorSkills: true, skillReferences: true});
    expect(effectiveContext((await profile({skillReferences: false})).context)).toEqual({index: 'summary', workbook: true, methodIndex: true, priorSkills: true, skillReferences: false});
  });
  it('rejects unknown keys and values', async () => {
    for (const bad of [{index: 'none'}, {workbook: 'yes'}, {methodIndex: 'yes'}, {priorSkills: 1}, {skillReferences: 'yes'}, {index: 'full', extra: 1}, []])
      await expect(profile(bad)).rejects.toThrow('invalid context settings');
  });
});

describe('index summary projection', () => {
  it('replaces the index with a small mechanical summary at 158 steps', async () => {
    const {store, service, step} = indexSummaryFixture();
    for (let i = 0; i < 100; i++) step('recon', 'http.request', {url: `http://a.example.test/p${i}`});
    for (let i = 0; i < 58; i++) step('solver-a', 'workspace.read', {path: `work/f${i}`});
    const payload = body((await prepare(service, 'solver-b', {messageID: 'u1', placement: 'chat.message'})).text);
    expect(payload.mode).toBe('full');
    expect(payload).not.toHaveProperty('index');
    const summary = payload.index_summary;
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(2000);
    expect(summary.total).toBe(158);
    expect(summary.sessions.reduce((n: number, s: any) => n + s.steps, 0)).toBe(158);
    expect(summary.sessions.map((s: any) => [s.role, s.steps])).toEqual([['recon', 100], ['domain-solver', 58]]);
    expect(JSON.stringify(summary)).not.toContain('a.example.test');
    expect(JSON.stringify(summary)).not.toContain('work/f');
    expect(summary.first_cursor).toMatch(/^\d+:\d+$/);
    store.close();
  });

  it('hints repeats of the same tool and arguments once the step completes; different args, tools and notes do not count', async () => {
    const {store, service, step, note} = indexSummaryFixture();
    step('recon', 'http.request', {url: 'http://a.example.test/login'});
    const first = await prepare(service, 'solver-a', {messageID: 'u1', placement: 'chat.message'});
    step('solver-a', 'http.request', {url: 'http://a.example.test/login'});
    step('solver-a', 'http.request', {url: 'http://a.example.test/other'});
    step('solver-a', 'workspace.read', {url: 'http://a.example.test/login'});
    await note('recon', {observation: 'same note'});
    await note('recon', {observation: 'same note'});
    const next = body((await prepare(service, 'solver-a', {placement: 'tool.execute.after', callID: 't1', visibleVersion: first.version})).text);
    expect(next.mode).toBe('delta');
    expect(next).not.toHaveProperty('index');
    const records = store.allRecords('A', 'X');
    const [login, again] = records.filter(r => r.tool === 'http.request' && JSON.stringify(r.args_json).includes('/login'));
    expect(next.repeats).toEqual([{id: Number(again.id), repeat_of: [{id: Number(login.id), role: 'recon', status: 'completed'}]}]);
    // The same repeat is not announced again by the next delta.
    const later = body((await prepare(service, 'solver-a', {placement: 'tool.execute.after', callID: 't2', visibleVersion: (await prepare(service, 'solver-a', {placement: 'tool.execute.after', callID: 't1b', visibleVersion: first.version})).version})).text ?? HEADER + '{}');
    expect(later.repeats).toBeUndefined();
    store.close();
  });

  it('marks repeats among recent steps in the full projection and audits index mode and repeat ids', async () => {
    const {store, service, step} = indexSummaryFixture();
    step('recon', 'job.run', {argv: ['true']});
    step('solver-a', 'job.run', {argv: ['true']});
    const projection = await prepare(service, 'solver-a', {messageID: 'u1', placement: 'chat.message'});
    const payload = body(projection.text);
    const again = payload.recent.find((r: any) => r.tool === 'job.run');
    expect(again.repeat_of).toEqual([expect.objectContaining({role: 'recon', status: 'completed'})]);
    await service.handle('solver-a', 'model.call', {agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'u1', contextDeliveries: [{version: projection.version, placement: 'chat.message', messageID: 'u1'}]});
    const detail = service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any;
    expect(detail).toMatchObject({index_mode: 'summary', record_ids: [], repeat_ids: [again.id], coverage: {total: 2}});
    store.close();
  });

  it('another session\'s new steps reach the delta only as a summary change, never as index entries', async () => {
    const {store, service, step} = indexSummaryFixture();
    step('solver-a', 'workspace.read', {path: 'work/a'});
    const first = await prepare(service, 'solver-a', {messageID: 'u1', placement: 'chat.message'});
    step('recon', 'workspace.read', {path: 'work/b'});
    const next = body((await prepare(service, 'solver-a', {placement: 'tool.execute.after', callID: 't1', visibleVersion: first.version})).text);
    expect(next).not.toHaveProperty('index');
    expect(next.index_summary.total).toBe(2);
    expect(JSON.stringify(next)).not.toContain('work/b');
    store.close();
  });

  it('full mode keeps the index and audits index_mode full', async () => {
    const {store, service, step} = indexSummaryFixture({index: 'full', workbook: true});
    step('recon', 'workspace.read', {path: 'work/a'});
    const projection = await prepare(service, 'solver-a', {messageID: 'u1', placement: 'chat.message'});
    const payload = body(projection.text);
    expect(payload.index.entries).toHaveLength(1);
    expect(payload).not.toHaveProperty('index_summary');
    await service.handle('solver-a', 'model.call', {agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'u1', contextDeliveries: [{version: projection.version, placement: 'chat.message', messageID: 'u1'}]});
    expect(service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail).toMatchObject({index_mode: 'full', repeat_ids: []});
    store.close();
  });
});

describe('workbook switched off', () => {
  it('injects no workbook, refuses slotted writes, keeps plain Recon notes, and gives the Coordinator sanitized intake only', async () => {
    const {store, service, note} = indexSummaryFixture({index: 'summary', workbook: false});
    const first = await prepare(service, 'solver-a', {messageID: 'u1', placement: 'chat.message'});
    expect(body(first.text)).not.toHaveProperty('workbook');
    await expect(note('recon', {slot: 'facts', text: 'fact'})).rejects.toThrow('workbook disabled for this run');
    await expect(note('solver-a', {slot: 'facts', text: 'fact'})).rejects.toThrow('workbook disabled for this run');
    await expect(service.handle('root', 'tool.execute', {tool: 'recon.note', callID: 'c1', messageID: 'cm1', args: {challenge: 'X', slot: 'questions', text: 'q'}})).rejects.toThrow('workbook disabled for this run');
    await expect(note('recon', {observation: 'plain decision'})).resolves.toHaveProperty('id');
    const next = body((await prepare(service, 'solver-a', {placement: 'tool.execute.after', callID: 't1', visibleVersion: first.version})).text);
    expect(next).not.toHaveProperty('workbook');
    const coord = await prepare(service, 'root', {messageID: 'cu1', placement: 'chat.message'});
    const coordPayload = body(coord.text);
    expect(coordPayload).not.toHaveProperty('workbook');
    expect(coordPayload.intake.challenges.map((c: any) => c.id)).toEqual(['X']);
    store.close();
  });
});

// ---- Complete Recon trace (moved from recon-complete-trace in V17-P4) ----
const traceFixture = () => {
  const path = join(cleanup.tempDir('recon-trace-'), 'memory.sqlite');
  return { path, store: openStore(path) };
};

const traceV1Fixture = () => {
  const path = join(cleanup.tempDir('recon-trace-v1-'), 'memory.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA user_version=1;
    CREATE TABLE recon_turns (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, challenge_id TEXT NOT NULL, session_id TEXT NOT NULL,
      execution_ref TEXT, message_id TEXT, turn_no INTEGER, call_id TEXT, kind TEXT NOT NULL,
      tool TEXT, args_json TEXT, status TEXT, result_json TEXT, note_json TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
      UNIQUE(run_id,session_id,call_id,kind));
    CREATE INDEX recon_scope ON recon_turns(run_id,challenge_id,id);
    CREATE TABLE episodes (episode_id TEXT NOT NULL, version INTEGER NOT NULL, run_id TEXT NOT NULL, challenge_id TEXT NOT NULL,
      input_hash TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(episode_id,version), UNIQUE(run_id,challenge_id,input_hash));
    CREATE TABLE lessons (lesson_id TEXT NOT NULL, version INTEGER NOT NULL, episode_id TEXT NOT NULL, episode_version INTEGER NOT NULL,
      body TEXT NOT NULL, PRIMARY KEY(lesson_id,version), FOREIGN KEY(episode_id,episode_version) REFERENCES episodes(episode_id,version));
    INSERT INTO recon_turns(run_id,challenge_id,session_id,message_id,turn_no,call_id,kind,tool,args_json,status,result_json,created_at,updated_at,finished_at)
      VALUES('run','challenge','session','message',1,'call','tool','workspace.read','{"path":"work/a"}','completed','{"output":"legacy result"}',1,2,3);`);
  db.close();
  return path;
};

describe('complete Recon trace', () => {
  it('migrates a real v1 store and labels legacy rows as not original-complete', () => {
    const path = traceV1Fixture();
    const store = new ExperienceStore(path);

    expect(store.db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 3 });
    expect(store.db.prepare("PRAGMA index_info('recon_scope')").all().map(row => row.name))
      .toEqual(['run_id', 'challenge_id', 'sequence', 'id']);

    const [row] = store.allRecords('run', 'challenge');
    expect(row).toMatchObject({
      args_json: { path: 'work/a' },
      result_json: { output: 'legacy result' },
      status: 'completed',
      original_complete: false,
      role: 'recon',
    });
    expect(row.step_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.sequence).toBe(1);
    store.close();
  });

  it('preserves oversized tool args and result with reconstructable metadata', () => {
    const { store } = traceFixture();
    const scope = { run: 'run', challenge: 'challenge', session: 'session', message: 'message', call: 'call' };
    const args = { body: 'a'.repeat(13_000) };
    const result = { output: 'b'.repeat(13_000) };

    store.start(scope, 'workspace.read', args);
    store.finish(scope, 'completed', result);

    const row = store.records('run', 'challenge', { ids: [1] }).records[0]!;
    expect(row.step_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.sequence).toBe(1);
    expect(row.args_json).toEqual(args);
    expect(row.result_json).toEqual(result);
    expect(row.args_meta).toEqual({
      sha256: createHash('sha256').update(JSON.stringify(args)).digest('hex'),
      size: Buffer.byteLength(JSON.stringify(args)),
      complete: true,
      storage: 'inline',
      transformation: 'none',
    });
    expect(row.result_meta).toEqual({
      sha256: createHash('sha256').update(JSON.stringify(result)).digest('hex'),
      size: Buffer.byteLength(JSON.stringify(result)),
      complete: true,
      storage: 'inline',
      transformation: 'none',
    });
    expect(row.original_complete).toBe(true);
    store.close();
  });

  it('marks redaction scope without presenting a sanitized payload as original-complete', () => {
    const { store } = traceFixture();
    store.addRedactions(['private-secret']);
    const scope = { run: 'run', challenge: 'challenge', session: 'session', message: 'message', call: 'call' };
    store.start(scope, 'http.request', { password: 'private-secret', body: 'token private-secret flag{proof}' });
    store.finish(scope, 'completed', { output: 'Authorization: Bearer abc.def' });

    const row = store.records('run', 'challenge', { ids: [1] }).records[0]!;
    expect(JSON.stringify(row.args_json)).not.toContain('private-secret');
    expect(JSON.stringify(row.args_json)).not.toContain('flag{proof}');
    expect(JSON.stringify(row.result_json)).not.toContain('abc.def');
    expect(row.args_meta).toMatchObject({
      transformation: 'redacted',
      redactions: ['password', 'body'],
      complete: true,
    });
    expect(row.args_meta.original_size).toBeGreaterThan(row.args_meta.size);
    expect(row.result_meta).toMatchObject({ transformation: 'redacted', redactions: ['output'] });
    expect(row.original_complete).toBe(true);
    store.close();
  });

  it('keeps cross-session order and monotonic terminal state across duplicate events', () => {
    const { store } = traceFixture();
    const first = { run: 'run', challenge: 'challenge', session: 'session-a', message: 'message-a', call: 'call-a' };
    const second = { run: 'run', challenge: 'challenge', session: 'session-b', message: 'message-b', call: 'call-b' };
    const third = { run: 'run', challenge: 'challenge', session: 'session-a', message: 'message-a2', call: 'call-c' };

    store.start(first, 'workspace.read', { path: 'work/a' });
    store.start(first, 'workspace.read', { path: 'work/overwritten' });
    store.start(second, 'workspace.list', { path: 'work' });
    store.start(third, 'workspace.view', { path: 'work/view' });

    const before = store.records('run', 'challenge', { limit: 40 }).records;
    expect(before.map(row => row.sequence)).toEqual([1, 2, 3]);
    expect(before[0]!.args_json).toEqual({ path: 'work/a' });
    const firstStepId = before[0]!.step_id;

    store.finish(first, 'completed', { output: 'event preview' }, { priority: 10 });
    store.finish(first, 'error', { error: 'stale event' }, { priority: 5 });
    store.finish(first, 'completed', { output: 'complete terminal' }, { priority: 30 });
    store.start(first, 'workspace.read', { path: 'work/overwritten-again' });
    store.finish(first, 'error', { error: 'late lower priority event' }, { priority: 10 });

    const rows = store.records('run', 'challenge', { ids: [before[0]!.id] }).records;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.step_id).toBe(firstStepId);
    expect(rows[0]!.args_json).toEqual({ path: 'work/a' });
    expect(rows[0]!.status).toBe('completed');
    expect(rows[0]!.result_json).toEqual({ output: 'complete terminal' });
    store.close();
  });

  it('navigates the complete matching trace with stable cursors, coverage and fingerprints', () => {
    const { store } = traceFixture();
    for (let index = 0; index < 45; index++) {
      const scope = { run: 'run', challenge: 'challenge', session: `session-${index % 3}`, message: `message-${index}`, call: `call-${index}` };
      store.start(scope, index % 2 ? 'workspace.list' : 'workspace.read', { path: `work/${index}` });
      store.finish(scope, 'completed', { output: `result-${index}` });
    }

    const first = store.records('run', 'challenge', { limit: 40 });
    expect(first.records.length).toBeLessThanOrEqual(40);
    expect(first.index).toHaveLength(45);
    expect(first.done).toBe(false);
    expect(first.next_cursor).toMatch(/^\d+:\d+$/);
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(first.coverage).toMatchObject({ total: 45, returned: first.records.length, remaining: 45 - first.records.length, complete: false, next_cursor: first.next_cursor });
    expect(first.index[0]).toMatchObject({
      step_id: expect.stringMatching(/^[0-9a-f-]{36}$/), sequence: 1, cursor: '1:1', tool: 'workspace.read', kind: 'tool', status: 'completed',
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), args_ref: null, result_ref: null,
      result_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), result_size: expect.any(Number), result_complete: true, original_complete: true,
    });

    const pages = [first];let last = first;
    while (!last.done) {
      last = store.records('run', 'challenge', { cursor: last.next_cursor!, limit: 40 });
      pages.push(last);
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(last.next_cursor).toBeNull();
    expect(last.fingerprint).toBe(first.fingerprint);
    expect(last.coverage).toMatchObject({ total: 45, returned: last.records.length, remaining: 0, complete: true, next_cursor: null });
    expect(pages.flatMap(page => page.records).map(row => row.step_id)).toEqual(first.index.map(row => row.step_id));

    const selected = store.records('run', 'challenge', { ids: [first.index[2]!.id, first.index[41]!.id] });
    expect(selected.records.map(row => row.id)).toEqual([first.index[2]!.id, first.index[41]!.id]);
    expect(selected.done).toBe(true);
    expect(store.records('run', 'challenge', { step_id: first.index[7]!.step_id }).records.map(row => row.step_id)).toEqual([first.index[7]!.step_id]);
    expect(store.records('run', 'challenge', { start_sequence: 11, end_sequence: 16 }).records.map(row => row.sequence)).toEqual([11, 12, 13, 14, 15]);
    expect(store.records('run', 'challenge', { after_id: 38 }).records.map(row => row.id)).toEqual([39, 40, 41, 42, 43, 44, 45]);
    expect(() => store.records('run', 'challenge', { ids: [1], after_id: 0 })).toThrow(/exclusive/);
    store.close();
  });

  it('exposes the same snapshot publication refs and completeness in the trace index', () => {
    const { store } = traceFixture();
    const scope = { run: 'run', challenge: 'challenge', session: 'session', message: 'message', call: 'call' };
    store.start(scope, 'workspace.read', { path: 'work/a' });
    const publication = { ref: 'artifact-1', size: 32_000, sha256: 'a'.repeat(64), status: 'complete', cursor: null };
    store.finish(scope, 'completed', { output: 'x'.repeat(20_000) }, { prepared: {
      raw: JSON.stringify(publication),
      meta: { sha256: publication.sha256, size: publication.size, complete: true, transformation: 'none', storage: 'artifact' },
    } });

    const page = store.records('run', 'challenge', { ids: [1] });
    expect(page.index[0]).toMatchObject({
      result_ref: 'artifact-1', result_sha256: publication.sha256, result_size: 32_000, result_complete: true,
    });
    expect(page.coverage.included_ids).toEqual([1]);
    store.close();
  });
});

// ---- Step recording for every solving role (moved from solve-roles-recording in V17-P4) ----
const ROLES=['recon','domain-solver','engineer','verifier'] as const;
function solveRolesFixture() {
  const root=cleanup.tempDir('solve-roles-'),materials=join(root,'workspace/X/materials');mkdirSync(materials,{recursive:true});
  const store=openStore(join(root,'experience.sqlite'));
  const client={session:{get:async({sessionID}:any)=>({data:{id:sessionID,parentID:'root'}}),messages:async()=>({data:[]}),children:async()=>({data:[]}),abort:async()=>({data:true})}};
  const service=new ControlService({context:{index:'full',workbook:true},client:client as never,runId:'A',experienceStore:store,workdir:join(root,'opencode'),skillRoot:join(root,'skills'),expiresAt:Date.now()+60000,
    budget:{maxModelCalls:50,maxObservableTokens:10000,maxToolJobs:3},challenges:[{id:'X',title:null,target:null,reachability:null,materials:[],materialsDir:materials}]});
  service.bindRoot('root');
  for(const role of [...ROLES,'coordinator'] as const)service.bindings.set(role,{sessionID:role,role,parentID:'root',via:'dispatch',scope:'run',expiresAt:Date.now()+60000,state:'active',boundAt:Date.now(),challengeId:'X'} as never);
  for(const role of ROLES)(service as any).executions.set(`ex-${role}`,{ref:`ex-${role}`,childID:role,role,state:'running',run:'A',parent:'root',challengeId:'X',delivered:true,source:{status:'conflict'}});
  return {root,store,service};
}
const event=(session:string,callID:string,state:Record<string,unknown>)=>({part:{type:'tool',sessionID:session,messageID:'m-'+callID,callID,tool:'bash',state}});

describe('step recording for every challenge-bound solving role (design §3)',()=>{
  it('records each role\'s tool calls with the bound role, large results and failures included; Coordinator stays out',async()=>{
    const {store,service}=solveRolesFixture();
    const big={stdout:'z'.repeat(40000)};
    for(const role of [...ROLES,'coordinator']) {
      await service.handle(role,'process.event',event(role,'ok-'+role,{status:'completed',input:{command:'echo synthetic'},output:role==='verifier'?big:{stdout:'ok'}}));
      await service.handle(role,'process.event',event(role,'bad-'+role,{status:'error',input:{command:'false'},error:'exit 1'}));
    }
    const rows=store.allRecords('A','X');
    expect(rows.map(r=>r.role)).toEqual(['recon','recon','domain-solver','domain-solver','engineer','engineer','verifier','verifier']);
    expect(rows.map(r=>r.sequence)).toEqual([1,2,3,4,5,6,7,8]);
    expect(rows.filter(r=>r.status==='error')).toHaveLength(4);
    const large=rows.find(r=>r.call_id==='ok-verifier')!;
    expect(large.result_json).toMatchObject({ref:expect.any(String),originalComplete:true});
    expect(large.result_meta).toMatchObject({storage:'artifact',complete:true});
    expect(store.records('A','X').index.map(e=>e.role)).toEqual(rows.map(r=>r.role));
    store.close();
  });

  it('records through tool.execute for a Solver too, and never trusts a model-supplied role',async()=>{
    const {store,service}=solveRolesFixture();
    await service.handle('domain-solver','tool.execute',{tool:'workspace.write',callID:'w',messageID:'a1',args:{path:'work/n.txt',content:'synthetic',role:'recon'}});
    const [row]=store.allRecords('A','X');
    expect(row).toMatchObject({role:'domain-solver',tool:'workspace.write',status:'completed'});
    store.close();
  });

  it('migrates a v2 store to v3 with role=recon on old rows, idempotently',() => {
    const path=join(cleanup.tempDir('solve-roles-v2-'),'m.sqlite');
    const first=new ExperienceStore(path);
    first.start({run:'A',challenge:'X',session:'s',call:'c'},'workspace.read',{path:'work/a'});
    first.db.exec('ALTER TABLE recon_turns DROP COLUMN role;PRAGMA user_version=2');
    first.close();
    const raw=new DatabaseSync(path);expect(raw.prepare('PRAGMA table_info(recon_turns)').all().some((c:any)=>c.name==='role')).toBe(false);raw.close();
    for(let i=0;i<2;i++) {
      const store=new ExperienceStore(path);
      expect(store.db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:3});
      expect(store.allRecords('A','X').map(r=>r.role)).toEqual(['recon']);
      store.close();
    }
  });

  it('opens recon.read to Domain Solver and Engineer (read-only), not to Verifier or Coordinator; recon.note is Recon\'s, the Solver writes only workbook entries',async()=>{
    const {store,service}=solveRolesFixture();
    await service.handle('recon','process.event',event('recon','r1',{status:'completed',input:{command:'echo r'},output:{stdout:'recon result'}}));
    await service.handle('domain-solver','process.event',event('domain-solver','s1',{status:'completed',input:{command:'echo s'},output:{stdout:'solver result'}}));
    for(const role of ['domain-solver','engineer']) {
      const page=await service.handle(role,'tool.execute',{tool:'recon.read',callID:'read-'+role,args:{}}) as any;
      expect(page.records.map((r:any)=>r.role)).toEqual(['recon','domain-solver']);
      await expect(service.handle(role,'tool.before',{tool:'ctf_recon_read',callID:'b-'+role,args:{}})).resolves.toMatchObject({allowed:true});
      await expect(service.handle(role,'tool.execute',{tool:'recon.note',callID:'n-'+role,args:{kind:'decision'}})).rejects.toThrow(role==='domain-solver'?'solver notes must be workbook entries with slot':'tool not permitted');
    }
    for(const role of ['verifier','coordinator'])
      await expect(service.handle(role,'tool.execute',{tool:'recon.read',callID:'read-'+role,args:{}})).rejects.toThrow('tool not permitted');
    // Reading the trace is not itself a step.
    expect(store.allRecords('A','X').map(r=>r.call_id)).toEqual(['r1','s1']);
    store.close();
  });

  it('keeps one stable sequence for interleaved roles of the same challenge',() => {
    const {store}=solveRolesFixture();
    const scope=(role:string,i:number)=>({run:'A',challenge:'X',session:role,call:`${role}-${i}`,message:`${role}-m${i}`,role});
    for(let i=0;i<5;i++)for(const role of ROLES) {store.start(scope(role,i) as never,'workspace.read',{path:`work/${i}`});}
    for(let i=0;i<5;i++)for(const role of [...ROLES].reverse())store.finish(scope(role,i) as never,'completed',{n:i});
    const rows=store.allRecords('A','X');
    expect(rows.map(r=>r.sequence)).toEqual(Array.from({length:20},(_,i)=>i+1));
    expect(new Set(rows.map(r=>r.step_id)).size).toBe(20);
    expect(rows.slice(0,4).map(r=>r.role)).toEqual([...ROLES]);
    store.close();
  });

  it('projects a session\'s own last six terminal steps while the index covers every role',async()=>{
    const {store,service}=solveRolesFixture();
    const seed=(role:string,n:number)=>{for(let i=0;i<n;i++){const s={run:'A',challenge:'X',session:role,call:`${role}-${i}`,message:`${role}-m${i}`,role};store.start(s as never,'workspace.read',{path:`work/${role}/${i}`});store.finish(s as never,'completed',{i});}};
    seed('domain-solver',3);seed('engineer',9);seed('recon',2);
    const view=investigationView(store,'A','X',{tail:true,session:'domain-solver'} as never);
    expect(view.all.map(e=>e.role)).toContain('engineer');
    expect(view.all).toHaveLength(14);
    expect(view.recent.map((s:any)=>s.session_id)).toEqual(['domain-solver','domain-solver','domain-solver']);
    const prepared=await service.handle('engineer','context.prepare',{messageID:'u1',placement:'chat.message'}) as any;
    const payload=JSON.parse(prepared.text.slice('[CTF investigation context]\n'.length));
    expect(payload.recent).toHaveLength(6);
    expect(new Set(payload.recent.map((s:any)=>s.session_id))).toEqual(new Set(['engineer']));
    expect(payload.index.coverage.total).toBe(14);
    expect(payload.index.entries.map((e:any)=>e.role)).toEqual([...Array(3).fill('domain-solver'),...Array(9).fill('engineer'),'recon','recon']);
    await expect(service.handle('verifier','context.prepare',{messageID:'u1',placement:'chat.message'})).resolves.toEqual({});
    store.close();
  });

  it('puts the recording role on every step-list line',() => {
    const {store}=solveRolesFixture();
    for(const role of ROLES){const s={run:'A',challenge:'X',session:role,call:role,message:role,role};store.start(s as never,'workspace.read',{path:`work/${role}`});store.finish(s as never,'completed',{ok:true});}
    const sources=store.allRecords('A','X').map(r=>({ref:`recon:${r.id}`,content:r}));
    const prepared=prepareEpisodeInput({outcome:'unsolved',outcome_ref:[],end_reason:'x',input:{sources}} as never);
    const lines=prepared.step_list.lines.map(l=>l.split('|'));
    expect(lines.map(l=>l[1])).toEqual(sources.map(s=>s.ref));
    expect(lines.map(l=>l[2])).toEqual([...ROLES]);
    store.close();
  });
});

// ---- Event-first argument backfill (moved from event-first-args in V17-P4) ----
// r17: in the real runtime message.part.updated arrives before tool.execute.before. Synthetic data only.
function eventFirstFixture() {
  const root=cleanup.tempDir('event-first-'),materials=join(root,'workspace/X/materials');mkdirSync(materials,{recursive:true});
  const store=openStore(join(root,'experience.sqlite'));
  const client={session:{get:async({sessionID}:any)=>({data:{id:sessionID,parentID:'root'}}),messages:async()=>({data:[]}),children:async()=>({data:[]}),abort:async()=>({data:true})}};
  const service=new ControlService({client:client as never,runId:'A',experienceStore:store,workdir:join(root,'opencode'),skillRoot:join(root,'skills'),expiresAt:Date.now()+60000,
    budget:{maxModelCalls:50,maxObservableTokens:10000,maxToolJobs:3},challenges:[{id:'X',title:null,target:null,reachability:null,materials:[],materialsDir:materials}]});
  service.bindRoot('root');
  service.bindings.set('recon',{sessionID:'recon',role:'recon',parentID:'root',via:'dispatch',scope:'run',expiresAt:Date.now()+60000,state:'active',boundAt:Date.now(),challengeId:'X'} as never);
  (service as any).executions.set('ex-recon',{ref:'ex-recon',childID:'recon',role:'recon',state:'running',run:'A',parent:'root',challengeId:'X',delivered:true,source:{status:'conflict'}});
  return {store,service};
}
const ev=(callID:string,state:Record<string,unknown>)=>({part:{type:'tool',sessionID:'recon',messageID:'m-'+callID,callID,tool:'ctf_workspace_write',state}});
const rowOf=(store:ExperienceStore,call:string)=>store.allRecords('A','X').find(r=>r.call_id===call)!;

describe('event-first ordering keeps real arguments (r17)',()=>{
  it('(a) event without input, then tool.execute: args and completeness come from the real call',async()=>{
    const {store,service}=eventFirstFixture();
    await service.handle('recon','process.event',ev('c1',{status:'running'}));
    const placeholder=rowOf(store,'c1');
    expect(placeholder.original_complete).toBe(false);expect(placeholder.args_meta).toMatchObject({complete:false});
    await service.handle('recon','tool.execute',{tool:'workspace.write',callID:'c1',messageID:'m-c1',args:{path:'work/a.txt',content:'echo synthetic'}});
    const row=rowOf(store,'c1');
    expect(row.args_json).toEqual({path:'work/a.txt',content:'echo synthetic'});expect(row.args_meta).toMatchObject({complete:true});expect(row.original_complete).toBe(true);
    expect(store.allRecords('A','X')).toHaveLength(1);
    expect(store.records('A','X').index[0]!.fingerprint).toBe(row.args_meta.sha256);
    store.close();
  });
  it('(a) managed tool via tool.execute after an event-first placeholder',async()=>{
    const {store,service}=eventFirstFixture();
    await service.handle('recon','process.event',ev('w1',{status:'running'}));
    await service.handle('recon','tool.execute',{tool:'workspace.write',callID:'w1',messageID:'m-w1',args:{path:'work/n.txt',content:'synthetic'}});
    expect(rowOf(store,'w1').args_json).toMatchObject({path:'work/n.txt'});
    store.close();
  });
  it('(b) event only, never executed: args stay incomplete',async()=>{
    const {store,service}=eventFirstFixture();
    await service.handle('recon','process.event',ev('d1',{status:'error',error:'denied before execute'}));
    const row=rowOf(store,'d1');
    expect(row.status).toBe('error');expect(row.args_meta).toMatchObject({complete:false});expect(row.original_complete).toBe(false);
    store.close();
  });
  it('(c) event carrying input is saved as before, and a later start cannot overwrite complete args',async()=>{
    const {store,service}=eventFirstFixture();
    await service.handle('recon','process.event',ev('e1',{status:'running',input:{path:'work/e.txt',content:'first'}}));
    expect(rowOf(store,'e1')).toMatchObject({args_json:{path:'work/e.txt',content:'first'},original_complete:true});
    await service.handle('recon','tool.execute',{tool:'workspace.write',callID:'e1',messageID:'m-e1',args:{path:'work/e.txt',content:'second'}});
    expect(rowOf(store,'e1').args_json).toEqual({path:'work/e.txt',content:'first'});
    store.close();
  });
  it('(d) >16 KiB args stay an artifact ref when the event came first, hash matches the bytes',async()=>{
    const {store,service}=eventFirstFixture();const big={path:'work/f.txt',content:'a'.repeat(40000)};
    await service.handle('recon','process.event',ev('f1',{status:'running'}));
    await service.handle('recon','tool.execute',{tool:'workspace.write',callID:'f1',messageID:'m-f1',args:big});
    const row=rowOf(store,'f1');
    expect(row.args_meta).toMatchObject({storage:'artifact',complete:true});expect(row.original_complete).toBe(true);
    expect(row.args_json).toMatchObject({ref:expect.any(String),sha256:expect.stringMatching(/^[0-9a-f]{64}$/)});
    const pages:Buffer[]=[];let cursor:string|undefined;
    do {const page=await (service as any).publications.read('A','X',{ref:row.args_json.ref,...(cursor?{cursor}:{})});pages.push(Buffer.from(page.data,'base64'));cursor=page.nextCursor??undefined;} while(cursor);
    const bytes=Buffer.concat(pages);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(row.args_json.sha256);expect(row.args_meta.sha256).toBe(row.args_json.sha256);
    store.close();
  });
  it('result and terminal monotonicity are unchanged by the backfill',async()=>{
    const {store,service}=eventFirstFixture();
    await service.handle('recon','process.event',ev('g1',{status:'error',error:'cancelled'}));
    await service.handle('recon','tool.execute',{tool:'workspace.write',callID:'g1',messageID:'m-g1',args:{path:'work/g.txt',content:'x'}});
    const row=rowOf(store,'g1');
    expect(row).toMatchObject({status:'error',args_json:{path:'work/g.txt',content:'x'}});expect(row.result_json).toMatchObject({error:'cancelled'});
    store.close();
  });
  it('pending event with input {} is a placeholder; tool.execute supplies the real args',async()=>{
    const {store,service}=eventFirstFixture();
    await service.handle('recon','process.event',ev('p1',{status:'pending',input:{},raw:''}));
    expect(rowOf(store,'p1')).toMatchObject({original_complete:false,args_meta:{complete:false}});
    await service.handle('recon','tool.execute',{tool:'workspace.write',callID:'p1',messageID:'m-p1',args:{path:'work/p.txt',content:'real'}});
    expect(rowOf(store,'p1')).toMatchObject({args_json:{path:'work/p.txt',content:'real'},original_complete:true,args_meta:{complete:true}});
    store.close();
  });
  it('pending event with input {} is upgraded by a later running event carrying the real input',async()=>{
    const {store,service}=eventFirstFixture();
    await service.handle('recon','process.event',ev('p2',{status:'pending',input:{},raw:''}));
    await service.handle('recon','process.event',ev('p2',{status:'running',input:{path:'work/q.txt',content:'real'}}));
    expect(rowOf(store,'p2')).toMatchObject({args_json:{path:'work/q.txt',content:'real'},original_complete:true,args_meta:{complete:true}});
    store.close();
  });
  it('pending event alone leaves args incomplete',async()=>{
    const {store,service}=eventFirstFixture();
    await service.handle('recon','process.event',ev('p3',{status:'pending',input:{},raw:''}));
    expect(rowOf(store,'p3')).toMatchObject({original_complete:false,args_meta:{complete:false}});
    store.close();
  });
});
