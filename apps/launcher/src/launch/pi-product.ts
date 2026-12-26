// 產品 Pi 資產（product/pi/pi.json 與 agents/*.md）的嚴格讀取，以及由它與外部 Pi 設定導出的角色定義、思考層級
// 與 run 指紋。只做純轉換：不碰 run 目錄與引擎。
import { ownEntry, parseModelRef, type LoadedPiConfig, type PiRoleDefinition } from '@ctf/pi-bridge';
import { Blocked } from '../blocked.js';
import { parseFrontmatter } from '../method-index.js';
import { MANAGED_TOOLS } from '../control-service.js';
import { COORDINATOR, PRODUCT_FORBIDDEN_KEYS, assertNoAsk, configDigest, isPlainObject } from './config.js';

export interface PiProductRole { readonly disabled?: boolean; readonly allowedTools: readonly string[] }
export interface PiProduct {
  /** 依各 session 模型 `contextWindow` 換算的壓縮規則：預留比例與保留的原文上限（小視窗取剩餘一半）。 */
  readonly compaction: { readonly reserveRatio: number; readonly keepRecentTokens: number };
  readonly toolOutput: { readonly maxLines: number; readonly maxBytes: number };
  readonly roles: Readonly<Record<string, PiProductRole>>;
}

/** `subagent` 是唯一允許寫在角色清單裡的非受管工具，且只屬於 coordinator；`skill` 由 runtime 一律提供。 */
const SUBAGENT_TOOL = 'subagent';
const MANAGED_TOOL_IDS: ReadonlySet<string> = new Set(MANAGED_TOOLS.map(name => `ctf_${name.replaceAll('.', '_')}`));
const FILE = 'product pi.json';

function exactKeys(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Blocked(`${field} must be an object`);
  const extra = Object.keys(value).find(key => !keys.includes(key));
  if (extra !== undefined) throw new Blocked(`${field} has an unsupported key ${extra}`);
  return value;
}
function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Blocked(`${field} must be a positive integer`);
  return value;
}

function parseRole(name: string, raw: unknown): PiProductRole {
  const field = `${FILE} roles.${name}`;
  const entry = exactKeys(raw, field, ['disabled', 'allowedTools']);
  if (entry.disabled !== undefined && typeof entry.disabled !== 'boolean') throw new Blocked(`${field}.disabled must be a boolean`);
  const tools = entry.allowedTools;
  if (!Array.isArray(tools) || new Set(tools).size !== tools.length) throw new Blocked(`${field}.allowedTools must be a list of distinct tool names`);
  for (const tool of tools) {
    if (tool === SUBAGENT_TOOL && name === COORDINATOR) continue;
    if (typeof tool !== 'string' || !MANAGED_TOOL_IDS.has(tool)) throw new Blocked(`${field}.allowedTools has an unmanaged tool ${String(tool)}`);
  }
  return { ...(entry.disabled === true ? { disabled: true } : {}), allowedTools: tools as string[] };
}

