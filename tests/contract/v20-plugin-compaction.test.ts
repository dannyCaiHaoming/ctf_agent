import { describe, expect, it } from 'vitest';
import { COMPACTION_RETENTION_RULES } from '../../apps/opencode-plugin/src/index.js';
import { backgroundResult, createPluginHarness, mockControl, settle, type ControlCall } from './helpers/v2-plugin-test-harness.js';

/**
 * V20 §4.2 / §4.3 (plugin side): the compaction hook shares the request preparation of the context hook, the post-compaction checkpoint is
 * re-anchored once per compaction id, and the engine's compaction events become model events without any summary text.
 */

const MODEL = { providerID: 'stub', id: 'scripted' };
const ADMIT = { maxOutputTokens: 1000, admitNo: 1 };
const display = { ref: 'r1', role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated' };
const notice = backgroundResult({ sessionID: 'child', state: 'completed', description: '[ctf:ref-1]' });
const textOf = (message: { content: ReadonlyArray<unknown> | string }) =>
  typeof message.content === 'string' ? message.content : message.content.map(p => (p as { text?: string }).text ?? '').join('\n');
const checkpoint = (id: string, text = '<conversation-checkpoint>\nsummary') => ({ role: 'user', id, content: [{ type: 'text', text }] });
const ANCHOR_HEAD = '[CTF host re-anchor after context compaction]';

/** Scripted control service: each context.prepare answers with the next `v<n>` version and a marker text; everything else is admitted. */
function script(extra?: (call: ControlCall) => unknown) {
  let version = 0;
  const visible: Array<string | undefined> = [];
  const control = mockControl(async call => {
    const handled = await extra?.(call);
    if (handled !== undefined) return handled;
    if (call.operation === 'context.prepare') {
      if (call.input.placement === 'compacting') return { version: 'compacting', text: '[COMPACTING]' };
      visible.push(call.input.visibleVersion); version++;
      return { version: `v${version}`, text: `[CTX v${version}]` };
    }
    if (call.operation === 'chat.message') return { completionDisplays: [display] };
    if (call.operation === 'model.call') return ADMIT;
    return {};
  });
  return { control, visible };
}
const withCheckpoint = (h: ReturnType<typeof createPluginHarness>, sid: string, id: string, status = 'completed') => h.record(sid, { id, type: 'compaction', status });

describe('V20 B1: background notices are prepared the same way by compaction and context', () => {
  it('accepts the notice before the summary request, suffixes it and reports its id and the pending deliveries with the compaction model.call', async () => {
    const { control } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      h.record('root', { id: 'syn1', type: 'synthetic', text: notice });
      const messages = [{ role: 'user', content: [{ type: 'text', text: notice }] }];
      const ev = await h.compaction({ sessionID: 'root', agent: 'coordinator', model: MODEL, messages });
      expect(control.ops('chat.message').map(c => c.input.messageID)).toEqual(['syn1']);
      expect(textOf(ev.messages[0]!)).toContain('[CTF host result facts]');
      expect(textOf(ev.messages[0]!)).toContain('[CTX v1]');
      const call = control.ops('model.call').at(-1)!;
      expect(call.input).toMatchObject({ requestKind: 'compaction', requestMessageIDs: ['syn1'], contextDeliveries: [{ version: 'v1', placement: 'chat.message', messageID: 'syn1' }] });
      // The admission cleared exactly those deliveries; the synthetic state is shared, so a later context request does not accept the notice again.
      expect(h.controller.inspect.pendingContext.has('root')).toBe(false);
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message')).toHaveLength(1);
      // The `compacting` projection came after the notice projection (it resets what the compaction replaces).
      const order = control.ops().map(c => c.operation === 'context.prepare' ? String(c.input.placement) : c.operation);
      expect(order.indexOf('compacting')).toBeGreaterThan(order.indexOf('chat.message'));
    } finally { control.restore(); h.dispose(); }
  });

  it('keeps the deliveries pending when the compaction admission is refused, and refuses a notice that does not match the canonical list', async () => {
    let refuse = true;
    const { control } = script(call => call.operation === 'model.call' && refuse ? new Response(JSON.stringify({ error: 'denied: budget' }), { status: 403 }) : undefined);
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      h.record('root', { id: 'syn1', type: 'synthetic', text: notice });
      const messages = () => [{ role: 'user', content: [{ type: 'text', text: notice }] }];
      await expect(h.compaction({ sessionID: 'root', model: MODEL, messages: messages() })).rejects.toThrow('denied: budget');
      expect(h.controller.inspect.pendingContext.get('root')).toHaveLength(1);
      refuse = false;
      await h.compaction({ sessionID: 'root', model: MODEL, messages: messages() });
      expect(h.controller.inspect.pendingContext.has('root')).toBe(false);
      await expect(h.compaction({ sessionID: 'root', model: MODEL, messages: [] })).rejects.toThrow('denied: background result does not match the canonical context');
    } finally { control.restore(); h.dispose(); }
  });
});

