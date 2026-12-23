import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ControlService, ROLES, type Role } from '../../apps/launcher/src/control-service.js';
import type { ArtifactPublisher } from '../../apps/launcher/src/artifact-tools.js';
import { LocalPassiveCallbackBackend } from '../../apps/launcher/src/callback-tools.js';
import { startControlRpc } from '../../apps/launcher/src/control-rpc.js';
import { CookieJar, createHttpTools } from '../../apps/launcher/src/http-tools.js';
import { PAGE_BYTES } from '../../apps/launcher/src/intake-tools.js';
import { previewTextOrHex } from '../../apps/launcher/src/preview.js';
import type { PreparedChallenge } from '../../apps/launcher/src/run-prep.js';
import * as workspace from '../../apps/launcher/src/workspace-tools.js';
import {
  WorkspaceRefused, diffWorkspace, listWorkspace, readWorkspace, searchWorkspace, writeWorkspace, type WorkspaceRoots
} from '../../apps/launcher/src/workspace-tools.js';
import type { ToolContent } from '../../apps/opencode-plugin/src/index.js';
import { agentPermission, createPluginHarness, readProductConfig, requiredKeys, ruleEffect, schemaKeys } from './helpers/v2-plugin-test-harness.js';
import { listenHttp, realTempDir, trackedCallbackManager } from './helpers/http-and-callback-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { internalsOf } from './helpers/control-service-internals.js';
import { buildControlService } from './helpers/control-service-harness.js';

// Workspace / intake tool contracts (V17-P6): workspace.read/write/list/search/diff (G-V3), workspace.view plumbing,
// intake challenge.list/read, CAP-2 directory trailing slashes and the MVP-1 preview() prefix-only UTF-8 rule.
// Every case builds its own temporary tree, ControlService and listeners and releases them through its own cleanup
// registry. Synthetic data and loopback only; no model, no container. Fixtures prove engineering plumbing only.

const temp = useTempCleanup();

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

// ---------------------------------------------------------------- workspace tools (G-V3) and workspace.diff

// One fixture tree per case: <base>/ws is the challenge root, <base>/outside holds a file the root must never reach.
let root: string;
let roots: WorkspaceRoots;
let outside: string;

async function workspaceTree(): Promise<void> {
  const base = realTempDir(temp, 'workspace-tools-');
  root = join(base, 'ws');
  outside = join(base, 'outside');
  roots = { materialsDir: join(root,'materials'), workDir: join(root,'work'), publishedDir: join(root,'published') };
  for (const dir of ['materials', 'work', 'published']) await mkdir(join(root, dir), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'SECRET\n');
  await writeFile(join(root, 'materials', 'brief.txt'), 'hello 世界\n');
  await chmod(join(root, 'materials', 'brief.txt'), 0o444);
  await writeFile(join(root, 'published', 'p.txt'), 'published\n');
  await writeFile(join(root, 'work', 'real.txt'), 'real\n');
  await mkdir(join(root, 'work', 'sub'));
  await writeFile(join(root, 'work', 'sub', 'f.txt'), 'sub\n');
}

describe('workspace.diff: saved literal lines only', () => {
  beforeEach(workspaceTree);

  async function diff(a: string, b: string) {
    await writeFile(join(root, 'work', 'diff-a.txt'), a);
    await writeFile(join(root, 'work', 'diff-b.txt'), b);
    return diffWorkspace(roots, { a: 'work/diff-a.txt', b: 'work/diff-b.txt' });
  }

  it('returns additions, removals and changes with original line numbers on both sides', async () => {
    const result = await diff('same\nold.*\nanchor\nremove\nend\n', 'same\nnew.*\nanchor\nend\nadded\n');
    expect(result).toEqual({
      a: 'work/diff-a.txt', b: 'work/diff-b.txt', skipped: [], truncated: false,
      differences: [
        { type: 'changed', a: { line: 2, text: 'old.*\n' }, b: { line: 2, text: 'new.*\n' } },
        { type: 'removed', a: { line: 4, text: 'remove\n' }, b: null },
        { type: 'added', a: null, b: { line: 5, text: 'added\n' } }
      ]
    });
    expect((await diff('a\na\nb\na\n', 'a\nb\na\n')).differences).toEqual([
      { type: 'removed', a: { line: 2, text: 'a\n' }, b: null }
    ]);
  });

  it('handles equal, empty and newline-only differences literally', async () => {
    expect((await diff('界\n', '界\n')).differences).toEqual([]);
    expect((await diff('', '')).differences).toEqual([]);
    expect((await diff('', 'x\n')).differences).toEqual([{ type: 'added', a: null, b: { line: 1, text: 'x\n' } }]);
    expect((await diff('x', '')).differences).toEqual([{ type: 'removed', a: { line: 1, text: 'x' }, b: null }]);
    expect((await diff('x\r\n', 'x\n')).differences).toEqual([
      { type: 'changed', a: { line: 1, text: 'x\r\n' }, b: { line: 1, text: 'x\n' } }
    ]);
    expect((await diff('x\n', 'x')).differences).toEqual([
      { type: 'changed', a: { line: 1, text: 'x\n' }, b: { line: 1, text: 'x' } }
    ]);
  });

  it('caps serialized output at 32768 bytes, including Unicode and long lines', async () => {
    const result = await diff(('界'.repeat(90) + '\n').repeat(300), ('😀'.repeat(90) + '\n').repeat(300));
    expect(result.truncated).toBe(true);
    expect(result.differences.length).toBeGreaterThan(0);
    expect(result.differences.length).toBeLessThan(300);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(32768);
    expect(result.differences[0]).toEqual({ type: 'changed', a: { line: 1, text: '界'.repeat(90) + '\n' }, b: { line: 1, text: '😀'.repeat(90) + '\n' } });
    const nextLine = result.differences.length + 1;
    const next = { type: 'changed', a: { line: nextLine, text: '界'.repeat(90) + '\n' }, b: { line: nextLine, text: '😀'.repeat(90) + '\n' } };
    expect(Buffer.byteLength(JSON.stringify({ ...result, differences: [...result.differences, next] }))).toBeGreaterThan(32768);
    const fits = await diff('a'.repeat(1000), 'b'.repeat(1000));
    expect(fits.truncated).toBe(false);
    const long = await diff('a'.repeat(40000), 'b'.repeat(40000));
    expect(long).toMatchObject({ differences: [], truncated: true });
    expect(Buffer.byteLength(JSON.stringify(long))).toBeLessThanOrEqual(32768);
  });

  it('aligns reordered literal lines without losing either side', async () => {
    expect((await diff('a\nb\nc\n', 'c\na\nb\n')).differences).toEqual([
      { type: 'added', a: null, b: { line: 1, text: 'c\n' } },
      { type: 'removed', a: { line: 3, text: 'c\n' }, b: null }
    ]);
  });

  it('refuses malformed paths, directories, symlinks and escaped roots on either side', async () => {
    await symlink(join(root, 'work', 'real.txt'), join(root, 'work', 'diff-inside-link'));
    await symlink(outside, join(root, 'work', 'diff-outside-link'));
    for (const path of [undefined, null, 1, '', '.', '../outside/secret.txt', 'work/../materials/brief.txt',
      'work//real.txt', 'work/./real.txt', 'work\\real.txt', 'work/real\0.txt', 'real.txt', outside,
      'work', 'materials', 'published', 'work/diff-inside-link', 'work/diff-outside-link/secret.txt']) {
      for (const side of ['a', 'b']) {
        await expect(diffWorkspace(roots, { a: 'work/real.txt', b: 'work/real.txt', [side]: path })).rejects.toBeInstanceOf(WorkspaceRefused);
      }
    }
    await expect(diffWorkspace({ ...roots, workDir: join(root, 'work', 'diff-outside-link') },
      { a: 'work/secret.txt', b: 'materials/brief.txt' })).rejects.toBeInstanceOf(WorkspaceRefused);
  });

  it('reports binary, invalid UTF-8 and oversized inputs as skipped without treating them as equal', async () => {
    for (const [name, bytes, reason] of [
      ['nul', Buffer.from('hello\0'), 'binary'], ['invalid', Buffer.from([255]), 'binary'],
      ['large', Buffer.alloc(1024 * 1024 + 1, 120), 'oversized']
    ] as const) {
      const path = `work/diff-${name}`;
      await writeFile(join(root, path), bytes);
      for (const args of [{ a: path, b: 'work/real.txt' }, { a: 'work/real.txt', b: path }]) {
        expect(await diffWorkspace(roots, args)).toMatchObject({ differences: [], skipped: [{ path, reason }], truncated: false });
      }
    }
    expect((await diff('x'.repeat(1024 * 1024), 'x'.repeat(1024 * 1024))).skipped).toEqual([]);
  });

  it('uses only selected published snapshots when provided, never raw published files', async () => {
    const published = [{ path: 'published/snapshot.bin', bytes: Buffer.from('saved\n') }];
    const result = await diffWorkspace(roots, { a: 'materials/brief.txt', b: 'published/snapshot.bin' }, published);
    expect(result.differences).toEqual([
      { type: 'changed', a: { line: 1, text: 'hello 世界\n' }, b: { line: 1, text: 'saved\n' } }
    ]);
    await expect(diffWorkspace(roots, { a: 'published/p.txt', b: 'work/real.txt' }, published)).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(diffWorkspace(roots, { a: 'work/real.txt', b: 'published/p.txt' }, [])).rejects.toBeInstanceOf(WorkspaceRefused);
    expect((await diffWorkspace(roots, { a: 'published/p.txt', b: 'work/real.txt' })).skipped).toEqual([]);
    expect((await diffWorkspace(roots, { a: 'work/real.txt', b: 'published/binary.bin' },
      [{ path: 'published/binary.bin', bytes: Buffer.from([0]) }])).skipped).toEqual([{ path: 'published/binary.bin', reason: 'binary' }]);
  });

  it('requires two root-qualified paths in the plugin schema', () => {
    const schema = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'x'.repeat(40), tools: ['workspace.diff'] }).schemaOf('workspace.diff');
    expect(schema.safeParse({ a: 'work/before.txt', b: 'published/snapshot.bin' }).success).toBe(true);
    for (const args of [{}, { a: 'work/a' }, { a: '.', b: 'work/b' }, { a: 'a', b: 'work/b' }, { a: 'work/a', b: '/tmp/b' }]) {
      expect(schema.safeParse(args).success).toBe(false);
    }
  });
});

