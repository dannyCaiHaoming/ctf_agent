// 唯讀 Git 存取（V29 §5.2）。只有下列固定參數範本，沒有 diff、status、別名或任何會寫入的子命令：
// 那些子命令會執行倉庫設定裡的過濾器、外部差異程式或 fsmonitor，結果也受索引旗標影響。
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/** 固定碼加上可公開的位置（倉庫相對路徑或欄位路徑）。訊息不含檔案或欄位的內容。 */
export class DevloopError extends Error {
  constructor(readonly code: string, readonly at?: string) { super(at === undefined ? code : `${code}: ${at}`); }
}

const FIXED = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];
const OBJECT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const objectId = (id: string): string => { if (!OBJECT.test(id)) throw new DevloopError('object_id'); return id; };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface TreeEntry { mode: string; oid: string }
export type Ancestry = 'yes' | 'no' | 'unavailable';

/** 以 NUL 分隔的輸出。檔名不是有效 UTF-8 時整個命令失敗：略過它，摘要就不再涵蓋全部檔案。 */
function records(output: Buffer): string[] {
  let text: string;
  try { text = utf8.decode(output); } catch { throw new DevloopError('path_encoding'); }
  return text.split('\0').filter(Boolean);
}

export class Git {
  constructor(private readonly root: string) {
    // 沒有 .git 時，Git 會往上層找到別的倉庫，列出的就不是這裡的檔案。
    try { lstatSync(join(root, '.git')); } catch { throw new DevloopError('not_a_repository'); }
  }

  private run(args: readonly string[], okStatus: readonly number[] = [0]): { status: number; stdout: Buffer } {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
    const result = spawnSync('git', [...FIXED, ...args], {
      cwd: this.root, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 * 1024 * 1024
    });
    if (result.error || result.status === null || !okStatus.includes(result.status)) throw new DevloopError('git_failed', args[0]);
    return { status: result.status, stdout: result.stdout };
  }

  /** 提交存在時回完整編號；查不到回 undefined（淺層倉庫查不到歷史也是如此）。 */
  resolve(commit: string): string | undefined {
    const name = commit === 'HEAD' ? commit : objectId(commit);
    const { status, stdout } = this.run(['rev-parse', '--verify', '--end-of-options', `${name}^{commit}`], [0, 128]);
    return status === 0 ? objectId(stdout.toString('latin1').trim()) : undefined;
  }
  head(): string {
    const head = this.resolve('HEAD');
    if (head === undefined) throw new DevloopError('history_unavailable');
    return head;
  }
  private shallow(): boolean { return this.run(['rev-parse', '--is-shallow-repository']).stdout.toString('latin1').trim() === 'true'; }

  ancestry(commit: string, descendant: string): Ancestry {
    if (this.resolve(commit) === undefined || this.resolve(descendant) === undefined) return 'unavailable';
    const { status } = this.run(['merge-base', '--is-ancestor', objectId(commit), objectId(descendant)], [0, 1]);
    // 淺層倉庫的歷史在中途截斷，「不是祖先」可能只是看不到，不能當成確定的否定。
    return status === 0 ? 'yes' : this.shallow() ? 'unavailable' : 'no';
  }

  tree(commit: string): Map<string, TreeEntry> {
    return new Map(records(this.run(['ls-tree', '-r', '-z', objectId(commit)]).stdout).map(line => {
      const tab = line.indexOf('\t'), [mode, , oid] = line.slice(0, tab).split(' ');
      return [line.slice(tab + 1), { mode: mode!, oid: objectId(oid!) }];
    }));
  }
  /** 已追蹤，加上未追蹤且未忽略的檔案。 */
  files(): string[] { return [...new Set(records(this.run(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).stdout))]; }
  tracked(): Set<string> { return new Set(records(this.run(['ls-files', '-z', '--cached']).stdout)); }
  blob(oid: string): Buffer { return this.run(['cat-file', 'blob', objectId(oid)]).stdout; }
}
