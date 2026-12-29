/**
 * 依目前觀察到的技術指紋，從既有產品 Skill 路由表挑出通用參考檔。
 * 規則只含通用技術線索；匹配以單次觀察為單位，不跨工具、檔案或回合累積 tag。
 * 宿主僅負責掃描工具結果欄位白名單與排程注入；模型是否閱讀或採用由模型自行判斷。
 */
import { readSkill, type SkillEntry } from './skills.js';

/** 單檔參考上限；超過視為產品設定錯誤，不在執行期截斷正文。 */
export const MAX_SKILL_REFERENCE_BYTES = 20_480;
/** 每筆觀察最多掃描的字元數。 */
export const MAX_SCAN_CHARS = 32_768;
/** 每回合最多注入一份 reference、每題同時最多三份佔用名額。 */
export const MAX_REFERENCES_PER_TURN = 1;
export const MAX_REFERENCES_PER_CHALLENGE = 3;
/** 名額滿後，每題最多以更高 priority 的匹配汰換已注入項目的次數。 */
export const MAX_SKILL_UPGRADES_PER_CHALLENGE = 2;

/**
 * 低特異性字串：單獨出現不計分也不滿足必要 tag 組。
 * 規則不得把它們當成唯一線索，避免一般 HTML、JSON、設定檔或樣板程式碼誤觸發。
 */
export const GENERIC_SIGNAL_TERMS: readonly string[] = [
  'content-length', 'charset', 'utf-8', 'decode(', 'server', 'open(', 'write(', '.jar', 'elf', 'constructor', 'prototype', 'thenable'
];
const GENERIC = new Set(GENERIC_SIGNAL_TERMS.map(term => term.toLowerCase()));

export interface SkillSignal {
  tag: string;
  weight: number;
  /** 線性字面比對；預設不分大小寫，class 名等可用 caseSensitive。 */
  includes?: string | readonly string[];
  /** 需要時才用簡單、有界的 pattern；不可用災難性回溯。 */
  pattern?: RegExp;
  caseSensitive?: boolean;
}

export interface SkillRouteRule {
  id: string;
  skill: string;
  /** 相對於 skill 目錄的路徑，例如 references/deserialization-and-chains.md。 */
  file: string;
  /** 數字越大越先注入。 */
  priority: number;
  signals: readonly SkillSignal[];
  minScore: number;
  minDistinctSignals: number;
  /** 每個內層陣列是一個必要組：同一次觀察內至少命中其中一個 tag；所有組都要滿足。 */
  requiredTagGroups: readonly (readonly string[])[];
}

export interface ScanObservation {
  tool: string;
  toolCallId?: string;
  /** 觀察的來源檔案路徑（若有）；只用於路由結果的來源標示，不進 trace 原文。 */
  path?: string;
  text: string;
}

export interface ToolScanRecord {
  tool: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  isError: boolean;
  value?: unknown;
  /** 相容直接傳入 execute wrapper 紀錄的形狀。 */
  outcome?: { value?: unknown };
}

export interface SkillRouteMatch {
  key: string;
  ruleId: string;
  skill: string;
  file: string;
  priority: number;
  score: number;
  matchedTags: string[];
  sourceToolCalls: string[];
}

const sig = (tag: string, weight: number, includes: readonly string[]): SkillSignal => ({ tag, weight, includes });
const sigPattern = (tag: string, weight: number, pattern: RegExp): SkillSignal => ({ tag, weight, pattern });
const rule = (
  id: string, skill: string, file: string, priority: number,
  signals: readonly SkillSignal[], minScore: number, minDistinctSignals: number,
  requiredTagGroups: readonly (readonly string[])[]
): SkillRouteRule => ({ id, skill, file, priority, signals, minScore, minDistinctSignals, requiredTagGroups });

