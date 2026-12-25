// 洩漏規則與掃描（V29 §5.3、V31 §2.6）。測試、brief、record 與 leak-scan 共用這一份。
// 輸出只有規則碼與位置：命中的內容正是不該外流的東西，不能再被日誌印一次。
import { isIP } from 'node:net';
import { PATH_ONLY, pathOnly, readRegular, sha256, workFiles, WORK_DIR } from './digest.js';
import { DevloopError, type Git } from './git.js';
import { Signal, WorkRecord } from './record.js';

const MAX_TEXT = 2000;

// ---------- 規則 ----------

type Rule = readonly [code: string, pattern: RegExp];
/** 工作包目錄的完整規則。一般程式碼與測試有數百處合法的容器路徑、範本字串與合成樣本，所以不套用到其他目錄。 */
const WORK_RULES: readonly Rule[] = [
  // 前面不是路徑字元的斜線，後面至少兩層；或家目錄、磁碟機代號。倉庫相對路徑的斜線前面一定有字元。
  ['absolute_path', /(?<![\w.@~)\]}*/-])\/[\w.@-]+\/|(?<![\w/])\/(?:home|Users|private|tmp|var|etc|root|opt|mnt)\b|(?<!\w)~\/|(?<![A-Za-z])[A-Za-z]:\\|\\\\[\w.-]+\\/],
  ['file_url', /\bfile:/i],
  ['session_id', /\b(?:ses|msg)_[0-9A-Za-z]{6,}|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['url_host', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/]/i],
  ['flag', /\b\w{2,32}\{[^}\r\n]{1,512}\}/],
  ['secret', /\bsk-[\w-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_\w{20,}|\bxox[abprs]-[\w-]{10,}|\beyJ[\w-]{10,}\.[\w-]{10,}|-----BEGIN |\bbearer\s+\S{12,}|(?:api[_-]?key|access[_-]?key|token|secret|password|passwd)["']?\s*[:=]\s*["']?[^\s"',]{8,}/i]
];
/** 誤報低到可以套用在全部強制範圍的規則：固定前綴的金鑰、JWT、完整的私鑰標頭，以及使用者家目錄。 */
const STRICT_RULES: readonly Rule[] = [
  ['secret_strict', /\bsk-[\w-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_\w{20,}|\bxox[abprs]-[\w-]{10,}|\beyJ[\w-]{10,}\.[\w-]{10,}|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['home_path', /(?<![\w.@~)\]}*/-])\/(?:home|Users)\/[\w.-]+/]
];
const FLAG = WORK_RULES.find(([code]) => code === 'flag')!;
const matching = (rules: readonly Rule[], text: string) => rules.filter(([, pattern]) => pattern.test(text)).map(([code]) => code);

/** 工作包目錄內一段文字命中的規則，不含題名。 */
export function rulesHit(text: string): string[] {
  const hits = matching([...WORK_RULES, ...STRICT_RULES], text);
  const addresses = text.match(/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w.]*\d)|(?<![\w:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![\w:])/gi) ?? [];
  if (addresses.some(value => isIP(value) !== 0)) hits.push('ip');
  if (text.length > MAX_TEXT) hits.push('too_long');
  return hits;
}

// ---------- 題名 ----------

const LIST = 'docs/local-challenges.md', BOUNDARIES = 'tests/contract/repo-boundaries.test.ts', SELF = 'scripts/devloop/leak.ts';
/** 與普通詞相撞而不單獨比對的短名，以正規化後的 SHA-256 記錄，避免把名稱直接寫進倉庫；短字串可被窮舉，不視為保密。 */
const AMBIGUOUS: readonly string[] = [];
const SHORT = 6;

/** 分隔符視為相同，但不移除：移除後，兩個相鄰的普通詞會拼成名稱。 */
const normalize = (text: string) => text.toLowerCase().replace(/[-_ \t]+/g, '-');

export interface Names {
  /** 既有名單，依原始順序與寫法。 */
  listed: readonly string[];
  /** 每張表的短名。 */
  tables: ReadonlyArray<readonly string[]>;
  hit(text: string): boolean;
}