/** 角色清單與 `agents/*.md` 必須一一對應；任何執行期欄位（model、provider、plugin…）一律拒絕。 */
export function parsePiProduct(document: unknown, agents: ReadonlySet<string>): PiProduct {
  if (!isPlainObject(document)) throw new Blocked(`${FILE} must be an object`);
  for (const key of PRODUCT_FORBIDDEN_KEYS) {
    if (Object.hasOwn(document, key)) throw new Blocked(`${FILE} must not contain runtime field ${key}`);
  }
  assertNoAsk(document);
  const top = exactKeys(document, FILE, ['compaction', 'toolOutput', 'roles']);
  const compaction = exactKeys(top.compaction, `${FILE} compaction`, ['reserveRatio', 'keepRecentTokens']);
  const ratio = compaction.reserveRatio;
  if (typeof ratio !== 'number' || !(ratio > 0 && ratio < 1)) throw new Blocked(`${FILE} compaction.reserveRatio must be between 0 and 1`);
  const toolOutput = exactKeys(top.toolOutput, `${FILE} toolOutput`, ['maxLines', 'maxBytes']);
  if (!isPlainObject(top.roles)) throw new Blocked(`${FILE} roles must be an object`);
  const roles = Object.fromEntries(Object.entries(top.roles).map(([name, raw]) => {
    if (!agents.has(name)) throw new Blocked(`${FILE} roles.${name} has no agents/${name}.md`);
    return [name, parseRole(name, raw)];
  }));
  const missing = [...agents].find(name => !Object.hasOwn(roles, name));
  if (missing !== undefined) throw new Blocked(`${FILE} has no role entry for agents/${missing}.md`);
  if (roles[COORDINATOR] === undefined || roles[COORDINATOR].disabled) throw new Blocked(`${FILE} must define an enabled ${COORDINATOR} role`);
  return {
    compaction: { reserveRatio: ratio, keepRecentTokens: positiveInteger(compaction.keepRecentTokens, `${FILE} compaction.keepRecentTokens`) },
    toolOutput: { maxLines: positiveInteger(toolOutput.maxLines, `${FILE} toolOutput.maxLines`), maxBytes: positiveInteger(toolOutput.maxBytes, `${FILE} toolOutput.maxBytes`) },
    roles,
  };
}

/** 角色檔的 frontmatter 之後就是 system prompt；方法論文字原樣使用。 */
export function rolePrompt(source: string, name: string): { prompt: string; mode: string } {
  const fields = parseFrontmatter(source);
  const header = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(source);
  if (!fields?.mode || !header) throw new Blocked(`agent ${name} needs description and mode frontmatter`);
  return { prompt: source.slice(header[0].length).replace(/^\s*\n/, ''), mode: fields.mode };
}

/** 停用角色不交給 runtime：既不建立也不可派工（控制面另以 `disabledRoles` 拒絕）。思考層級只由外部設定決定。 */
export function piRoleDefinitions(product: PiProduct, prompts: ReadonlyMap<string, { prompt: string; mode: string }>,
  disabledRoles: readonly string[]): Record<string, PiRoleDefinition> {
  return Object.fromEntries(Object.entries(product.roles).filter(([name]) => !disabledRoles.includes(name)).map(([name, role]) => {
    const source = prompts.get(name);
    if (!source) throw new Blocked(`agent ${name} has no prompt file`);
    return [name, { systemPrompt: source.prompt, mode: source.mode, allowedTools: [...role.allowedTools] }];
  }));
}

/** 角色實際使用的模型引用：角色指定優先，其次外部設定的預設模型（與 runtime 的解析順序一致）。 */
export const roleModelRef = (config: LoadedPiConfig, role: string): string => ownEntry<{ model?: string }>(config.agents, role)?.model ?? config.model;

/** 各啟用角色實際生效的思考層級：模型引用的 `#level`，沒寫就是 `off`。 */
export function roleThinkingLevels(config: LoadedPiConfig, roles: readonly string[]): Record<string, string> {
  return Object.fromEntries(roles.map(role => [role, parseModelRef(roleModelRef(config, role)).variant ?? 'off']));
}

/**
 * 有效引擎設定的指紋：用只含變數引用的外部文件與產品角色，加上實際套用的逾時與重試；控制面位址、token、
 * run 目錄等本次執行才有的值不進指紋。
 */
export function piConfigDigest(input: {
  config: LoadedPiConfig; roles: Readonly<Record<string, PiRoleDefinition>>; product: PiProduct;
  agentsFile: string | undefined; maxRetries: number;
}): string {
  const { config, roles, product, agentsFile, maxRetries } = input;
  const timeouts = Object.fromEntries(Object.entries(config.providers).map(([id, provider]) => [id, provider.timeouts]));
  return configDigest({ document: config.config, roles, compaction: product.compaction, toolOutput: product.toolOutput,
    agentsFile: agentsFile ?? null, timeouts, maxRetries });
}
