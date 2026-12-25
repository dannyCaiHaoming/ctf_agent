// 規格索引的日期檢查（V31 §2.7）。只讀；`index` 不改寫任何檔案，因為索引的文字摘要須由主控判斷。
import { show, type Result } from './context.js';
import { readRegular } from './digest.js';
import type { Problem } from './gate.js';
import { DevloopError, Git } from './git.js';
import { SPEC_SINCE, specDate } from './leak.js';

const INDEX = 'docs/superpowers/README.md', SPECS = 'docs/superpowers/specs/', DATE = '(\\d{4}-\\d{2}-\\d{2})';

/** 存在的日曆日期。`Date` 會把 2 月 30 日進位成 3 月，所以要再轉回來比對。 */
const realDate = (text: string | undefined): string | undefined => {
  if (text === undefined) return undefined;
  const time = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text ? text : undefined;
};
const find = (text: string, pattern: RegExp) => pattern.exec(text)?.[1];
const read = (root: string, path: string): string => {
  const file = readRegular(root, path);
  if (!file) throw new DevloopError('file_missing', path);
  return file.content.toString('utf8');
};

interface Row { spec: string; state: string }
/** 規格表的資料列。以第二欄連結的目標檔名辨識；第三欄也常連到別的規格，不算它們的列。 */
function rows(index: string): Row[] {
  return index.split('\n').flatMap(line => {
    if (!line.startsWith('|')) return [];
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map(cell => cell.trim());
    return [...(cells[1] ?? '').matchAll(/\]\((?:\.\/)?specs\/([^)#\s]+\.md)(?:#[^)]*)?\)/g)].map(m => ({ spec: `${SPECS}${m[1]}`, state: cells[2] ?? '' }));
  });
}

export function checkIndex(root: string): Result {
  const index = read(root, INDEX), listed = rows(index), problems: Problem[] = [], old = { undated: 0, stale: 0 };
  let newest = '';
  for (const spec of new Git(root).files().filter(path => specDate(path) !== undefined && readRegular(root, path, { content: false })).sort()) {
    const mine = listed.filter(row => row.spec === spec), date = specDate(spec)!, current = date >= SPEC_SINCE;
    const status = realDate(find(read(root, spec).split('\n').slice(0, 6).join('\n'), new RegExp(`^\\**\\s*(?:状态|狀態)（${DATE}）：`, 'm')));
    if (!current) {
      const first = realDate(find(mine[0]?.state ?? '', new RegExp(DATE)));
      if (first === undefined) old.undated++; else if (status !== undefined && first < status) old.stale++;
      continue;
    }
    const bad = (code: string) => { problems.push({ code, at: spec }); };
    if (mine.length !== 1) bad('index_row');
    if (status === undefined) bad('index_status');
    for (const { state } of mine) {
      const shown = realDate(find(state, new RegExp(`^[^（|]+（${DATE}）`)));
      if (shown === undefined) { bad('index_date'); continue; }
      if (status !== undefined && shown < status) bad('index_stale');
      if (shown > newest) newest = shown;
    }
  }
  const updated = realDate(find(index.split(/^## /m)[0]!, new RegExp(`更新日期：${DATE}`)));
  if (updated === undefined || updated < newest) problems.push({ code: 'index_updated', at: INDEX });
  const note = `更早的規格：沒有日期 ${old.undated}，早於狀態日期 ${old.stale}`;
  return { code: problems.length > 0 ? 1 : 0, report: true, lines: [...new Set(problems.map(show)), note] };
}
