import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import { CallbackManager, LocalPassiveCallbackBackend } from '../../apps/launcher/src/callback-tools.js';

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const f of clean.splice(0).reverse()) await f(); });

function readOnce(socket: Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for reply')), 3000);
    socket.once('data', chunk => { clearTimeout(timer); resolve(Buffer.from(chunk)); });
  });
}

it('sends one configured static reply per received TCP chunk', async () => {
  const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' });
  clean.push(() => backend.closeAll());
  const channel = await backend.createChannel({ protocol: 'tcp', responses: [Buffer.from('ONE'), Buffer.from('TWO')] });
  const socket = connect({ host: '127.0.0.1', port: channel.port });
  clean.push(() => new Promise<void>(resolve => { socket.once('close', () => resolve()); socket.destroy(); }));
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  socket.write('a');
  expect((await readOnce(socket)).toString()).toBe('ONE');
  socket.write('b');
  expect((await readOnce(socket)).toString()).toBe('TWO');
});

it('rejects responses on HTTP channels and oversized reply tables', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r27-cb-'));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' });
  clean.push(() => backend.closeAll());
  const manager = new CallbackManager({ config: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' }, backend });
  clean.push(() => manager.closeAll());
  const binding = { run: 'r', challengeId: 'c', sessionID: 's', callbacksDir: dir };
  await expect(manager.create(binding, { protocol: 'http', responses: ['T0FU'] })).rejects.toThrow('argument');
  await expect(manager.create(binding, { protocol: 'tcp', responses: ['A'.repeat(12001)] })).rejects.toThrow('argument');
});