describe('V20 B2: re-anchor after a completed compaction', () => {
  it('appends the latest dispatch text and a full projection to the checkpoint once per compaction id and reuses the bytes verbatim', async () => {
    const { control } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      await h.prompt({ sessionID: 'child', messageID: 'u1', text: 'first dispatch', agent: 'domain-solver' });
      await h.prompt({ sessionID: 'child', messageID: 'u2', text: 'ORIGINAL DISPATCH', agent: 'domain-solver' });
      h.canonical.set('child', []);
      withCheckpoint(h, 'child', 'cmp1');
      const first = await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      const anchored = textOf(first.messages[0]!);
      expect(anchored).toContain('<conversation-checkpoint>');
      expect(anchored).toContain(ANCHOR_HEAD);
      expect(anchored).toContain('ORIGINAL DISPATCH');
      expect(anchored).not.toContain('first dispatch');
      expect(anchored).toContain('[CTX v');
      // The visible version was dropped first, so the projection was asked for from scratch with the checkpoint id as the delivery message.
      const prepared = control.ops('context.prepare').at(-1)!;
      expect(prepared.input).toMatchObject({ placement: 'chat.message', messageID: 'cmp1' });
      expect(prepared.input.visibleVersion).toBeUndefined();
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toContainEqual(expect.objectContaining({ placement: 'chat.message', messageID: 'cmp1' }));
      const projections = control.ops('context.prepare').length;
      // Later requests of the same compaction reuse the identical suffix and ask the host for nothing.
      h.record('child', { id: 'a1', type: 'assistant', time: { completed: 5 } } as never);
      const second = await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      expect(textOf(second.messages[0]!)).toBe(anchored);
      expect(control.ops('context.prepare')).toHaveLength(projections);
    } finally { control.restore(); h.dispose(); }
  });

  it('does not take a background notice for a dispatch and never records a denied prompt', async () => {
    let deny = false;
    const { control } = script(call => call.operation === 'chat.message' && deny ? new Response(JSON.stringify({ error: 'denied: x' }), { status: 403 }) : undefined);
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      await h.prompt({ sessionID: 'child', messageID: 'u1', text: 'REAL DISPATCH' });
      await h.prompt({ sessionID: 'child', messageID: 'u2', text: notice, record: false });
      deny = true;
      await expect(h.prompt({ sessionID: 'child', messageID: 'u3', text: 'DENIED DISPATCH', record: false })).rejects.toThrow('denied');
      withCheckpoint(h, 'child', 'cmp1');
      const ev = await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      const text = textOf(ev.messages[0]!);
      expect(text).toContain('REAL DISPATCH');
      expect(text).not.toContain('<background-result');
      expect(text).not.toContain('DENIED DISPATCH');
    } finally { control.restore(); h.dispose(); }
  });

  it('records the dispatch text before any suffix is appended to the prompt', async () => {
    const { control } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      const sent = await h.prompt({ sessionID: 'child', messageID: 'u1', text: 'DISPATCH BODY' });
      expect(sent).toContain('[CTX v1]');
      withCheckpoint(h, 'child', 'cmp1');
      const ev = await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      const text = textOf(ev.messages[0]!);
      expect(text).toContain('DISPATCH BODY');
      expect(text.split('DISPATCH BODY')).toHaveLength(2);
      expect(text).not.toContain('[CTF host result facts]');
    } finally { control.restore(); h.dispose(); }
  });

  it('cuts the dispatch text at 8192 bytes on a character boundary and says so', async () => {
    const { control } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      // 3-byte characters: 8192 is not a multiple of 3, so a naive byte cut would split one.
      await h.prompt({ sessionID: 'child', messageID: 'u1', text: '題'.repeat(4000) });
      withCheckpoint(h, 'child', 'cmp1');
      const ev = await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      const text = textOf(ev.messages[0]!);
      expect(text).toContain('cut to 8192 of 12000 bytes');
      const kept = /\n(題+)\n\n/.exec(text)![1]!;
      expect(Buffer.byteLength(kept)).toBe(8190);
      expect(text).not.toContain('\uFFFD');
      // Within the limit nothing is said about truncation.
      await h.prompt({ sessionID: 'short', messageID: 'u1', text: '題'.repeat(2730) });
      withCheckpoint(h, 'short', 'cmpS');
      const short = await h.context({ sessionID: 'short', model: MODEL, messages: [checkpoint('cmpS')] });
      expect(textOf(short.messages[0]!)).not.toContain('cut to');
    } finally { control.restore(); h.dispose(); }
  });

  it('refuses the request when the checkpoint message is missing, and a failed projection is retried instead of cached', async () => {
    let fail = true;
    const { control } = script(call => call.operation === 'context.prepare' && call.input.placement !== 'compacting' && fail ? new Response(JSON.stringify({ error: 'denied: projection' }), { status: 403 }) : undefined);
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      withCheckpoint(h, 'child', 'cmp1');
      await expect(h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] })).rejects.toThrow('denied: projection');
      fail = false;
      await expect(h.context({ sessionID: 'child', model: MODEL, messages: [{ role: 'user', id: 'other', content: [{ type: 'text', text: 'x' }] }] })).rejects.toThrow('denied: compaction checkpoint is not in the request');
      const ok = await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      expect(textOf(ok.messages[0]!)).toContain(ANCHOR_HEAD);
    } finally { control.restore(); h.dispose(); }
  });

  it('ignores a compaction that is not completed', async () => {
    const { control } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      withCheckpoint(h, 'child', 'cmp1', 'running');
      const ev = await h.context({ sessionID: 'child', model: MODEL, messages: [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }] });
      expect(textOf(ev.messages[0]!)).toBe('plain');
    } finally { control.restore(); h.dispose(); }
  });

  it('anchors a second compaction afresh with the newest dispatch, and its summary request carries the previous anchor', async () => {
    const { control } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      await h.prompt({ sessionID: 'child', messageID: 'u1', text: 'DISPATCH ONE' });
      withCheckpoint(h, 'child', 'cmp1');
      const one = textOf((await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] })).messages[0]!);
      // The second compaction's own request still carries anchor one.
      const compacting = await h.compaction({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      expect(textOf(compacting.messages[0]!)).toBe(one);
      expect(compacting.system.at(-1)!.text).toBe(COMPACTION_RETENTION_RULES);
      await h.prompt({ sessionID: 'child', messageID: 'u2', text: 'DISPATCH TWO', record: false });
      withCheckpoint(h, 'child', 'cmp2');
      const two = textOf((await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp2')] })).messages[0]!);
      expect(two).toContain('DISPATCH TWO');
      expect(two).not.toContain('DISPATCH ONE');
      expect(two).not.toBe(one);
      // Each compaction id was projected once.
      expect(control.ops('context.prepare').filter(c => c.input.placement === 'chat.message' && c.input.messageID === 'cmp2')).toHaveLength(1);
      expect(control.ops('context.prepare').filter(c => c.input.placement === 'chat.message' && c.input.messageID === 'cmp1')).toHaveLength(1);
    } finally { control.restore(); h.dispose(); }
  });

  it('shares one single-flight attempt between concurrent requests and forgets the state when the session is deleted', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { control } = script(async call => { if (call.operation === 'context.prepare' && call.input.messageID === 'cmp1') await gate; return undefined; });
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      await h.prompt({ sessionID: 'child', messageID: 'u1', text: 'D1' });
      withCheckpoint(h, 'child', 'cmp1');
      const a = h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      const b = h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      await settle();
      release();
      const [first, second] = await Promise.all([a, b]);
      expect(textOf(first.messages[0]!)).toBe(textOf(second.messages[0]!));
      expect(control.ops('context.prepare').filter(c => c.input.messageID === 'cmp1')).toHaveLength(1);
      await h.event('session.deleted', { sessionID: 'child' });
      h.canonical.set('child', []);
      withCheckpoint(h, 'child', 'cmp1');
      const again = await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      expect(textOf(again.messages[0]!)).toContain('No dispatch text is recorded for this session.');
      expect(control.ops('context.prepare').filter(c => c.input.messageID === 'cmp1')).toHaveLength(2);
    } finally { control.restore(); h.dispose(); }
  });
});

