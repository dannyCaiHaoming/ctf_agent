import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkspaceRefused, diffWorkspace, listWorkspace, readWorkspace, searchWorkspace, writeWorkspace, type WorkspaceRoots } from '../../apps/launcher/src/workspace-tools.js';
import { realTempDir } from '../helpers/net.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';


// Workspace / intake tool contracts (V17-P6): workspace.read/write/list/search/diff (G-V3), workspace.view plumbing,
// refusal of the retired intake tools, CAP-2 directory trailing slashes and the MVP-1 preview() prefix-only UTF-8 rule.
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
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