interface Table { header: readonly string[]; name: RegExp }
const WORD = '[A-Za-z0-9_-]+';
const TABLES: readonly Table[] = [
  { header: ['題目', '映像', '類別', '端口', '狀態', '記錄'], name: new RegExp(`^(?<short>${WORD}(?: ${WORD})*)$`) },
  { header: ['題目（`alibabactf-` 之後）', '難度', '服務:端口', '首次跑', '首次解出', '狀態', '記錄'], name: new RegExp(`^\\d+-[a-z]+-(?<short>${WORD})$`) },
  { header: ['題目（`alibabactf-` 之後）', '類別', '難度', '形態（服務:容器端口）', '備註'], name: new RegExp(`^\\d+-[a-z]+-(?<short>${WORD})$`) }
];
/** 編號連續的一組題目寫成一列：`<完整名稱><甲> 至 <末段><乙>（<n> 題）`。 */
const RANGE = /^(?<head>(?:[A-Za-z0-9_-]+-)?)(?<stem>[A-Za-z_]+)(?<from>\d+) 至 \k<stem>(?<to>\d+)（(?<count>\d+) 題）$/;

const cellsOf = (line: string): string[] | undefined => /^\|.*(?<!\\)\|\s*$/.test(line) ? line.trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim()) : undefined;
const isSeparator = (line: string | undefined, columns?: number) => { const cells = line === undefined ? undefined : cellsOf(line); return cells !== undefined && cells.every(cell => /^:?-{3,}:?$/.test(cell)) && (columns === undefined || cells.length === columns); };

/** 第一欄的完整名稱。無法辨識時為 undefined，由呼叫端使整個來源失敗：略過一列，就等於宣稱它沒有命中。 */
function namesOf(cell: string): string[] | undefined {
  // 先看整格：括號內的說明隨後會被截掉，其中的跳脫就不會被發現。
  if (cell.includes('\\')) return undefined;
  const plain = cell.replace(/^`(.*)`$/, '$1').trim(), range = RANGE.exec(plain)?.groups;
  if (range) {
    const from = Number(range.from), to = Number(range.to);
    if (to <= from || to - from + 1 !== Number(range.count)) return undefined;
    return Array.from({ length: to - from + 1 }, (_, i) => `${range.head}${range.stem}${from + i}`);
  }
  const name = plain.split(/[（(]/)[0]!.trim().replace(/^`(.*)`$/, '$1');
  return name === '' ? undefined : [name];
}

/** 由題目表與既有名單取得題名。來源格式改變時失敗，不當成沒有命中。訊息只有檔案與行號。 */
export function challengeNames(root: string, ambiguous: readonly string[] = AMBIGUOUS): Names {
  const refuse = (file: string, line: number): never => { throw new DevloopError('source_unrecognized', `${file}:${line}`); };
  const read = (file: string) => readRegular(root, file)?.content.toString('utf8') ?? refuse(file, 0);
  const lines = read(LIST).split('\n').map(line => line.replace(/\r$/, '')), isRow = (i: number) => lines[i]?.startsWith('|') === true;
  // 沒有標題的表格列：多半是表格中間誤入空行，其後的題目就不會被讀到。
  lines.forEach((_, i) => { if (isRow(i) && !isRow(i - 1) && !isSeparator(lines[i + 1])) refuse(LIST, i + 1); });
  const full: string[] = [], tables = TABLES.map(({ header, name }) => {
    const starts = lines.flatMap((line, i) => cellsOf(line)?.join('|') === header.join('|') ? [i] : []);
    if (starts.length !== 1) refuse(LIST, (starts[1] ?? -1) + 1);
    const start = starts[0]!, shorts: string[] = [];
    if (!isSeparator(lines[start + 1], header.length)) refuse(LIST, start + 2);
    let i = start + 2;
    for (; isRow(i); i++) {
      const cells = cellsOf(lines[i]!), found = cells?.length === header.length ? namesOf(cells[0]!) : undefined;
      for (const value of found ?? refuse(LIST, i + 1)) {
        const short = name.exec(value)?.groups?.short ?? refuse(LIST, i + 1);
        shorts.push(short);
        if (short !== value) full.push(value);
      }
    }
    if (shorts.length === 0) refuse(LIST, start + 1);
    return shorts;
  });
  const source = read(BOUNDARIES), places = [...source.matchAll(/\bLOCAL_CHALLENGE_NAMES\s*(?::[^=]*)?=\s*\[([^\]]*)\]/g)], line = (index: number) => source.slice(0, index).split('\n').length;
  if (places.length !== 1) refuse(BOUNDARIES, places[1] ? line(places[1].index) : 0);
  if (!/^\s*'[^'\\\n]+'(?:\s*,\s*'[^'\\\n]+')*\s*,?\s*$/.test(places[0]![1]!)) refuse(BOUNDARIES, line(places[0]!.index));
  const listed = [...places[0]![1]!.matchAll(/'([^']+)'/g)].map(m => m[1]!), shorts = tables.flat().map(normalize), hashes = new Set(ambiguous);
  // 清單中對不上任何短名的項目已經過期；留著會讓人以為某個名稱仍被刻意略過。
  if ([...hashes].some(hash => !shorts.some(short => sha256(short) === hash))) refuse(SELF, 0);
  const always = [...full, ...listed].map(normalize), usual = shorts.filter(short => short.length >= SHORT && !hashes.has(sha256(short)));
  const pattern = new RegExp([...new Set([...always, ...usual])].map(name => name.replace(/[^a-z0-9-]/g, '\\$&')).join('|'));
  return { listed, tables, hit: text => pattern.test(normalize(text)) };
}
/** 只檢查其他規則時使用，例如沒有名稱來源的合成目錄。 */
export const NO_NAMES: Names = { listed: [], tables: [], hit: () => false };

