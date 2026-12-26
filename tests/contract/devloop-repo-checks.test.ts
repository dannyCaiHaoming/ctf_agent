import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { digestOf, specDigest, Workspace } from '../../scripts/devloop/digest.js';
import { Git } from '../../scripts/devloop/git.js';
import { WorkRecord, type Call } from '../../scripts/devloop/record.js';
import { accepted, at, auditCall, authorization, call, devloop, digest, enter, exposure, FILES, git, h, LEDGER, moved, patch, policy, put, RECORD, record, REPO, repository, review, reviewed, save, SIG, signal, SPEC_PATH, temp, V1, WORKBOOK, WP1, WP2, type Digests, type Event } from './helpers/devloop-repo.js';

// V29 §6.1：需要 Git 的案例（政策版本、驗收綁定、基準與歸屬、曝露與已提交歷史、落地提交、status），全部在臨時倉庫。
// 共用的合成紀錄在 helpers/devloop-repo.ts。

describe('devloop in a repository: policy versions', () => {
  it.each([1, 2])('a call made under a policy of structure %i is not guessed at', schema => {
    const repo = repository(), path = 'scripts/devloop/policy.json', now = readFileSync(join(repo, path), 'utf8');
    const old = JSON.stringify({ ...JSON.parse(now), schema, version: schema, ...(schema === 1 ? { fallback: { levels: ['A', 'B'], from: 'implementAB', to: 'implementFallback' } } : {}) });
    put(repo, path, old); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'old policy');
    put(repo, path, now);
    const { base } = digest(repo);
    accepted(repo, { base, edit: r => { r.calls[1]!.policyDigest = digestOf(JSON.parse(old)); } });
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toEqual(['call_policy_unknown: calls.1', 'implement_stale: calls.1']);
    // 審計呼叫也一樣，即使還沒有收錄。
    accepted(repo, { base, edit: r => { const { seq } = auditCall(r, { policyDigest: digestOf(JSON.parse(old)) }); expect(seq).toBe(3); } });
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toEqual(['call_policy_unknown: calls.2', 'audit_unrecorded: calls.2']);
  });
});

// ---------- 臨時倉庫 ----------

