import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  evaluateRule, extractScanObservations, formatSkillRouteInjection, GENERIC_SIGNAL_TERMS, MAX_SKILL_REFERENCE_BYTES,
  SKILL_ROUTE_RULES, SkillRouter, validateSkillRouteRules, type ScanObservation, type ToolScanRecord
} from '../../apps/launcher/src/skill-routing.js';
import { listSkills, readSkill } from '../../apps/launcher/src/skills.js';

const PRODUCT = resolve(import.meta.dirname, '../../product');
const SKILLS = join(PRODUCT, 'skills');
const FIXTURE = resolve(import.meta.dirname, '../../fixtures/skill-routing-cases.json');
const LOCAL_NAMES = ['EspressoCoffee', 'Fileury', 'MHGA', 'RustAction', 'Easy_Login', 'ezoj', 'throwback', 'mfw', 'seizurecipher', 'speed-web', 'wee1'];
const FLAG = /\b(?:flag|ctf|picoctf|htb|ductf|uiuctf|csawctf|asis|hitcon|tjctf)\{[^}\r\n]{1,512}\}/i;

const observation = (text: string, tool = 'ctf_workspace_read', toolCallId = 'call-1', path?: string): ScanObservation => ({
  tool, toolCallId, ...(path ? { path } : {}), text
});
const record = (tool: string, value: unknown, args: Record<string, unknown> = {}, toolCallId = 'call-1', isError = false): ToolScanRecord => ({
  tool, toolCallId, args, isError, value
});
const drainAll = (router: SkillRouter): string[] => {
  const keys: string[] = [];
  for (;;) {
    const match = router.drainPending();
    if (!match) return keys;
    keys.push(match.key);
    router.markInjected(match.key, 1, `msg-${keys.length}`);
  }
};

