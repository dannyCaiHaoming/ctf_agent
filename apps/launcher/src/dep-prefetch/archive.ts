// 在 --network none 容器內掃描題目材料與安全解壓。
// 所有接觸不受信任壓縮檔的 docker 呼叫集中在這層。

import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import type { HostEnvironment } from '../host-env.js';
import { DEP_CAPS, type DepLimits, type DepPrefetchOptions, type FoundMaterialFile } from './types.js';

export const SCAN_TEXT_LIMIT = { files: 64, bytes: 256 << 10, totalBytes: 4 << 20 } as const;
const EXEC = promisify(execFile);

/**
 * 跑一個子行程到它退出，回傳 stdout。中止時送 SIGTERM，仍要等到 `close` 才拒絕：容器的 PID 1 可能忽略訊號、
 * 繼續寫掛載目錄，提早返回會讓清目錄與下一題的預取和它重疊。
 */
export async function execUntilClosed(
  file: string, args: readonly string[], options: { maxBuffer: number; input?: string; signal?: AbortSignal | undefined }
): Promise<string> {
  const { maxBuffer, input, signal } = options;
  signal?.throwIfAborted();
  // signal 不能交給 execFile：它一中止就回呼，不等子行程退出。
  const running = EXEC(file, args, { maxBuffer, encoding: 'utf8' }), { child } = running;
  const closed = new Promise(resolve => child.once('close', resolve));
  const stop = () => child.kill('SIGTERM');
  signal?.addEventListener('abort', stop, { once: true });
  if (input !== undefined) {
    // 子行程沒讀完就結束時 stdin 會報錯；結果以退出狀態為準。
    child.stdin!.on('error', () => {});
    child.stdin!.end(input);
  }
  const [result] = await Promise.allSettled([running, closed]);
  signal?.removeEventListener('abort', stop);
  // 中止後即使子行程正常結束，也照取消回報。
  signal?.throwIfAborted();
  if (result.status === 'rejected') throw result.reason;
  return result.value.stdout;
}

// Scans read-only material mounts (direct files and zip/tar archives) for pom.xml and runtime-bearing text files.
const SCAN_SCRIPT = String.raw`
import base64, json, os, sys, tarfile, zipfile
MAX_POM, MAX_POM_B, MAX_TXT, MAX_TXT_B, MAX_TXT_TOTAL = map(int, sys.argv[1:6])
roots = sys.argv[6:]
poms, texts, skipped, txt_total = [], [], 0, 0
TXT_EXTS = ('.md', '.txt', '.sh', '.yml', '.yaml', '.properties', '.gradle')

def is_pom(name):
    return os.path.basename(name).lower() == 'pom.xml'

def is_text(name):
    base = os.path.basename(name).lower()
    if base == 'pom.xml':
        return False
    return base == 'dockerfile' or base.startswith('readme') or any(base.endswith(ext) for ext in TXT_EXTS)

def add_pom(root, path, data):
    global skipped
    if len(poms) >= MAX_POM or len(data) > MAX_POM_B:
        skipped += 1; return
    poms.append({'root': root, 'path': path, 'content': base64.b64encode(data).decode()})

def add_text(root, path, data):
    global skipped, txt_total
    if len(texts) >= MAX_TXT or len(data) > MAX_TXT_B or txt_total + len(data) > MAX_TXT_TOTAL:
        return
    txt_total += len(data)
    texts.append({'root': root, 'path': path, 'content': base64.b64encode(data).decode()})

def read_limited(fh, limit):
    chunk = fh.read(limit + 1)
    return None if len(chunk) > limit else chunk

for root in roots:
    for base, _, files in os.walk(root):
        for name in sorted(files):
            full = os.path.join(base, name)
            rel = os.path.relpath(full, root)
            low = name.lower()
            try:
                sz = os.path.getsize(full)
                if is_pom(name):
                    if sz <= MAX_POM_B:
                        with open(full, 'rb') as f: add_pom(root, rel, f.read())
                    else: skipped += 1
                elif is_text(name):
                    if sz <= MAX_TXT_B:
                        with open(full, 'rb') as f: add_text(root, rel, f.read())
                elif low.endswith('.zip'):
                    with zipfile.ZipFile(full) as z:
                        for info in z.infolist():
                            if info.is_dir(): continue
                            if is_pom(info.filename):
                                if info.file_size <= MAX_POM_B:
                                    with z.open(info) as f:
                                        data = read_limited(f, MAX_POM_B)
                                    if data is not None: add_pom(root, rel + '!' + info.filename, data)
                                    else: skipped += 1
                                else: skipped += 1
                            elif is_text(info.filename) and info.file_size <= MAX_TXT_B:
                                with z.open(info) as f:
                                    data = read_limited(f, MAX_TXT_B)
                                if data is not None: add_text(root, rel + '!' + info.filename, data)
                elif low.endswith(('.tar', '.tgz', '.tar.gz', '.tar.xz')):
                    with tarfile.open(full) as t:
                        for m in t.getmembers():
                            if not m.isreg(): continue
                            if is_pom(m.name):
                                if m.size <= MAX_POM_B:
                                    f = t.extractfile(m)
                                    data = read_limited(f, MAX_POM_B) if f else None
                                    if data is not None: add_pom(root, rel + '!' + m.name, data)
                                    else: skipped += 1
                                else: skipped += 1
                            elif is_text(m.name) and m.size <= MAX_TXT_B:
                                f = t.extractfile(m)
                                data = read_limited(f, MAX_TXT_B) if f else None
                                if data is not None: add_text(root, rel + '!' + m.name, data)
            except Exception:
                skipped += 1

print(json.dumps({'poms': poms, 'texts': texts, 'skipped': skipped}))
`;