describe('devloop in a repository: acceptance binding', () => {
  it('accepted content stays valid when it is only committed', () => {
    const repo = repository(), r = accepted(repo);
    expect(enter(repo, 'ACCEPTED_OFFLINE')).toEqual({ code: 0, lines: [`pass: ${WP1} ACCEPTED_OFFLINE`] });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'work');
    expect(devloop(repo, 'status').code).toBe(0);
    expect(digest(repo).acceptance).toBe(r.verifications[0]!.digestAfter);
  });

  it.each<[string, (repo: string) => void, string[]]>([
    ['範圍內的檔案', repo => put(repo, WORKBOOK, 'export const a = 3;\n'), []], ['測試設定', repo => put(repo, 'vitest.config.ts', '//\n'), ['scope_changed: vitest.config.ts']],
    ['建置設定', repo => put(repo, 'tsconfig.build.json', '{ }\n'), ['scope_changed: tsconfig.build.json']], ['fixtures', repo => put(repo, 'fixtures/data.txt', 'y\n'), ['scope_changed: fixtures/data.txt']],
    ['文件', repo => put(repo, 'docs/other.md', '改\n'), ['scope_changed: docs/other.md']], ['新增未追蹤測試', repo => put(repo, 'tests/contract/new.test.ts', 'x\n'), ['scope_changed: tests/contract/new.test.ts']],
    ['只改可執行位元', repo => chmodSync(join(repo, WORKBOOK), 0o755), []], ['刪除檔案', repo => rmSync(join(repo, 'docs/other.md')), ['scope_changed: docs/other.md']],
  ])('a later change invalidates it: %s', (_label, change, extra) => {
    const repo = repository();
    accepted(repo);
    change(repo);
    const result = enter(repo, 'ACCEPTED_OFFLINE');
    expect(result.code).toBe(1);
    expect(result.lines).toEqual(expect.arrayContaining([...extra, 'acceptance_stale: verifications.0']));
    expect(devloop(repo, 'status').code).toBe(1);
  });

  it.each<[string, (repo: string) => void]>([
    ['刪除', repo => rmSync(join(repo, 'docs/other.md'))], ['改名', repo => renameSync(join(repo, 'docs/other.md'), join(repo, 'docs/renamed.md'))],
  ])('unstaged, staged and committed give the same digest: %s', (_label, change) => {
    const repo = repository(), full = digest(repo).acceptance;
    change(repo);
    const unstaged = digest(repo).acceptance;
    git(repo, 'add', '-A');
    const staged = digest(repo).acceptance;
    git(repo, 'commit', '-qm', 'change');
    expect([staged, digest(repo).acceptance]).toEqual([unstaged, unstaged]);
    expect(unstaged).not.toBe(full);
    put(repo, 'docs/other.md', '另一份內容\n');
    expect([full, unstaged]).not.toContain(digest(repo).acceptance);
  });

  it('docs/gates counts by path only, work records and ignored files not at all', () => {
    const repo = repository(), before = digest(repo).acceptance;
    put(repo, 'docs/gates/old/evidence.txt', 'other\n'); put(repo, LEDGER, JSON.stringify(signal())); put(repo, '.devloop/x', 'x');
    expect(digest(repo).acceptance).toBe(before);
    put(repo, 'docs/gates/new.txt', 'x\n');
    expect(digest(repo).acceptance).not.toBe(before);
    rmSync(join(repo, 'docs/gates/new.txt'));
    expect(digest(repo).acceptance).toBe(before);
    rmSync(join(repo, 'docs/gates/old/evidence.txt'));
    expect(digest(repo).acceptance).not.toBe(before);
  });

  it('editing the status line or results keeps the audit; editing the rules does not', () => {
    const repo = repository();
    accepted(repo);
    const text = readFileSync(join(repo, SPEC_PATH), 'utf8');
    put(repo, SPEC_PATH, text.replace('定稿。', '已完成。').replace('無。', '通過。'));
    const ready = enter(repo, 'ACCEPTED_OFFLINE').lines.join('\n');
    expect(ready).not.toMatch(/design_audit_invalid|spec_changed/);
    put(repo, SPEC_PATH, text.replace('正文。', '正文！'));
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toEqual(expect.arrayContaining(['spec_changed: spec.digest', 'design_audit_invalid: digest']));
  });

  it('digest prints the values a record needs, also while the record is half written', () => {
    const repo = repository(), r = record('initial');
    put(repo, RECORD, JSON.stringify({ ...r, scope: record('full').scope, spec: { path: SPEC_PATH } }));
    put(repo, '.devloop/WP/body.md', '派單正文');
    const out = digest(repo, WP1, '--body', '.devloop/WP/body.md');
    expect(out).toMatchObject({ spec: specDigest(FILES[SPEC_PATH]!), scope: digestOf(record('full').scope), body: h('派單正文'), policy: digestOf(JSON.parse(readFileSync(join(REPO, 'scripts/devloop/policy.json'), 'utf8'))) });
    expect(out.base).toEqual({ commit: git(repo, 'rev-parse', 'HEAD'), capturedAt: '2026-12-28T00:00:00Z', entries: [] });
    expect(out.design).toBeNull();
    // 填完之後，工具印出的值就是 gate 核對的值。
    const full = accepted(repo);
    expect(digest(repo, WP1).design).toBe(full.audits[0]!.designDigest);
  });
});