describe('skill route rules and validation', () => {
  it('covers every rule target in the real product skills with files under the size cap', async () => {
    const skills = await listSkills(SKILLS);
    const sizes = new Map<string, number>();
    for (const skill of skills) for (const file of ['SKILL.md', ...skill.references]) sizes.set(`${skill.name}/${file}`, Buffer.byteLength(await readSkill(SKILLS, skill.name, file)));
    expect(() => validateSkillRouteRules(skills, sizes)).not.toThrow();
    for (const rule of SKILL_ROUTE_RULES) {
      expect(skills.find(skill => skill.name === rule.skill)?.references, rule.id).toContain(rule.file);
      expect(sizes.get(`${rule.skill}/${rule.file}`)!, rule.id).toBeLessThanOrEqual(MAX_SKILL_REFERENCE_BYTES);
      expect(rule.file.startsWith('references/')).toBe(true);
    }
    expect(Math.max(...sizes.values())).toBeLessThanOrEqual(MAX_SKILL_REFERENCE_BYTES);
  });

  it('fails fast on missing rule targets, oversized files and invalid rule shapes', async () => {
    const skills = await listSkills(SKILLS);
    expect(() => validateSkillRouteRules([])).toThrow(/unknown skill/);
    const sizes = new Map<string, number>();
    const target = `${SKILL_ROUTE_RULES[0]!.skill}/${SKILL_ROUTE_RULES[0]!.file}`;
    sizes.set(target, MAX_SKILL_REFERENCE_BYTES + 1);
    expect(() => validateSkillRouteRules(skills, sizes)).toThrow(/exceeds/);
    // 規則不得依賴通用低特異性字串單獨觸發，也不能引用不存在的必要 tag。
    expect(SKILL_ROUTE_RULES.every(rule => rule.requiredTagGroups.every(group => group.every(tag => rule.signals.some(signal => signal.tag === tag))))).toBe(true);
    expect(SKILL_ROUTE_RULES.some(rule => rule.id.includes('reverse-binary-static'))).toBe(false);
  });

  it('does not embed local challenge names, flags or endpoints in rules or fixture', () => {
    const rulesText = JSON.stringify(SKILL_ROUTE_RULES), fixtureText = readFileSync(FIXTURE, 'utf8');
    for (const [name, text] of [['rules', rulesText], ['fixture', fixtureText]] as const) {
      expect(FLAG.test(text), name).toBe(false);
      for (const challenge of LOCAL_NAMES) expect(new RegExp(`(?<![A-Za-z0-9_-])${challenge}(?![A-Za-z0-9_-])`, 'i').test(text), `${name}: ${challenge}`).toBe(false);
      expect(text).not.toMatch(/127\.0\.0\.1|localhost|:\/\/[^\s"']*\/(?:flag|admin|login)/i);
    }
    for (const term of ['Content-Length', 'charset', 'utf-8', 'decode(', 'server', 'open(', 'write(', '.jar', 'ELF', 'constructor', 'prototype', 'thenable']) {
      expect(GENERIC_SIGNAL_TERMS.map(t => t.toLowerCase())).toContain(term.toLowerCase());
    }
  });

  it('matches the four core classes with generic fingerprints only', async () => {
    const cases: { id: string; text: string; expected: string[] }[] = [
      {
        id: 'java-filtered', expected: [
          'web-exploitation/references/deserialization-and-chains.md',
          'web-cve-playbook/references/cve-java-jvm.md',
          'web-exploitation/references/file-upload-and-path.md'
        ],
        text: 'Fury serializer with resolveClass filter; Files.write(target, data); WEB-INF/classes; ClassLoader.loadClass(name); disallowed list.'
      },
      {
        id: 'jndi-jdbc-hessian', expected: [
          'web-cve-playbook/references/cve-java-jvm.md',
          'web-exploitation/references/deserialization-and-chains.md'
        ],
        text: 'InitialContext ctx = new InitialContext(); ctx.lookup(name); ObjectFactory factory; HessianProxyFactory proxy; jdbc: url; DataSource source;'
      },
      {
        id: 'rsc-flight', expected: ['web-cve-playbook/references/cve-js-node.md'],
        text: 'Next-Action header; react-server-dom-webpack decodeReply decodeAction _bundlerConfig; next.config.js; _next/static; x-nextjs-cache'
      },
      {
        id: 'http-parser', expected: [
          'web-session-diagnosis/references/input-to-observable-effect.md',
          'web-exploitation/references/file-upload-and-path.md'
        ],
        text: 'def parse_headers(raw): headers=parse_headers(raw); chunked body; length=int(headers["len"]); if not size.isdigit(): unicodedata.normalize("NFKC", size); percent count; hex digits; Path(name).write_text(body); subprocess.run(argv)'
      }
    ];
    for (const testCase of cases) {
      const router = new SkillRouter(new Set());
      router.observe([observation(testCase.text, 'ctf_workspace_read', `call-${testCase.id}`)]);
      expect(drainAll(router), testCase.id).toEqual(testCase.expected);
    }
  });

  it('keeps low-specificity holdout inputs silent', async () => {
    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: { id: string; expectedRefs: string[]; forbiddenRefs: string[]; observations?: ScanObservation[]; scanRecords?: ToolScanRecord[] }[] };
    const holdouts = fixture.cases.filter(item => item.id.startsWith('holdout-'));
    expect(holdouts.length).toBeGreaterThanOrEqual(15);
    for (const item of holdouts) {
      const observations = item.scanRecords ? extractScanObservations(item.scanRecords) : (item.observations ?? []);
      const router = new SkillRouter(new Set());
      router.observe(observations);
      expect(drainAll(router), item.id).toEqual(item.expectedRefs);
    }
    for (const text of [
      'Content-Length: 10\ncharset=utf-8\ndecode(open(write(.jar ELF constructor prototype thenable server',
      'Server: nginx/1.24.0\nContent-Type: text/html; charset=utf-8\n<html>{"ok":true}</html>',
      'next.config.js _next/static x-nextjs-cache x-nextjs-match',
      'const decoder = new TextDecoder("utf-8"); function decode(bytes) { return decoder.decode(bytes); }',
      'from flask import Flask, render_template\napp = Flask(__name__)\nrender_template("index.html", name=request.args.get("name"))',
      'transfer-encoding: chunked\ncontent-type: text/html\n<script>parseInt(x, 16); hex; print(1)</script>',
      'import sys\nprint(int(sys.stdin.readline()))\ndata = s.recv(1024)',
      'function checkInput() {} const fury = 1; const dataSource = {};',
      'Hessian matrix; let $next = 1; let $newName = "x"; spelling; ball.velocity;',
      'const initialContext = { user: null }; const objectFactory = () => ({}); const serializerFactory = createSerializer;',
      'const has = Object.prototype.hasOwnProperty.call(o, k); const copy = Object.assign({}, o);',
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.repeat(512)
    ]) {
      const router = new SkillRouter(new Set());
      router.observe([observation(text)]);
      expect(router.peekPending()).toBeUndefined();
    }
  });

  it('evaluates each required tag group inside one observation and never fabricates combinations across files or turns', () => {
    const router = new SkillRouter(new Set());
    router.observe([observation('Fury serializer and resolveClass filter with disallowed list', 'ctf_workspace_read', 'call-a', 'materials/A.java')]);
    expect(drainAll(router)).toEqual([
      'web-exploitation/references/deserialization-and-chains.md',
      'web-cve-playbook/references/cve-java-jvm.md'
    ]);
    router.observe([observation('Files.write(target, data); WEB-INF/classes; ClassLoader.loadClass(name)', 'ctf_workspace_read', 'call-b', 'materials/B.java')]);
    expect(drainAll(router)).toEqual(['web-exploitation/references/file-upload-and-path.md']);
    // 把寫入與 classpath 拆到不同觀察，不得拼成 write→exec 規則。
    const split = new SkillRouter(new Set());
    split.observe([
      observation('Files.write(target, data)', 'ctf_workspace_read', 'call-c1', 'materials/C1.java'),
      observation('WEB-INF/classes; ClassLoader.loadClass(name)', 'ctf_workspace_read', 'call-c2', 'materials/C2.java')
    ]);
    expect(split.peekPending()).toBeUndefined();
    // 寫入與 exec 分散在不同觀察也不得湊出 user-controlled write→exec 規則。
    const splitExec = new SkillRouter(new Set());
    splitExec.observe([
      observation('Files.write(request.path, headers.body); upload flow', 'ctf_workspace_read', 'call-d1', 'materials/D1.java'),
      observation('subprocess.run(argv)', 'ctf_workspace_read', 'call-d2', 'materials/D2.py')
    ]);
    expect(splitExec.peekPending()).toBeUndefined();
  });

  it('respects one reference per turn, three per challenge, dedupe and loaded-skills sharing', () => {
    const loaded = new Set<string>(['web-exploitation/references/deserialization-and-chains.md']);
    const events: { type: string; data: Record<string, unknown> }[] = [];
    const router = new SkillRouter(loaded, { onEvent: (type, data) => events.push({ type, data }) });
    router.observe([observation('InitialContext lookup; ObjectFactory; HessianProxyFactory; jdbc: url; DataSource')]);
    // 已載入的 reference 不自動注入；drain 取出後尚未 markInjected，不計入每題上限。
    expect(router.peekPending()?.key).toBe('web-cve-playbook/references/cve-java-jvm.md');
    expect(router.drainPending()?.key).toBe('web-cve-playbook/references/cve-java-jvm.md');
    expect(router.injectedCount).toBe(0);
    expect(router.peekPending()).toBeUndefined();
    router.markInjected('web-cve-playbook/references/cve-java-jvm.md', 10, 'msg-loaded');
    expect(router.injectedCount).toBe(1);

    const unlimited = new SkillRouter(new Set());
    unlimited.observe([observation('Fury ObjectInputStream resolveClass; Files.write(path); ClassLoader loadClass')]);
    expect(unlimited.drainPending()?.key).toBe('web-exploitation/references/deserialization-and-chains.md');
    unlimited.markInjected('web-exploitation/references/deserialization-and-chains.md', 10, 'msg-1');
    expect(unlimited.drainPending()?.key).toBe('web-cve-playbook/references/cve-java-jvm.md');
    unlimited.markInjected('web-cve-playbook/references/cve-java-jvm.md', 10, 'msg-2');
    expect(unlimited.drainPending()?.key).toBe('web-exploitation/references/file-upload-and-path.md');
    unlimited.markInjected('web-exploitation/references/file-upload-and-path.md', 10, 'msg-3');
    expect(unlimited.drainPending()).toBeUndefined();
    expect(unlimited.injectedCount).toBe(3);
    // 超過每題上限的新匹配只記 deferred，不注入。
    events.length = 0;
    const limited = new SkillRouter(new Set(), { onEvent: (type, data) => events.push({ type, data }) });
    limited.observe([
      observation('Fury ObjectInputStream; Files.write; WEB-INF ClassLoader'),
      observation('Next-Action react-server-dom-webpack decodeReply')
    ]);
    limited.markInjected('web-exploitation/references/deserialization-and-chains.md', 1, 'm1');
    limited.markInjected('web-cve-playbook/references/cve-java-jvm.md', 1, 'm2');
    limited.markInjected('web-exploitation/references/file-upload-and-path.md', 1, 'm3');
    // 第三份 markInjected 後，剩餘 pending 都被記 challenge_limit。
    expect(events.some(event => event.type === 'retrieval.defer' && event.data.reason === 'challenge_limit')).toBe(true);
    const deferredBefore = events.length;
    limited.observe([observation('jinja2 render_template_string')]);
    expect(limited.drainPending()).toBeUndefined();
    expect(events.length).toBeGreaterThan(deferredBefore);
    expect(events.findLast(event => event.type === 'retrieval.defer')?.data).toMatchObject({ reason: 'challenge_limit' });

    // loadedSkills 的 key 是 `${skill}/${file}`；讀 SKILL.md 不影響 reference；標記後 loadedList 包含。
    const manualLoaded = new Set(['recon-investigation/SKILL.md']);
    const manual = new SkillRouter(manualLoaded);
    manual.observe([observation('Next-Action react-server-dom-webpack decodeReply')]);
    expect(manual.drainPending()?.key).toBe('web-cve-playbook/references/cve-js-node.md');
    manual.markInjected('web-cve-playbook/references/cve-js-node.md', 123, 'msg-skill');
    expect(manual.loadedList()).toEqual(['recon-investigation/SKILL.md', 'web-cve-playbook/references/cve-js-node.md']);
    const preloaded = new SkillRouter(new Set(['web-cve-playbook/references/cve-js-node.md']));
    preloaded.observe([observation('Next-Action react-server-dom-webpack decodeReply')]);
    expect(preloaded.drainPending()).toBeUndefined();
    // 未送出且未 mark 的 pending 在會話結束記 deferred。
    const pendingEvents: { type: string; data: Record<string, unknown> }[] = [];
    const pendingRouter = new SkillRouter(new Set(), { onEvent: (type, data) => pendingEvents.push({ type, data }) });
    pendingRouter.observe([observation('Next-Action react-server-dom-webpack decodeReply')]);
    expect(pendingRouter.peekPending()?.key).toBe('web-cve-playbook/references/cve-js-node.md');
    pendingRouter.deferPending('session_end');
    expect(pendingEvents.find(event => event.type === 'retrieval.defer')?.data).toMatchObject({ item: 'web-cve-playbook/references/cve-js-node.md', reason: 'session_end' });
    expect(pendingRouter.injectedCount).toBe(0);
  });

  it('validates injection preamble, no matched snippet in match, and rule evaluation performance on 32 KiB', () => {
    const rule = SKILL_ROUTE_RULES.find(item => item.id === 'next-rsc-flight')!;
    expect(evaluateRule(rule, 'next.config.js _next/static x-nextjs-cache')?.score ?? 0).toBeLessThan(5);
    expect(evaluateRule(rule, 'Next-Action: abc react-server-dom-webpack')).toMatchObject({ matchedTags: expect.arrayContaining(['rsc-flight']) });
    const injected = formatSkillRouteInjection({ skill: 'web-cve-playbook', file: 'references/cve-js-node.md' }, 'BODY');
    expect(injected).toBe('以下依目前觀察到的技術特徵自動附上，未證實適用；僅為通用方法參考，不是題目事實。\n\n### web-cve-playbook/references/cve-js-node.md\n\nBODY');
    const big = `${'lorem ipsum dolor sit amet '.repeat(1400)}\nNext-Action react-server-dom-webpack`;
    expect(big.length).toBeGreaterThanOrEqual(32 * 1024);
    const router = new SkillRouter(new Set());
    // 預熱後量測平均；每回合只掃一次 32 KiB 觀察，規則用線性 includes。
    for (let i = 0; i < 3; i++) router.observe([observation(big)]);
    const started = performance.now();
    for (let i = 0; i < 20; i++) router.observe([observation(big)]);
    const average = (performance.now() - started) / 20;
    expect(average).toBeLessThan(5);
  });
});

describe('host scan observation whitelist', () => {
  const javaText = 'ObjectInputStream resolveClass disallowed Files.write WEB-INF ClassLoader';
  it('reads only ctf_workspace_read value.text, skips binary pages and model-written files', () => {
    expect(extractScanObservations([record('ctf_workspace_read', { path: 'materials/A.java', size: 10, text: javaText, nextCursor: null, done: true }, { path: 'materials/A.java' })]))
      .toEqual([{ tool: 'ctf_workspace_read', toolCallId: 'call-1', path: 'materials/A.java', text: javaText }]);
    expect(extractScanObservations([record('ctf_workspace_read', { binary: true, signature: '89504e47' }, { path: 'materials/a.png' })])).toEqual([]);
    expect(extractScanObservations([record('ctf_workspace_read', { text: javaText }, { path: 'work/written.java' })], new Set(['work/written.java']))).toEqual([]);
    expect(extractScanObservations([record('ctf_workspace_read', { text: javaText }, { path: 'materials/A.java' }, 'c', true)])).toEqual([]);
  });

  it('searches only matches[].snippet grouped by matches[].path; zero matches never use echoed needles', () => {
    const value = {
      needles: ['ObjectInputStream'], matches: [
        { path: 'materials/A.java', line: 1, snippet: 'ObjectInputStream resolveClass', offset: 0, needle: 'ObjectInputStream' },
        { path: 'materials/A.java', line: 9, snippet: 'Files.write WEB-INF ClassLoader', offset: 0, needle: 'ObjectInputStream' },
        { path: 'work/own.java', line: 1, snippet: 'ObjectInputStream resolveClass Files.write WEB-INF ClassLoader', offset: 0, needle: 'ObjectInputStream' }
      ]
    };
    const observations = extractScanObservations([record('ctf_workspace_search', value, { needle: 'ObjectInputStream' })], new Set(['work/own.java']));
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ tool: 'ctf_workspace_search', path: 'materials/A.java' });
    expect(observations[0]!.text).toContain('ObjectInputStream');
    expect(observations[0]!.text).toContain('Files.write');
    const router = new SkillRouter(new Set());
    router.observe(observations);
    expect(router.peekPending()?.key).toBe('web-exploitation/references/deserialization-and-chains.md');

    // 不同檔案的片段各自評估：A 觸發 Java 反序列化，B 觸發寫入→載入；不得因跨檔累積而產生額外或錯拼的規則。
    const split = { matches: [
      { path: 'materials/A.java', line: 1, snippet: 'ObjectInputStream resolveClass disallowed' },
      { path: 'materials/B.java', line: 1, snippet: 'Files.write WEB-INF ClassLoader' }
    ] };
    const splitRouter = new SkillRouter(new Set());
    splitRouter.observe(extractScanObservations([record('ctf_workspace_search', split)]));
    expect(drainAll(splitRouter)).toEqual([
      'web-exploitation/references/deserialization-and-chains.md',
      'web-cve-playbook/references/cve-java-jvm.md',
      'web-exploitation/references/file-upload-and-path.md'
    ]);

    const empty = { needles: ['ObjectInputStream', 'Fury'], matches: [] };
    expect(extractScanObservations([record('ctf_workspace_search', empty, { needle: 'ObjectInputStream' })])).toEqual([]);
  });

  it('lists only entries[].name and ignores args echo', () => {
    const observations = extractScanObservations([record('ctf_workspace_list', { path: 'materials', entries: [{ name: 'A.java', type: 'file' }, { name: 'B.txt', type: 'file' }] }, { path: 'ObjectInputStream Fury' })]);
    expect(observations).toEqual([{ tool: 'ctf_workspace_list', toolCallId: 'call-1', text: 'A.java\nB.txt' }]);
    expect(observations[0]!.text).not.toContain('ObjectInputStream');
  });

  it('scans job excerpts and tails with encoding decoding, never argv echo', () => {
    const base64 = Buffer.from(javaText).toString('base64');
    const value = { job: 'job-1', state: 'exited', exitCode: 0, excerpts: {
      stdout: { encoding: 'base64', data: base64, tail: { encoding: 'utf8', data: 'tail ObjectInputStream', offset: 1 } },
      stderr: { encoding: 'utf8', data: 'Files.write' }
    } };
    const observations = extractScanObservations([record('ctf_job_run', value, { argv: ['sh', '-c', 'ObjectInputStream resolveClass Files.write WEB-INF ClassLoader'] })]);
    expect(observations).toHaveLength(1);
    expect(observations[0]!.text).toContain('ObjectInputStream resolveClass disallowed');
    expect(observations[0]!.text).toContain('tail ObjectInputStream');
    expect(observations[0]!.text).toContain('Files.write');
    // 只有 argv 含指紋但輸出普通時不產生命中。
    const benign = extractScanObservations([record('ctf_job_run', { job: 'job-2', state: 'exited', exitCode: 0, excerpts: { stdout: { encoding: 'utf8', data: 'ok' }, stderr: { encoding: 'utf8', data: '' } } }, { argv: ['python3', 'ObjectInputStream resolveClass Fury'] })]);
    expect(benign.map(item => item.text).join('\n')).not.toContain('ObjectInputStream');
    // running 也可掃目前摘錄。
    const running = extractScanObservations([record('ctf_job_run', { job: 'job-3', state: 'running', excerpts: { stdout: { encoding: 'utf8', data: 'Files.write WEB-INF' } } })]);
    expect(running[0]!.text).toContain('Files.write');
  });

  it('scans job_read base64 with lossy decode, skips high-NUL binary and never scans args', () => {
    const valid = extractScanObservations([record('ctf_job_read', { data: Buffer.from(javaText).toString('base64') }, { job: 'x' })]);
    expect(valid).toHaveLength(1);
    expect(valid[0]!.text).toContain('ObjectInputStream');
    const lossy = Buffer.concat([Buffer.from('ObjectOutputStream '), Buffer.from([0xff, 0xfe]), Buffer.from(' Files.write')]);
    const lossyObservations = extractScanObservations([record('ctf_job_read', { data: lossy.toString('base64') })]);
    expect(lossyObservations[0]!.text).toContain('\uFFFD');
    expect(lossyObservations[0]!.text).toContain('Files.write');
    const binary = Buffer.concat([Buffer.alloc(100, 0), Buffer.from(javaText)]);
    expect(extractScanObservations([record('ctf_job_read', { data: binary.toString('base64') })])).toEqual([]);
    const benign = extractScanObservations([record('ctf_job_read', { data: Buffer.from('ok').toString('base64') }, { job: 'ObjectInputStream Fury' })]);
    expect(benign[0]!.text).not.toContain('ObjectInputStream');
  });

  it('sanitizes HTTP headers and scans preview only, not bodyPreview or args echo; batch iterates ok:true', () => {
    const secret = 'cookie-value-should-not-appear';
    const request = record('ctf_http_request', {
      status: 200,
      headers: {
        'Content-Type': 'text/plain', 'Server': 'demo', 'X-Powered-By': 'Next.js',
        'Next-Action': 'abc', 'X-Nextjs-Cache': 'HIT',
        'Set-Cookie': `sid=${secret}`, 'Cookie': `sid=${secret}`, 'Authorization': `Bearer ${secret}`,
        'X-Api-Key': secret
      },
      preview: 'body mention react-server-dom-webpack decodeReply',
      bodyPreview: 'ObjectInputStream resolveClass disallowed'
    }, {
      url: 'https://service.example.test/?q=ObjectInputStream', headers: { 'Next-Action': 'echo', Cookie: secret }, body: 'Fury Kryo'
    });
    const observations = extractScanObservations([request]);
    expect(observations).toHaveLength(1);
    expect(observations[0]!.text).toContain('Next-Action: abc');
    expect(observations[0]!.text).toContain('X-Powered-By: Next.js');
    expect(observations[0]!.text).not.toContain(secret);
    expect(observations[0]!.text).not.toContain('ObjectInputStream');
    expect(observations[0]!.text).not.toContain('Fury');
    const router = new SkillRouter(new Set());
    router.observe(observations);
    expect(router.peekPending()?.key).toBe('web-cve-playbook/references/cve-js-node.md');

    const batch = record('ctf_http_batch', {
      results: [
        { ok: true, status: 200, headers: { 'x-powered-by': 'Next.js', 'next-action': 'id' }, preview: 'react-server-dom-webpack' },
        { ok: false, error: 'ObjectInputStream resolveClass disallowed Files.write WEB-INF ClassLoader', transport: { phase: 'connect' } }
      ]
    }, { requests: [{ url: 'https://service.example.test/x' }] });
    const batchObservations = extractScanObservations([batch]);
    expect(batchObservations).toHaveLength(1);
    expect(batchObservations[0]!.text).toContain('react-server-dom-webpack');
    expect(extractScanObservations([record('ctf_callback_poll', { events: [{ body: javaText }] }, {})])).toEqual([]);
  });

  it('caps each observation at 32,768 chars and still matches a fingerprint late in a page', () => {
    const filler = 'a'.repeat(32_000);
    const page = `${filler}Next-Action react-server-dom-webpack decodeReply`;
    const observations = extractScanObservations([record('ctf_workspace_read', { path: 'materials/page.txt', text: page })]);
    expect(observations[0]!.text.length).toBeLessThanOrEqual(32_768);
    expect(observations[0]!.text).toContain('Next-Action');
    const router = new SkillRouter(new Set());
    router.observe(observations);
    expect(router.peekPending()?.key).toBe('web-cve-playbook/references/cve-js-node.md');
    const tooFar = `${'a'.repeat(32_768)}Next-Action react-server-dom-webpack`;
    const capped = extractScanObservations([record('ctf_workspace_read', { path: 'materials/page.txt', text: tooFar })]);
    expect(capped[0]!.text.length).toBe(32_768);
  });

  it('reads only host-fixed fields of ctf_callback_create; poll, failed and malformed results stay out', () => {
    const created = record('ctf_callback_create', {
      channel: 'channel-uuid-1', protocol: 'http', url: 'url-should-not-appear', host: 'host-should-not-appear', port: 9,
      returnPath: 'verified', untrusted: true, notice: 'notice-should-not-appear', token: 'token-should-not-appear'
    }, { protocol: 'http', label: 'label-should-not-appear ObjectInputStream Fury' });
    expect(extractScanObservations([created])).toEqual([{ tool: 'ctf_callback_create', toolCallId: 'call-1', text: 'ctf_callback_create protocol=http returnPath=verified' }]);
    // 沒有 returnPath 時以 unknown 表示；TCP 通道同樣只取固定欄位。
    expect(extractScanObservations([record('ctf_callback_create', { channel: 'channel-uuid-2', protocol: 'tcp', host: 'host-should-not-appear', port: 9 })])[0]!.text)
      .toBe('ctf_callback_create protocol=tcp returnPath=unknown');
    for (const value of [
      { protocol: 'http', returnPath: 'verified' },
      { channel: 'channel-uuid-3', protocol: 'ftp', returnPath: 'verified' },
      'ctf_callback_create protocol=http returnPath=verified'
    ]) expect(extractScanObservations([record('ctf_callback_create', value)])).toEqual([]);
    expect(extractScanObservations([record('ctf_callback_create', { channel: 'channel-uuid-4', protocol: 'http' }, {}, 'c', true)])).toEqual([]);
    expect(extractScanObservations([record('ctf_callback_poll', { channel: 'channel-uuid-1', events: [{ body: javaText }], totalEvents: 1 }, { channel: 'channel-uuid-1' })])).toEqual([]);

    const router = new SkillRouter(new Set());
    router.observe(extractScanObservations([created]));
    expect(router.peekPending()?.key).toBe('web-exploitation/references/post-rce-and-host-boundary.md');
  });
});

