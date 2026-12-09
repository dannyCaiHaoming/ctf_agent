// Synthetic callback reachability check (docs/superpowers/specs/2026-12-09-design-v1-linux-callback-and-capability-gap-fixes.md §2.2.3).
// A temporary HTTP listener on the host, a temporary Docker bridge network and a throwaway alpine container that requests it.
// No challenge image, no firewall change, no model call. Output: one structured JSON summary, no host addresses.
//
// Usage: npx tsx tests/manual/callback-reachability-check.mts [--bind <ip>] [--port <num>] [--subnet <cidr>] [--image <name>]
//   --bind    host listen address; default: gateway of the chosen subnet. A loopback bind always reports failure.
//   --port    host listen port; default 0 (ephemeral).
//   --subnet  IPv4 CIDR for the temporary bridge network; default: first free /24 in 172.20.0.0/14.
//   --image   probe image; default alpine:3.20.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, isIP, type AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { isLoopbackHost, isWildcardBind } from '../../apps/cli/src/composition/releaseProfile.ts';

const run = promisify(execFile);
const docker = async (...args: string[]) => (await run('docker', args, { maxBuffer: 16 << 20 })).stdout.trim();

function parseArgs(argv: string[]) {
  const out: { bind?: string; port: number; subnet?: string; image: string } = { port: 0, image: 'alpine:3.20' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i], value = argv[i + 1];
    if (!value || !['--bind', '--port', '--subnet', '--image'].includes(flag!)) throw new Error('usage: callback-reachability-check.mts [--bind <ip>] [--port <num>] [--subnet <cidr>] [--image <name>]');
    i++;
    if (flag === '--bind') out.bind = value.trim();
    else if (flag === '--port') {
      const port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid --port');
      out.port = port;
    } else if (flag === '--subnet') out.subnet = value.trim();
    else out.image = value;
  }
  if (out.bind !== undefined && !isIP(out.bind.replace(/^\[|\]$/g, '')) && !isLoopbackHost(out.bind)) throw new Error('--bind must be an IP address');
  return out;
}

// ---- IPv4 helpers -------------------------------------------------------------------------------------------------
const ipToInt = (ip: string) => ip.split('.').reduce((acc, part) => (acc * 256) + Number(part), 0);
const intToIp = (n: number) => [24, 16, 8, 0].map(shift => Math.floor(n / 2 ** shift) % 256).join('.');
interface Cidr { base: number; prefix: number; size: number }
function parseCidr(text: string): Cidr | null {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(text.trim());
  if (!m || isIP(m[1]!) !== 4) return null;
  const prefix = Number(m[2]);
  if (prefix < 0 || prefix > 32) return null;
  const size = 2 ** (32 - prefix);
  return { base: ipToInt(m[1]!) - (ipToInt(m[1]!) % size), prefix, size };
}
const overlaps = (a: Cidr, b: Cidr) => a.base < b.base + b.size && b.base < a.base + a.size;
const contains = (c: Cidr, ip: string) => isIP(ip) === 4 && ipToInt(ip) >= c.base && ipToInt(ip) < c.base + c.size;
const cidrText = (c: Cidr) => `${intToIp(c.base)}/${c.prefix}`;
const gatewayOf = (c: Cidr) => intToIp(c.base + 1);

async function usedNetworks(): Promise<Cidr[]> {
  const used: Cidr[] = [];
  const ids = (await docker('network', 'ls', '-q')).split(/\s+/).filter(Boolean);
  if (ids.length) {
    for (const item of JSON.parse(await docker('network', 'inspect', ...ids)) as Array<{ IPAM?: { Config?: Array<{ Subnet?: string }> } }>) {
      for (const cfg of item.IPAM?.Config ?? []) { const c = cfg.Subnet ? parseCidr(cfg.Subnet) : null; if (c) used.push(c); }
    }
  }
  if (existsSync('/proc/net/route')) {
    for (const line of readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 8) continue;
      const le = (hex: string) => { const n = parseInt(hex, 16); return [0, 8, 16, 24].map(s => Math.floor(n / 2 ** s) % 256).join('.'); };
      const mask = le(cols[7]!);
      if (ipToInt(mask) === 0) continue;
      const prefix = ipToInt(mask).toString(2).replace(/0+$/, '').length;
      const c = parseCidr(`${le(cols[1]!)}/${prefix}`);
      if (c) used.push(c);
    }
  }
  try {
    for (const line of (await run('ip', ['-4', 'route', 'show'])).stdout.split('\n')) {
      const first = line.trim().split(/\s+/)[0] ?? '';
      if (!first || first === 'default') continue;
      const c = parseCidr(first.includes('/') ? first : `${first}/32`);
      if (c && c.prefix > 0) used.push(c);
    }
  } catch { /* `ip` missing: /proc/net/route and Docker IPAM still apply */ }
  return used;
}

