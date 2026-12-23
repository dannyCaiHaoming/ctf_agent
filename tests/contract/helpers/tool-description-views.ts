import { managedToolId } from '../../../apps/opencode-plugin/src/index.js';
import { DESCRIBED_TOOLS } from './contract-expectations.js';
import { agentPermission, readProductConfig, type createPluginHarness } from './v2-plugin-test-harness.js';

/** Views over one plugin harness's tool descriptions; the byte budgets they are compared with stay in the tests. */
export function descriptionViews(plugin: ReturnType<typeof createPluginHarness>) {
  const description = (name: string) => plugin.description(name);
  const bytes = (name: string) => Buffer.byteLength(description(name), 'utf8');
  const sumBytes = (names: readonly string[]) => names.reduce((total, name) => total + bytes(name), 0);
  return { description, bytes, sumBytes };
}

export function domainSolverAllowed() {
  const config = readProductConfig();
  return DESCRIBED_TOOLS.filter(name => agentPermission(config, 'domain-solver', managedToolId(name)) === 'allow');
}

/** `challenge.assign` args; `explicitUndefined` sends the `focus_ids` key with value undefined. */
export const withFocus = (focus_ids: unknown, explicitUndefined = false) => ({
  role: 'domain-solver', challenge: 'X',
  ...(explicitUndefined ? { focus_ids: undefined } : focus_ids === undefined ? {} : { focus_ids })
});