describe('devloop in a repository: baseline and ownership', () => {
  /** 開工前已有的別人改動：修改、刪除、只改權限、未追蹤，以及特殊檔名。 */
  function dirty(repo: string): Digests['base'] {
    put(repo, 'docs/other.md', '別人的\n');
    rmSync(join(repo, 'fixtures/data.txt'));
    chmodSync(join(repo, 'vitest.config.ts'), 0o755);
    put(repo, 'docs/新 檔\n案.md', 'x\n');
    return digest(repo).base;
  }
  it('records every earlier change, and leaves them out while they stay the same', () => {
    const repo = repository(), base = dirty(repo);
    expect(base.entries.map(e => [e.path, e.tracked, e.kind, e.executable])).toEqual([['docs/other.md', true, 'file', false], ['docs/新 檔\n案.md', false, 'file', false], ['fixtures/data.txt', true, 'deleted', false], ['vitest.config.ts', true, 'file', true]]);
    accepted(repo, { base });
    expect(enter(repo, 'ACCEPTED_OFFLINE')).toMatchObject({ code: 0 });
    git(repo, 'add', 'docs/新 檔\n案.md');
    expect(enter(repo, 'VERIFY').lines).toEqual([`pass: ${WP1} VERIFY`]);
  });
  it.each<[string, (repo: string) => void, string]>([
    ['同檔再改', repo => put(repo, 'docs/other.md', '又改\n'), 'docs/other.md'], ['還原', repo => put(repo, 'docs/other.md', FILES['docs/other.md']!), 'docs/other.md'],
    ['刪除', repo => rmSync(join(repo, 'docs/other.md')), 'docs/other.md'], ['權限再改', repo => chmodSync(join(repo, 'vitest.config.ts'), 0o644), 'vitest.config.ts'], ['恢復被刪的檔案', repo => put(repo, 'fixtures/data.txt', 'z\n'), 'fixtures/data.txt'],
  ])('an earlier change that moves again has no owner: %s', (_label, change, path) => {
    const repo = repository(), base = dirty(repo);
    accepted(repo, { base });
    change(repo);
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toContain(`baseline_changed: ${path}`);
  });
  it('a rename is a deletion plus an addition, and index flags hide nothing', () => {
    const repo = repository();
    accepted(repo);
    renameSync(join(repo, 'docs/other.md'), join(repo, 'docs/renamed.md'));
    git(repo, 'update-index', '--assume-unchanged', 'vitest.config.ts');
    put(repo, 'vitest.config.ts', '//\n');
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toEqual(expect.arrayContaining(['scope_changed: docs/other.md', 'scope_changed: docs/renamed.md', 'scope_changed: vitest.config.ts']));
  });
  it('filters and line-ending settings do not change what is compared', () => {
    const repo = repository();
    put(repo, '.gitattributes', '* text eol=crlf\n');
    expect(digest(repo).base.entries.map(e => e.path)).toEqual(['.gitattributes']);
  });

  it('content that cannot be pinned fails the command instead of being skipped', () => {
    const fails = (prepare: (repo: string) => void) => { const repo = repository(); prepare(repo); return devloop(repo, 'digest'); };
    expect(fails(repo => symlinkSync('other.md', join(repo, 'docs/link.md')))).toEqual({ code: 2, lines: ['file_symlink: docs/link.md'] });
    expect(fails(repo => symlinkSync('other.md', join(repo, 'docs/gates/link')))).toEqual({ code: 2, lines: ['file_symlink: docs/gates/link'] });
    expect(fails(repo => { renameSync(join(repo, 'fixtures'), join(repo, '.devloop')); symlinkSync('.devloop', join(repo, 'fixtures')); put(repo, '.git/info/exclude', 'fixtures\n'); })).toEqual({ code: 2, lines: ['file_symlink: fixtures/data.txt'] });
    expect(fails(repo => { symlinkSync('other.md', join(repo, 'docs/link.md')); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'link'); rmSync(join(repo, 'docs/link.md')); })).toEqual({ code: 2, lines: ['tree_unsupported: docs/link.md'] });
    expect(fails(repo => { mkdirSync(join(repo, 'nested')); git(join(repo, 'nested'), 'init', '-q'); put(repo, 'nested/a', 'x'); })).toMatchObject({ code: 2, lines: [expect.stringMatching(/^file_special: nested/)] });
  });
  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('unreadable files and names that are not UTF-8 fail too', () => {
    const repo = repository();
    chmodSync(join(repo, 'docs/other.md'), 0);
    expect(devloop(repo, 'digest')).toEqual({ code: 2, lines: ['file_unreadable: docs/other.md'] });
    chmodSync(join(repo, 'docs/other.md'), 0o644);
    writeFileSync(Buffer.concat([Buffer.from(`${repo}/docs/`), Buffer.from([0xff, 0xfe])]), 'x');
    expect(devloop(repo, 'digest')).toEqual({ code: 2, lines: ['path_encoding'] });
  });

  it('a base outside the history, or missing from a shallow clone, never passes', () => {
    const repo = repository();
    git(repo, 'checkout', '-qb', 'side'); git(repo, 'commit', '-q', '--allow-empty', '-m', 'side');
    const side = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'main'); git(repo, 'commit', '-q', '--allow-empty', '-m', 'next');
    const good = digest(repo).base;
    accepted(repo, { base: { ...good, commit: side } });
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toContain('base_invalid: base.commit');
    accepted(repo, { base: { ...good, commit: 'c'.repeat(40) } });
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toContain('history_unavailable: base.commit');

    accepted(repo, { base: { ...good, commit: git(repo, 'rev-parse', 'HEAD~1') } });
    expect(enter(repo, 'ACCEPTED_OFFLINE').code).toBe(0);
    git(repo, 'branch', 'at-base', 'HEAD~1');
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work');
    // 第二份副本查得到基準提交，但中間的歷史被截斷：「不是祖先」在這裡不是確定的答案。
    for (const branches of ['--single-branch', '--no-single-branch']) {
      const clone = join(temp.tempDir('devloop-shallow-'), 'clone');
      git(repo, 'clone', '-q', '--depth', '1', branches, `file://${repo}`, clone);
      expect(enter(clone, 'ACCEPTED_OFFLINE').lines, branches).toContain('history_unavailable: base.commit');
    }
  });

  const pilot = 'tests/contract/stagnation-http-interval.test.ts';
  const denied = `test_removal_needs_b: ${pilot}`;
  it.each([true, false])('C 級單檔原地改寫，試點政策已提交 = %s', committed => {
    const repo = repository(), file = 'scripts/devloop/policy.json', r = record('brief');
    put(repo, pilot, "it('old name', check);\n");
    if (!committed) put(repo, file, JSON.stringify({ ...policy, paths: policy.paths.filter(rule => rule.path !== pilot) }));
    git(repo, 'add', pilot, file); git(repo, 'commit', '-qm', 'pilot base');
    // 已存在於工作區基準的政策改動也不能給試點自行授權。
    if (!committed) put(repo, file, JSON.stringify(policy));
    r.base = digest(repo).base;
    r.scope!.write = [pilot];
    put(repo, LEDGER, JSON.stringify(signal(V1)));
    save(repo, r);
    put(repo, pilot, "it('new name', check);\n");
    if (!committed) {
      expect(enter(repo, 'READY').lines).toEqual([denied]);
      return;
    }
    expect(enter(repo, 'READY')).toEqual({ code: 0, lines: [`pass: ${WP1} READY`] });

    r.scope!.write.push('tests/eval/x.test.ts');
    save(repo, r);
    expect(enter(repo, 'READY').lines).toContain(denied);
    r.scope!.write = [pilot];
    save(repo, r);
    chmodSync(join(repo, pilot), 0o755);
    expect(enter(repo, 'READY').lines).toContain(denied);
    chmodSync(join(repo, pilot), 0o644);
    put(repo, pilot, '  \n');
    expect(enter(repo, 'READY').lines).toContain(denied);
    rmSync(join(repo, pilot));
    expect(enter(repo, 'READY').lines).toContain(denied);
  });

  it.each<[string, (repo: string) => void, string[]]>([
    ['附加一行', repo => put(repo, 'tests/contract/workbook.test.ts', 'zero\none\nhalf\ntwo\nthree\n'), []],
    ['刪除一行', repo => put(repo, 'tests/contract/workbook.test.ts', 'one\n'), ['tests/contract/workbook.test.ts']], ['改寫一行', repo => put(repo, 'tests/eval/x.test.ts', 'one\n2\n'), ['tests/eval/x.test.ts']],
    ['刪除輔助檔', repo => rmSync(join(repo, 'tests/contract/helpers/data.json')), ['tests/contract/helpers/data.json']],
    ['改名', repo => renameSync(join(repo, 'tests/eval/x.test.ts'), join(repo, 'tests/eval/y.test.ts')), ['tests/eval/x.test.ts']],
  ])('level C may add to existing tests but not reduce them: %s', (_label, change, reduced) => {
    const repo = repository(), { base } = digest(repo), r = record('brief');
    change(repo);
    r.base = base;
    r.scope!.write = ['tests/contract/workbook.test.ts', 'tests/contract/helpers/data.json', 'tests/eval/x.test.ts', 'tests/eval/y.test.ts'];
    put(repo, LEDGER, JSON.stringify(signal(V1)));
    save(repo, r);
    expect(enter(repo, 'READY')).toEqual(reduced.length ? { code: 1, lines: reduced.map(path => `test_removal_needs_b: ${path}`) } : { code: 0, lines: [`pass: ${WP1} READY`] });
  });
});