// Validates and extracts runtime archive inside --network none container, allowing strictly intra-archive relative symlinks while rejecting hardlinks, traversal, and bombs.
const SAFE_UNPACK_SCRIPT = String.raw`
import os, posixpath, shutil, stat, sys, tarfile, zipfile
archive_path, out_dir, max_files, max_bytes = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
stage = os.path.join(out_dir, '.ctf_unpack_stage')
os.makedirs(stage, exist_ok=True)
stage_real = os.path.realpath(stage)

def norm_rel(raw):
    if '\x00' in raw or '\\' in raw or raw.startswith('/'):
        sys.exit('bad_path:' + raw)
    if len(raw) >= 2 and raw[1] == ':' and raw[0].isalpha():
        sys.exit('bad_drive:' + raw)
    parts = [p for p in raw.split('/') if p and p != '.']
    if any(p == '..' for p in parts):
        sys.exit('traversal:' + raw)
    return '/'.join(parts)

def validate_rel_symlink(member_rel, linkname):
    if not linkname or '\x00' in linkname or '\\' in linkname or linkname.startswith('/'):
        sys.exit('escape_symlink:' + member_rel)
    if len(linkname) >= 2 and linkname[1] == ':' and linkname[0].isalpha():
        sys.exit('escape_symlink:' + member_rel)
    joined = posixpath.normpath(posixpath.join(posixpath.dirname(member_rel), linkname))
    if joined == '..' or joined.startswith('../') or joined.startswith('/'):
        sys.exit('escape_symlink:' + member_rel)

def ensure_no_parent_symlink(base_dir, rel):
    cur = base_dir
    for part in rel.split('/')[:-1]:
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            sys.exit('parent_symlink:' + rel)

def copy_bounded(src, dst_path, mode, total_ref):
    os.makedirs(os.path.dirname(dst_path), exist_ok=True)
    if os.path.islink(dst_path):
        sys.exit('symlink_overwrite:' + dst_path)
    with open(dst_path, 'wb') as out:
        while True:
            buf = src.read(65536)
            if not buf: break
            total_ref[0] += len(buf)
            if total_ref[0] > max_bytes:
                sys.exit('byte_limit')
            out.write(buf)
    os.chmod(dst_path, 0o755 if (mode & 0o111) else 0o644)

files = 0
total = [0]
pending_symlinks = []
low = archive_path.lower()
if low.endswith('.zip'):
    with zipfile.ZipFile(archive_path) as z:
        for info in z.infolist():
            mode_type = (info.external_attr >> 16) & 0o170000
            if mode_type not in (0, 0o100000, 0o040000, 0o120000):
                sys.exit('special_zip:' + info.filename)
            rel = norm_rel(info.filename)
            if not rel: continue
            files += 1
            if files > max_files: sys.exit('file_limit')
            if mode_type == 0o120000:
                with z.open(info) as src:
                    raw_link = src.read(4097)
                if len(raw_link) > 4096: sys.exit('escape_symlink:' + rel)
                try:
                    linkname = raw_link.decode('utf-8')
                except UnicodeDecodeError:
                    sys.exit('escape_symlink:' + rel)
                validate_rel_symlink(rel, linkname)
                pending_symlinks.append((rel, linkname))
                continue
            if info.file_size < 0 or total[0] + info.file_size > max_bytes: sys.exit('byte_limit')
            dst = os.path.join(stage, rel)
            ensure_no_parent_symlink(stage, rel)
            if info.is_dir():
                os.makedirs(dst, exist_ok=True)
            else:
                with z.open(info) as src:
                    copy_bounded(src, dst, (info.external_attr >> 16) & 0o777, total)
elif low.endswith(('.tar.gz', '.tgz', '.tar.xz')):
    mode = 'r|xz' if low.endswith('.tar.xz') else 'r|gz'
    with tarfile.open(archive_path, mode) as t:
        for m in t:
            if m.islnk():
                sys.exit('special_tar:' + m.name)
            if m.issym():
                rel = norm_rel(m.name)
                if not rel: sys.exit('escape_symlink:' + m.name)
                files += 1
                if files > max_files: sys.exit('file_limit')
                validate_rel_symlink(rel, m.linkname)
                pending_symlinks.append((rel, m.linkname))
                continue
            if not (m.isreg() or m.isdir()):
                sys.exit('special_tar:' + m.name)
            rel = norm_rel(m.name)
            if not rel: continue
            files += 1
            if files > max_files: sys.exit('file_limit')
            if m.size < 0 or total[0] + m.size > max_bytes: sys.exit('byte_limit')
            dst = os.path.join(stage, rel)
            ensure_no_parent_symlink(stage, rel)
            if m.isdir():
                os.makedirs(dst, exist_ok=True)
            else:
                f = t.extractfile(m)
                if f is None: sys.exit('unreadable:' + m.name)
                with f:
                    copy_bounded(f, dst, m.mode & 0o777, total)
else:
    sys.exit('unsupported_archive')

for rel, linkname in pending_symlinks:
    dst = os.path.join(stage, rel)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    ensure_no_parent_symlink(stage, rel)
    if os.path.lexists(dst):
        sys.exit('symlink_conflict:' + rel)
    os.symlink(linkname, dst)
    real_target = os.path.realpath(dst)
    if real_target != stage_real and not real_target.startswith(stage_real + os.sep):
        sys.exit('escape_symlink:' + rel)

top = os.listdir(stage)
src_root = stage
if len(top) == 1 and os.path.isdir(os.path.join(stage, top[0])) and not os.path.islink(os.path.join(stage, top[0])):
    src_root = os.path.join(stage, top[0])
for item in os.listdir(src_root):
    shutil.move(os.path.join(src_root, item), os.path.join(out_dir, item))
shutil.rmtree(stage, ignore_errors=True)

out_real = os.path.realpath(out_dir)
def check_symlink(path):
    raw_link = os.readlink(path)
    if os.path.isabs(raw_link):
        sys.exit('escape_symlink:' + path)
    real_target = os.path.realpath(path)
    if real_target != out_real and not real_target.startswith(out_real + os.sep):
        sys.exit('escape_symlink:' + path)

for root, dirs, fns in os.walk(out_dir, followlinks=False):
    for name in dirs + fns:
        full = os.path.join(root, name)
        if os.path.islink(full):
            check_symlink(full)
`;

