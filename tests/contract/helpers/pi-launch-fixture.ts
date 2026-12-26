// 以替身 Worker 跑 launcher 的測試共用：外部 Pi 設定、替身 ManagedPi，以及 launcher 交給宿主 extension 的控制面位址。
// 測試檔以 `vi.mock('@ctf/pi-bridge', …)` 換掉 `startManagedPi`；真實 Worker 的端到端行為另由 pi-launch.test.ts 驗證。
import type { ManagedPi, StartManagedPiOptions } from '@ctf/pi-bridge';

/** 最小的受管 Pi 設定：一個迴路 provider、模型 `fake/model`；金鑰只寫變數引用。`extra` 覆蓋頂層欄位。 */
export const piConfigDocument = (keyVariable: string, extra: Record<string, unknown> = {}) => ({
  model: 'fake/model',
  providers: { fake: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', apiKey: `$${keyVariable}`, models: { model: {} } } },
  ...extra
});

/** `startManagedPi` 回傳值的替身；`client` 是各測試自己的 EngineClient 替身。 */
export function fakeManagedPi(client: unknown, overrides: Partial<ManagedPi> = {}): ManagedPi {
  return {
    client: client as ManagedPi['client'],
    version: 'fake-sdk-1',
    exited: new Promise(() => undefined),
    deliverMessage: async () => { throw new Error('unused'); },
    prepareForDelivery: async () => undefined,
    abortCompaction: async () => undefined,
    stopAll: async () => undefined,
    onRuntimeEvent: () => () => undefined,
    errors: async () => [],
    extensionErrors: async () => [],
    gateLedgers: async () => ({}),
    close: async () => undefined,
    ...overrides
  };
}

/** launcher 交給宿主 extension 的控制面連線資訊：替身以它扮演 extension 呼叫 ControlService。 */
export const controlEndpoint = (options: StartManagedPiOptions) =>
  ({ controlUrl: options.extension.controlUrl, controlToken: options.extension.controlToken });

/** One authenticated loopback control RPC against the launcher's ControlService (used by fake-engine launch tests). */
export async function controlRpc(control: { controlUrl: string; controlToken: string }, sessionID: string, operation: string, input: unknown): Promise<any> {
  const response = await fetch(control.controlUrl, {
    method: 'POST', headers: { authorization: `Bearer ${control.controlToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionID, operation, input })
  });
  const payload = await response.json() as any;
  if (!response.ok || !payload || !('result' in payload)) throw new Error(typeof payload?.error === 'string' ? payload.error : `denied: control ${response.status}`);
  return payload.result;
}