describe('devloop in a repository: exposure and committed history', () => {
  it('a landed package ignores later work, and refuses rewriting what was committed', () => {
    const repo = repository(), r = accepted(repo);
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work');
    r.landed = { commit: git(repo, 'rev-parse', 'HEAD'), at: at(9), verification: 1 };
    r.signals[0]!.patchKeys = ['V3/mine'];
    save(repo, r);
    const mine = { ...patch('V3/mine', 30, 'changes_default', WP1), commits: [r.landed.commit] } as Event;
    put(repo, LEDGER, JSON.stringify(reviewed(V1, mine)));
    put(repo, WORKBOOK, 'export const a = 9;\n'); put(repo, 'newdir/x', 'x\n');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'later');
    expect(enter(repo, 'AWAITING_EXPOSURE')).toEqual({ code: 0, lines: [`pass: ${WP1} AWAITING_EXPOSURE`] });
    expect(enter(repo, 'VERIFY')).toEqual({ code: 1, lines: [`landed_state: ${RECORD}`] });

    save(repo, { ...r, history: r.history.map((x, i) => i === 1 ? { ...x, reason: '改寫' } : x) });
    expect(enter(repo, 'AWAITING_EXPOSURE').lines).toEqual(['append_only: history.1']);
    save(repo, r);
    put(repo, LEDGER, JSON.stringify(reviewed(mine)));
    expect(devloop(repo, 'status').lines).toContain(`錯誤 append_only: ${SIG}.events`);
    rmSync(join(repo, LEDGER));
    expect(devloop(repo, 'status')).toMatchObject({ code: 2 });
  });
});