describe('gap-fill route rules: callback exfil, race condition and JVM file-write exec', () => {
  const NEW_RULE_IDS = ['callback-exfil-and-flag-enum', 'race-condition-exploit', 'jvm-file-write-exec'];
  const newRules = () => NEW_RULE_IDS.map(id => SKILL_ROUTE_RULES.find(rule => rule.id === id)!);
  const silent = (text: string) => newRules().every(rule => evaluateRule(rule, text) === undefined);

  it('routes each new fingerprint to its own reference', () => {
    const cases: { id: string; text: string; expected: string }[] = [
      { id: 'callback-clue', text: 'oob exfil via dnslog', expected: 'web-exploitation/references/post-rce-and-host-boundary.md' },
      { id: 'callback-combo', text: 'callback_url = base; curl "$callback_url" -d @payload', expected: 'web-exploitation/references/post-rce-and-host-boundary.md' },
      { id: 'race-explicit', text: 'race condition in coupon redeem flow', expected: 'web-exploitation/references/race-condition.md' },
      { id: 'race-combo', text: 'asyncio.gather(*tasks) around the balance check', expected: 'web-exploitation/references/race-condition.md' },
      { id: 'jvm-write-jar', text: 'FileOutputStream out = new FileOutputStream(jar); JarFile jar = new JarFile(path);', expected: 'web-exploitation/references/file-write-to-exec.md' },
      { id: 'jvm-write-static', text: 'Files.write(Paths.get("x"), data); static { init(); }', expected: 'web-exploitation/references/file-write-to-exec.md' },
      { id: 'jvm-jar-cache', text: 'JarFile jar; URLClassLoader loader; NoClassDefFoundError after jar 覆寫', expected: 'web-exploitation/references/file-write-to-exec.md' }
    ];
    for (const testCase of cases) {
      const router = new SkillRouter(new Set());
      router.observe([observation(testCase.text)]);
      expect(drainAll(router), testCase.id).toEqual([testCase.expected]);
    }
  });

  it('keeps audit negative cases and every holdout observation silent for the three new rules', () => {
    for (const text of [
      // 審計吸收：serializable／synchronized 與單獨的 transfer 不得湊成並發線索。
      'class Account implements Serializable { long balance; }',
      'transfer-encoding: chunked\nclass A implements Serializable {}',
      'const metadata = { jwks_uri: "/keys", redirect_uri: "/callback" };',
      '本系統支援併發處理', '並發量很大', 'await Promise.all(tasks)',
      'account.balance -= amount', 'coupon code applied',
      // 單一寫入呼叫、單一 classpath 目標或單一 static 區塊都不足以判定寫檔升級。
      'Files.write(path, bytes)', 'WEB-INF/classes; ClassLoader.loadClass(name)', 'static { init(); }',
      'function saveUpload(file, uploadPath) { writeFileSync(uploadPath, file.bytes); }',
      "import { writeFileSync } from 'node:fs'; execFileSync('tsc'); writeFileSync('dist/app.js', 'x');",
      'const callback_url = "/cb"', 'curl --silent "$target" -o out.bin', 'import urllib.request', "await fetch('/api/items')"
    ]) expect(silent(text), text).toBe(true);

    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: { id: string; observations?: ScanObservation[]; scanRecords?: ToolScanRecord[] }[] };
    const holdouts = fixture.cases.filter(item => item.id.startsWith('holdout-'));
    expect(holdouts.length).toBeGreaterThanOrEqual(15);
    for (const item of holdouts) {
      for (const seen of item.scanRecords ? extractScanObservations(item.scanRecords) : (item.observations ?? [])) {
        expect(silent(seen.text), `${item.id}: ${seen.text.slice(0, 48)}`).toBe(true);
      }
    }
  });
});