export async function findDepsMaterials(
  image: string,
  materials: DepPrefetchOptions['materials'],
  docker = 'docker',
  limits: Pick<DepLimits, 'pomFiles' | 'textFiles' | 'textTotalBytes'> = { pomFiles: DEP_CAPS.pomFiles, textFiles: SCAN_TEXT_LIMIT.files, textTotalBytes: SCAN_TEXT_LIMIT.totalBytes },
  signal?: AbortSignal,
  hostEnv?: HostEnvironment
): Promise<{ poms: FoundMaterialFile[]; texts: FoundMaterialFile[]; skipped: number }> {
  if (!materials.length) return { poms: [], texts: [], skipped: 0 };
  const mounts = materials.flatMap((m, i) => ['-v', `${m.dir}:/m/${i}:ro`]);
  const stdout = await execUntilClosed(docker, [
    'run', '--rm', ...(hostEnv?.containerPlatformArgs() ?? []), '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...mounts, image, 'python3', '-I', '-c', SCAN_SCRIPT,
    String(limits.pomFiles), String(DEP_CAPS.pomBytes),
    String(limits.textFiles), String(SCAN_TEXT_LIMIT.bytes), String(limits.textTotalBytes),
    ...materials.map((_, i) => `/m/${i}`)
  ], { maxBuffer: 32 << 20, signal });
  const parsed = JSON.parse(stdout) as {
    poms: Array<{ root: string; path: string; content: string }>;
    texts: Array<{ root: string; path: string; content: string }>;
    skipped: number;
  };
  const decode = (item: { root: string; path: string; content: string }): FoundMaterialFile => {
    const content = Buffer.from(item.content, 'base64');
    return { challenge: materials[Number(item.root.slice(3))]!.challenge, path: item.path, content: content.toString('utf8'), bytes: content.length };
  };
  return { poms: parsed.poms.map(decode), texts: parsed.texts.map(decode), skipped: parsed.skipped };
}