describe('devloop in a repository: checks that used to be skipped', () => {
  const commit = (repo: string) => { git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work'); return git(repo, 'rev-parse', 'HEAD'); };
  const mineAt = (landed: string) => ({ ...patch('V3/mine', 30, 'changes_default', WP1), commits: [landed] }) as Event;

  it('landed filled in before the acceptance is committed fails gate and status', () => {
    const repo = repository(), r = accepted(repo, { edit: x => { x.history.pop(); x.state = 'VERIFY'; x.verifications[0]!.exitCode = 1; } });
    const head = commit(repo);
    save(repo, { ...r, landed: { commit: head, at: at(20), verification: 1 } });
    const both = ['landed_before_accepted: landed', 'verification_invalid: exitCode'];
    expect(enter(repo, 'ACCEPTED_OFFLINE')).toEqual({ code: 1, lines: both });
    moved(r, 8, 'ACCEPTED_OFFLINE');
    save(repo, { ...r, landed: { commit: head, at: at(20), verification: 1 } });
    const status = devloop(repo, 'status');
    expect(status.code).toBe(1);
    expect(status.lines).toEqual(expect.arrayContaining(both.map(line => `  ${line}`)));
  });

  it('a second exposure needs a second authorization in gate and status', () => {
    const repo = repository(), r = accepted(repo);
    r.landed = { commit: commit(repo), at: at(9), verification: 1 };
    r.signals[0]!.patchKeys = ['V3/mine'];
    r.authorizations = [authorization(r, 'real_run', { consumedAt: at(10) })];
    r.exposures = [{ id: 1, authorization: 1 }];
    put(repo, LEDGER, JSON.stringify(reviewed(V1, mineAt(r.landed.commit), exposure(`${WP1}/exposure-1`, 40, ['V3/mine'], 0, 0))));
    moved(r, 10, 'AWAITING_EXPOSURE', 'EXPOSED', 'AWAITING_EXPOSURE');
    save(repo, r);
    expect(devloop(repo, 'status')).toMatchObject({ code: 0 });
    expect(enter(repo, 'EXPOSED')).toEqual({ code: 1, lines: [`exposure_entry: ${RECORD}`] });
    const second = authorization(r, 'real_run', { id: 2, at: at(11) });
    const next = (authorizationId: number, consumedAt: string | null, entered: boolean) => {
      const x = structuredClone(r);
      x.authorizations.push({ ...second, consumedAt });
      x.exposures.push({ id: 2, authorization: authorizationId });
      if (entered) moved(x, 12, 'EXPOSED');
      save(repo, x);
      return entered ? devloop(repo, 'status') : enter(repo, 'EXPOSED');
    };
    // 沿用第一次的授權，不論寫在進入之前或之後。
    expect(next(1, null, false)).toEqual({ code: 1, lines: [`exposure_authorization: ${RECORD}`] });
    expect(next(1, null, true)).toMatchObject({ code: 2 });
    expect(next(2, null, false)).toEqual({ code: 0, lines: [`pass: ${WP1} EXPOSED`] });
    expect(next(2, null, true)).toMatchObject({ code: 1, lines: expect.arrayContaining(['  authorization_missing: exposures.1']) });
    expect(next(2, at(12), true)).toMatchObject({ code: 0 });

    // 以輸入檔預演：編號由宿主計算，候選紀錄恰有兩筆，檔案不變。
    const rehearse = (authorizationId?: number) => {
      const x = structuredClone(r);
      x.authorizations.push(second);
      save(repo, x);
      put(repo, '.devloop/in.json', JSON.stringify({ to: 'EXPOSED', reason: '合成', ...(authorizationId === undefined ? {} : { authorization: authorizationId }) }));
      const before = readFileSync(join(repo, RECORD), 'utf8'), result = devloop(repo, 'gate', WP1, 'EXPOSED', '--input', '.devloop/in.json');
      expect(readFileSync(join(repo, RECORD), 'utf8')).toBe(before);
      return result;
    };
    expect(rehearse(2)).toEqual({ code: 0, lines: [`pass: ${WP1} EXPOSED`] });
    expect(rehearse(1)).toEqual({ code: 1, lines: [`exposure_authorization: ${RECORD}`] });
    expect(rehearse()).toEqual({ code: 2, lines: ['input_invalid: authorization'] });
  });

  it.each<[string, unknown]>([['缺 events', { ...signal(V1), events: undefined }], ['events 不是陣列', { ...signal(V1), events: {} }], ['不是物件', null]])('a committed ledger that cannot be compared is an error, not an empty one: %s', (_label, broken) => {
    const repo = repository();
    accepted(repo);
    put(repo, LEDGER, JSON.stringify(broken));
    commit(repo);
    put(repo, LEDGER, JSON.stringify(signal(V1)));
    expect(enter(repo, 'ACCEPTED_OFFLINE')).toEqual({ code: 2, lines: [`committed_invalid: ${LEDGER}`] });
    const status = devloop(repo, 'status');
    expect(status.code).toBe(2);
    expect(status.lines.filter(line => line.includes('committed_invalid'))).toEqual([`錯誤 committed_invalid: ${LEDGER}`]);
    expect(status.lines).toContain(`${WP1} ACCEPTED_OFFLINE B`);
  });
});

describe('devloop in a repository: the landed commit is what was accepted', () => {
  const commit = (repo: string, ...paths: string[]) => { git(repo, 'add', ...(paths.length ? paths : ['-A'])); git(repo, 'commit', '-qm', 'work'); return git(repo, 'rev-parse', 'HEAD'); };
  /** 開工前別人的改動：修改、刪除、未追蹤新增，以及只計路徑的目錄。 */
  const dirty = (repo: string) => { put(repo, 'docs/other.md', '別人的\n'); rmSync(join(repo, 'fixtures/data.txt')); put(repo, 'docs/new.md', 'x\n'); put(repo, 'docs/gates/new.txt', 'x\n'); return digest(repo).base; };
  const land = (repo: string, r: WorkRecord, landed: string) => {
    const x = structuredClone(r);
    x.landed = { commit: landed, at: at(9), verification: 1 }; x.signals[0]!.patchKeys = ['V3/mine'];
    save(repo, x);
    put(repo, LEDGER, JSON.stringify(reviewed(V1, { ...patch('V3/mine', 30, 'changes_default', WP1), commits: [landed] } as Event)));
    return enter(repo, 'AWAITING_EXPOSURE').lines;
  };
  const PASS = [`pass: ${WP1} AWAITING_EXPOSURE`], RECORDS = 'docs/superpowers/work';

  it.each<[string, (repo: string) => string]>([
    ['只提交自己的檔案', repo => commit(repo, WORKBOOK, RECORDS)], ['別人的改動已原樣提交', repo => commit(repo)],
    ['分次提交，填最後一個', repo => { commit(repo, RECORDS); commit(repo, 'docs/other.md'); return commit(repo, WORKBOOK); }],
    ['合併提交', repo => { git(repo, 'checkout', '-qb', 'side'); commit(repo, WORKBOOK, RECORDS); git(repo, 'stash', '-qu'); git(repo, 'checkout', '-q', 'main'); git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'side'); return git(repo, 'rev-parse', 'HEAD'); }],
  ])('passes: %s', (_label, change) => {
    const repo = repository(), base = dirty(repo), r = accepted(repo, { base }), landed = change(repo);
    expect(land(repo, r, landed)).toEqual(PASS);
    // 落地後的工作區與這次驗收無關。
    put(repo, WORKBOOK, 'export const a = 9;\n'); put(repo, 'newdir/x', 'x\n');
    expect(enter(repo, 'AWAITING_EXPOSURE').lines).toEqual(PASS);
  });

  it.each<[string, (repo: string) => string, string]>([
    ['較早的祖先', repo => { const earlier = git(repo, 'rev-parse', 'HEAD'); commit(repo); return earlier; }, 'landed.commit'],
    ['漏了已驗收的檔案', repo => commit(repo, RECORDS, 'docs/other.md'), 'landed.commit'], ['多了一個檔案', repo => { put(repo, 'docs/extra.md', 'x\n'); return commit(repo); }, 'landed.commit'],
    ['只差可執行位元', repo => { chmodSync(join(repo, WORKBOOK), 0o755); return commit(repo); }, 'landed.commit'],
    ['基準修改的第三種內容', repo => { put(repo, 'docs/other.md', '第三種\n'); return commit(repo); }, 'docs/other.md'],
    ['基準刪除的第三種內容', repo => { put(repo, 'fixtures/data.txt', '第三種\n'); return commit(repo); }, 'fixtures/data.txt'],
    ['基準未追蹤新增的第三種內容', repo => { put(repo, 'docs/new.md', '第三種\n'); return commit(repo); }, 'docs/new.md'],
  ])('refuses: %s', (_label, change, where) => {
    const repo = repository(), base = dirty(repo), r = accepted(repo, { base }), landed = change(repo);
    expect(land(repo, r, landed)).toEqual([`landed_content: ${where}`]);
  });

  it('a commit that holds a link is not guessed at', () => {
    const repo = repository(), r = accepted(repo);
    symlinkSync('other.md', join(repo, 'docs/link.md'));
    const landed = commit(repo);
    expect(land(repo, r, landed)).toEqual(['tree_unsupported: docs/link.md']);
  });

  it('needs the base commit only when there were earlier changes to account for', () => {
    for (const [earlier, expected] of [[true, ['history_unavailable: base.commit']], [false, PASS]] as const) {
      const repo = repository(), base = earlier ? dirty(repo) : digest(repo).base, r = accepted(repo, { base });
      commit(repo);
      const clone = join(temp.tempDir('devloop-shallow-'), 'clone');
      git(repo, 'clone', '-q', '--depth', '1', `file://${repo}`, clone);
      expect(land(clone, r, git(clone, 'rev-parse', 'HEAD')), String(earlier)).toEqual(expected);
    }
  });
});

