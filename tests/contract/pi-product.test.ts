import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MANAGED_TOOLS } from '../../apps/launcher/src/control-service.js';
import { PRODUCT_FORBIDDEN_KEYS } from '../../apps/launcher/src/launch/config.js';
import { parsePiProduct, piRoleDefinitions, rolePrompt, roleThinkingLevels, type PiProduct } from '../../apps/launcher/src/launch/pi-product.js';

const PRODUCT = join(__dirname, '../../product/pi');
const roleFiles = (root: string) => readdirSync(join(root, 'agents')).filter(name => name.endsWith('.md')).map(name => name.slice(0, -3)).sort();
const document = () => JSON.parse(readFileSync(join(PRODUCT, 'pi.json'), 'utf8')) as Record<string, any>;
const roles = roleFiles(PRODUCT);
const product = (): PiProduct => parsePiProduct(document(), new Set(roles));
const prompts = () => new Map(roles.map(name => [name, rolePrompt(readFileSync(join(PRODUCT, 'agents', `${name}.md`), 'utf8'), name)]));
const enabled = (value: PiProduct) => Object.keys(value.roles).filter(name => !value.roles[name]!.disabled).sort();

describe('product/pi 資產', () => {
  it('角色清單與角色檔一一對應；啟用的只有四個角色，只有 coordinator 能派工', () => {
    const value = product();
    expect(Object.keys(value.roles).sort()).toEqual(roles);
    expect(roles).toHaveLength(10);
    expect(enabled(value)).toEqual(['coordinator', 'domain-solver', 'recovery-critic', 'verifier']);
    for (const [name, role] of Object.entries(value.roles)) {
      expect(role.allowedTools.includes('subagent'), name).toBe(name === 'coordinator');
      // Pi 內建工具不直接啟用；skill 由 runtime 一律提供，不寫在清單裡。
      expect(role.allowedTools.filter(tool => tool !== 'subagent' && !tool.startsWith('ctf_')), name).toEqual([]);
    }
  });

  it('Recovery Critic 角色檔點名的每個 ctf_* 工具都在它自己的清單裡', () => {
    const text = readFileSync(join(PRODUCT, 'agents', 'recovery-critic.md'), 'utf8');
    const named = [...new Set(text.match(/\bctf_[a-z0-9_]+\b/g) ?? [])];
    expect(named.length).toBeGreaterThan(0);
    for (const tool of named) expect(product().roles['recovery-critic']!.allowedTools, tool).toContain(tool);
  });

  it('壓縮與工具輸出上限固定', () => {
    expect(product()).toMatchObject({ compaction: { reserveRatio: 0.25, keepRecentTokens: 15_000 }, toolOutput: { maxLines: 2000, maxBytes: 262_144 } });
  });

  it('不含任何執行期欄位、金鑰或供應商設定', () => {
    const text = readFileSync(join(PRODUCT, 'pi.json'), 'utf8');
    for (const key of [...PRODUCT_FORBIDDEN_KEYS, 'apiKey', 'baseUrl', 'headers', 'thinkingLevel', 'agents']) {
      expect(Object.hasOwn(document(), key), key).toBe(false);
      expect(text, key).not.toContain(`"${key}"`);
    }
  });

  it('停用角色不交給 runtime；system prompt 是角色檔 frontmatter 之後的原文', () => {
    const value = product();
    const disabled = Object.keys(value.roles).filter(name => value.roles[name]!.disabled);
    const definitions = piRoleDefinitions(value, prompts(), disabled);
    expect(Object.keys(definitions).sort()).toEqual(enabled(value));
    for (const [name, definition] of Object.entries(definitions)) {
      const source = readFileSync(join(PRODUCT, 'agents', `${name}.md`), 'utf8');
      expect(source.endsWith(definition.systemPrompt), name).toBe(true);
      expect(definition.systemPrompt, name).not.toContain('\nmode: ');
      expect(definition.mode, name).toBe(name === 'coordinator' ? 'primary' : 'subagent');
      expect(definition.allowedTools, name).toEqual([...value.roles[name]!.allowedTools]);
      // 思考層級只由外部 Pi 設定的模型引用決定。
      expect(definition).not.toHaveProperty('thinkingLevel');
    }
  });

  it('思考層級取角色模型引用的 #level，沒寫就是 off', () => {
    const config = { model: 'p/m#high', agents: { coordinator: { model: 'p/m#off' }, verifier: {} } } as never;
    expect(roleThinkingLevels(config, ['coordinator', 'domain-solver', 'verifier'])).toEqual({ coordinator: 'off', 'domain-solver': 'high', verifier: 'high' });
    expect(roleThinkingLevels({ model: 'p/m', agents: {} } as never, ['coordinator'])).toEqual({ coordinator: 'off' });
  });

  it('每個角色的 allowedTools 與停用清單固定，方法論檔沒有 model 覆寫或單題答案', () => {
    const value = product();
    const expected: Record<string, string[]> = {
      coordinator: ['ctf_challenge_assign', 'ctf_challenge_unassign', 'ctf_completion_request', 'ctf_progress_note', 'ctf_progress_read', 'ctf_recon_note', 'ctf_task_stop', 'ctf_verification_read', 'subagent'],
      intake: ['ctf_challenge_list', 'ctf_challenge_read'],
      recon: ['ctf_artifact_publish', 'ctf_artifact_read', 'ctf_callback_close', 'ctf_callback_create', 'ctf_callback_poll', 'ctf_experience_read', 'ctf_experience_search', 'ctf_http_batch', 'ctf_http_request',
        'ctf_job_cancel', 'ctf_job_read', 'ctf_job_run', 'ctf_recon_note', 'ctf_recon_read', 'ctf_workspace_diff', 'ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_write'],
      reference: ['ctf_experience_read', 'ctf_experience_search'],
      strategy: [],
      'domain-solver': ['ctf_artifact_publish', 'ctf_artifact_read', 'ctf_callback_close', 'ctf_callback_create', 'ctf_callback_poll', 'ctf_experience_read', 'ctf_experience_search', 'ctf_http_batch', 'ctf_http_request',
        'ctf_job_cancel', 'ctf_job_read', 'ctf_job_run', 'ctf_package_publish', 'ctf_package_read', 'ctf_recon_note', 'ctf_recon_read', 'ctf_workspace_diff', 'ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_write'],
      engineer: ['ctf_artifact_publish', 'ctf_artifact_read', 'ctf_experience_read', 'ctf_experience_search', 'ctf_job_cancel', 'ctf_job_read', 'ctf_job_run', 'ctf_package_publish', 'ctf_package_read',
        'ctf_recon_read', 'ctf_workspace_diff', 'ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_write'],
      verifier: ['ctf_artifact_read', 'ctf_job_cancel', 'ctf_job_read', 'ctf_job_run', 'ctf_package_prepare', 'ctf_package_read', 'ctf_verification_report', 'ctf_workspace_diff', 'ctf_workspace_list',
        'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_write'],
      'recovery-critic': ['ctf_artifact_read', 'ctf_progress_note', 'ctf_progress_read'],
      'static-analyst': ['ctf_artifact_read', 'ctf_experience_read', 'ctf_experience_search', 'ctf_workspace_diff', 'ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view']
    };
    expect(Object.keys(expected).sort()).toEqual(roles);
    for (const name of roles) expect([...value.roles[name]!.allowedTools].sort(), name).toEqual(expected[name]);
    expect(Object.keys(value.roles).filter(name => value.roles[name]!.disabled).sort()).toEqual(['engineer', 'intake', 'recon', 'reference', 'static-analyst', 'strategy']);
    for (const name of roles) {
      const source = readFileSync(join(PRODUCT, 'agents', `${name}.md`), 'utf8');
      expect(source.split('---')[1], name).not.toMatch(/^\s*model:/m);
      expect(source, name).not.toMatch(/flag\{|CTF\{|answer is/i);
    }
  });
});

describe('product/pi 的嚴格讀取', () => {
  const reject = (mutate: (doc: Record<string, any>) => void, message: RegExp, agents = new Set(roles)) => {
    const doc = document();
    mutate(doc);
    expect(() => parsePiProduct(doc, agents)).toThrow(message);
  };

  it.each(PRODUCT_FORBIDDEN_KEYS)('拒絕執行期欄位 %s', key => {
    reject(doc => { doc[key] = 'x'; }, new RegExp(`must not contain runtime field ${key}`));
  });

  it.each(['read', 'bash', 'write', 'edit', '*', 'ctf_unknown', 'skill'])('拒絕非受管工具 %s', tool => {
    reject(doc => { doc.roles.verifier.allowedTools.push(tool); }, /has an unmanaged tool/);
  });

  it('拒絕 coordinator 以外的派工、重複工具、ask、未知鍵與非法上限', () => {
    reject(doc => { doc.roles.verifier.allowedTools.push('subagent'); }, /has an unmanaged tool subagent/);
    reject(doc => { doc.roles.verifier.allowedTools.push('ctf_job_run'); }, /distinct tool names/);
    reject(doc => { doc.roles.verifier.effect = 'ask'; }, /permission "ask"/);
    reject(doc => { doc.roles.verifier.permissions = []; }, /unsupported key permissions/);
    reject(doc => { doc.roles.verifier.disabled = 'yes'; }, /disabled must be a boolean/);
    reject(doc => { doc.extra = 1; }, /unsupported key extra/);
    reject(doc => { doc.compaction.reserveRatio = 1; }, /reserveRatio must be between 0 and 1/);
    reject(doc => { doc.compaction.keepRecentTokens = 0; }, /keepRecentTokens must be a positive integer/);
    reject(doc => { doc.toolOutput.maxBytes = 1.5; }, /maxBytes must be a positive integer/);
  });

  it('角色清單與角色檔不對應、或 coordinator 停用時拒絕', () => {
    reject(doc => { delete doc.roles.verifier; }, /no role entry for agents\/verifier\.md/);
    reject(() => undefined, /roles\.verifier has no agents\/verifier\.md/, new Set(roles.filter(name => name !== 'verifier')));
    reject(doc => { doc.roles.coordinator.disabled = true; }, /must define an enabled coordinator role/);
  });

  it('受管工具名稱與控制面的工具清單一致', () => {
    const managed = new Set(MANAGED_TOOLS.map(name => `ctf_${name.replaceAll('.', '_')}`));
    for (const role of Object.values(product().roles)) for (const tool of role.allowedTools) if (tool !== 'subagent') expect(managed.has(tool), tool).toBe(true);
  });
});