describe('workspace tools (G-V3)', () => {
  beforeEach(workspaceTree);

  it('1 rejects `..`, `./x`, empty segments, absolute paths, backslashes, NUL, and a first segment that is not a root', async () => {
    const cases = ['../materials/brief.txt', 'materials/../brief.txt', './materials/brief.txt', 'materials//brief.txt',
      '/materials/brief.txt', 'materials\\brief.txt', 'materials/brief\0.txt', 'etc/passwd', 'brief.txt', 'work/', ''];
    for (const path of cases) {
      await expect(readWorkspace(roots, { path })).rejects.toBeInstanceOf(WorkspaceRefused);
      await expect(writeWorkspace(roots, { path, content: 'x' })).rejects.toBeInstanceOf(WorkspaceRefused);
    }
    await expect(readWorkspace(roots, { path: 'materials/brief.txt' })).resolves.toMatchObject({ text: 'hello 世界\n' });
  });

  it('2 rejects a symbolic link in the middle or at the end of a path, even when its target is inside the root', async () => {
    await symlink(join(root, 'work', 'real.txt'), join(root, 'work', 'link.txt'));
    await symlink(join(root, 'work', 'sub'), join(root, 'work', 'dirlink'));
    await expect(readWorkspace(roots, { path: 'work/link.txt' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(readWorkspace(roots, { path: 'work/dirlink/f.txt' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(listWorkspace(roots, { path: 'work/dirlink' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(readWorkspace(roots, { path: 'work/sub/f.txt' })).resolves.toMatchObject({ text: 'sub\n' });
  });

  it('3 rejects a symbolic link whose target lies outside the root, for reads, lists, and writes', async () => {
    await symlink(join(outside, 'secret.txt'), join(root, 'work', 'escape.txt'));
    await symlink(outside, join(root, 'work', 'escape-dir'));
    await expect(readWorkspace(roots, { path: 'work/escape.txt' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(readWorkspace(roots, { path: 'work/escape-dir/secret.txt' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(listWorkspace(roots, { path: 'work/escape-dir' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(writeWorkspace(roots, { path: 'work/escape.txt', content: 'changed' })).rejects.toBeInstanceOf(WorkspaceRefused);
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('SECRET\n');
  });

  it('4 refuses writes to materials/ and published/ and leaves those files unchanged in content and sha256', async () => {
    await expect(writeWorkspace(roots, { path: 'work/ok.txt', content: 'ok' })).resolves.toMatchObject({ path: 'work/ok.txt', size: 2 });
    const materials = join(root, 'materials', 'brief.txt');
    const published = join(root, 'published', 'p.txt');
    const before = [sha(await readFile(materials)), sha(await readFile(published))];
    await expect(writeWorkspace(roots, { path: 'materials/brief.txt', content: 'tampered' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(writeWorkspace(roots, { path: 'published/p.txt', content: 'tampered' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(writeWorkspace(roots, { path: 'published/new.txt', content: 'tampered' })).rejects.toBeInstanceOf(WorkspaceRefused);
    expect([sha(await readFile(materials)), sha(await readFile(published))]).toEqual(before);
  });

  it('5 gives materials/ files mode 0444 in the fixture built here, without the intake run preparation', async () => {
    expect((await stat(join(root, 'materials', 'brief.txt'))).mode & 0o777).toBe(0o444);
  });

  it('6 pages reads without splitting a UTF-8 character, and a continuation cursor matches the intake rule', async () => {
    const text = 'a'.repeat(32767) + '界'.repeat(40000);
    await writeFile(join(root, 'work', 'pages.txt'), text);
    let cursor: string | undefined;
    let joined = '';
    let page;
    do {
      page = await readWorkspace(roots, { path: 'work/pages.txt', cursor }) as { text: string; nextCursor: string | null; done: boolean };
      expect(page.text).not.toContain('�');
      joined += page.text;
      cursor = page.nextCursor ?? undefined;
    } while (!page.done);
    expect(joined).toBe(text);
    // Byte 32768 is a continuation byte of the first `界`, so a cursor there must be refused.
    await expect(readWorkspace(roots, { path: 'work/pages.txt', cursor: '32768' })).rejects.toBeInstanceOf(WorkspaceRefused);
  });

  it('7 matches needles literally, so regular-expression metacharacters match only themselves', async () => {
    await writeFile(join(root, 'work', 'regex.txt'), 'a.b*(c\naxb*(c\naaa\n');
    const literal = await searchWorkspace(roots, { path: 'work/regex.txt', needle: 'a.b*(' });
    expect(literal.matches).toEqual([expect.objectContaining({ path: 'work/regex.txt', line: 1 })]);
    const metaOnly = await searchWorkspace(roots, { path: 'work/regex.txt', needle: '.*' });
    expect(metaOnly.matches).toEqual([]);
  });

  it('centers bounded snippets on late hits and reports Unicode character offsets', async () => {
    const lines = [
      '😀'.repeat(250) + 'TARGET' + '界'.repeat(250),
      'TARGET' + 'x'.repeat(300),
      'x'.repeat(300) + 'TARGET\r',
      'x'.repeat(250) + 'TARGET'.repeat(25) + 'x'.repeat(300)
    ];
    await writeFile(join(root, 'work', 'centered.txt'), lines.join('\n'));
    const result = await searchWorkspace(roots, { path: 'work/centered.txt', needle: 'TARGET' });
    expect(result).toMatchObject({ path: 'work/centered.txt', needle: 'TARGET', truncated: false });
    expect(result.matches).toHaveLength(4);
    for (const [index, offset] of [250, 0, 300, 250].entries()) {
      const match = result.matches[index]!;
      expect(match.snippet).toContain('TARGET');
      expect(match).toMatchObject({ line: index + 1, offset, needle: 'TARGET' });
      expect(Array.from(match.snippet)).toHaveLength(200);
      expect(match.snippet).not.toContain('�');
    }
    expect(result.matches[0]!.snippet).toBe('😀'.repeat(97) + 'TARGET' + '界'.repeat(97));
    expect(result.matches[1]!.snippet.startsWith('TARGET')).toBe(true);
    expect(result.matches[2]!.snippet.endsWith('TARGET')).toBe(true);
    const wide = await searchWorkspace(roots, { path: 'work/centered.txt', needle: 'TARGET'.repeat(25) });
    expect(wide.matches[0]!.snippet).toContain('TARGET'.repeat(25));
  });

  it('matches any literal needle and labels one hit per line in needle order', async () => {
    await writeFile(join(root, 'work', 'multi.txt'), 'alpha\nbeta\nbeta alpha\na.b*(\naxb*(\n');
    const result = await searchWorkspace(roots, { path: 'work/multi.txt', needles: ['alpha', 'beta', 'a.b*('] });
    expect(result).toMatchObject({ needles: ['alpha', 'beta', 'a.b*('], truncated: false });
    expect(result.matches).toEqual([
      { path: 'work/multi.txt', line: 1, snippet: 'alpha', offset: 0, needle: 'alpha' },
      { path: 'work/multi.txt', line: 2, snippet: 'beta', offset: 0, needle: 'beta' },
      { path: 'work/multi.txt', line: 3, snippet: 'beta alpha', offset: 5, needle: 'alpha' },
      { path: 'work/multi.txt', line: 4, snippet: 'a.b*(', offset: 0, needle: 'a.b*(' }
    ]);
    const both = await searchWorkspace(roots, { path: 'work/multi.txt', needle: 'missing', needles: ['beta'] });
    expect(both.matches.map(match => match.line)).toEqual([2, 3]);
  });

  it('rejects absent or empty needles and malformed multi-needle inputs', async () => {
    for (const args of [{}, { needle: '' }, { needles: [] }, { needles: [''] }, { needles: ['ok', 1] }, { needles: 'ok' }, { needles: null }]) {
      await expect(searchWorkspace(roots, args)).rejects.toBeInstanceOf(WorkspaceRefused);
    }
    const schema = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'x'.repeat(40), tools: ['workspace.search'] }).schemaOf('workspace.search');
    expect(schema.safeParse({ needle: 'ok' }).success).toBe(true);
    expect(schema.safeParse({ needle: '' }).success).toBe(false);
    expect(schema.safeParse({ needles: ['alpha', 'beta'] }).success).toBe(true);
    for (const needles of [[], [''], ['ok', 1], 'ok', null]) expect(schema.safeParse({ needles }).success).toBe(false);
  });

  it('keeps search match and output-byte limits with truthful truncation', async () => {
    await writeFile(join(root, 'work', 'match-limit.txt'), 'hit\n'.repeat(201));
    const capped = await searchWorkspace(roots, { path: 'work/match-limit.txt', needles: ['hit'] });
    expect(capped.matches).toHaveLength(200);
    expect(capped.truncated).toBe(true);
    expect(capped.coverage).toMatchObject({ filesExamined: 1, stoppedEarly: true, skippedByReason: { binary: 0, oversized: 0 } });
    await writeFile(join(root, 'work', 'match-limit.txt'), 'hit\n'.repeat(200));
    expect((await searchWorkspace(roots, { path: 'work/match-limit.txt', needle: 'hit' })).truncated).toBe(false);
    expect((await searchWorkspace(roots, { path: 'work/match-limit.txt', needle: 'hit' })).coverage.stoppedEarly).toBe(false);
    await writeFile(join(root, 'work', 'byte-limit.txt'), ('界'.repeat(250) + 'hit' + '界'.repeat(250) + '\n').repeat(200));
    const bytes = await searchWorkspace(roots, { path: 'work/byte-limit.txt', needles: ['hit'] });
    expect(bytes.truncated).toBe(true);
    expect(bytes.coverage.stoppedEarly).toBe(true);
    expect(bytes.matches.length).toBeGreaterThan(0);
    expect(bytes.matches.length).toBeLessThan(200);
    expect(bytes.matches.every(match => match.snippet.includes('hit'))).toBe(true);
    const outputBytes = bytes.matches.reduce((sum, match) => sum + Buffer.byteLength(JSON.stringify(match)), 0);
    expect(outputBytes).toBeLessThanOrEqual(32768);
    expect(outputBytes + Buffer.byteLength(JSON.stringify(bytes.matches.at(-1)))).toBeGreaterThan(32768);
  });

  it('preserves root and path scopes, published snapshots, file skipping and symlink refusal', async () => {
    const needle = 'search-scope-marker';
    await mkdir(join(root, 'work', 'search-scope'));
    await writeFile(join(root, 'materials', 'search-scope.txt'), needle);
    await writeFile(join(root, 'published', 'search-scope.txt'), needle);
    await writeFile(join(root, 'work', 'search-scope', 'ok.txt'), needle);
    await writeFile(join(root, 'work', 'search-scope', 'binary.txt'), needle + '\0');
    await writeFile(join(root, 'work', 'search-scope', 'invalid.txt'), Buffer.concat([Buffer.from(needle), Buffer.from([255])]));
    await writeFile(join(root, 'work', 'search-scope', 'large.txt'), needle + 'x'.repeat(1024 * 1024));
    await writeFile(join(root, 'work', 'search-scope', 'boundary.txt'), needle + 'x'.repeat(1024 * 1024 - needle.length));
    await symlink(join(outside, 'secret.txt'), join(root, 'work', 'search-scope', 'link.txt'));
    const scoped = await searchWorkspace(roots, { path: 'work/search-scope', needles: [needle, 'SECRET'] });
    expect(scoped.matches.map(match => match.path)).toEqual(['work/search-scope/boundary.txt', 'work/search-scope/ok.txt']);
    expect(scoped.truncated).toBe(false);
    const coverage = {
      filesExamined: 2, skippedByReason: { binary: 2, oversized: 1 }, stoppedEarly: false,
      skipped: [
        { path: 'work/search-scope/binary.txt', reason: 'binary' },
        { path: 'work/search-scope/invalid.txt', reason: 'binary' },
        { path: 'work/search-scope/large.txt', reason: 'oversized' }
      ],
      skippedPathsOmitted: false
    };
    expect(scoped.coverage).toEqual(coverage);
    const absent = await searchWorkspace(roots, { path: 'work/search-scope', needle: 'no-such-search-coverage-hit' });
    expect(absent).toMatchObject({ matches: [], truncated: false, coverage });
    for (const path of ['materials', 'work', 'published', 'work/search-scope/ok.txt']) {
      const single = await searchWorkspace(roots, { path, needle });
      const multi = await searchWorkspace(roots, { path, needles: [needle] });
      expect(multi.matches).toEqual(single.matches);
      expect(multi.matches.length).toBeGreaterThan(0);
      expect(multi.matches.every(match => match.path.startsWith(path))).toBe(true);
    }
    const all = await searchWorkspace(roots, { needles: [needle] });
    expect(all.matches.map(match => match.path)).toEqual(['materials/search-scope.txt', 'published/search-scope.txt', 'work/search-scope/boundary.txt', 'work/search-scope/ok.txt']);
    const published = [{ path: 'published/snapshot.bin', bytes: Buffer.from(needle) }];
    for (const path of ['published', 'published/snapshot.bin']) {
      expect((await searchWorkspace(roots, { path, needles: [needle] }, published)).matches.map(match => match.path)).toEqual(['published/snapshot.bin']);
    }
    for (const path of ['.', '../outside', 'work/../materials', 'search-scope.txt', outside, 'work/search-scope/link.txt']) {
      await expect(searchWorkspace(roots, { path, needles: [needle] })).rejects.toBeInstanceOf(WorkspaceRefused);
    }
  });

  it.each(['match', 'output'])('reports %s-limit early stop separately from encountered skips', async (limit) => {
    const path = `work/coverage-${limit}`;
    await mkdir(join(root, path));
    await writeFile(join(root, path, 'a.bin'), Buffer.from([0]));
    const line = limit === 'match' ? 'coverage-hit\n' : '界'.repeat(250) + 'coverage-hit' + '界'.repeat(250) + '\n';
    await writeFile(join(root, path, 'b.txt'), line.repeat(201));
    await writeFile(join(root, path, 'c-large.txt'), Buffer.alloc(1024 * 1024 + 1, 120));
    await writeFile(join(root, path, 'd.txt'), 'unexamined');
    const result = await searchWorkspace(roots, { path, needle: 'coverage-hit' });
    expect(result.truncated).toBe(true);
    expect(result.coverage).toEqual({
      filesExamined: 1, skippedByReason: { binary: 1, oversized: 0 }, stoppedEarly: true,
      skipped: [{ path: `${path}/a.bin`, reason: 'binary' }], skippedPathsOmitted: false
    });
  });

  it('bounds skipped paths while retaining full counts and marking omitted entries', async () => {
    const published = Array.from({ length: 25 }, (_, i) => ({ path: `published/skip-${i}.bin`, bytes: Buffer.from([0]) }));
    const exact = await searchWorkspace(roots, { path: 'published', needle: 'absent' }, published.slice(0, 20));
    expect(exact.coverage.skipped).toHaveLength(20);
    expect(exact.coverage.skippedPathsOmitted).toBe(false);
    const overflow = await searchWorkspace(roots, { path: 'published', needle: 'absent' }, published);
    expect(overflow).toMatchObject({ matches: [], truncated: false, coverage: {
      filesExamined: 0, skippedByReason: { binary: 25, oversized: 0 }, stoppedEarly: false, skippedPathsOmitted: true
    } });
    expect(overflow.coverage.skipped).toEqual(published.slice(0, 20).map(({ path }) => ({ path, reason: 'binary' })));
    const longPaths = published.map(({ bytes }, i) => ({ path: `published/${'x'.repeat(3000)}-${i}`, bytes }));
    const long = await searchWorkspace(roots, { path: 'published', needle: 'absent' }, longPaths);
    expect(long.coverage).toMatchObject({
      filesExamined: 0, skippedByReason: { binary: 25, oversized: 0 }, stoppedEarly: false, skippedPathsOmitted: true
    });
    expect(Buffer.byteLength(JSON.stringify(long.coverage))).toBeLessThan(2300);
    const widePaths = published.map(({ bytes }, i) => ({ path: `published/${'x'.repeat(500)}-${i}`, bytes }));
    const wide = await searchWorkspace(roots, { path: 'published', needle: 'absent' }, widePaths);
    expect(wide.coverage.skippedPathsOmitted).toBe(true);
    expect(wide.coverage.skippedByReason).toEqual({ binary: 25, oversized: 0 });
    expect(wide.coverage.skipped.length).toBeGreaterThan(0);
    expect(wide.coverage.skipped.length).toBeLessThan(20);
    expect(Buffer.byteLength(JSON.stringify(wide.coverage.skipped))).toBeLessThanOrEqual(2048);
  });

  it('reports coverage only for the requested published snapshot scope', async () => {
    const published = [
      { path: 'published/text.txt', bytes: Buffer.from('no hit') },
      { path: 'published/binary.bin', bytes: Buffer.from([0]) },
      { path: 'published/large.bin', bytes: Buffer.alloc(1024 * 1024 + 1) }
    ];
    const all = await searchWorkspace(roots, { path: 'published', needle: 'absent' }, published);
    expect(all.coverage).toMatchObject({ filesExamined: 1, skippedByReason: { binary: 1, oversized: 1 }, stoppedEarly: false });
    const single = await searchWorkspace(roots, { path: 'published/binary.bin', needle: 'absent' }, published);
    expect(single.coverage).toEqual({
      filesExamined: 0, skippedByReason: { binary: 1, oversized: 0 }, stoppedEarly: false,
      skipped: [{ path: 'published/binary.bin', reason: 'binary' }], skippedPathsOmitted: false
    });
    const empty = await searchWorkspace(roots, { path: 'published', needle: 'absent' }, []);
    expect(empty.coverage).toEqual({
      filesExamined: 0, skippedByReason: { binary: 0, oversized: 0 }, stoppedEarly: false, skipped: [], skippedPathsOmitted: false
    });
  });

  it('8 marks a list of more than 500 entries as truncated and returns exactly 500 of them', async () => {
    await mkdir(join(root, 'work', 'many'));
    await Promise.all(Array.from({ length: 501 }, (_, i) => writeFile(join(root, 'work', 'many', `f${String(i).padStart(3, '0')}.txt`), '')));
    const listed = await listWorkspace(roots, { path: 'work/many' });
    expect({ count: listed.entries.length, truncated: listed.truncated }).toEqual({ count: 500, truncated: true });
  });

  it('9 refuses a write over 1 MiB and leaves no file or temporary file behind', async () => {
    await expect(writeWorkspace(roots, { path: 'work/big.txt', content: 'a'.repeat(1024 * 1024 + 1) })).rejects.toMatchObject({ code: 'content size' });
    expect((await readdir(join(root, 'work'))).filter(name => name.startsWith('big') || name.endsWith('.tmp'))).toEqual([]);
  });
});

// ---------------------------------------------------------------- CAP-2 directory trailing slashes

// 自主求解能力增強設計 v1（docs/superpowers/specs/2026-12-13-design-v1-autonomous-solving-capability-enhancement.md）
// CAP-2：workspace.list／workspace.search 接受單一尾斜線目錄，檔案工具維持拒絕。
describe('CAP-2 directory tools accept one trailing slash', () => {
  async function fixture() {
    const base = realTempDir(temp, 'cap-v1-ws-');
    const root = join(base, 'ws');
    const roots: WorkspaceRoots = { materialsDir: join(root, 'materials'), workDir: join(root, 'work'), publishedDir: join(root, 'published') };
    for (const dir of ['materials', 'work', 'published']) await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, 'materials', 'brief.txt'), 'synthetic needle in materials\n');
    await writeFile(join(root, 'work', 'real.txt'), 'synthetic needle in work\n');
    await mkdir(join(root, 'work', 'sub'));
    await writeFile(join(root, 'work', 'sub', 'f.txt'), 'synthetic needle in sub\n');
    await writeFile(join(root, 'published', 'p.txt'), 'synthetic needle in published\n');
    await mkdir(join(base, 'linked'));
    await writeFile(join(base, 'linked', 'x.txt'), 'synthetic needle outside\n');
    await symlink(join(base, 'linked'), join(root, 'work', 'dirlink'));
    return roots;
  }
  const refused = expect.objectContaining({ code: 'workspace path' });
  const published = [{ path: 'published/abc.bin', bytes: Buffer.from('synthetic needle in ref\n') }];

  it('lists materials/, work/, work/sub/ and published/ with normalized paths', async () => {
    const roots = await fixture();
    for (const [input, path] of [['materials/', 'materials'], ['work/', 'work'], ['work/sub/', 'work/sub'], ['published/', 'published']]) {
      const slashed = await listWorkspace(roots, { path: input });
      expect(slashed.path, input).toBe(path);
      expect(slashed, input).toEqual(await listWorkspace(roots, { path }));
    }
  });

  it('searches materials/, work/, work/sub/ and published/ with normalized paths', async () => {
    const roots = await fixture();
    for (const [input, path] of [['materials/', 'materials'], ['work/', 'work'], ['work/sub/', 'work/sub'], ['published/', 'published']]) {
      const slashed = await searchWorkspace(roots, { path: input, needle: 'needle' });
      expect(slashed.path, input).toBe(path);
      expect(slashed.matches.length, input).toBeGreaterThan(0);
      expect(slashed, input).toEqual(await searchWorkspace(roots, { path, needle: 'needle' }));
    }
    const refs = await searchWorkspace(roots, { path: 'published/', needle: 'needle' }, published);
    expect(refs.path).toBe('published');
    expect(refs.matches.map(m => m.path)).toEqual(['published/abc.bin']);
  });

  it('refuses //, /, materials//, file trailing slashes, published ref trailing slashes and symlinked dirs', async () => {
    const roots = await fixture();
    for (const path of ['//', '/', 'materials//', 'materials/brief.txt/', 'work/real.txt/', 'work/dirlink/', 'work/dirlink', './', '../', 'work/../', 'other/']) {
      await expect(listWorkspace(roots, { path }), path).rejects.toEqual(refused);
      await expect(searchWorkspace(roots, { path, needle: 'needle' }), path).rejects.toEqual(refused);
    }
    await expect(searchWorkspace(roots, { path: 'published/abc.bin/', needle: 'needle' }, published)).rejects.toEqual(refused);
    await expect(searchWorkspace(roots, { path: 'published/abc.bin', needle: 'needle' }, published)).resolves.toMatchObject({ path: 'published/abc.bin' });
    await expect(searchWorkspace(roots, { path: 'materials/brief.txt', needle: 'needle' })).resolves.toMatchObject({ path: 'materials/brief.txt' });
  });

  it('keeps file tools refusing any trailing slash', async () => {
    const roots = await fixture();
    await expect(readWorkspace(roots, { path: 'work/' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(readWorkspace(roots, { path: 'work/real.txt/' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(writeWorkspace(roots, { path: 'work/', content: 'synthetic' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(writeWorkspace(roots, { path: 'work/new.txt/', content: 'synthetic' })).rejects.toBeInstanceOf(WorkspaceRefused);
  });
});

// ---------------------------------------------------------------- workspace.view

// Valid synthetic 1x1 images, with no challenge answer or model invocation.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const jpeg = Buffer.from('/9j/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD4vooor+Uz/fw//9k=', 'base64');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const workspaceRoles: Role[] = ['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst'];

async function viewFixture() {
  const dir = temp.tempDir('workspace-view-');
  const challenges = await Promise.all(['X', 'Y'].map(async id => {
    const materialsDir = join(dir, id, 'materials');
    await mkdir(materialsDir, { recursive: true });
    await writeFile(join(materialsDir, 'image.bin'), png);
    return { id, title: null, target: null, reachability: null, materials: [], materialsDir };
  }));
  const roles = new Map<string, Role>();
  const client = { session: {
    get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root', agent: roles.get(sessionID) } }),
    children: async () => ({ data: [] }), messages: async () => ({ data: [] }), abort: async () => ({ data: true })
  } };
  const service = buildControlService({ client: client as never, runId: 'view-test', challenges,
    budget: { maxModelCalls: 100, maxObservableTokens: 100000, allowParallelStaticAnalysis: true }, expiresAt: Date.now() + 60000,
    workdir: join(dir, 'opencode'), skillRoot: join(dir, 'skills'), redactions: ['PRIVATE_SENTINEL'] });
  temp.register(() => service.stopAll('test cleanup'));
  service.bindRoot('root');
  let call = 0;
  const exec = (sid: string, name: string, args: object = {}, signal?: AbortSignal) =>
    service.handle(sid, 'tool.execute', { tool: name, args, callID: `c${++call}` }, signal);
  async function bind(role: Role, id = role as string, challenge = 'X', version?: string) {
    roles.set(id, role);
    if (workspaceRoles.includes(role)) await exec('root', 'challenge.assign', { role, challenge, ...(version ? { version } : {}) });
    const callID = `dispatch-${++call}`;
    await service.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: true } });
    await service.handle('root', 'tool.after', { tool: 'task', callID, metadata: { sessionId: id }, output: 'running' });
    await service.handle(id, 'chat.message', { agent: role });
  }
  await bind('domain-solver'); await bind('engineer');
  const roots = { materialsDir: challenges[0]!.materialsDir, workDir: join(dir, 'X/work/domain-solver'), publishedDir: join(dir, 'X/published') };
  async function publish(bytes = png) {
    await exec('domain-solver', 'workspace.write', { path: 'work/image.bin', content: bytes.toString('base64'), encoding: 'base64' });
    return await exec('domain-solver', 'artifact.publish', { source: 'file', path: 'work/image.bin' }) as { ref: string; path: string };
  }
  return { dir, service, exec, bind, roots, publish };
}

type ToolResult = workspace.WorkspaceViewResult;
function expectImage(result: ToolResult, path: string, mime: string, bytes: Buffer) {
  expect(typeof result).toBe('object');
  const value = result;
  expect(JSON.parse(value.output)).toEqual({ path, mime, sha256: digest(bytes), size: bytes.length });
  // V15: host-owned WorkspaceViewResult (no engine type tag); the plugin turns it into a v2 `file` content item.
  expect(value.attachments).toEqual([{ mime, url: `data:${mime};base64,${bytes.toString('base64')}` }]);
  expect(Buffer.from(value.attachments![0]!.url.split(',')[1]!, 'base64')).toEqual(bytes);
}
describe('workspace.view plumbing only (no model visibility or reading claim)', () => {
  it.each([{ bytes: png, mime: 'image/png', name: 'image.jpg' }, { bytes: jpeg, mime: 'image/jpeg', name: 'image.png' }])(
    'detects $mime content independently of extension and preserves exact bytes', async ({ bytes, mime, name }) => {
      const f = await viewFixture();
      await writeFile(join(f.roots.workDir, name), bytes);
      expect(await workspace.viewWorkspace(f.roots, { path: `work/${name}` })).toEqual({ mime, bytes, sha256: digest(bytes), size: bytes.length });
      expectImage(await f.exec('domain-solver', 'workspace.view', { path: `work/${name}` }) as ToolResult, `work/${name}`, mime, bytes);
      const p = await f.publish(bytes);
      expectImage(await f.exec('engineer', 'workspace.view', { path: p.path }) as ToolResult, p.path, mime, bytes);
    }
  );

  it('preserves the structured attachment through real control RPC and plugin execute', async () => {
    const f = await viewFixture();
    const rpc = await startControlRpc((id, op, input, signal) => f.service.handle(id, op, input, signal)); temp.register(rpc.close);
    const plugin = createPluginHarness({ controlUrl: rpc.url, controlToken: rpc.token, tools: ['workspace.view', 'workspace.read'] });
    const args = { path: 'materials/image.bin' };
    const context = { sessionID: 'domain-solver', callID: 'plugin-view', signal: new AbortController().signal };
    await expect(plugin.executeTool('ctf_workspace_view', args, context)).rejects.toThrow('missing trusted call');
    await plugin.toolBefore({ sessionID: 'domain-solver', tool: 'ctf_workspace_view', callID: 'plugin-view', input: args });
    // V15: the host result becomes v2 Tool.Result content: the JSON text, then one `file` item with the exact bytes.
    const viewed = await plugin.executeTool('ctf_workspace_view', args, context);
    expect(viewed.content).toHaveLength(2);
    expectImage({ output: viewed.output, attachments: viewed.content.slice(1).map(c => { const file = c as Extract<ToolContent, { type: 'file' }>; return { mime: file.mime, url: file.uri }; }) }, args.path, 'image/png', png);
    expect(viewed.content[1]).toEqual({ type: 'file', uri: `data:image/png;base64,${png.toString('base64')}`, mime: 'image/png' });
    await expect(plugin.executeTool('ctf_workspace_view', args, context)).rejects.toThrow('missing trusted call');
    // Existing non-image managed results retain their JSON text contract.
    const readArgs = { path: 'materials/image.bin' };
    await plugin.toolBefore({ sessionID: 'domain-solver', tool: 'ctf_workspace_read', callID: 'plugin-read', input: readArgs });
    const read = await plugin.executeTool('ctf_workspace_read', readArgs, { sessionID: 'domain-solver', callID: 'plugin-read' });
    expect(read.content).toEqual([{ type: 'text', text: read.output }]); expect(JSON.parse(read.output)).toMatchObject({ size: png.length });
  });

  it('refuses non-images despite an image suffix and refuses oversized local or fixed bytes', async () => {
    const f = await viewFixture();
    for (const bytes of [Buffer.from('not an image'), Buffer.alloc(0), Buffer.from([0x89, 0x50, 0x4e]), Buffer.from('<svg/>')]) {
      await writeFile(join(f.roots.workDir, 'fake.png'), bytes);
      await expect(f.exec('domain-solver', 'workspace.view', { path: 'work/fake.png' })).rejects.toThrow('denied: image type');
    }
    const large = Buffer.concat([png, Buffer.alloc(1048577 - png.length)]);
    await writeFile(join(f.roots.workDir, 'large'), large);
    await expect(f.exec('domain-solver', 'workspace.view', { path: 'work/large' })).rejects.toThrow('denied: image size');
    await expect(workspace.viewWorkspace(f.roots, { path: 'published/large.bin' }, [{ path: 'published/large.bin', bytes: large }])).rejects.toMatchObject({ code: 'image size' });
  });

  it('bounds base64 inflation at the inclusive 1 MiB source boundary and redacts path metadata', async () => {
    const f = await viewFixture(); const bytes = Buffer.concat([png, Buffer.alloc(1048576 - png.length)]);
    await writeFile(join(f.roots.workDir, 'PRIVATE_SENTINEL.png'), bytes);
    const result = await f.exec('domain-solver', 'workspace.view', { path: 'work/PRIVATE_SENTINEL.png' }) as Exclude<ToolResult, string>;
    expectImage(result, 'work/<redacted>.png', 'image/png', bytes);
    expect(result.output).not.toContain(f.dir);
    expect(result.attachments![0]!.url.length).toBe(22 + 1398104);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1398104 + 4096);
  });

  it('rejects malformed paths, directories, remote/data URLs, symlinks and sibling work access', async () => {
    const f = await viewFixture();
    await writeFile(join(f.dir, 'outside.png'), png);
    await symlink(join(f.dir, 'outside.png'), join(f.roots.workDir, 'escape'));
    await symlink(join(f.roots.materialsDir, 'image.bin'), join(f.roots.workDir, 'inside-link'));
    await symlink(f.roots.materialsDir, join(f.roots.workDir, 'linked-dir'));
    for (const path of [undefined, null, 1, '', '.', 'image.bin', '/tmp/image.png', f.dir,
      '../outside.png', 'work/../engineer/image.bin', 'work//image.bin', 'work/./image.bin', 'work\\image.bin', 'work/a\0.png',
      'work', 'materials', 'published', 'work/escape', 'work/inside-link', 'work/linked-dir/image.bin',
      'https://example.com/image.png', `data:image/png;base64,${png.toString('base64')}`]) {
      await expect(f.exec('domain-solver', 'workspace.view', { path })).rejects.toThrow('denied');
    }
    await expect(workspace.viewWorkspace({ ...f.roots, materialsDir: join(f.roots.workDir, 'linked-dir') }, { path: 'materials/image.bin' })).rejects.toBeInstanceOf(workspace.WorkspaceRefused);
    await expect(f.exec('domain-solver', 'workspace.view', { path: 'materials/image.bin', url: 'https://example.com' })).rejects.toThrow('denied');
  });

  it('uses registered same-run/challenge snapshots and refuses unregistered, tampered or symlinked publications', async () => {
    const f = await viewFixture(); const p = await f.publish();
    await writeFile(join(f.roots.publishedDir, 'unregistered.bin'), png);
    for (const path of ['published/unregistered.bin', 'published/sub/image.bin', 'published/.bin']) {
      await expect(f.exec('engineer', 'workspace.view', { path })).rejects.toThrow('denied');
    }
    await expect(workspace.viewWorkspace(f.roots, { path: 'published/unregistered.bin' }, [])).rejects.toBeInstanceOf(workspace.WorkspaceRefused);
    await f.bind('engineer', 'other', 'Y');
    await expect(f.exec('other', 'workspace.view', { path: p.path })).rejects.toThrow('denied');
    const g = await viewFixture();
    await expect(g.exec('engineer', 'workspace.view', { path: p.path })).rejects.toThrow('denied');
    // Still an image: rejection must come from snapshot integrity, not MIME detection.
    await writeFile(join(f.dir, 'X', p.path), jpeg);
    await expect(f.exec('engineer', 'workspace.view', { path: p.path })).rejects.toThrow('denied');
    await rm(join(f.dir, 'X', p.path));
    await symlink(join(f.roots.materialsDir, 'image.bin'), join(f.dir, 'X', p.path));
    await expect(f.exec('engineer', 'workspace.view', { path: p.path })).rejects.toThrow('denied');
  });

  it('grants exactly the read/search workspace roles in both host gates and role configuration', async () => {
    const f = await viewFixture(); const p = await f.publish();
    const pkg = await f.exec('engineer', 'package.publish', { candidate: { ref: p.ref, start: 0, end: 1 }, files: [], extraction: 'synthetic byte', premises: [] }) as { version: string };
    await f.bind('recon'); await f.bind('static-analyst'); await f.bind('verifier', 'verifier', 'X', pkg.version);
    for (const role of ['intake', 'reference', 'strategy', 'recovery-critic'] as const) await f.bind(role);
    const config = readProductConfig();
    for (const role of ROLES) {
      const id = role === 'coordinator' ? 'root' : role;
      const permission = (tool: string) => agentPermission(config, role, tool);
      expect(permission('ctf_workspace_view') === 'allow').toBe(workspaceRoles.includes(role));
      expect(permission('ctf_workspace_view')).toBe(permission('ctf_workspace_read'));
      expect(permission('ctf_workspace_view')).toBe(permission('ctf_workspace_search'));
      for (const name of ['workspace.read', 'workspace.search', 'workspace.view']) {
        const precheck = f.service.handle(id, 'tool.before', { tool: `ctf_${name.replace('.', '_')}`, callID: `gate-${name}`, args: { path: 'materials/image.bin' } });
        if (workspaceRoles.includes(role)) await expect(precheck).resolves.toMatchObject({ allowed: true });
        else await expect(precheck).rejects.toThrow('denied');
      }
      const call = f.exec(id, 'workspace.view', { path: 'materials/image.bin' });
      if (workspaceRoles.includes(role)) expectImage(await call as ToolResult, 'materials/image.bin', 'image/png', png);
      else await expect(call).rejects.toThrow('denied');
    }
    await f.service.revoke('domain-solver');
    await expect(f.exec('domain-solver', 'workspace.view', { path: p.path })).rejects.toThrow('denied');
    const aborted = new AbortController(); aborted.abort();
    await expect(f.exec('engineer', 'workspace.view', { path: p.path }, aborted.signal)).rejects.toThrow('denied');
  });

  it('does not deliver an attachment if the caller cancels during published snapshot resolution', async () => {
    const f = await viewFixture(); const p = await f.publish(); const abort = new AbortController();
    const publisher = internalsOf(f.service).publications;
    const original = publisher.bytes.bind(publisher);
    publisher.bytes = async (...args: Parameters<ArtifactPublisher['bytes']>) => {
      const fixed = await original(...args);
      abort.abort(); // exact phase: authorized bytes resolved, attachment not yet constructed
      return fixed;
    };
    await expect(f.exec('engineer', 'workspace.view', { path: p.path }, abort.signal)).rejects.toThrow('denied: cancelled');
    expect(f.service.resourceSnapshot().at(-1)).toMatchObject({ tool: 'workspace.view', state: 'settled', result: 'cancelled' });
  });

  it('exposes exactly one required root-qualified path in the plugin schema', () => {
    const plugin = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'x'.repeat(40), tools: ['workspace.view'] });
    expect(schemaKeys('workspace.view')).toEqual(['path']);
    expect(requiredKeys('workspace.view')).toEqual(['path']);
    const schema = plugin.schemaOf('workspace.view');
    expect(schema.safeParse({ path: 'materials/image.bin' }).success).toBe(true);
    for (const path of [undefined, null, '.', 'work', 'file.png', '/tmp/a', 'work/../a', 'work/./a', 'work//a', 'data:image/png;base64,abc', 'https://example.com/a']) {
      expect(schema.safeParse({ path }).success).toBe(false);
    }
  });
});

// ---------------------------------------------------------------- intake tools (challenge.list / challenge.read)

let intakeRoot: string;
let challenges: PreparedChallenge[];
const big = ('行 line of text\n'.repeat(5000)); // multi-byte, well over one page
const binary = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2, 3, 4, 5]);

async function intakeTree(): Promise<void> {
  const root = intakeRoot = realTempDir(temp, 'intake-tools-');
  const dirs: Record<string, Record<string, string | Buffer>> = {
    web: { 'statement.md': 'find the flag\n', 'big.txt': big, 'blob.bin': binary },
    other: { 'statement.md': 'second' }
  };
  challenges = [];
  for (const [id, files] of Object.entries(dirs)) {
    const dir = join(root, id, 'materials');
    await mkdir(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) { await writeFile(join(dir, name), content); await chmod(join(dir, name), 0o444); }
    challenges.push({ id, title: id === 'web' ? 'Web one' : null, target: id === 'web' ? { protocol: 'tcp', host: '127.0.0.1', port: 9 } : null,
      reachability: id === 'web' ? { checkedAt: '2026-10-23T00:00:00.000Z', reachable: true, timeoutMs: 3000 } : null,
      materials: Object.entries(files).map(([name, c]) => ({ name, sha256: sha(c), bytes: Buffer.byteLength(c) })), materialsDir: dir });
  }
  await mkdir(join(root, 'outside'), { recursive: true });
  await writeFile(join(root, 'outside', 'secret.txt'), 'outside');
  await symlink(join(root, 'outside', 'secret.txt'), join(root, 'web', 'materials', 'link-out.txt'));
  await symlink(join(root, 'outside'), join(root, 'web', 'materials', 'dir-link'));
}

function service(roles: Record<string, string> = { kid: 'intake' }) {
  const sessions = Object.fromEntries(Object.entries(roles).map(([id, agent]) => [id, { parentID: 'root', agent }]));
  const client = { session: { get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, ...sessions[sessionID] } }),
    children: async () => ({ data: [] }), messages: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root' ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: s.audit.filter(r => r.op === 'dispatch.register').map(r => { const callID = (r.detail as { callID: string }).callID; return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice(2) } } }; }) }] : [] }), abort: async () => ({ data: true }) } };
  const s = buildControlService({ client: client as never, budget: { maxModelCalls: 10, maxObservableTokens: 1000 }, expiresAt: Date.now() + 60000,
    workdir: '/nonexistent', skillRoot: '/nonexistent', challenges });
  s.bindRoot('root');
  return s;
}
async function bind(s: ControlService, id: string, role: string) {
  if (['recon', 'domain-solver', 'engineer', 'verifier'].includes(role)) await s.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role, challenge: 'web' } });
  await s.handle('root', 'tool.before', { tool: 'task', callID: `c-${id}`, args: { subagent_type: role } });
  await s.handle(id, 'chat.message', { agent: role });
}
const read = (s: ControlService, args: object, who = 'kid') => s.handle(who, 'tool.execute', { tool: 'challenge.read', args });

describe('intake tools: role and challenge limits (criteria 1, 2)', () => {
  beforeEach(intakeTree);

  it('denies non-intake roles at tool.before and, when visibility is wrong, at tool.execute', async () => {
    const s = service({ r: 'recon' });
    await bind(s, 'r', 'recon');
    for (const tool of ['ctf_challenge_list', 'ctf_challenge_read']) await expect(s.handle('r', 'tool.before', { tool, callID: 'x', args: { id: 'web', path: 'statement.md' } })).rejects.toThrow('denied: tool not permitted');
    await expect(s.handle('r', 'tool.execute', { tool: 'challenge.list', args: {} })).rejects.toThrow('denied: tool not permitted');
    await expect(read(s, { id: 'web', path: 'statement.md' }, 'r')).rejects.toThrow('denied: tool not permitted');
    await expect(s.handle('root', 'tool.execute', { tool: 'challenge.list', args: {} })).rejects.toThrow('denied: tool not permitted'); // coordinator
  });
  it('allows intake and refuses a challenge id outside this run in both layers', async () => {
    const s = service();
    await bind(s, 'kid', 'intake');
    await s.handle('kid', 'tool.before', { tool: 'ctf_challenge_list', callID: 'a', args: {} });
    await s.handle('kid', 'tool.before', { tool: 'ctf_challenge_read', callID: 'b', args: { id: 'web', path: 'statement.md' } });
    for (const id of ['nope', '../web', 7, undefined]) {
      await expect(s.handle('kid', 'tool.before', { tool: 'ctf_challenge_read', callID: 'c', args: { id, path: 'statement.md' } })).rejects.toThrow('denied: challenge id');
      await expect(read(s, { id, path: 'statement.md' })).rejects.toThrow('denied: challenge id');
    }
  });
  it('denies solver managed tools to Intake and refuses unknown tools', async () => {
    const s = service();
    await bind(s, 'kid', 'intake');
    await expect(s.handle('kid', 'tool.execute', { tool: 'workspace.read', args: {} })).rejects.toThrow('denied: tool not permitted');
    await expect(s.handle('kid', 'tool.execute', { tool: 'unknown.managed', args: {} })).rejects.toThrow('denied: no managed tools');
  });
});

describe('intake tools: reading (criteria 3, 4)', () => {
  beforeEach(intakeTree);

  it('refuses traversal, absolute paths, symbolic links and writes nothing', async () => {
    const s = service();
    await bind(s, 'kid', 'intake');
    const before = await readdir(join(intakeRoot, 'web', 'materials'));
    for (const path of ['../other/materials/statement.md', '../../outside/secret.txt', '/etc/passwd', join(intakeRoot, 'outside', 'secret.txt'), 'link-out.txt', 'dir-link/secret.txt', 'dir-link', '', '.', 'a//b', 'missing.txt', '..\\x'])
      await expect(read(s, { id: 'web', path })).rejects.toThrow(/^denied: material path$/);
    expect(await readdir(join(intakeRoot, 'web', 'materials'))).toEqual(before);
    expect(sha(await readFile(join(intakeRoot, 'web', 'materials', 'statement.md')))).toBe(challenges[0]!.materials.find(m => m.name === 'statement.md')!.sha256);
  });
  it('returns text verbatim and binary as size and signature', async () => {
    const s = service();
    await bind(s, 'kid', 'intake');
    expect(await read(s, { id: 'web', path: 'statement.md' })).toMatchObject({ text: 'find the flag\n', done: true, nextCursor: null, size: 14 });
    expect(await read(s, { id: 'web', path: 'blob.bin' })).toEqual({ id: 'web', path: 'blob.bin', size: 10, binary: true, signature: '7f454c4600010203' });
  });
  it('pages large text and the cursor chain rebuilds the original', async () => {
    const s = service();
    await bind(s, 'kid', 'intake');
    let text = '', cursor: string | undefined, pages = 0;
    for (;;) {
      const page = await read(s, { id: 'web', path: 'big.txt', ...(cursor ? { cursor } : {}) }) as { text: string; nextCursor: string | null; done: boolean };
      expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(PAGE_BYTES);
      text += page.text; pages++;
      if (page.nextCursor === null) { expect(page.done).toBe(true); break; }
      expect(page.done).toBe(false);
      cursor = page.nextCursor;
    }
    expect(pages).toBeGreaterThan(1);
    expect(text).toBe(big);
    await expect(read(s, { id: 'web', path: 'big.txt', cursor: 'abc' })).rejects.toThrow('denied: cursor');
    await expect(read(s, { id: 'web', path: 'big.txt', cursor: '99999999' })).rejects.toThrow('denied: cursor');
  });
});

describe('intake tools: listing (criterion 5)', () => {
  beforeEach(intakeTree);

  it('lists id, title, target, check time, materials and sha256 without host paths', async () => {
    const s = service();
    await bind(s, 'kid', 'intake');
    const result = await s.handle('kid', 'tool.execute', { tool: 'challenge.list', args: {} }) as { challenges: Array<Record<string, unknown>> };
    expect(result.challenges.map(c => c.id)).toEqual(['web', 'other']);
    expect(result.challenges[0]).toMatchObject({ title: 'Web one', target: { protocol: 'tcp', host: '127.0.0.1', port: 9 }, reachabilityCheckedAt: '2026-10-23T00:00:00.000Z' });
    expect(result.challenges[1]).toMatchObject({ target: '無網路目標', reachabilityCheckedAt: null });
    expect((result.challenges[0]!.materials as Array<{ name: string; sha256: string }>).find(m => m.name === 'big.txt')!.sha256).toBe(sha(big));
    expect(JSON.stringify(result)).not.toContain(intakeRoot);
  });
});

describe('visibility configuration (criterion 6)', () => {
  it('allows the two tools for intake only', async () => {
    const config = readProductConfig(join(__dirname, '..', '..', 'product', 'opencode', 'opencode.json'));
    const tools = ['ctf_challenge_list', 'ctf_challenge_read'];
    for (const tool of tools) expect(config.permissions.some(rule => rule.action === tool)).toBe(false);
    expect(ruleEffect(config.permissions, 'ctf_challenge_list')).toBe('deny');
    let checked = 0;
    for (const [name, agent] of Object.entries(config.agents)) {
      if (agent.permissions === undefined) continue;
      checked++;
      for (const tool of tools) expect(agentPermission(config, name, tool) === 'allow', `${name} ${tool}`).toBe(name === 'intake');
      if (name !== 'intake') expect(agent.permissions[0]).toEqual({ action: '*', resource: '*', effect: 'deny' });
    }
    expect(checked).toBeGreaterThan(1);
  });
});

// ---------------------------------------------------------------- MVP-1 preview() prefix-only UTF-8 (HTTP and callback paths)

describe('MVP-1 §2.2.6: preview() prefix-only UTF-8 displayability', () => {
  it('handles >2 KiB multi-byte boundaries, invalid trailing bytes beyond 2 KiB, real EOF incomplete UTF-8, NUL and empty buffers', async () => {
    const splitBoundary = Buffer.concat([Buffer.alloc(2047, 0x61), Buffer.from('中'), Buffer.alloc(100, 0x62)]);
    expect(previewTextOrHex(splitBoundary)).toBe('a'.repeat(2047));

    const badTail = Buffer.concat([Buffer.alloc(3000, 0x61), Buffer.from([0xff])]);
    expect(previewTextOrHex(badTail)).toBe('a'.repeat(2048));

    const realEofIncomplete = Buffer.concat([Buffer.from('abcdefg'), Buffer.from([0xe4, 0xb8])]);
    expect(previewTextOrHex(realEofIncomplete)).toBe(realEofIncomplete.subarray(0, 8).toString('hex'));

    const nulInPrefix = Buffer.from('abc\0defghijk');
    expect(previewTextOrHex(nulInPrefix)).toBe(nulInPrefix.subarray(0, 8).toString('hex'));

    expect(previewTextOrHex(Buffer.alloc(0))).toBe('empty');
    expect(previewTextOrHex(Buffer.alloc(0), { empty: '' })).toBe('');

    // End-to-end HTTP preview (empty -> '')
    const srv = await listenHttp(temp, (req, res) => {
      if (req.url === '/empty') { res.writeHead(200); res.end(); return; }
      res.writeHead(200);
      res.end(splitBoundary);
    });
    const workDir = temp.tempDir('mvp1-prev-');
    const httpTools = createHttpTools({ target: srv.origin, jar: new CookieJar(), workDir });
    const op = { run: 'r', sessionID: 's', callID: 'p1', signal: new AbortController().signal, deadline: Date.now() + 5000 };
    expect((await httpTools.request({ url: `${srv.origin}/split` }, op)).preview).toBe('a'.repeat(2047));
    expect((await httpTools.request({ url: `${srv.origin}/empty` }, { ...op, callID: 'p2' })).preview).toBe('');

    // End-to-end CallbackManager HTTP preview (empty -> 'empty')
    const cbRoot = temp.tempDir('mvp1-cb-prev-');
    const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1' });
    const manager = trackedCallbackManager(temp, {
      config: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', returnPath: 'verified' },
      backend
    });
    const bind = { run: 'r1', sessionID: 's', role: 'domain-solver', challengeId: 'X', execution: 'e1', callbacksDir: cbRoot, live: () => {} };
    const ch = await manager.create(bind, { protocol: 'http' }) as { channel: string; url: string };
    await fetch(ch.url, { method: 'POST', body: new Uint8Array(splitBoundary) });
    await fetch(ch.url, { method: 'POST', body: '' });
    const polled = await manager.poll(bind, { channel: ch.channel, limit: 10 }, new AbortController().signal) as { events: Array<{ preview: string }> };
    expect(polled.events.map(e => e.preview)).toEqual(['a'.repeat(2047), 'empty']);
  });
});
