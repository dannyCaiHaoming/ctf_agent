import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTEXT_INDEX_MAX_BYTES, RunContextIndex, type ContextIndexRecord } from '../../apps/launcher/src/context-index.js';
import { extractScanObservations, SkillRouter } from '../../apps/launcher/src/skill-routing.js';
import { CONTEXT_INDEX_NAME, CONTEXT_INDEX_PATH, LIST_LIMIT, listWorkspace, readWorkspace, searchWorkspace } from '../../apps/launcher/src/workspace-tools.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup();
const record = (tool: string, args: Record<string, unknown>, value: unknown, isError = false): ContextIndexRecord => ({ tool, args, value, isError });
const readRecord = (path: string, size = 1, nextCursor: string | null = null) =>
  record('ctf_workspace_read', { path }, { path, size, text: 'x', nextCursor, done: nextCursor === null });

describe('RunContextIndex', () => {
  it('只留回查欄位；label 由安全原始欄位重建，先去敏再截斷，job 狀態取最後觀察值', async () => {
    const directory = temp.tempDir('context-index-'), secret = 'S3CRET-VALUE-0123456789';
    const index = new RunContextIndex(directory, [secret]);
    index.ingest([
      readRecord('materials/a.txt', 40, '32'),
      readRecord(CONTEXT_INDEX_PATH),
      record('ctf_workspace_read', { path: 'materials/b.txt' }, undefined, true),
      record('ctf_job_run', { argv: ['/usr/bin/python3', '-c', 'print("argv-value")'] }, { job: 'job-1', state: 'running', exitCode: null }),
      // 秘密橫跨 200 字元截斷點：先截後去敏會留下半截。
      record('ctf_http_request', { method: 'post', url: `https://user:pass@service.example.test/${'p'.repeat(150)}/${secret}?q=query-value`, headers: { 'X-Test': 'header-value' }, body: 'body-value' },
        { resource: 'res-1', status: 403, bodyPath: 'work/http/1.bin' }),
      record('ctf_http_batch', { requests: [{ url: 'https://service.example.test/a?x=query-value' }, { url: 'https://service.example.test/b' }] },
        { results: [{ ok: true, resource: 'res-2', status: 200, bodyPath: 'work/http/2.bin' }, { ok: false, error: 'network' }] })
    ]);
    index.ingest([record('ctf_job_read', { job: 'job-1' }, { job: 'job-1', state: 'exited', exitCode: 3 })]);

    const { readFiles, jobs, httpResponses } = index.snapshot();
    expect(readFiles).toEqual([{ path: 'materials/a.txt', size: 40, nextCursor: '32' }]);
    expect(jobs).toEqual([{ job: 'job-1', label: 'python3', state: 'exited', exitCode: 3 }]);
    expect(httpResponses.map(r => [r.resource, r.status, r.bodyPath])).toEqual([['res-1', 403, 'work/http/1.bin'], ['res-2', 200, 'work/http/2.bin']]);
    expect(httpResponses[0]!.label.startsWith('POST https://service.example.test/ppp')).toBe(true);
    expect(httpResponses[0]!.label.length).toBeLessThanOrEqual(200);
    expect(httpResponses[1]!.label).toBe('GET https://service.example.test/a');
    await index.flush();
    const raw = await readFile(join(directory, CONTEXT_INDEX_NAME), 'utf8');
    for (const hidden of ['S3CRET', 'query-value', 'header-value', 'body-value', 'user:pass', 'argv-value']) expect(raw).not.toContain(hidden);
    expect(raw).toContain('last observed');
  });

  it('超過分區或 64 KiB 上限時由最舊記錄淘汰並計數，檔案仍是完整 JSON', async () => {
    const directory = temp.tempDir('context-index-'), index = new RunContextIndex(directory, []);
    index.ingest(Array.from({ length: 101 }, (_, i) => readRecord(`materials/${i}.txt`)));
    expect(index.snapshot().readFiles).toHaveLength(100);
    expect(index.snapshot().readFiles[0]!.path).toBe('materials/1.txt');

    index.ingest([record('ctf_job_run', { argv: ['sh'] }, { job: 'job-old', state: 'exited', exitCode: 0 })]);
    index.ingest(Array.from({ length: 100 }, (_, i) => readRecord(`materials/long-${i}-${'x'.repeat(1_000)}`)));
    await index.flush();
    const raw = await readFile(join(directory, CONTEXT_INDEX_NAME), 'utf8');
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(CONTEXT_INDEX_MAX_BYTES);
    const saved = JSON.parse(raw) as { omitted: Record<string, number>; readFiles: { path: string }[]; jobs: unknown[] };
    expect(saved.readFiles.at(-1)!.path).toContain('long-99-');
    expect(saved.omitted).toMatchObject({ readFiles: 201 - saved.readFiles.length, jobs: 1 });
    expect(saved.jobs).toEqual([]);
  });

  it('以 0600 原子覆寫；落盤失敗只回報第一次，記憶體索引照常使用', async () => {
    const directory = temp.tempDir('context-index-'), path = join(directory, CONTEXT_INDEX_NAME);
    const index = new RunContextIndex(directory, []);
    await index.flush();
    await expect(stat(path)).rejects.toThrow();
    index.ingest([readRecord('materials/a.txt')]);
    await index.flush();
    expect((await stat(path)).mode & 0o777).toBe(0o600);

    await rm(path);
    await mkdir(path);
    index.ingest([readRecord('materials/b.txt')]);
    await expect(index.flush()).rejects.toThrow();
    index.ingest([readRecord('materials/c.txt')]);
    await expect(index.flush()).resolves.toBeUndefined();
    expect(index.snapshot().readFiles).toHaveLength(3);
    expect(await readdir(directory)).toEqual([CONTEXT_INDEX_NAME]);
  });
});