describe('devloop in a repository: what status shows', () => {
  it('a fallback that breaks a condition is visible before it runs', () => {
    const repo = repository();
    accepted(repo, { edit: r => {
      r.history = r.history.slice(0, r.history.findIndex(x => x.to === 'IMPLEMENT') + 1); r.state = 'IMPLEMENT'; r.verifications = [];
      Object.assign(r.calls[1]!, { outcome: 'safety_refusal', outcomeEvidence: '供應商政策拒答', termination: 'cancel_confirmed', settings: { switchPrompt: 'accepted', globalConfigChanged: 'no' }, workspace: { before: h('tree-0'), after: h('tree-0'), residue: 'clean' } });
      call(r, { actor: structuredClone(policy.roles.implementFallback) as Call['actor'], fallbackOf: 2, priorOutcomeDisclosed: true, outcome: 'pending', outcomeEvidence: null, endedAt: null, termination: null, settings: { switchPrompt: 'none', globalConfigChanged: 'no' }, workspace: { before: h('tree-0'), after: null, residue: null } });
    } });
    const status = devloop(repo, 'status');
    expect([status.code, status.lines.filter(line => line.startsWith('  '))]).toEqual([1, ['  fallback_invalid: calls.2:F4']]);
  });
  it('a ledger that names a missing package is an error, and one that names a broken record is not reported twice', () => {
    const repo = repository(), line = `錯誤 ledger_orphan: ${SIG}:${WP2}/review-1`;
    put(repo, LEDGER, JSON.stringify(signal(V1, review(`${WP2}/review-1`, 11, WP2, null))));
    expect(devloop(repo, 'status')).toMatchObject({ code: 1, lines: expect.arrayContaining([line]) });
    put(repo, `docs/superpowers/work/${WP2}.json`, '{');
    const broken = devloop(repo, 'status');
    expect([broken.code, broken.lines.includes(line)]).toEqual([2, false]);
  });
  it('changes in the path-only directory are listed without their content', () => {
    const repo = repository(), gone = 'docs/gates/old/evidence.txt';
    const entries = () => digest(repo).base.entries.filter(e => e.path.startsWith('docs/gates/')).map(e => [e.path, e.kind, e.executable, e.oid]);
    put(repo, gone, 'other\n');
    expect(entries()).toEqual([]);
    chmodSync(join(repo, gone), 0o755);
    expect(entries()).toEqual([[gone, 'listed', true, null]]);
    rmSync(join(repo, gone)); put(repo, 'docs/gates/new.txt', 'x\n');
    expect(entries()).toEqual([['docs/gates/new.txt', 'listed', false, null], [gone, 'deleted', false, null]]);
    accepted(repo, { base: { ...digest(repo).base, entries: [] } });
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toEqual(expect.arrayContaining(['scope_changed: docs/gates/new.txt', `scope_changed: ${gone}`]));
    expect(() => new Workspace(repo, new Git(repo)).content(gone)).toThrow('path_only');
  });
});