export async function defaultInspectArch(image: string, docker = 'docker', signal?: AbortSignal): Promise<{ os: string; arch: string }> {
  const stdout = await execUntilClosed(docker, ['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image], { maxBuffer: 1 << 20, signal });
  const [os = 'linux', arch = 'amd64'] = stdout.trim().toLowerCase().split('/');
  return { os, arch };
}

export async function safeUnpackInContainer(params: {
  archivePath: string;
  destDir: string;
  image: string;
  docker: string;
  signal?: AbortSignal;
  hostEnv?: HostEnvironment;
}): Promise<void> {
  params.signal?.throwIfAborted();
  await mkdir(params.destDir, { recursive: true });
  const archiveDir = dirname(params.archivePath);
  const archiveName = params.archivePath.slice(archiveDir.length + 1);
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const user = params.hostEnv?.containerUser ?? (uid !== undefined && gid !== undefined ? `${uid}:${gid}` : undefined);
  const mount = (source: string, target: string, readOnly = false) => params.hostEnv ? params.hostEnv.mountArgs(source, target, readOnly) : ['-v', `${source}:${target}${readOnly ? ':ro' : ''}`];
  const args = [
    'run', '--rm', ...(params.hostEnv?.containerPlatformArgs() ?? []), '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...(user ? ['--user', user] : []),
    ...mount(archiveDir, '/archive', true),
    ...mount(params.destDir, '/out'),
    params.image, 'python3', '-I', '-c', SAFE_UNPACK_SCRIPT,
    `/archive/${archiveName}`, '/out', String(DEP_CAPS.unpackFiles), String(DEP_CAPS.unpackBytes)
  ];
  await execUntilClosed(params.docker, args, { maxBuffer: 4 << 20, signal: params.signal });
}
