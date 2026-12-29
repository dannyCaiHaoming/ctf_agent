import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  evaluateRule, extractScanObservations, formatSkillRouteInjection, GENERIC_SIGNAL_TERMS, MAX_SKILL_REFERENCE_BYTES,
  SKILL_ROUTE_RULES, SkillRouter, validateSkillRouteRules, type ScanObservation, type SkillRouteMatch, type ToolScanRecord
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
const drainMatches = (router: SkillRouter): SkillRouteMatch[] => {
  const matches: SkillRouteMatch[] = [];
  for (;;) {
    const match = router.drainPending();
    if (!match) return matches;
    matches.push(match);
    router.markInjected(match, 1, `msg-${matches.length}`);
  }
};
const drainAll = (router: SkillRouter): string[] => drainMatches(router).map(match => match.key);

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

  it('respects one reference per turn, three active per challenge, dedupe and loaded-skills sharing', () => {
    const loaded = new Set<string>(['web-exploitation/references/deserialization-and-chains.md']);
    const events: { type: string; data: Record<string, unknown> }[] = [];
    const router = new SkillRouter(loaded, { onEvent: (type, data) => events.push({ type, data }) });
    router.observe([observation('InitialContext lookup; ObjectFactory; HessianProxyFactory; jdbc: url; DataSource')]);
    // 已載入的 reference 不自動注入；drain 取出後尚未 markInjected，不佔名額。
    expect(router.peekPending()?.key).toBe('web-cve-playbook/references/cve-java-jvm.md');
    const drained = router.drainPending()!;
    expect(drained.key).toBe('web-cve-playbook/references/cve-java-jvm.md');
    expect(router.injectedCount).toBe(0);
    expect(router.peekPending()).toBeUndefined();
    expect(router.markInjected(drained, 10, 'msg-loaded')).toEqual({});
    expect(router.injectedCount).toBe(1);

    const unlimited = new SkillRouter(new Set());
    unlimited.observe([observation('Fury ObjectInputStream resolveClass; Files.write(path); ClassLoader loadClass')]);
    expect(drainAll(unlimited)).toEqual([
      'web-exploitation/references/deserialization-and-chains.md',
      'web-cve-playbook/references/cve-java-jvm.md',
      'web-exploitation/references/file-upload-and-path.md'
    ]);
    expect(unlimited.injectedCount).toBe(3);

    // 名額滿後：pending 裡高於最低佔用者（80）的 82 保留下來汰換它；低於的只記 deferred，被汰換者不再自動注入。
    const java = observation('Fury ObjectInputStream; Files.write; WEB-INF ClassLoader');
    const probe = new SkillRouter(new Set());
    probe.observe([java]);
    const [deser, cveJava, upload] = drainMatches(probe);
    events.length = 0;
    const limited = new SkillRouter(new Set(), { onEvent: (type, data) => events.push({ type, data }) });
    limited.observe([java, observation('Next-Action react-server-dom-webpack decodeReply')]);
    for (const match of [deser!, cveJava!, upload!]) limited.markInjected(match, 1, `m-${match.ruleId}`);
    expect(events).toEqual([]);
    const upgrade = limited.drainPending()!;
    expect(upgrade.key).toBe('web-cve-playbook/references/cve-js-node.md');
    expect(limited.markInjected(upgrade, 1, 'm4')).toEqual({ replaced: 'web-exploitation/references/file-upload-and-path.md' });
    expect(limited).toMatchObject({ injectedCount: 3, upgradeCount: 1 });
    limited.observe([observation('jinja2 render_template_string'), java]);
    expect(limited.drainPending()).toBeUndefined();
    expect(events.map(event => [event.type, event.data.item, event.data.reason])).toEqual([
      ['retrieval.defer', 'web-exploitation/references/template-and-expression.md', 'challenge_limit']
    ]);

    // loadedSkills 的 key 是 `${skill}/${file}`；讀 SKILL.md 不影響 reference；標記後 loadedList 包含。
    const manualLoaded = new Set(['recon-investigation/SKILL.md']);
    const manual = new SkillRouter(manualLoaded);
    manual.observe([observation('Next-Action react-server-dom-webpack decodeReply')]);
    expect(drainAll(manual)).toEqual(['web-cve-playbook/references/cve-js-node.md']);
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

  it('keeps eligible pending while filling, upgrades at most twice and lists deferred candidates', () => {
    const loaded = new Set<string>(), deferred: unknown[] = [];
    const router = new SkillRouter(loaded, { onEvent: (type, data) => { if (type === 'retrieval.defer') deferred.push(data.item); } });
    router.observe([observation('union select; jwt.verify')]);
    expect(drainAll(router)).toEqual(['web-exploitation/references/injection-sql-nosql-cmd.md', 'web-exploitation/references/auth-jwt-and-access.md']);
    // 同一次觀察命中高、中、低三規則：注入最高後，仍高於最低名額的保留，其餘立即 defer。
    router.observe([observation('Next-Action react-server-dom-webpack; php://filter; gopher://')]);
    const high = router.drainPending()!;
    expect(router.markInjected(high, 1, 'm3')).toEqual({});
    expect(router.pendingCount).toBe(1);
    expect(deferred).toEqual(['web-exploitation/references/ssrf-and-http-parsing.md']);
    expect(router.markInjected(router.drainPending()!, 1, 'm4')).toEqual({ replaced: 'web-exploitation/references/auth-jwt-and-access.md' });
    router.observe([observation('jinja2 render_template_string')]);
    expect(router.markInjected(router.drainPending()!, 1, 'm5')).toEqual({ replaced: 'web-exploitation/references/injection-sql-nosql-cmd.md' });
    expect(router).toMatchObject({ injectedCount: 3, upgradeCount: 2, pendingCount: 0 });
    // 次數用完後更高 priority 也只記 deferred；被汰換的 key 不再自動注入。
    router.observe([observation('union select; jwt.verify'), observation('Fury ObjectInputStream resolveClass')]);
    expect(router.peekPending()).toBeUndefined();
    expect(deferred).toEqual([
      'web-exploitation/references/ssrf-and-http-parsing.md',
      'web-exploitation/references/deserialization-and-chains.md',
      'web-cve-playbook/references/cve-java-jvm.md'
    ]);
    expect(router.deferredList().map(match => match.key)).toEqual([
      'web-exploitation/references/deserialization-and-chains.md',
      'web-cve-playbook/references/cve-java-jvm.md',
      'web-exploitation/references/ssrf-and-http-parsing.md'
    ]);
    loaded.add('web-exploitation/references/deserialization-and-chains.md');
    expect(router.deferredList(1).map(match => match.key)).toEqual(['web-cve-playbook/references/cve-java-jvm.md']);

    // 同 priority 不汰換。
    const equal = new SkillRouter(new Set());
    equal.observe([observation('Fury ObjectInputStream resolveClass'), observation('Next-Action react-server-dom-webpack decodeReply')]);
    expect(drainAll(equal)).toHaveLength(3);
    equal.observe([observation('parse_headers then unicodedata.normalize')]);
    expect(equal.peekPending()).toBeUndefined();
    expect(equal.upgradeCount).toBe(0);
    // 最低 priority 同分時汰換最早注入者。
    const tie = new SkillRouter(new Set());
    tie.observe([observation('Next-Action react-server-dom-webpack decodeReply')]);
    drainAll(tie);
    tie.observe([observation('parse_headers then unicodedata.normalize')]);
    drainAll(tie);
    tie.observe([observation('Fury ObjectInputStream resolveClass')]);
    expect(tie.markInjected(tie.drainPending()!, 1, 't3')).toEqual({});
    expect(tie.markInjected(tie.drainPending()!, 1, 't4')).toEqual({ replaced: 'web-cve-playbook/references/cve-js-node.md' });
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
});