describe('回查索引的回流隔離', () => {
  async function workspace() {
    const base = temp.tempDir('context-index-ws-');
    const roots = { materialsDir: join(base, 'materials'), workDir: join(base, 'work'), publishedDir: join(base, 'published') };
    for (const dir of [roots.materialsDir, roots.publishedDir, join(roots.workDir, 'sub')]) await mkdir(dir, { recursive: true });
    return roots;
  }

  it('索引建立與更新前後 list／search work 結果相同；直接讀取與指名搜尋仍可用', async () => {
    const roots = await workspace();
    await writeFile(join(roots.workDir, 'sub', CONTEXT_INDEX_NAME), 'needle in a nested file');
    await writeFile(join(roots.workDir, 'a.txt'), 'needle');
    const views = async () => [await listWorkspace(roots, { path: 'work' }), await searchWorkspace(roots, { needle: 'materials' }), await searchWorkspace(roots, { path: 'work/', needle: 'needle' })];
    const before = await views();
    const index = new RunContextIndex(roots.workDir, []);
    for (const name of ['needle', 'other']) {
      index.ingest([readRecord(`materials/${name}.txt`)]);
      await index.flush();
      expect(await views()).toEqual(before);
    }
    expect(JSON.stringify(before[2])).toContain(`work/sub/${CONTEXT_INDEX_NAME}`);
    expect(await readWorkspace(roots, { path: CONTEXT_INDEX_PATH })).toMatchObject({ text: expect.stringContaining('materials/other.txt') });
    expect((await searchWorkspace(roots, { path: CONTEXT_INDEX_PATH, needle: 'other' })).matches).toHaveLength(1);

    // 列出上限與截斷判定在略過索引之後計算。
    await Promise.all(Array.from({ length: LIST_LIMIT - 2 }, (_, i) => writeFile(join(roots.workDir, `f${i}.txt`), '')));
    const listed = await listWorkspace(roots, { path: 'work' });
    expect(listed).toMatchObject({ truncated: false });
    expect(listed.entries).toHaveLength(LIST_LIMIT);
  });

  it('讀取或指名搜尋索引內的 /graphql label 不觸發 Skill 路由', async () => {
    const roots = await workspace(), index = new RunContextIndex(roots.workDir, []);
    index.ingest([record('ctf_http_request', { url: 'https://service.example.test/graphql' }, { resource: 'res-1', status: 200, bodyPath: 'work/http/1.bin' })]);
    await index.flush();
    const records = [
      { tool: 'ctf_workspace_read', args: { path: CONTEXT_INDEX_PATH }, isError: false, value: await readWorkspace(roots, { path: CONTEXT_INDEX_PATH }) },
      { tool: 'ctf_workspace_search', args: { path: CONTEXT_INDEX_PATH }, isError: false, value: await searchWorkspace(roots, { path: CONTEXT_INDEX_PATH, needle: 'graphql' }) }
    ];
    const unfiltered = new SkillRouter(new Set());
    unfiltered.observe(extractScanObservations(records));
    expect(unfiltered.peekPending()?.key).toBe('web-exploitation/references/protocol-surfaces.md');
    const router = new SkillRouter(new Set());
    router.observe(extractScanObservations(records, new Set([CONTEXT_INDEX_PATH])));
    expect(router.pendingCount).toBe(0);
  });
});