describe('V20 B3: a late `ended` never clears a version the context path already re-delivered', () => {
  const run = async (order: 'ended-first' | 'context-first') => {
    const { control, visible } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      await h.prompt({ sessionID: 'child', messageID: 'u1', text: 'D1' });
      const sent = visible.length;
      withCheckpoint(h, 'child', 'cmp1');
      if (order === 'ended-first') await h.event('session.compaction.ended', { sessionID: 'child' });
      await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      if (order === 'context-first') await h.event('session.compaction.ended', { sessionID: 'child' });
      // The next tool.after projection is asked against whatever version the plugin still believes is visible.
      await h.toolAfter({ sessionID: 'child', tool: 'ctf_progress_read', callID: 'c1', output: 'x' });
      return { visible: visible.slice(sent), control };
    } finally { control.restore(); h.dispose(); }
  };

  it('late ended: the re-anchored version stays visible', async () => {
    const { visible } = await run('context-first');
    // anchor projection (no visible version) then the tool.after projection that must still see v2.
    expect(visible).toEqual([undefined, 'v2']);
  });

  it('early ended: cleared as before, and the anchor then starts from scratch anyway', async () => {
    const { visible } = await run('ended-first');
    expect(visible).toEqual([undefined, 'v2']);
  });

  it('counts one ended per anchored compaction across several compactions', async () => {
    const { control, visible } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      withCheckpoint(h, 'child', 'cmp1');
      await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp1')] });
      await h.event('session.compaction.ended', { sessionID: 'child' }); // late: cmp1 was anchored
      withCheckpoint(h, 'child', 'cmp2');
      await h.event('session.compaction.ended', { sessionID: 'child' }); // early: cmp2 is not anchored yet
      await h.context({ sessionID: 'child', model: MODEL, messages: [checkpoint('cmp2')] });
      await h.toolAfter({ sessionID: 'child', tool: 'ctf_progress_read', callID: 'c1', output: 'x' });
      expect(visible).toEqual([undefined, undefined, 'v2']);
    } finally { control.restore(); h.dispose(); }
  });
});

