export const ROLES = ['coordinator', 'intake', 'recon', 'reference', 'strategy', 'domain-solver', 'engineer', 'verifier', 'recovery-critic', 'static-analyst'] as const;
export type Role = typeof ROLES[number];
/** Role-compression design §2: product roles disabled by product config; still parseable for history, never authorizable. */
export const PRODUCT_DISABLED_ROLES = ['intake', 'recon', 'reference', 'strategy', 'engineer'] as const satisfies readonly Role[];
export const isRole = (value: unknown): value is Role => typeof value === 'string' && (ROLES as readonly string[]).includes(value);