// ---------- 工作包目錄 ----------

/** `line` 為 0 表示檔名或整個檔案。 */
export interface Hit { code: string; line: number }
/**
 * 逐一檢查解碼後的字串（含鍵名）：JSON 的跳脫寫法不能用來避開規則。不是 JSON 的檔案改為逐行檢查。
 */
export function scanText(content: string, names: Names): Hit[] {
  const lineAt = (index: number) => content.slice(0, index).split('\n').length;
  const strings = [...content.matchAll(/"(?:[^"\\\n]|\\.)*"/g)].flatMap(m => { try { return [[lineAt(m.index), JSON.parse(m[0]) as string] as const]; } catch { return []; } });
  const found = new Map<string, Hit>();
  for (const [line, text] of [...strings, ...content.split('\n').map((line, i) => [i + 1, line] as const)]) {
    for (const code of [...rulesHit(text), ...(names.hit(text) ? ['challenge_name'] : [])]) found.set(`${line} ${code}`, { code, line });
  }
  return [...found.values()];
}
/** 即將寫入工作包目錄的內容所命中的規則碼。 */
export const leakCodes = (content: string, names: Names): string[] => [...new Set(scanText(content, names).map(hit => hit.code))];

export interface WorkHit extends Hit { name: string; index: number }
/**
 * 工作包目錄的全部檔案：洩漏規則、JSON 與結構。列舉與讀取都交給 `workFiles()`，連結與不可讀的項目沒有內容，也不會被跟隨。
 * 不因含有 NUL 而略過：這裡只該有紀錄，二進位內容本身就是問題。空名稱表示工作目錄本身。
 */
