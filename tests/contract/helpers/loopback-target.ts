import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TempCleanup } from './temp-cleanup.js';

/** Loopback target: /hold never answers, /binary is not text, /status/<n> sets the status, /long is several pages, the rest echoes `secret`. */
export async function loopbackTarget(temp: TempCleanup, secret: string): Promise<string> {
  const server = createServer((req, res) => {
    const [, first, value] = req.url!.split('/');
    if (first === 'hold') return;
    if (first === 'status') res.statusCode = Number(value);
    res.end(first === 'binary' ? Buffer.from([0, 255, 254, 1]) : first === 'long' ? '旗'.repeat(30_000) : `body ${first} ${secret}`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  temp.register(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