// 核心四類與其他高特異性類別；所有字面皆為通用技術指紋，不含任何題名、端點、旗標或利用字串。
// Java 序列化指紋分成 API、過濾器與一般 context 三類；只有強特異性 tag 能單獨觸發，
// 避免一般文字中的 disallowed／readObject 誤觸發，同時不必等同一個檔案同時出現寫入與 classpath。
const JAVA_SERIALIZER_API = sig('java-serializer-api', 5, [
  'org.apache.fury', 'furybuilder', 'fury.serializer', 'kryo', 'hessianinput', 'objectinputstream', 'readunshared'
]);
const JAVA_FILTER_API = sig('java-filter-api', 5, [
  'resolveclass', 'classresolver', 'objectinputfilter', 'serialfilter', 'disallowed list', 'disallowed classes'
]);
const JAVA_SERIALIZER_CONTEXT = sig('java-serializer-context', 2, [
  'readobject(', 'serializable', 'externalizable', 'templatesimpl', 'signedobject', 'invocationhandler'
]);
const EXTERNAL_WRITE = sig('external-write', 3, [
  'file_put_contents', 'writefile', 'writefilesync', 'write_all_bytes', 'write_all_text', 'write_bytes', 'write_text',
  'files.write', 'filewriter', 'fileoutputstream', 'outputstream', 'filechannel', 'bufferedwriter', 'upload.save', 'transferto'
]);
const CLASSPATH_LOAD = sig('classpath-or-load', 3, [
  'web-inf', 'classloader', 'urlclassloader', 'loadclass', 'defineclass', 'classpath', 'class.forname', 'getclassloader'
]);
// JNDI／JDBC／Hessian 以 Java 限定名或區分大小寫的類名比對；避免 React 的 initialContext／objectFactory／serializerFactory 等 JS 識別字誤觸發。
const JNDI_JDBC_HESSIAN = [
  sig('jndi-entry', 5, ['javax.naming', 'com.sun.jndi', 'jndi:', 'ldap://', 'rmi://']),
  sigPattern('jndi-entry', 5, /\bnew\s+InitialContext\s*\(/),
  sig('jdbc-entry', 4, ['jdbc:', 'javax.sql.datasource', 'org.springframework.jdbc']),
  sigPattern('jdbc-entry', 4, /\b(?:JdbcRowSetImpl|java\.sql\.DriverManager|javax\.sql\.DataSource)\b/),
  sig('hessian-entry', 5, ['com.caucho.hessian']),
  sigPattern('hessian-entry', 5, /\b(?:HessianProxyFactory|HessianInput)\b/)
] as const;
const RSC_FLIGHT = sig('rsc-flight', 5, [
  'next-action', 'react-server-dom-webpack', 'decodereply', 'decodeaction', '_bundlerconfig', 'react server components'
]);
const NEXT_CONTEXT = sig('next-context', 1, ['next.config', '_next/static', 'x-nextjs']);
const MANUAL_HTTP_PARSE = sig('manual-http-parse', 4, [
  'parse_headers', 'parseheaders', 'parse_http', 'parsehttp', 'parse_request', 'parserequest', 'read_request', 'readrequest',
  'chunk_size', 'chunksize', 'parse_chunk', 'parsechunk', 'header_end', 'headerend', 'header_block', 'headerblock',
  'requestline', 'request_line', 'bufio.reader', 'split("\\r', "split('\\r"
]);
const ENCODING_PARSE = sig('encoding-parse', 4, [
  'unicodedata.normalize', 'unicodedata', 'isdigit', 'isnumeric', 'unquote', 'urldecode', 'url_decode', 'fromhex', 'bytes.fromhex'
]);
const NUMERIC_PARSE_CONTEXT = sig('numeric-parse-context', 3, [
  'int(', 'atoi(', 'parseint(', 'strtol(', 'parse_uint'
]);
const EXEC_LOAD_SINK = sig('exec-load-sink', 3, [
  'exec(', 'eval(', 'subprocess', 'os.system', 'popen', 'child_process', 'process.builder', 'runtime.getruntime',
  'classloader', 'loadclass', 'class.forname', 'importlib', 'include('
]);
const USER_CONTROLLED_INPUT = sig('user-controlled-input', 2, [
  'headers', 'request', 'params', 'query', 'form', 'client', 'user_input', 'untrusted', 'raw', 'upload'
]);

export const SKILL_ROUTE_RULES: readonly SkillRouteRule[] = [
  // 1) Java 過濾型反序列化：序列化 API 或過濾器任一強訊號即可載入方法卡；
  //    寫入→載入另由 file-write 規則在同一觀察內獨立判斷，不要求三個技術同時出現於同一檔。
  rule('java-filtered-deser-chains', 'web-exploitation', 'references/deserialization-and-chains.md', 90,
    [JAVA_SERIALIZER_API, JAVA_FILTER_API, JAVA_SERIALIZER_CONTEXT], 5, 1,
    [['java-serializer-api', 'java-filter-api']]),
  rule('java-filtered-deser-cve-java', 'web-cve-playbook', 'references/cve-java-jvm.md', 85,
    [JAVA_SERIALIZER_API, JAVA_FILTER_API, JAVA_SERIALIZER_CONTEXT], 5, 1,
    [['java-serializer-api', 'java-filter-api']]),
  rule('classpath-write-exec', 'web-exploitation', 'references/file-upload-and-path.md', 80,
    [EXTERNAL_WRITE, CLASSPATH_LOAD], 6, 2,
    [['external-write'], ['classpath-or-load']]),
  rule('write-exec-user-input', 'web-exploitation', 'references/file-upload-and-path.md', 79,
    [EXTERNAL_WRITE, EXEC_LOAD_SINK, USER_CONTROLLED_INPUT], 8, 3,
    [['external-write'], ['exec-load-sink'], ['user-controlled-input']]),

  // 2) JNDI／JDBC／Hessian：高特異性入口即足以路由到 Java CVE 與反序列化參考。
  rule('java-jndi-jdbc-cve', 'web-cve-playbook', 'references/cve-java-jvm.md', 84,
    JNDI_JDBC_HESSIAN, 4, 1, [['jndi-entry', 'jdbc-entry', 'hessian-entry']]),
  rule('java-jndi-jdbc-deser', 'web-exploitation', 'references/deserialization-and-chains.md', 83,
    JNDI_JDBC_HESSIAN, 4, 1, [['jndi-entry', 'jdbc-entry', 'hessian-entry']]),

  // 3) RSC／Flight／Next.js：只有 Next 環境字樣（next.config、_next/static、x-nextjs）單獨出現不觸發。
  rule('next-rsc-flight', 'web-cve-playbook', 'references/cve-js-node.md', 82,
    [RSC_FLIGHT, NEXT_CONTEXT], 5, 1, [['rsc-flight']]),

  // 4) HTTP 原始碼解析差異：同檔需自寫解析與數值／編碼解析差異；寫入＋執行匯點另路由到寫檔執行參考。
  rule('http-parser-differential', 'web-session-diagnosis', 'references/input-to-observable-effect.md', 82,
    [MANUAL_HTTP_PARSE, ENCODING_PARSE, NUMERIC_PARSE_CONTEXT], 8, 2,
    [['manual-http-parse'], ['encoding-parse']]),

  // 其他高特異性類別；全部要求單一高特異性 tag 或同檔組合，避免一般樣板程式碼誤觸發。
  rule('php-unserialize', 'web-exploitation', 'references/deserialization-and-chains.md', 70,
    [sig('php-magic', 5, ['__wakeup', '__destruct', '__tostring', 'phar://', 'unserialize(', 'o:4:"'])], 5, 1, [['php-magic']]),
  rule('php-cve', 'web-cve-playbook', 'references/cve-python-php.md', 68,
    [sig('php-cve', 5, ['php://filter', 'php-cgi', 'php-fpm', 'cve-2024-4577', 'cve-2019-11043', 'thinkphp', 'craft cms', 'wordpress'])], 5, 1, [['php-cve']]),
  rule('python-cve', 'web-cve-playbook', 'references/cve-python-php.md', 67,
    [sig('python-cve', 5, ['werkzeug debugger', 'aiohttp static', 'cve-2024-23334', 'cve-2022-28346', 'cve-2022-34265', 'ctfd/'])], 5, 1, [['python-cve']]),
  rule('template-expression', 'web-exploitation', 'references/template-and-expression.md', 66,
    [sig('template-sink', 5, ['render_template_string', 'jinja2', 'twig_environment', 'twig\\', 'freemarker.template', 'freemarker', 'org.apache.velocity', 'velocityengine', 'thymeleaf', 'spel-expression', 'ognlcontext', 'ejs.render', 'handlebars.compile', 'liquidjs'])], 5, 1, [['template-sink']]),
  rule('sql-nosql-injection', 'web-exploitation', 'references/injection-sql-nosql-cmd.md', 65,
    [sig('sql-or-nosql', 5, ['union select', 'information_schema', 'sqlite_master', 'pg_catalog', 'xp_cmdshell', '$ne', '$gt', '$regex', '$where', '$function', 'or 1=1', 'mongodb'])], 5, 1, [['sql-or-nosql']]),
  rule('auth-jwt-oauth', 'web-exploitation', 'references/auth-jwt-and-access.md', 64,
    [sig('auth-token', 4, ['jwt.verify', 'jsonwebtoken', 'jwt.decode', 'jwt.sign', 'jwt-header', 'oauth2', 'openid-configuration', 'jwks_uri', 'redirect_uri', 'alg: none', '"alg"', 'samlresponse', 'samlrequest', 'itsdangerous'])], 4, 1, [['auth-token']]),
  rule('xxe-xml', 'web-exploitation', 'references/xxe-and-xml-parsers.md', 63,
    [sig('xml-xxe', 5, ['<!entity', 'system "file://', "system 'file://", 'xml external entity', 'documentbuilderfactory', 'resolve_entities', 'xinclude', 'lxml.etree'])], 5, 1, [['xml-xxe']]),
  rule('protocol-surfaces', 'web-exploitation', 'references/protocol-surfaces.md', 62,
    [sig('protocol-surface', 5, ['application/grpc', 'grpc-status', 'graphql', 'introspectionquery', 'sec-websocket-protocol', 'websocket upgrade', 'text/event-stream'])], 5, 1, [['protocol-surface']]),
  rule('ssrf-http-parsing', 'web-exploitation', 'references/ssrf-and-http-parsing.md', 61,
    [sig('ssrf-strong', 5, ['gopher://', 'dict://', 'file:///etc', 'x-original-url', 'x-rewrite-url', 'request smuggling', 'ipv6-mapped'])], 5, 1, [['ssrf-strong']]),
  rule('node-client-side', 'web-exploitation', 'references/node-and-client-side.md', 60,
    [sig('proto-pollution', 4, ['__proto__', 'prototype pollution']),
      sig('node-merge-sink', 3, ['lodash.merge', 'qs.parse', 'deepmerge', 'object.assign'])], 7, 2,
    [['proto-pollution'], ['node-merge-sink']]),
  rule('proxy-infra-cve', 'web-cve-playbook', 'references/cve-http-proxy-auth.md', 59,
    [sig('infra-cve', 5, ['x-jenkins', 'grafana', 'cve-2021-41773', 'cve-2021-42013', 'cve-2021-43798', 'cve-2024-23897', 'apisix', 'cve-2026-39999', 'cve-2026-34486', 'cve-2026-142748'])], 5, 1, [['infra-cve']])
];

const includesOf = (signal: SkillSignal): string[] => signal.includes === undefined ? [] : Array.isArray(signal.includes) ? [...signal.includes] : [signal.includes as string];
const isGenericTerm = (term: string): boolean => GENERIC.has(term.toLowerCase());
const escapeLiteral = (term: string): string => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 英數結尾的字面加詞界，避免 print( 命中 int(、$next 命中 $ne、spelling 命中 spel。 */
const boundedLiteral = (term: string): string => {
  const left = /^[A-Za-z0-9_]/.test(term) ? '(?<![A-Za-z0-9_])' : '';
  const right = /[A-Za-z0-9_]$/.test(term) ? '(?![A-Za-z0-9_])' : '';
  return `${left}${escapeLiteral(term)}${right}`;
};
/** 每個 signal 的字面 includes 預編譯成線性的字面 alternation；不含回溯量詞。 */
const SIGNAL_MATCHERS = new WeakMap<SkillSignal, RegExp | null>();
function signalMatcher(signal: SkillSignal): RegExp | null {
  let matcher = SIGNAL_MATCHERS.get(signal);
  if (matcher !== undefined) return matcher;
  const terms = includesOf(signal).filter(term => !isGenericTerm(term));
  matcher = terms.length ? new RegExp(terms.map(boundedLiteral).join('|'), signal.caseSensitive ? '' : 'i') : null;
  SIGNAL_MATCHERS.set(signal, matcher);
  return matcher;
}

/** 驗證規則目標存在、大小在上限內且欄位自洽；prepare 啟動時 fail-fast。 */
export function validateSkillRouteRules(skills: readonly SkillEntry[], sizes?: ReadonlyMap<string, number> | ((key: string) => number | undefined)): void {
  const byName = new Map(skills.map(skill => [skill.name, skill]));
  const ids = new Set<string>();
  const sizeOf = (key: string): number | undefined => typeof sizes === 'function' ? sizes(key) : sizes?.get(key);
  for (const rule of SKILL_ROUTE_RULES) {
    if (!rule.id || ids.has(rule.id)) throw new Error(`skill route rule id invalid or duplicated: ${rule.id}`);
    ids.add(rule.id);
    const skill = byName.get(rule.skill);
    if (!skill) throw new Error(`skill route rule ${rule.id}: unknown skill ${rule.skill}`);
    if (!skill.references.includes(rule.file)) throw new Error(`skill route rule ${rule.id}: missing reference ${rule.skill}/${rule.file}`);
    const bytes = sizeOf(`${rule.skill}/${rule.file}`) ?? skill.fileBytes?.[rule.file];
    if (bytes !== undefined && (!Number.isFinite(bytes) || bytes > MAX_SKILL_REFERENCE_BYTES)) {
      throw new Error(`skill route rule ${rule.id}: reference ${rule.skill}/${rule.file} exceeds ${MAX_SKILL_REFERENCE_BYTES} bytes`);
    }
    if (!Number.isFinite(rule.priority) || !Number.isFinite(rule.minScore) || rule.signals.length === 0) throw new Error(`skill route rule ${rule.id}: invalid scoring`);
    const tags = new Set<string>();
    for (const signal of rule.signals) {
      if (!signal.tag || !Number.isFinite(signal.weight) || signal.weight < 0) throw new Error(`skill route rule ${rule.id}: invalid signal`);
      const terms = includesOf(signal);
      if (signal.pattern === undefined && terms.length === 0) throw new Error(`skill route rule ${rule.id}: signal ${signal.tag} has no match rule`);
      if (signal.pattern === undefined && terms.every(isGenericTerm)) throw new Error(`skill route rule ${rule.id}: signal ${signal.tag} only uses generic terms`);
      tags.add(signal.tag);
    }
    for (const group of rule.requiredTagGroups) {
      if (group.length === 0 || group.some(tag => !tags.has(tag))) throw new Error(`skill route rule ${rule.id}: required tag group references unknown signal`);
    }
    if (rule.minDistinctSignals > tags.size) throw new Error(`skill route rule ${rule.id}: minDistinctSignals exceeds signals`);
  }
}

export interface RuleEvaluation { score: number; distinctSignals: number; matchedTags: string[] }

function evaluateWithText(rule: SkillRouteRule, observationText: string): RuleEvaluation | undefined {
  const matched = new Map<string, number>();
  for (const signal of rule.signals) {
    let hit = false;
    const matcher = signalMatcher(signal);
    if (matcher?.test(observationText)) hit = true;
    if (!hit && signal.pattern !== undefined) {
      signal.pattern.lastIndex = 0;
      if (signal.pattern.test(observationText)) hit = true;
    }
    if (hit) {
      const current = matched.get(signal.tag);
      if (current === undefined || signal.weight > current) matched.set(signal.tag, signal.weight);
    }
  }
  if (matched.size < rule.minDistinctSignals) return undefined;
  let score = 0;
  for (const weight of matched.values()) score += weight;
  if (score < rule.minScore) return undefined;
  for (const group of rule.requiredTagGroups) {
    if (!group.some(tag => matched.has(tag))) return undefined;
  }
  return { score, distinctSignals: matched.size, matchedTags: rule.signals.map(s => s.tag).filter(tag => matched.has(tag)) };
}

/** 單一觀察的規則評估；pattern 或字面 includes 線性比對，通用字串不計分。 */
export function evaluateRule(rule: SkillRouteRule, observationText: string): RuleEvaluation | undefined {
  return evaluateWithText(rule, observationText);
}

export interface SkillRouterOptions {
  maxPerChallenge?: number;
  maxPerTurn?: number;
  onEvent?: (type: string, data: Record<string, unknown>) => void;
}

/** 注入與候選清單的排序：priority、score 由高到低，同分依 ruleId。 */
const byRank = (a: SkillRouteMatch, b: SkillRouteMatch): number =>
  b.priority - a.priority || b.score - a.score || a.ruleId.localeCompare(b.ruleId);

/**
 * 每題一個 router，與 skill 工具共用 loadedSkills（key 為 `${skill}/${file}`）。
 * pending 只保留目前仍合格的匹配；真正送出時才 markInjected 佔用名額。名額滿後，嚴格較高的 priority
 * 可汰換最低者（有次數上限）；被汰換的 key 留在 loadedSkills，不再自動注入。
 */
export class SkillRouter {
  readonly #pending = new Map<string, SkillRouteMatch>();
  /** 目前佔用名額的自動注入；插入順序即注入順序，同 priority 時汰換最早的。 */
  readonly #active = new Map<string, SkillRouteMatch>();
  /** 曾暫緩的匹配（每個 key 留最佳一筆），供壓縮後列出未注入的候選。 */
  readonly #deferredMatches = new Map<string, SkillRouteMatch>();
  readonly #deferred = new Set<string>();
  readonly #options: SkillRouterOptions;
  #upgrades = 0;

  constructor(private readonly loadedSkills: Set<string>, options: SkillRouterOptions = {}) {
    this.#options = options;
  }

  get injectedCount(): number { return this.#active.size; }
  get upgradeCount(): number { return this.#upgrades; }
  get pendingCount(): number { return this.#pending.size; }

  observe(observations: readonly ScanObservation[]): void {
    for (const observation of observations) {
      const text = observation.text;
      if (!text) continue;
      for (const rule of SKILL_ROUTE_RULES) {
        try {
          const evaluation = evaluateWithText(rule, text);
          if (!evaluation) continue;
          const key = `${rule.skill}/${rule.file}`;
          if (this.loadedSkills.has(key) || this.#active.has(key)) continue;
          const source = observation.toolCallId ?? observation.tool;
          const match: SkillRouteMatch = {
            key, ruleId: rule.id, skill: rule.skill, file: rule.file, priority: rule.priority,
            score: evaluation.score, matchedTags: evaluation.matchedTags, sourceToolCalls: [source]
          };
          const existing = this.#pending.get(key);
          if (!existing) this.#pending.set(key, match);
          else {
            const merged: SkillRouteMatch = {
              ...(this.#better(match, existing) ? match : existing),
              sourceToolCalls: [...new Set([...existing.sourceToolCalls, ...match.sourceToolCalls])],
              matchedTags: [...new Set([...existing.matchedTags, ...match.matchedTags])]
            };
            this.#pending.set(key, merged);
          }
        } catch (error) {
          this.#options.onEvent?.('retrieval.error', { ruleId: rule.id, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    this.#refresh();
  }

  #maxPerChallenge(): number { return this.#options.maxPerChallenge ?? MAX_REFERENCES_PER_CHALLENGE; }
  #better(a: SkillRouteMatch, b: SkillRouteMatch): boolean {
    if (a.priority !== b.priority) return a.priority > b.priority;
    if (a.score !== b.score) return a.score > b.score;
    return a.ruleId < b.ruleId;
  }
  /** 佔用名額中 priority 最低者；同分時 Map 順序保證取最早注入者。 */
  #lowestActive(): SkillRouteMatch | undefined {
    let lowest: SkillRouteMatch | undefined;
    for (const match of this.#active.values()) if (!lowest || match.priority < lowest.priority) lowest = match;
    return lowest;
  }
  /** 唯一的合格判斷。同 priority 不汰換，避免同級參考互相擠出。 */
  #eligible(match: SkillRouteMatch): boolean {
    if (this.loadedSkills.has(match.key) || this.#active.has(match.key)) return false;
    if (this.#active.size < this.#maxPerChallenge()) return true;
    const lowest = this.#lowestActive();
    return lowest !== undefined && this.#upgrades < MAX_SKILL_UPGRADES_PER_CHALLENGE && match.priority > lowest.priority;
  }
  /**
   * 狀態改變後重算 pending：已載入或佔用名額的靜默移出，其餘不合格者記 defer 後移出。
   * 名額填滿當下不整批清空：仍高於最低名額的匹配要留到下一回合汰換。
   */
  #refresh(): void {
    for (const [key, match] of this.#pending) {
      if (this.#eligible(match)) continue;
      this.#pending.delete(key);
      if (!this.loadedSkills.has(key) && !this.#active.has(key)) this.#defer(match, 'challenge_limit');
    }
  }
  #sorted(): SkillRouteMatch[] { return [...this.#pending.values()].sort(byRank); }
  #defer(match: SkillRouteMatch, reason: string): void {
    const known = this.#deferredMatches.get(match.key);
    if (!known || this.#better(match, known)) this.#deferredMatches.set(match.key, match);
    const id = `${match.key}\0${reason}`;
    if (this.#deferred.has(id)) return;
    this.#deferred.add(id);
    this.#options.onEvent?.('retrieval.defer', {
      trigger: 'tool_fingerprint', source: 'skill', item: match.key, ruleId: match.ruleId,
      score: match.score, matchedTags: match.matchedTags, sourceToolCalls: match.sourceToolCalls, reason
    });
  }

  /** 查看下一個可注入的匹配但不消耗 pending；headroom 不足時使用。 */
  peekPending(): SkillRouteMatch | undefined {
    this.#refresh();
    return this.#sorted()[0];
  }

  /** 取出本回合最多一份匹配；未 markInjected 前不佔名額。 */
  drainPending(): SkillRouteMatch | undefined {
    if (this.#maxPerTurn() <= 0) return undefined;
    this.#refresh();
    const next = this.#sorted()[0];
    if (next) this.#pending.delete(next.key);
    return next;
  }

  /** 內容確定送出後呼叫。名額已滿時汰換最低 priority 者並回報其 key，由呼叫端寫進紀錄。 */
  markInjected(match: SkillRouteMatch, bytes: number, messageId?: string): { replaced?: string } {
    void bytes; void messageId;
    this.#pending.delete(match.key);
    if (this.#active.has(match.key)) return {};
    let replaced: string | undefined;
    if (this.#active.size >= this.#maxPerChallenge()) {
      replaced = this.#lowestActive()?.key;
      if (replaced !== undefined) { this.#active.delete(replaced); this.#upgrades++; }
    }
    this.#active.set(match.key, match);
    this.loadedSkills.add(match.key);
    this.#refresh();
    return replaced === undefined ? {} : { replaced };
  }

  #maxPerTurn(): number { return this.#options.maxPerTurn ?? MAX_REFERENCES_PER_TURN; }

  /** 已載入／已注入的 key（含模型手動用 skill 讀過的）。 */
  loadedList(): string[] { return [...this.loadedSkills].sort(); }

  /** 曾暫緩且目前仍未載入的候選，依注入優先序排（priority、score 由高到低）。 */
  deferredList(limit = 5): SkillRouteMatch[] {
    return [...this.#deferredMatches.values()]
      .filter(match => !this.loadedSkills.has(match.key) && !this.#active.has(match.key))
      .sort(byRank).slice(0, limit);
  }

  /** 規則讀取或注入失敗時移除單一 pending，不標成已載入。 */
  dropPending(key: string): void { this.#pending.delete(key); }

  /** 會話結束時把尚未送出的 pending 記為 deferred。 */
  deferPending(reason = 'session_end'): void {
    for (const match of this.#pending.values()) this.#defer(match, reason);
    this.#pending.clear();
  }
}

const capText = (text: string): string => text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const asString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

const decodeExcerpt = (excerpt: unknown): string => {
  if (!isObject(excerpt)) return '';
  const data = asString(excerpt.data);
  if (data === undefined || data === '') return '';
  const encoding = asString(excerpt.encoding);
  if (encoding === 'base64') return Buffer.from(data, 'base64').toString('utf8');
  return data;
};

const SENSITIVE_HEADER = /^(?:(?:set-)?cookie\d*|authorization|proxy-authorization|x-api-key|api[-_]?key|x-auth[-_]?token|.*(?:secret|token|password|passwd).*)$/i;

const sanitizedHeaders = (raw: unknown): string => {
  if (!isObject(raw)) return '';
  const lines: string[] = [];
  for (const [name, value] of Object.entries(raw)) {
    if (SENSITIVE_HEADER.test(name)) continue;
    if (typeof value === 'string') lines.push(`${name}: ${value}`);
    else if (Array.isArray(value) && value.every(item => typeof item === 'string')) lines.push(`${name}: ${value.join(', ')}`);
  }
  return lines.join('\n');
};

function httpObservation(tool: string, toolCallId: string | undefined, result: Record<string, unknown>, redact?: (text: string) => string): ScanObservation | undefined {
  const headers = sanitizedHeaders(result.headers);
  const preview = asString(result.preview) ?? '';
  const body = [headers, preview].filter(Boolean).join('\n');
  if (!body) return undefined;
  const text = capText(redact ? redact(body) : body);
  return { tool, ...(toolCallId ? { toolCallId } : {}), text };
}

/**
 * 只掃描 solver 工具結果的欄位白名單；每筆/page 上限 32,768 字元。
 * 參數回聲、callback_poll、失敗結果與模型寫過的檔案都不列入觀察。
 */
export function extractScanObservations(records: readonly ToolScanRecord[], written: ReadonlySet<string> | readonly string[] = new Set(), redact?: (text: string) => string): ScanObservation[] {
  const writtenPaths: ReadonlySet<string> = written instanceof Set ? written : new Set(written);
  const out: ScanObservation[] = [];
  for (const record of records) {
    if (record.isError) continue;
    const value = record.value !== undefined ? record.value : record.outcome?.value;
    const callId = record.toolCallId;
    switch (record.tool) {
      case 'ctf_workspace_read': {
        if (!isObject(value)) break;
        const text = asString(value.text);
        if (text === undefined) break;
        const argPath = asString(record.args?.path), valuePath = asString(value.path);
        const path = argPath ?? valuePath;
        if ((argPath && writtenPaths.has(argPath)) || (valuePath && writtenPaths.has(valuePath))) break;
        if (text) out.push({ tool: record.tool, ...(callId ? { toolCallId: callId } : {}), ...(path ? { path } : {}), text: capText(redact ? redact(text) : text) });
        break;
      }
      case 'ctf_workspace_search': {
        if (!isObject(value) || !Array.isArray(value.matches)) break;
        const grouped = new Map<string, string[]>();
        for (const match of value.matches) {
          if (!isObject(match)) continue;
          const path = asString(match.path), snippet = asString(match.snippet);
          if (!path || snippet === undefined || writtenPaths.has(path)) continue;
          const list = grouped.get(path) ?? [];
          list.push(snippet);
          grouped.set(path, list);
        }
        for (const [path, snippets] of grouped) {
          const text = snippets.join('\n');
          if (text) out.push({ tool: record.tool, ...(callId ? { toolCallId: callId } : {}), path, text: capText(redact ? redact(text) : text) });
        }
        break;
      }
      case 'ctf_workspace_list': {
        if (!isObject(value) || !Array.isArray(value.entries)) break;
        const names = value.entries.flatMap(entry => isObject(entry) && typeof entry.name === 'string' ? [entry.name] : []);
        const text = names.join('\n');
        if (text) out.push({ tool: record.tool, ...(callId ? { toolCallId: callId } : {}), text: capText(redact ? redact(text) : text) });
        break;
      }
      case 'ctf_job_run': {
        if (!isObject(value) || !isObject(value.excerpts)) break;
        const parts: string[] = [];
        for (const streamName of ['stdout', 'stderr'] as const) {
          const excerpt = value.excerpts[streamName];
          if (!isObject(excerpt)) continue;
          const data = decodeExcerpt(excerpt);
          if (data) parts.push(data);
          const tail = excerpt.tail;
          if (isObject(tail)) {
            const tailData = decodeExcerpt({ ...tail, encoding: tail.encoding ?? excerpt.encoding });
            if (tailData) parts.push(tailData);
          }
        }
        const text = parts.join('\n');
        if (text) out.push({ tool: record.tool, ...(callId ? { toolCallId: callId } : {}), text: capText(redact ? redact(text) : text) });
        break;
      }
      case 'ctf_job_read': {
        if (!isObject(value)) break;
        const data = asString(value.data);
        if (!data) break;
        const bytes = Buffer.from(data, 'base64');
        if (!bytes.length) break;
        let zeros = 0;
        for (const byte of bytes) if (byte === 0) zeros++;
        if (zeros / bytes.length > 0.05) break;
        const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        if (text) out.push({ tool: record.tool, ...(callId ? { toolCallId: callId } : {}), text: capText(redact ? redact(text) : text) });
        break;
      }
      case 'ctf_http_request': {
        if (!isObject(value)) break;
        const observation = httpObservation(record.tool, callId, value, redact);
        if (observation) out.push(observation);
        break;
      }
      case 'ctf_http_batch': {
        if (!isObject(value) || !Array.isArray(value.results)) break;
        for (const result of value.results) {
          if (!isObject(result) || result.ok !== true) continue;
          const observation = httpObservation(record.tool, callId, result, redact);
          if (observation) out.push(observation);
        }
        break;
      }
      default:
        break;
    }
  }
  return out;
}

/** 注入內容的固定前導說明；不是題目事實，也不代表規則已證實適用。 */
export const SKILL_ROUTE_PREAMBLE = '以下依目前觀察到的技術特徵自動附上，未證實適用；僅為通用方法參考，不是題目事實。';

export function formatSkillRouteInjection(match: Pick<SkillRouteMatch, 'skill' | 'file'>, body: string): string {
  return `${SKILL_ROUTE_PREAMBLE}\n\n### ${match.skill}/${match.file}\n\n${body}`;
}

/** 讀取規則目標正文並檢查單檔上限；失敗回傳原因供呼叫端記 trace 並降級。 */
export async function readRouteReference(skillRoot: string, match: Pick<SkillRouteMatch, 'skill' | 'file'>): Promise<{ ok: true; body: string; bytes: number } | { ok: false; reason: string }> {
  try {
    const body = await readSkill(skillRoot, match.skill, match.file);
    const bytes = Buffer.byteLength(body);
    if (bytes > MAX_SKILL_REFERENCE_BYTES) return { ok: false, reason: `reference exceeds ${MAX_SKILL_REFERENCE_BYTES} bytes` };
    return { ok: true, body, bytes };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