describe('gap-fill-2 route rules: auth flows and business logic', () => {
  const NEW_RULE_IDS = ['auth-account-takeover', 'business-logic-workflow'];
  const newRules = () => NEW_RULE_IDS.map(id => SKILL_ROUTE_RULES.find(rule => rule.id === id)!);
  const silent = (text: string) => newRules().every(rule => evaluateRule(rule, text) === undefined);

  it('routes each new fingerprint to its own reference', () => {
    const cases: { id: string; text: string; ruleId: string; expected: string; tags: string[] }[] = [
      {
        id: 'auth-reset-token', ruleId: 'auth-account-takeover', expected: 'web-exploitation/references/auth-and-account-flows.md',
        tags: ['auth-flow-explicit'],
        text: 'def reset_password(token):\n    user = User.query.filter_by(reset_token=token).first()\n    return user'
      },
      {
        id: 'auth-429-retry-after-login', ruleId: 'auth-account-takeover', expected: 'web-exploitation/references/auth-and-account-flows.md',
        tags: ['auth-surface-hint', 'auth-mechanism-context'],
        text: 'HTTP/1.1 429 Too Many Requests\nRetry-After: 60\nContent-Type: application/json\n\n{"error":"too many requests","detail":"POST /login throttled"}'
      },
      {
        id: 'auth-mfa-otp-login', ruleId: 'auth-account-takeover', expected: 'web-exploitation/references/auth-and-account-flows.md',
        tags: ['auth-flow-explicit', 'auth-mechanism-context'],
        text: 'if not verify_otp(user, otp_code):\n    return "mfa required"\nlogin_user(user)'
      },
      {
        id: 'auth-lockout-counters', ruleId: 'auth-account-takeover', expected: 'web-exploitation/references/auth-and-account-flows.md',
        tags: ['auth-flow-explicit'],
        text: 'if failed_attempts >= max_attempts:\n    account_locked = True'
      },
      {
        id: 'bizlogic-apply-coupon', ruleId: 'business-logic-workflow', expected: 'web-exploitation/references/business-logic-flaws.md',
        tags: ['bizlogic-explicit'],
        text: 'cart = apply_coupon(cart, promo_code)'
      },
      {
        id: 'bizlogic-wallet-quantity', ruleId: 'business-logic-workflow', expected: 'web-exploitation/references/business-logic-flaws.md',
        tags: ['bizlogic-domain-entity', 'bizlogic-invariant-check'],
        text: 'if wallet_balance < quantity * unit_price:\n    return {"error": "insufficient balance"}'
      },
      {
        id: 'bizlogic-order-step', ruleId: 'business-logic-workflow', expected: 'web-exploitation/references/business-logic-flaws.md',
        tags: ['bizlogic-domain-entity', 'bizlogic-invariant-check'],
        text: 'if order_status != "paid" and current_step < 3:\n    reject()'
      },
      {
        id: 'bizlogic-state-machine', ruleId: 'business-logic-workflow', expected: 'web-exploitation/references/business-logic-flaws.md',
        tags: ['bizlogic-explicit'],
        text: '// business logic: the state machine lets the payment step be skipped'
      }
    ];
    for (const testCase of cases) {
      const rule = SKILL_ROUTE_RULES.find(item => item.id === testCase.ruleId)!;
      expect(rule, testCase.id).toMatchObject({ skill: 'web-exploitation', priority: 63, minScore: 5, minDistinctSignals: 1 });
      expect(`${rule.skill}/${rule.file}`, testCase.id).toBe(testCase.expected);
      const evaluation = evaluateRule(rule, testCase.text);
      expect(evaluation, testCase.id).toBeDefined();
      expect(evaluation!.score, testCase.id).toBeGreaterThanOrEqual(5);
      expect(evaluation!.matchedTags, testCase.id).toEqual(expect.arrayContaining(testCase.tags));
      const router = new SkillRouter(new Set());
      router.observe([observation(testCase.text)]);
      expect(drainAll(router), testCase.id).toContain(testCase.expected);
    }
  });

  it('orders same-priority same-score matches by rule id', () => {
    const text = 'const doc = \'<!ENTITY xxe SYSTEM "file://local.dtd">\'; // business logic state machine';
    const business = evaluateRule(SKILL_ROUTE_RULES.find(rule => rule.id === 'business-logic-workflow')!, text);
    const xxe = evaluateRule(SKILL_ROUTE_RULES.find(rule => rule.id === 'xxe-xml')!, text);
    expect(business?.score).toBe(5);
    expect(xxe?.score).toBe(5);
    const router = new SkillRouter(new Set());
    router.observe([observation(text)]);
    expect(drainAll(router)).toEqual([
      'web-exploitation/references/business-logic-flaws.md',
      'web-exploitation/references/xxe-and-xml-parsers.md'
    ]);
  });

  it('keeps audit negative cases and every holdout observation silent for the two new rules', () => {
    for (const text of [
      // 一般登入表單：只有強語境（login）與弱語境（password），缺必要組且分數不足。
      '<form action="/login" method="post">\n  <input name="username">\n  <input name="password" type="password">\n</form>',
      // 無認證語境的速率限制標頭：只命中表面線索。
      'HTTP/1.1 429 Too Many Requests\nRetry-After: 60\nContent-Type: application/json\n\n{"detail":"slow down"}',
      'HTTP/1.1 200 OK\nX-RateLimit-Limit: 1000\nX-RateLimit-Remaining: 0\nContent-Type: application/json\n\n{"items":[{"id":1,"name":"widget"}]}',
      // 表面線索只配弱語境（session／password）：3 + 1 = 4。
      'HTTP/1.1 429 Too Many Requests\nRetry-After: 60\n\n{"detail":"session expired"}',
      'HTTP/1.1 429 Too Many Requests\nRetry-After: 60\n\n{"detail":"password is required for this operation"}',
      'X-RateLimit-Limit: 100\nX-RateLimit-Remaining: 0\n\n{"session":"abc"}',
      'from flask import Flask, session\nfrom flask_limiter import Limiter\nfrom flask_limiter.util import get_remote_address\napp = Flask(__name__)\nratelimiter = Limiter(get_remote_address, app=app, default_limits=["200 per day", "50 per hour"])\n@app.post("/api/items")\n@ratelimiter.limit("10 per minute")\ndef create_item():\n    session["last_item"] = "x"\n    return {"ok": True}',
      // 詞界：user_login／mfa_required 這類識別字不算強語境。
      'Retry-After: 60\n{"detail":"user_login throttled"}',
      'Retry-After: 60\n{"detail":"mfa_required"}',
      // 一般商品 JSON：只有不變量檢查與弱不變量詞，缺必要組。
      '{"items":[{"id":1,"name":"widget","price":10,"quantity":2,"discount":0,"balance":0}]}',
      '{"wallet_balance": 100, "amount": 25}',
      // 單獨的結帳連結或購物車欄位：沒有任何不變量檢查。
      '<a href="/checkout">Proceed</a>',
      '<a href="/cart">cart_items</a>',
      // 開發與運維文本：git checkout、核准環境、價目表與負載平衡。
      'git checkout main\n# verified by CI; approved by review; see docs/price-list.md',
      'git checkout "$CI_COMMIT_REF_NAME"\nenvironment: approved',
      'checkout the branch; the load balancer spreads balance traffic across nodes',
      'GET /oauth/authorize?client_id=app&verified=true\n<a href="/checkout">Buy</a>',
      // 第一輪競態樣本與 callback 欄位：只含裸詞 balance／redeem／verified。
      'race condition in coupon redeem flow',
      'asyncio.gather(*tasks) around the balance check',
      'TOCTOU: race condition between balance check and coupon redeem',
      'ctf_callback_create protocol=http returnPath=verified',
      'class Account implements Serializable { long balance; }',
      'account.balance -= amount',
      'coupon code applied',
      // JWT／OAuth 樣本不帶任何認證流程指紋。
      'const token = req.headers.authorization;\nconst claims = jwt.verify(token, publicKey);\nconst metadata = { jwks_uri: "/keys", redirect_uri: "/callback" };\n'
    ]) expect(silent(text), text).toBe(true);

    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: { id: string; observations?: ScanObservation[]; scanRecords?: ToolScanRecord[] }[] };
    const holdouts = fixture.cases.filter(item => item.id.startsWith('holdout-'));
    expect(holdouts.length).toBeGreaterThanOrEqual(15);
    for (const item of holdouts) {
      for (const seen of item.scanRecords ? extractScanObservations(item.scanRecords) : (item.observations ?? [])) {
        expect(silent(seen.text), `${item.id}: ${seen.text.slice(0, 48)}`).toBe(true);
      }
    }
  });
});