describe('V20 B4: fixed retention rules', () => {
  it('appends generic English rules after the host projection, without a new heading or the legacy marker', async () => {
    const { control } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      const ev = await h.compaction({ sessionID: 'child', model: MODEL });
      expect(ev.system.map(s => s.text)).toEqual(['[COMPACTING]', COMPACTION_RETENTION_RULES]);
      expect(COMPACTION_RETENTION_RULES).not.toContain('## Additional Context');
      expect(COMPACTION_RETENTION_RULES).not.toMatch(/^#/m);
      expect(COMPACTION_RETENTION_RULES).toMatch(/do not add headings or sections/);
      for (const topic of ['tried that failed', 'exact values', 'artifact refs', 'workbook entry ids', 'jobs not yet finished']) expect(COMPACTION_RETENTION_RULES).toContain(topic);
      expect(COMPACTION_RETENTION_RULES).toMatch(/^[\x20-\x7e\n]+$/); // English only, no challenge-specific text
    } finally { control.restore(); h.dispose(); }
  });
});

describe('V20 B5: compaction events become model events without summary text', () => {
  it('maps started/delta to stream_activity and ended/failed to a compaction event with tokens or the error name', async () => {
    const { control } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      await h.event('session.compaction.started', { sessionID: 'child', reason: 'auto' });
      await h.event('session.compaction.delta', { sessionID: 'child', text: 'SUMMARY SECRET' });
      await h.event('session.compaction.ended', { sessionID: 'child', reason: 'auto', text: 'SUMMARY SECRET', native: { x: 1 },
        tokens: { input: 40, output: 5, reasoning: 2, cache: { read: 7, write: 1 } } });
      await h.event('session.compaction.failed', { sessionID: 'child', reason: 'auto', error: { type: 'compaction.failed', message: 'SUMMARY SECRET' }, tokens: { input: 3, output: 0, reasoning: 0 } });
      await settle();
      const events = control.ops('model.event').map(c => c.input);
      expect(events.map(e => e.kind)).toEqual(['stream_activity', 'compaction', 'compaction']);
      expect(events[0]).toMatchObject({ kind: 'stream_activity', partType: 'compaction-started' });
      expect(events[0].messageID).toBeUndefined();
      expect(events[1]).toEqual({ kind: 'compaction', status: 'ended', tokens: { input: 40, output: 5, reasoning: 2, cache: { read: 7, write: 1 } } });
      expect(events[2]).toMatchObject({ kind: 'compaction', status: 'failed', errorName: 'UnknownError', tokens: { input: 3, output: 0, reasoning: 0 } });
      expect(JSON.stringify(events)).not.toContain('SUMMARY SECRET');
      await new Promise(resolve => setTimeout(resolve, 260)); // the throttled delta activity is flushed
      expect(control.ops('model.event').map(c => c.input.partType).filter(Boolean)).toContain('compaction-delta');
    } finally { control.restore(); h.dispose(); }
  });

  it('reports a compaction event without usable tokens as a bare terminal fact', async () => {
    const { control } = script();
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      await h.event('session.compaction.ended', { sessionID: 'child', tokens: { input: 'x' } });
      await settle();
      expect(control.ops('model.event').map(c => c.input)).toEqual([{ kind: 'compaction', status: 'ended' }]);
    } finally { control.restore(); h.dispose(); }
  });
});