async function pickSubnet(): Promise<Cidr> {
  const pool = parseCidr('172.20.0.0/14')!;
  const used = await usedNetworks();
  for (let base = pool.base; base < pool.base + pool.size; base += 256) {
    const candidate = { base, prefix: 24, size: 256 };
    if (!used.some(u => overlaps(candidate, u))) return candidate;
  }
  throw new Error('subnets_unavailable');
}

// ---- host listeners -----------------------------------------------------------------------------------------------
interface Listener { server: Server; port: number; hits: number }
async function listen(host: string, port: number, token: string): Promise<Listener> {
  const state = { hits: 0 } as Listener;
  state.server = createServer((req, res) => {
    if (req.url === `/${token}`) { state.hits++; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((resolve, reject) => { state.server.once('error', reject); state.server.listen(port, host.replace(/^\[|\]$/g, ''), () => resolve()); });
  state.port = (state.server.address() as AddressInfo).port;
  return state;
}
const closeListener = (l?: Listener) => l ? new Promise<void>(resolve => { l.server.closeAllConnections(); l.server.close(() => resolve()); }) : Promise.resolve();

function tcpProbe(host: string, port: number, timeoutMs = 3000): Promise<string> {
  return new Promise(resolve => {
    const socket = connect({ host, port });
    const done = (result: string) => { socket.destroy(); resolve(result); };
    socket.setTimeout(timeoutMs, () => done('ETIMEDOUT'));
    socket.once('connect', () => done('connected'));
    socket.once('error', (err: NodeJS.ErrnoException) => done(err.code ?? 'error'));
  });
}

// ---- container probes ---------------------------------------------------------------------------------------------
const SENTINEL = 'CALLBACK_PROBE_STARTED';
const containers = new Set<string>();
let containerSeq = 0;
async function containerProbe(prefix: string, network: string, image: string, urls: string[]) {
  const name = `${prefix}-probe-${++containerSeq}`;
  containers.add(name);
  const script = [`echo ${SENTINEL}`, ...urls.map((url, i) =>
    `if wget -q -T 3 -O - '${url}' >/tmp/r${i} 2>/dev/null; then echo "R${i}=ok:$(cat /tmp/r${i})"; else echo "R${i}=fail"; fi`)].join('; ');
  let stdout = '';
  let started = false;
  try {
    stdout = await docker('run', '--rm', '--name', name, '--network', network, image, 'sh', '-c', script);
    started = stdout.includes(SENTINEL);
  } catch {
    started = false;
  }
  const results = urls.map((_, i) => {
    const m = new RegExp(`^R${i}=(ok:(.*)|fail)$`, 'm').exec(stdout);
    return m ? (m[1] === 'fail' ? 'fail' : `ok:${m[2]}`) : 'unknown';
  });
  return { started, results };
}

// ---- main ---------------------------------------------------------------------------------------------------------
const args = parseArgs(process.argv.slice(2));
const prefix = `ctfcbchk${Date.now().toString(36)}`;
const network = `${prefix}-net`;
const summary: Record<string, unknown> = { image: args.image };
const checks: Record<string, boolean> = {};
let networkCreated = false;
let primary: Listener | undefined, loopback: Listener | undefined;

try {
  const subnet = args.subnet ? parseCidr(args.subnet) : await pickSubnet();
  if (!subnet || subnet.prefix > 30) throw new Error('invalid --subnet');
  const gateway = gatewayOf(subnet);
  await docker('network', 'create', '--driver', 'bridge', '--subnet', cidrText(subnet), '--gateway', gateway, network);
  networkCreated = true;
  summary.subnetPrefix = subnet.prefix;
  const token = randomBytes(16).toString('hex');

  if (args.bind !== undefined && isLoopbackHost(args.bind)) {
    // Explicit loopback bind: a container never reaches the host's loopback, so this mode always fails.
    summary.mode = 'loopback_bind';
    primary = await listen(args.bind, args.port, token);
    const probe = await containerProbe(prefix, network, args.image, [`http://${args.bind.replace(/^\[|\]$/g, '')}:${primary.port}/${token}`]);
    summary.loopbackBind = { containerStarted: probe.started, probe: probe.results[0]?.startsWith('ok') ? 'reachable' : 'unreachable', hostHits: primary.hits };
    checks.loopback_bind_usable = false;
  } else {
    const bind = args.bind ?? gateway;
    const wildcard = isWildcardBind(bind);
    summary.mode = args.bind === undefined ? 'gateway_bind' : wildcard ? 'wildcard_bind' : 'address_bind';

    // (1) Built-in loopback counter-example: the container runs, yet neither 127.0.0.1 nor the gateway serve a loopback-only port.
    loopback = await listen('127.0.0.1', 0, token);
    const negative = await containerProbe(prefix, network, args.image, [
      `http://127.0.0.1:${loopback.port}/${token}`, `http://${gateway}:${loopback.port}/${token}`]);
    summary.loopbackCounterExample = { containerStarted: negative.started, loopback: negative.results[0], gateway: negative.results[1], hostHits: loopback.hits };
    checks.loopback_counter_example = negative.started && negative.results.every(r => r === 'fail') && loopback.hits === 0;
    await closeListener(loopback);
    loopback = undefined;

    // (2) Positive: the container reaches the target bind address with HTTP 200.
    primary = await listen(bind, args.port, token);
    const target = wildcard ? gateway : bind.replace(/^\[|\]$/g, '');
    const positive = await containerProbe(prefix, network, args.image, [`http://${target}:${primary.port}/${token}`]);
    summary.reachability = { containerStarted: positive.started, probe: positive.results[0] === 'ok:ok' ? 'ok' : positive.results[0]?.startsWith('ok') ? 'unexpected_body' : 'fail', hostHits: primary.hits };
    checks.container_reaches_bind = positive.started && positive.results[0] === 'ok:ok' && primary.hits >= 1;

    // (3) Isolation: another non-loopback host IPv4 address outside the test bridge must not serve the same port.
    if (wildcard) {
      summary.lanIsolation = 'not_applicable_wildcard';
    } else {
      const lan = Object.values(networkInterfaces()).flat()
        .filter((a): a is NonNullable<typeof a> => !!a && a.family === 'IPv4' && !a.internal)
        .map(a => a.address)
        .find(addr => addr !== target && !isLoopbackHost(addr) && !contains(subnet, addr));
      if (!lan) {
        summary.lanIsolation = 'skipped_no_lan_ip';
      } else {
        const outcome = await tcpProbe(lan, primary.port);
        summary.lanIsolation = outcome === 'connected' ? 'reachable' : 'refused';
        summary.lanProbeCode = outcome === 'connected' ? null : outcome;
        checks.lan_isolation = outcome !== 'connected';
      }
    }
  }
} catch (error) {
  summary.error = error instanceof Error && /^(subnets_unavailable|invalid --subnet)$/.test(error.message) ? error.message : 'setup_failed';
  checks.setup = false;
} finally {
  await closeListener(loopback);
  await closeListener(primary);
  for (const name of containers) await docker('rm', '-f', name).catch(() => undefined);
  if (networkCreated) await docker('network', 'rm', network).catch(() => undefined);
  let leftContainers = 'unknown', leftNetworks = 'unknown';
  try {
    leftContainers = await docker('ps', '-aq', '--filter', `name=${prefix}`);
    leftNetworks = await docker('network', 'ls', '-q', '--filter', `name=${prefix}`);
  } catch { /* recorded as unknown below */ }
  checks.no_residue = leftContainers === '' && leftNetworks === '';
}

summary.checks = checks;
summary.failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
console.log(JSON.stringify(summary, null, 1));
if ((summary.failed as string[]).length > 0) process.exitCode = 1;