export function scanWork(root: string, names: Names): WorkHit[] {
  return workFiles(root).flatMap(({ name, content: bytes }, i) => {
    const index = name === '' ? 0 : i + 1, kind = /^(signals\/)?((?:WP|SIG)-[\w-]+)\.json$/.exec(name), whole = (code: string): Hit => ({ code, line: 0 });
    const hits = [...rulesHit(name), ...(names.hit(name) ? ['challenge_name'] : [])].map(whole);
    if (!bytes) hits.push(whole('not_a_file'));
    else {
      const content = bytes.toString('utf8');
      hits.push(...scanText(content, names));
      let value: unknown, readable = true;
      if (!kind) hits.push(whole('unexpected_file'));
      else {
        try { value = JSON.parse(content); } catch { readable = false; }
        const parsed = readable ? (kind[1] ? Signal : WorkRecord).safeParse(value) : undefined;
        if (!parsed) hits.push(whole('json_invalid'));
        else if (!parsed.success) hits.push(whole('structure_invalid'));
        else if (parsed.data.id !== kind[2]) hits.push(whole('id_mismatch'));
      }
    }
    return hits.map(hit => ({ ...hit, name, index }));
  });
}

// ---------- 派單文字 ----------

/** 派單正文不入庫，所以一般絕對路徑與 URL 不擋；題名、旗標、金鑰與使用者家目錄在哪裡都不該出現。 */
export const textLeaks = (text: string, names: Names): string[] => [...matching([FLAG, ...STRICT_RULES], text), ...(text.split('\n').some(names.hit) ? ['challenge_name'] : [])];

// ---------- 全倉庫 ----------

/** 名稱來源本身、鏡像拉取清單，以及不讀內容的歷史證據。 */
const EXEMPT = [LIST, 'scripts/pull-alibaba-images.sh', BOUNDARIES];
const FORCED = ['apps/', 'packages/', 'product/', 'config/', 'fixtures/', 'tests/', 'scripts/'];
/** 規則生效之後才寫的規格必須符合；更早的是歷史紀錄，不回頭改寫。 */
export const SPEC_SINCE = '2026-12-25';
export const specDate = (path: string): string | undefined => /^docs\/superpowers\/specs\/(\d{4}-\d{2}-\d{2})-[^/]*\.md$/.exec(path)?.[1];
const isForced = (path: string) => FORCED.some(dir => path.startsWith(dir)) || (specDate(path) ?? '') >= SPEC_SINCE;

export interface Scan { problems: Array<{ code: string; at: string }>; history: number; binary: number; unread: number }
export function leakScan(root: string, git: Git, names: Names): Scan {
  const out: Scan = { problems: [], history: 0, binary: 0, unread: 0 };
  // 檔名本身就可能是不該外流的內容，此時只印摘要。
  const place = (path: string, hidden: boolean) => hidden ? `sha256:${sha256(path).slice(0, 12)}` : path;
  for (const hit of scanWork(root, names)) {
    const path = hit.name === '' ? WORK_DIR : `${WORK_DIR}/${hit.name}`, hidden = hit.name !== '' && !/^(?:signals\/SIG-[a-z0-9-]+|WP-[\d-]+)\.json$/.test(hit.name);
    out.problems.push({ code: hit.code, at: `${place(path, hidden || rulesHit(hit.name).length > 0 || names.hit(hit.name))}:${hit.line}` });
  }
  for (const path of git.files()) {
    if (path.startsWith(`${WORK_DIR}/`) || pathOnly(path) || EXEMPT.includes(path)) continue;
    const forced = isForced(path), rules = (text: string) => [...matching(STRICT_RULES, text), ...(names.hit(text) ? ['challenge_name'] : [])];
    const inName = rules(path), at = place(path, inName.length > 0), hits: Hit[] = inName.map(code => ({ code, line: 0 }));
    let content: Buffer | undefined;
    // 不存在表示已追蹤但在工作區刪除，沒有內容可檢查。
    try { content = readRegular(root, path)?.content; } catch { if (forced) hits.push({ code: 'not_a_file', line: 0 }); else out.unread++; }
    if (content?.includes(0)) { out.binary++; content = undefined; }
    if (content) content.toString('utf8').split('\n').forEach((line, i) => hits.push(...rules(line).map(code => ({ code, line: i + 1 }))));
    if (forced) out.problems.push(...hits.map(({ code, line }) => ({ code, at: `${at}:${line}` })));
    else if (hits.some(hit => hit.code === 'challenge_name')) out.history++;
  }
  return out;
}
export const EXEMPT_PATHS: readonly string[] = [...EXEMPT, PATH_ONLY];