describe('V22 §3.3: stream phases and the identity of raw stream events', () => {
  type H = ReturnType<typeof createPluginHarness>;
  const session = 'child';
  const scenario = async (run: (h: H, events: (kind?: string) => any[], admit: (seq?: number, id?: string) => Promise<void>) => Promise<void>) => {
    let admitNo = 0;
    const control = mockControl(call => call.operation === 'model.call' ? { maxOutputTokens: 1000, admitNo: ++admitNo } : {});
    const h = createPluginHarness({ tools: [] });
    const events = (kind?: string) => control.ops('model.event').map(c => c.input).filter(e => kind === undefined || e.kind === kind);
    const admit = async (seq?: number, id?: string) => {
      await h.context({ sessionID: session, model: MODEL, messageID: 'u1' });
      if (id) await h.event('session.step.started', { sessionID: session, assistantMessageID: id }, { seq });
    };
    try { await run(h, events, admit); } finally { control.restore(); h.dispose(); }
  };
  const delta = (h: H, type: 'reasoning' | 'text' | 'tool.input', id: string) => h.event(`session.${type}.delta`, { sessionID: session, assistantMessageID: id, delta: 'STREAM SECRET' });
  const flush = async () => { await settle(); await new Promise(resolve => setTimeout(resolve, 260)); await settle(); };

  it('reports first reasoning and first output at once although both fall in one throttle window', () => scenario(async (h, events, admit) => {
    await admit(1, 'a1');
    for (const type of ['reasoning', 'reasoning', 'text', 'tool.input', 'text'] as const) await delta(h, type, 'a1');
    await settle();
    expect(events('stream_phase')).toEqual(['reasoning', 'output'].map(phase => ({ kind: 'stream_phase', phase, messageID: 'a1', admitNo: 1, attempt: 0 })));
    expect(events('stream_activity')).toHaveLength(1);
    await flush();
    expect(events('stream_activity')).toEqual([expect.objectContaining({ partType: 'reasoning', admitNo: 1, attempt: 0 }), expect.objectContaining({ partType: 'delta', admitNo: 1, attempt: 0 })]);
    expect(JSON.stringify(events())).not.toContain('STREAM SECRET');
  }));

  it('gives no identity without an admission, before the step is bound, or to another message', () => scenario(async (h, events, admit) => {
    await delta(h, 'reasoning', 'a0');
    await admit();
    await delta(h, 'text', 'a0');
    await h.event('session.step.started', { sessionID: session, assistantMessageID: 'a1' }, { seq: 1 });
    await delta(h, 'text', 'a0');
    await flush();
    expect(events('stream_phase')).toEqual([]);
    expect(events('stream_activity').length).toBeGreaterThan(0);
    for (const e of events('stream_activity')) { expect(e).not.toHaveProperty('admitNo'); expect(e).not.toHaveProperty('attempt'); }
  }));

  it('a new admission drops the pending activity of the old one, and late events of the old call stay anonymous', () => scenario(async (h, events, admit) => {
    await admit(1, 'a1');
    await delta(h, 'reasoning', 'a1'); await delta(h, 'text', 'a1'); // The second activity waits for the throttle.
    await admit(5, 'a2');
    await delta(h, 'reasoning', 'a1');
    await flush();
    expect(events('stream_phase').map(e => [e.admitNo, e.phase])).toEqual([[1, 'reasoning'], [1, 'output']]);
    expect(events('stream_activity').filter(e => e.partType === 'delta')).toEqual([]);
    expect(events('stream_activity').at(-1)).toEqual({ kind: 'stream_activity', messageID: 'a1', partType: 'reasoning' });
    await delta(h, 'reasoning', 'a2'); await settle();
    expect(events('stream_phase').at(-1)).toMatchObject({ admitNo: 2, messageID: 'a2', attempt: 0 });
  }));

  it('a new attempt reports its phases again under the same assistant id; the retry hook and its event count once', () => scenario(async (h, events, admit) => {
    await admit(1, 'a1');
    await delta(h, 'reasoning', 'a1'); await delta(h, 'text', 'a1');
    await h.retry({ sessionID: session, agent: 'coordinator', model: MODEL, attempt: 1, retry: true });
    await h.event('session.retry.scheduled', { sessionID: session, assistantMessageID: 'a1', attempt: 1, error: { type: 'provider', message: 'x' } }, { seq: 2 });
    await delta(h, 'reasoning', 'a1');
    await h.event('session.retry.scheduled', { sessionID: session, assistantMessageID: 'a1', attempt: 1 }, { seq: 3 }); // Repeated: no new attempt.
    await delta(h, 'reasoning', 'a1');
    await flush();
    expect(events('stream_phase').map(e => [e.phase, e.attempt])).toEqual([['reasoning', 0], ['output', 0], ['reasoning', 1]]);
    expect(events('status').filter(e => e.status === 'retry')).toEqual([expect.objectContaining({ messageID: 'a1', attempt: 1 }), expect.objectContaining({ messageID: 'a1', attempt: 1 })]);
  }));

  it.each(['hook', 'event'])('output waiting in the throttle when a retry comes (%s) is dropped, not sent into the new attempt', via => scenario(async (h, events, admit) => {
    await admit(1, 'a1');
    await delta(h, 'reasoning', 'a1'); await delta(h, 'text', 'a1');
    if (via === 'hook') await h.retry({ sessionID: session, agent: 'coordinator', model: MODEL, attempt: 1, retry: true });
    else await h.event('session.retry.scheduled', { sessionID: session, assistantMessageID: 'a1', attempt: 1 }, { seq: 2 });
    await flush();
    expect(events('stream_activity').map(e => e.partType)).toEqual(['reasoning']);
  }));

  it('a late retry or failure of the previous call sends nothing that would hit the new admission', () => scenario(async (h, events, admit) => {
    await admit(1, 'a1');
    await h.event('session.tool.called', { sessionID: session, assistantMessageID: 'a1', id: 'c' }, { seq: 6 });
    await admit(7, 'a2');
    const before = events().length;
    await h.event('session.retry.scheduled', { sessionID: session, assistantMessageID: 'a1', attempt: 2 }, { seq: 3 });
    await settle();
    expect(events()).toHaveLength(before);
    await h.event('session.step.failed', { sessionID: session, assistantMessageID: 'a1', error: { type: 'provider', message: 'x', status: 500 } }, { seq: 4 });
    await settle();
    expect(events().slice(before)).toEqual([expect.objectContaining({ kind: 'message', messageID: 'a1' })]); // Its own fact only, no session_error.
    await delta(h, 'reasoning', 'a2'); await settle();
    expect(events('stream_phase').at(-1)).toMatchObject({ admitNo: 2, attempt: 0 });
    await h.event('session.step.failed', { sessionID: session, assistantMessageID: 'a2', error: { type: 'provider', message: 'x', status: 500 } }, { seq: 9 });
    await settle();
    expect(events('session_error')).toHaveLength(1);
  }));

  it.each(['session.execution.succeeded', 'session.deleted'])('%s clears the identity and the pending timer', type => scenario(async (h, events, admit) => {
    await admit(1, 'a1');
    await delta(h, 'reasoning', 'a1'); await delta(h, 'text', 'a1');
    await h.event(type, { sessionID: session }, { seq: 5 });
    const sent = events('stream_activity').length;
    await flush();
    expect(events('stream_activity')).toHaveLength(sent);
    await delta(h, 'reasoning', 'a1'); await flush();
    expect(events('stream_phase')).toHaveLength(2);
    expect(events('stream_activity').at(-1)).not.toHaveProperty('admitNo');
  }));
});
