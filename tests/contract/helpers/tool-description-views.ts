import { toolDescription } from '../../../apps/pi-extension/src/index.js';
import { DESCRIBED_TOOLS } from './contract-expectations.js';
import { agentPermission, managedToolId, readProductConfig } from './pi-contract-harness.js';

/** Views over the Pi extension's tool descriptions; the byte budgets they are compared with stay in the tests. */
export function descriptionViews(image: { toolInventory?: string; toolSummary?: string } = {}) {
  const description = (name: string) => toolDescription(name, image);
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
