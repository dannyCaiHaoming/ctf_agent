// 兩個以上子模組共用的封閉詞彙；單一使用者的詞彙放在使用者旁。

export const PROGRESS_NOTE_STAGES = new Set(['intake', 'recon', 'strategy', 'solve', 'engineering', 'verification', 'recovery', 'finalize']);
export const PROGRESS_ROUTES = new Set(['continue', 'redirect', 'stop_and_report']);
export const CAPABILITY_GAPS = new Set(['skill', 'reference', 'tool', 'coordination', 'environment', 'harness_contract', 'unknown']);
