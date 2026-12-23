import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cargoConfig, CRATES_MOUNT, parseCargoLock, prefetchCrates, selectRegistryCrates } from '../../apps/launcher/src/crate-prefetch.js';
import {
  DEFAULT_RUNTIME_ALLOWLIST,
  DEFAULT_RUNTIME_REDIRECT_ALLOWLIST,
  DEP_CAPS,
  DEPS_MOUNT,
  MAVEN_CENTRAL_HOST,
  MAVEN_REPO_MOUNT,
  MAVEN_SETTINGS_MOUNT,
  RUNTIME_MOUNT_PREFIX,
  defaultHttpsStreamTransport,
  extractRuntimeUrls,
  isForbiddenIp,
  mavenSettingsXml,
  parsePomXml,
  prefetchDeps,
  safeOfficialDownloadToFile,
  safeOfficialFetch,
  verifyArchiveMagic
} from '../../apps/launcher/src/dep-prefetch.js';
import { parseLaunchArgs } from '../../apps/launcher/src/launch.js';
import { parsePrefetchArgs } from '../../apps/launcher/src/prefetch-cli.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// Dependency prefetch (Maven, runtimes, crates) and its official-download guards (V17-P6). DNS answers and transports
// are synthetic; the only listener is a 127.0.0.1 HTTP server for the stream transport case. No real network access.

const temp = useTempCleanup();

/** Synthetic DNS answer with one public address (fresh array per call); the fetch guard pins the connection to it. */
const publicDns = async () => [{ address: '151.101.1.140', family: 4 as const }];

/** Synthetic stream-transport body yielding the given chunks in order. */
const asyncBytes = (...parts: Buffer[]) => ({
  async *[Symbol.asyncIterator]() { for (const p of parts) yield p; }
});

/** Image architecture probe answer used by every prefetchDeps case. */
const linuxArm64 = async () => ({ os: 'linux', arch: 'arm64' });

function sha256(buf: string | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sha1(buf: string | Uint8Array): string {
  return createHash('sha1').update(buf).digest('hex');
}

describe('dep-prefetch security guards and parsers', () => {
  it('blocks private, loopback, link-local, metadata, CGNAT, and mapped IPv6 addresses', () => {
    const bad = [
      '0.0.0.0', '10.0.0.1', '127.0.0.1', '127.255.255.254',
      '169.254.169.254', '172.16.0.1', '172.31.255.254', '192.168.1.1',
      '100.64.0.1', '192.0.2.1', '224.0.0.1', '240.0.0.1',
      '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1',
      '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:0a00:0001',
      '::169.254.169.254', '2002:7f00:0001::1', '64:ff9b::127.0.0.1', 'not-an-ip'
    ];
    for (const ip of bad) expect(isForbiddenIp(ip), ip).toBe(true);

    const ok = ['151.101.1.140', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888'];
    for (const ip of ok) expect(isForbiddenIp(ip), ip).toBe(false);

    expect(isForbiddenIp('198.18.0.163')).toBe(true);
    expect(isForbiddenIp('198.18.0.163', { allowFakeIpProxy: true })).toBe(false);
    expect(isForbiddenIp('198.19.255.1', { allowFakeIpProxy: true })).toBe(false);
    for (const stillBad of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '::1', '::ffff:198.18.0.1']) {
      expect(isForbiddenIp(stillBad, { allowFakeIpProxy: true }), stillBad).toBe(true);
    }
  });

  it('enforces https, host allowlist, DNS SSRF check, safe redirects, and byte caps in safeOfficialFetch', async () => {
    const allowlist = new Set([MAVEN_CENTRAL_HOST, ...DEFAULT_RUNTIME_ALLOWLIST]);

    await expect(safeOfficialFetch('http://repo1.maven.org/maven2/a.jar', { allowlist, maxBytes: 1024, dnsLookup: publicDns }))
      .rejects.toMatchObject({ reason: 'scheme_denied' });
    await expect(safeOfficialFetch('https://user:pw@repo1.maven.org/maven2/a.jar', { allowlist, maxBytes: 1024, dnsLookup: publicDns }))
      .rejects.toMatchObject({ reason: 'credentials_denied' });
    await expect(safeOfficialFetch('https://repo1.maven.org:8443/maven2/a.jar', { allowlist, maxBytes: 1024, dnsLookup: publicDns }))
      .rejects.toMatchObject({ reason: 'port_denied' });
    await expect(safeOfficialFetch('https://evil.example.test/a.jar', { allowlist, maxBytes: 1024, dnsLookup: publicDns }))
      .rejects.toMatchObject({ reason: 'host_denied' });

    await expect(safeOfficialFetch('https://repo1.maven.org/maven2/a.jar', {
      allowlist,
      maxBytes: 1024,
      dnsLookup: async () => [{ address: '151.101.1.140', family: 4 }, { address: '169.254.169.254', family: 4 }]
    })).rejects.toMatchObject({ reason: 'ssrf_blocked' });

    await expect(safeOfficialFetch('https://repo1.maven.org/maven2/a.jar', {
      allowlist,
      maxBytes: 1024,
      dnsLookup: publicDns,
      transport: async () => ({ statusCode: 302, headers: { location: 'https://evil.example.test/payload' }, chunks: [] })
    })).rejects.toMatchObject({ reason: 'host_denied' });

    await expect(safeOfficialFetch('https://repo1.maven.org/maven2/a.jar', {
      allowlist,
      maxBytes: 1024,
      dnsLookup: publicDns,
      transport: async () => ({ statusCode: 302, headers: { location: '/maven2/loop' }, chunks: [] })
    })).rejects.toMatchObject({ reason: 'too_many_redirects' });

    await expect(safeOfficialFetch('https://repo1.maven.org/maven2/a.jar', {
      allowlist,
      maxBytes: 10,
      dnsLookup: publicDns,
      transport: async () => ({ statusCode: 200, headers: {}, chunks: [Buffer.from('012345'), Buffer.from('6789ab')] })
    })).rejects.toMatchObject({ reason: 'size_limit' });

    let hops = 0;
    const body = await safeOfficialFetch('https://repo1.maven.org/maven2/start', {
      allowlist,
      maxBytes: 64,
      dnsLookup: publicDns,
      transport: async ({ url, pinned }) => {
        expect(pinned.address).toBe('151.101.1.140');
        hops++;
        if (url.pathname === '/maven2/start') return { statusCode: 302, headers: { location: 'https://gds.oracle.com/ok' }, chunks: [] };
        return { statusCode: 200, headers: {}, chunks: [Buffer.from('ok-bytes')] };
      }
    });
    expect(hops).toBe(2);
    expect(Buffer.from(body).toString('utf8')).toBe('ok-bytes');

    const fakeDns = async () => [{ address: '198.18.0.163', family: 4 as const }];
    await expect(safeOfficialFetch('https://gds.oracle.com/a.tar.gz', {
      allowlist,
      maxBytes: 64,
      dnsLookup: fakeDns,
      transport: async () => ({ statusCode: 200, headers: {}, chunks: [Buffer.from('ok')] })
    })).rejects.toMatchObject({ reason: 'ssrf_blocked' });

    const viaProxy = await safeOfficialFetch('https://gds.oracle.com/a.tar.gz', {
      allowlist,
      maxBytes: 64,
      allowFakeIpProxy: true,
      dnsLookup: fakeDns,
      transport: async () => ({ statusCode: 200, headers: {}, chunks: [Buffer.from('proxy-ok')] })
    });
    expect(Buffer.from(viaProxy).toString('utf8')).toBe('proxy-ok');

    // Initial hop must stay strictly in allowlist; layered redirect target is permitted only on redirect from gds.oracle.com.
    expect(extractRuntimeUrls([{
      challenge: 'c1',
      path: 'README.md',
      content: 'https://objectstorage.uk-london-1.oraclecloud.com/n/fake/a.tar.gz'
    }], 'arm64')).toEqual([]);
    await expect(safeOfficialFetch('https://objectstorage.uk-london-1.oraclecloud.com/a.tar.gz', {
      allowlist: new Set(DEFAULT_RUNTIME_ALLOWLIST),
      redirectHostPatterns: DEFAULT_RUNTIME_REDIRECT_ALLOWLIST,
      maxBytes: 64,
      dnsLookup: publicDns
    })).rejects.toMatchObject({ reason: 'host_denied' });

    const oracleRedirected = await safeOfficialFetch('https://gds.oracle.com/download/a.tar.gz', {
      allowlist: new Set(DEFAULT_RUNTIME_ALLOWLIST),
      redirectHostPatterns: DEFAULT_RUNTIME_REDIRECT_ALLOWLIST,
      maxBytes: 64,
      dnsLookup: publicDns,
      transport: async ({ url }) => {
        if (url.hostname === 'gds.oracle.com') {
          return { statusCode: 302, headers: { location: 'https://objectstorage.uk-london-1.oraclecloud.com/n/id/b/bin/o/a.tar.gz' }, chunks: [] };
        }
        return { statusCode: 200, headers: {}, chunks: [Buffer.from('oracle-cloud-ok')] };
      }
    });
    expect(Buffer.from(oracleRedirected).toString('utf8')).toBe('oracle-cloud-ok');

    await expect(safeOfficialFetch('https://gds.oracle.com/download/a.tar.gz', {
      allowlist: new Set(DEFAULT_RUNTIME_ALLOWLIST),
      redirectHostPatterns: DEFAULT_RUNTIME_REDIRECT_ALLOWLIST,
      maxBytes: 64,
      dnsLookup: publicDns,
      transport: async ({ url }) => {
        if (url.hostname === 'gds.oracle.com') {
          return { statusCode: 302, headers: { location: 'https://objectstorage.uk-london-1.oraclecloud.com/n/id/o/a.tar.gz' }, chunks: [] };
        }
        return { statusCode: 302, headers: { location: 'https://evil.example.test/payload' }, chunks: [] };
      }
    })).rejects.toMatchObject({ reason: 'host_denied' });

    await expect(safeOfficialFetch('https://gds.oracle.com/download/a.tar.gz', {
      allowlist: new Set(DEFAULT_RUNTIME_ALLOWLIST),
      redirectHostPatterns: DEFAULT_RUNTIME_REDIRECT_ALLOWLIST,
      maxBytes: 64,
      dnsLookup: publicDns,
      transport: async () => ({ statusCode: 302, headers: { location: 'https://evil.oraclecloud.com/payload' }, chunks: [] })
    })).rejects.toMatchObject({ reason: 'host_denied' });
  });

  it('parses pom.xml parent, properties, BOM dependencyManagement, dependencies, and exclusions', () => {
    const parsed = parsePomXml(`<?xml version="1.0"?>
      <!-- ignore me <artifactId>bogus</artifactId> -->
      <project xmlns="http://maven.apache.org/POM/4.0.0">
        <modelVersion>4.0.0</modelVersion>
        <parent>
          <groupId>com.example.parent</groupId>
          <artifactId>parent-pom</artifactId>
          <version>1.0.0</version>
        </parent>
        <artifactId>web-chal</artifactId>
        <packaging>war</packaging>
        <properties>
          <gson.version>2.10.1</gson.version>
        </properties>
        <dependencyManagement>
          <dependencies>
            <dependency>
              <groupId>com.example</groupId>
              <artifactId>bom</artifactId>
              <version>2.0.0</version>
              <type>pom</type>
              <scope>import</scope>
            </dependency>
          </dependencies>
        </dependencyManagement>
        <dependencies>
          <dependency>
            <groupId>com.google.code.gson</groupId>
            <artifactId>gson</artifactId>
            <version>\${gson.version}</version>
            <exclusions>
              <exclusion><groupId>com.unused</groupId><artifactId>noise</artifactId></exclusion>
            </exclusions>
          </dependency>
        </dependencies>
      </project>`);

    expect(parsed.groupId).toBe('com.example.parent');
    expect(parsed.artifactId).toBe('web-chal');
    expect(parsed.version).toBe('1.0.0');
    expect(parsed.packaging).toBe('war');
    expect(parsed.properties['gson.version']).toBe('2.10.1');
    expect(parsed.dependencyManagement).toHaveLength(1);
    expect(parsed.dependencies[0]).toMatchObject({
      groupId: 'com.google.code.gson',
      artifactId: 'gson',
      version: '${gson.version}',
      exclusions: [{ groupId: 'com.unused', artifactId: 'noise' }]
    });
  });

  it('resolves Maven parent/BOM/transitive artifacts, verifies sha256/sha1, reuses cache, and rejects bad checksums', async () => {
    const work = temp.tempDir('dep-mvn-');
    const cacheDir = join(work, 'cache');
    const stateA = join(work, 'state-a');
    const stateB = join(work, 'state-b');

    const files = new Map<string, Uint8Array>();
    const addArtifact = (path: string, content: string, useSha256 = true) => {
      const url = `https://repo1.maven.org/maven2/${path}`;
      const bytes = Buffer.from(content, 'utf8');
      files.set(url, bytes);
      if (useSha256) files.set(`${url}.sha256`, Buffer.from(`${sha256(bytes)}\n`));
      else files.set(`${url}.sha1`, Buffer.from(`${sha1(bytes)}\n`));
    };

    // Parent POM defining managed dep version + BOM import
    addArtifact('org/example/base-parent/1.0/base-parent-1.0.pom', `
      <project><groupId>org.example</groupId><artifactId>base-parent</artifactId><version>1.0</version><packaging>pom</packaging>
        <dependencyManagement><dependencies>
          <dependency><groupId>org.example</groupId><artifactId>my-bom</artifactId><version>2.0</version><type>pom</type><scope>import</scope></dependency>
        </dependencies></dependencyManagement>
      </project>`);
    addArtifact('org/example/my-bom/2.0/my-bom-2.0.pom', `
      <project><groupId>org.example</groupId><artifactId>my-bom</artifactId><version>2.0</version><packaging>pom</packaging>
        <dependencyManagement><dependencies>
          <dependency><groupId>org.example</groupId><artifactId>lib-a</artifactId><version>1.2.3</version></dependency>
        </dependencies></dependencyManagement>
      </project>`, false); // sha1 fallback
    addArtifact('org/example/lib-a/1.2.3/lib-a-1.2.3.pom', `
      <project><groupId>org.example</groupId><artifactId>lib-a</artifactId><version>1.2.3</version><packaging>bundle</packaging>
        <dependencies>
          <dependency><groupId>org.example</groupId><artifactId>lib-b</artifactId><version>4.5.6</version></dependency>
          <dependency><groupId>org.example</groupId><artifactId>excluded-dep</artifactId><version>9.9.9</version></dependency>
          <dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.13</version><scope>test</scope></dependency>
        </dependencies>
      </project>`);
    addArtifact('org/example/lib-a/1.2.3/lib-a-1.2.3.jar', 'LIB-A-JAR');
    addArtifact('org/example/lib-b/4.5.6/lib-b-4.5.6.pom', `
      <project><groupId>org.example</groupId><artifactId>lib-b</artifactId><version>4.5.6</version></project>`);
    addArtifact('org/example/lib-b/4.5.6/lib-b-4.5.6.jar', 'LIB-B-JAR', false);

    const challengePom = `
      <project>
        <parent><groupId>org.example</groupId><artifactId>base-parent</artifactId><version>1.0</version></parent>
        <artifactId>chal-app</artifactId><version>0.1</version>
        <dependencies>
          <dependency>
            <groupId>org.example</groupId><artifactId>lib-a</artifactId>
            <exclusions><exclusion><groupId>org.example</groupId><artifactId>excluded-dep</artifactId></exclusion></exclusions>
          </dependency>
        </dependencies>
      </project>`;

    let networkFetches = 0;
    const mockFetch = async (url: string) => {
      networkFetches++;
      const hit = files.get(url);
      if (!hit) throw new Error(`404 ${url}`);
      return hit;
    };

    const recA = await prefetchDeps({
      image: 'dummy',
      materials: [{ challenge: 'c1', dir: work }],
      cacheDir,
      stateDir: stateA,
      scan: async () => ({ poms: [{ challenge: 'c1', path: 'challenge.zip!app/pom.xml', content: challengePom }], texts: [], skipped: 0 }),
      inspectArch: linuxArm64,
      fetch: mockFetch
    });

    expect(recA.result).toBe('ready');
    expect(recA.maven.result).toBe('ready');
    expect(recA.maven.artifacts).toBe(6); // base-parent pom, my-bom pom, lib-a pom+jar, lib-b pom+jar
    expect(recA.mounts).toContainEqual({ source: join(stateA, 'deps', 'maven'), target: MAVEN_REPO_MOUNT });
    expect(recA.mounts).toContainEqual({ source: join(stateA, 'deps', 'settings.xml'), target: MAVEN_SETTINGS_MOUNT });
    expect(existsSync(join(stateA, 'deps', 'maven', 'org/example/lib-a/1.2.3/lib-a-1.2.3.jar'))).toBe(true);
    expect(existsSync(join(stateA, 'deps', 'maven', 'org/example/excluded-dep/9.9.9/excluded-dep-9.9.9.jar'))).toBe(false);
    const settingsText = await readFile(join(stateA, 'deps', 'settings.xml'), 'utf8');
    expect(settingsText).toBe(mavenSettingsXml(MAVEN_REPO_MOUNT));
    expect(settingsText).toContain('<offline>true</offline>');

    // Second run uses verified local cache (zero fetches)
    const fetchesBefore = networkFetches;
    const recB = await prefetchDeps({
      image: 'dummy',
      materials: [{ challenge: 'c1', dir: work }],
      cacheDir,
      stateDir: stateB,
      scan: async () => ({ poms: [{ challenge: 'c1', path: 'pom.xml', content: challengePom }], texts: [], skipped: 0 }),
      inspectArch: linuxArm64,
      fetch: mockFetch
    });
    expect(networkFetches).toBe(fetchesBefore);
    expect(recB.maven.cacheHits).toBe(6);

    // Tampered checksum fails without throwing and mounts nothing
    const badCache = temp.tempDir('dep-bad-');
    files.set('https://repo1.maven.org/maven2/org/example/lib-b/4.5.6/lib-b-4.5.6.jar.sha1', Buffer.from('0'.repeat(40)));
    files.delete('https://repo1.maven.org/maven2/org/example/lib-b/4.5.6/lib-b-4.5.6.jar.sha256');
    const recBad = await prefetchDeps({
      image: 'dummy',
      materials: [{ challenge: 'c1', dir: work }],
      cacheDir: badCache,
      stateDir: join(badCache, 'state'),
      scan: async () => ({ poms: [{ challenge: 'c1', path: 'pom.xml', content: challengePom }], texts: [], skipped: 0 }),
      inspectArch: linuxArm64,
      fetch: mockFetch
    });
    expect(recBad.result).toBe('failed');
    expect(recBad.maven.reason).toBe('checksum_mismatch');
    expect(recBad.mounts).toEqual([]);
  });

  it('filters allowlisted runtime URLs by arch/OS, caches downloads, and handles unpack failures cleanly', async () => {
    const urls = extractRuntimeUrls([{
      challenge: 'c1',
      path: 'README.md',
      content: `
        Oracle GraalVM arm64: https://gds.oracle.com/download/graalvm/21/latest/graalvm-jdk-21_linux-aarch64_bin.tar.gz.
        Wrong arch: https://gds.oracle.com/download/graalvm/21/latest/graalvm-jdk-21_linux-x64_bin.tar.gz
        Wrong OS: https://gds.oracle.com/download/graalvm/21/latest/graalvm-jdk-21_windows-x64_bin.zip
        Unlisted: https://downloads.example.test/graalvm-jdk-21_linux-aarch64_bin.tar.gz
      `
    }], 'arm64');
    expect(urls).toEqual(['https://gds.oracle.com/download/graalvm/21/latest/graalvm-jdk-21_linux-aarch64_bin.tar.gz']);
    expect(DEPS_MOUNT).toBe('/opt/ctf-deps');

    const work = temp.tempDir('dep-rt-');
    const cacheDir = join(work, 'cache');
    const state1 = join(work, 'state1');
    const state2 = join(work, 'state2');
    let fetched = 0;

    const okRec = await prefetchDeps({
      image: 'dummy',
      materials: [{ challenge: 'c1', dir: work }],
      cacheDir,
      stateDir: state1,
      scan: async () => ({
        poms: [],
        texts: [{ challenge: 'c1', path: 'statement.md', content: 'Runtime: https://gds.oracle.com/download/graalvm-jdk-21_linux-aarch64_bin.tar.gz' }],
        skipped: 0
      }),
      inspectArch: linuxArm64,
      fetch: async () => { fetched++; return Buffer.from('fake-tar-gz-bytes'); },
      unpack: async ({ destDir }) => {
        await mkdir(join(destDir, 'bin'), { recursive: true });
        await writeFile(join(destDir, 'bin', 'js'), '#!/bin/sh\necho ok\n');
      }
    });

    expect(fetched).toBe(1);
    expect(okRec.result).toBe('ready');
    expect(okRec.runtimes.items[0]).toMatchObject({
      targetMount: `${RUNTIME_MOUNT_PREFIX}/graalvm-jdk-21_linux-aarch64_bin`,
      cacheHit: false,
      status: 'ready'
    });
    expect(okRec.mounts).toEqual([{
      source: join(state1, 'deps', 'runtime', 'graalvm-jdk-21_linux-aarch64_bin'),
      target: `${RUNTIME_MOUNT_PREFIX}/graalvm-jdk-21_linux-aarch64_bin`
    }]);

    // Second run uses cache
    const cachedRec = await prefetchDeps({
      image: 'dummy',
      materials: [{ challenge: 'c1', dir: work }],
      cacheDir,
      stateDir: state2,
      scan: async () => ({
        poms: [],
        texts: [{ challenge: 'c1', path: 'statement.md', content: 'Runtime: https://gds.oracle.com/download/graalvm-jdk-21_linux-aarch64_bin.tar.gz' }],
        skipped: 0
      }),
      inspectArch: linuxArm64,
      fetch: async () => { fetched++; return Buffer.from('should-not-refetch'); },
      unpack: async ({ destDir }) => { await mkdir(destDir, { recursive: true }); }
    });
    expect(fetched).toBe(1);
    expect(cachedRec.runtimes.items[0]?.cacheHit).toBe(true);

    // Unpack failure cleans staged dest and leaves no mounts
    const badState = join(work, 'state-bad');
    const badRec = await prefetchDeps({
      image: 'dummy',
      materials: [{ challenge: 'c1', dir: work }],
      cacheDir,
      stateDir: badState,
      scan: async () => ({
        poms: [],
        texts: [{ challenge: 'c1', path: 'statement.md', content: 'Runtime: https://gds.oracle.com/download/graalvm-jdk-21_linux-aarch64_bin.tar.gz' }],
        skipped: 0
      }),
      inspectArch: linuxArm64,
      fetch: async () => Buffer.from('unused'),
      unpack: async ({ destDir }) => {
        await mkdir(destDir, { recursive: true });
        await writeFile(join(destDir, 'partial'), 'dirty');
        throw new Error('bad archive');
      }
    });
    expect(badRec.result).toBe('failed');
    expect(badRec.mounts).toEqual([]);
    expect(existsSync(join(badState, 'deps', 'runtime', 'graalvm-jdk-21_linux-aarch64_bin'))).toBe(false);
    expect(Object.values(DEP_CAPS).every(v => v > 0)).toBe(true);
    expect(DEP_CAPS.unpackBytes).toBe(2 * 1024 ** 3);
    expect(DEP_CAPS.maxRedirects).toBe(5);
  });

  it('streams downloads to disk with Range/206 resume, fallback, 416 handling, and SSRF/size cleanup', async () => {
    const dir = temp.tempDir('dep-dl-');
    const allowlist = new Set(DEFAULT_RUNTIME_ALLOWLIST);
    const fullBytes = Buffer.from('0123456789abcdefghij');
    const expectedSha = sha256(fullBytes);

    // 1. Mid-stream truncation -> Range resume -> 206 completion
    const p1 = join(dir, 't1.part');
    let call1 = 0;
    const r1 = await safeOfficialDownloadToFile('https://gds.oracle.com/download/a.tar.gz', p1, {
      allowlist,
      redirectHostPatterns: DEFAULT_RUNTIME_REDIRECT_ALLOWLIST,
      allowFakeIpProxy: true,
      maxBytes: 1024,
      dnsLookup: async () => [{ address: '198.18.0.163', family: 4 }],
      streamTransport: async ({ url, headers }) => {
        call1++;
        if (url.hostname === 'gds.oracle.com') {
          return {
            statusCode: 302,
            headers: { location: 'https://objectstorage.uk-london-1.oraclecloud.com/n/id/a.tar.gz' },
            stream: asyncBytes()
          };
        }
        if (call1 === 2) {
          expect(headers.range).toBeUndefined();
          return {
            statusCode: 200,
            headers: { 'content-length': String(fullBytes.length), etag: '"v1"' },
            stream: asyncBytes(fullBytes.subarray(0, 7))
          };
        }
        expect(headers.range).toBe('bytes=7-');
        expect(headers['if-range']).toBe('"v1"');
        return {
          statusCode: 206,
          headers: { 'content-range': `bytes 7-${fullBytes.length - 1}/${fullBytes.length}` },
          stream: asyncBytes(fullBytes.subarray(7))
        };
      }
    });
    expect(r1).toMatchObject({ bytes: fullBytes.length, sha256: expectedSha, resumedBytes: 7, attempts: 2 });
    expect(await readFile(p1)).toEqual(fullBytes);

    // 2. Cross-run resume from pre-existing .part/.part.json on disk
    const p2 = join(dir, 't2.part');
    await writeFile(p2, fullBytes.subarray(0, 10));
    await writeFile(`${p2}.json`, JSON.stringify({ url: 'https://gds.oracle.com/b.tar.gz', etag: '"e2"', totalBytes: fullBytes.length }));
    const r2 = await safeOfficialDownloadToFile('https://gds.oracle.com/b.tar.gz', p2, {
      allowlist,
      maxBytes: 1024,
      dnsLookup: publicDns,
      streamTransport: async ({ headers }) => {
        expect(headers.range).toBe('bytes=10-');
        return {
          statusCode: 206,
          headers: { 'content-range': `bytes 10-${fullBytes.length - 1}/${fullBytes.length}` },
          stream: asyncBytes(fullBytes.subarray(10))
        };
      }
    });
    expect(r2).toMatchObject({ bytes: fullBytes.length, sha256: expectedSha, resumedBytes: 10, attempts: 1 });

    // 3. Server ignores Range and replies 200 OK -> cleanly overwrites stale .part
    const p3 = join(dir, 't3.part');
    await writeFile(p3, Buffer.from('stale-prefix'));
    await writeFile(`${p3}.json`, JSON.stringify({ url: 'https://gds.oracle.com/c.tar.gz', totalBytes: fullBytes.length }));
    const r3 = await safeOfficialDownloadToFile('https://gds.oracle.com/c.tar.gz', p3, {
      allowlist,
      maxBytes: 1024,
      dnsLookup: publicDns,
      streamTransport: async () => ({
        statusCode: 200,
        headers: { 'content-length': String(fullBytes.length) },
        stream: asyncBytes(fullBytes)
      })
    });
    expect(r3).toMatchObject({ bytes: fullBytes.length, sha256: expectedSha, resumedBytes: 0, attempts: 1 });
    expect(await readFile(p3)).toEqual(fullBytes);

    // 4a. 416 matching Content-Range bytes */len completes without re-downloading
    const p4a = join(dir, 't4a.part');
    await writeFile(p4a, fullBytes);
    await writeFile(`${p4a}.json`, JSON.stringify({ url: 'https://gds.oracle.com/d.tar.gz' }));
    const r4a = await safeOfficialDownloadToFile('https://gds.oracle.com/d.tar.gz', p4a, {
      allowlist,
      maxBytes: 1024,
      dnsLookup: publicDns,
      streamTransport: async () => ({
        statusCode: 416,
        headers: { 'content-range': `bytes */${fullBytes.length}` },
        stream: asyncBytes()
      })
    });
    expect(r4a).toMatchObject({ bytes: fullBytes.length, sha256: expectedSha, resumedBytes: fullBytes.length, attempts: 1 });

    // 4b. 416 mismatched Content-Range resets .part and downloads cleanly from 0
    const p4b = join(dir, 't4b.part');
    await writeFile(p4b, Buffer.from('wrong-size'));
    await writeFile(`${p4b}.json`, JSON.stringify({ url: 'https://gds.oracle.com/d2.tar.gz' }));
    let c4b = 0;
    const r4b = await safeOfficialDownloadToFile('https://gds.oracle.com/d2.tar.gz', p4b, {
      allowlist,
      maxBytes: 1024,
      dnsLookup: publicDns,
      streamTransport: async ({ headers }) => {
        c4b++;
        if (c4b === 1) {
          expect(headers.range).toBe('bytes=10-');
          return { statusCode: 416, headers: { 'content-range': `bytes */${fullBytes.length}` }, stream: asyncBytes() };
        }
        expect(headers.range).toBeUndefined();
        return { statusCode: 200, headers: { 'content-length': String(fullBytes.length) }, stream: asyncBytes(fullBytes) };
      }
    });
    expect(r4b).toMatchObject({ bytes: fullBytes.length, sha256: expectedSha, attempts: 2 });

    // 5. Security & size_limit enforcement cleans .part without retrying
    const p5 = join(dir, 't5.part');
    await expect(safeOfficialDownloadToFile('https://gds.oracle.com/ssrf.tar.gz', p5, {
      allowlist,
      maxBytes: 1024,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }]
    })).rejects.toMatchObject({ reason: 'ssrf_blocked' });
    expect(existsSync(p5)).toBe(false);

    await expect(safeOfficialDownloadToFile('https://gds.oracle.com/red.tar.gz', p5, {
      allowlist,
      redirectHostPatterns: DEFAULT_RUNTIME_REDIRECT_ALLOWLIST,
      maxBytes: 1024,
      dnsLookup: publicDns,
      streamTransport: async () => ({ statusCode: 302, headers: { location: 'https://evil.example.test/x.tar.gz' }, stream: asyncBytes() })
    })).rejects.toMatchObject({ reason: 'host_denied' });

    await expect(safeOfficialDownloadToFile('https://gds.oracle.com/big.tar.gz', p5, {
      allowlist,
      maxBytes: 8,
      dnsLookup: publicDns,
      streamTransport: async () => ({ statusCode: 200, headers: {}, stream: asyncBytes(Buffer.from('12345'), Buffer.from('6789')) })
    })).rejects.toMatchObject({ reason: 'size_limit' });
    expect(existsSync(p5)).toBe(false);
    expect(existsSync(`${p5}.json`)).toBe(false);
  });

  it('routes a failure while finishing a download through the retry classification (fresh and 416-complete paths)', async () => {
    const dir = temp.tempDir('dep-dl-finish-');
    const base = {
      allowlist: new Set(DEFAULT_RUNTIME_ALLOWLIST), maxBytes: 1024, maxRetries: 0, dnsLookup: publicDns, sleep: async () => undefined,
      onProgress: (p: { event: string }) => { if (p.event === 'done') throw new Error('synthetic finish failure'); }
    };
    await expect(safeOfficialDownloadToFile('https://gds.oracle.com/fresh.tar.gz', join(dir, 'fresh.part'), {
      ...base, streamTransport: async () => ({ statusCode: 200, headers: {}, stream: asyncBytes(Buffer.from('12345')) })
    })).rejects.toMatchObject({ reason: 'network:synthetic finish failure' });

    const complete = join(dir, 'complete.part'), url = 'https://gds.oracle.com/complete.tar.gz';
    await writeFile(complete, '12345');
    await writeFile(`${complete}.json`, JSON.stringify({ url }));
    let range: string | undefined;
    await expect(safeOfficialDownloadToFile(url, complete, {
      ...base, streamTransport: async ({ headers }) => { range = headers.range; return { statusCode: 416, headers: { 'content-range': 'bytes */5' }, stream: asyncBytes() }; }
    })).rejects.toMatchObject({ reason: 'network:synthetic finish failure' });
    expect(range).toBe('bytes=5-');
  });

  it.each([0, 2])('counts finish failures against maxRetries=%i even without a content-length', async maxRetries => {
    let requests = 0;
    await expect(safeOfficialDownloadToFile('https://gds.oracle.com/fresh.tar.gz', join(temp.tempDir('dep-dl-finish-limit-'), 'fresh.part'), {
      allowlist: new Set(DEFAULT_RUNTIME_ALLOWLIST), maxBytes: 1024, maxRetries, dnsLookup: publicDns, sleep: async () => undefined,
      onProgress: p => { if (p.event === 'done') throw new Error('synthetic finish failure'); },
      streamTransport: async () => { requests++; return { statusCode: 200, headers: {}, stream: asyncBytes(Buffer.from('12345')) }; }
    })).rejects.toMatchObject({ reason: 'network:synthetic finish failure' });
    expect(requests).toBe(maxRetries + 1);
  });

  it('preserves leading and tail bytes in defaultHttpsStreamTransport without flowing-mode loss and enforces idle timeout', async () => {
    const dir = temp.tempDir('dep-real-stream-');
    const gzipPayload = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00]), Buffer.alloc(128 * 1024 - 4, 0x41)]);
    const tailPayload = Buffer.alloc(3223, 0x7a);

    const server = createServer((req, res) => {
      if (req.url === '/stall') {
        res.writeHead(200, { 'content-length': '1024' });
        res.write('partial');
        setTimeout(() => { if (!res.destroyed) res.end(); }, 250);
        return;
      }
      if (req.headers.range === 'bytes=100-') {
        res.writeHead(206, {
          'content-length': String(tailPayload.length),
          'content-range': `bytes 100-${100 + tailPayload.length - 1}/${100 + tailPayload.length}`
        });
        res.end(tailPayload);
        return;
      }
      res.writeHead(200, { 'content-length': String(gzipPayload.length) });
      // Send initial chunk synchronously alongside headers, remainder asynchronously
      res.write(gzipPayload.subarray(0, 32 * 1024));
      setTimeout(() => res.end(gzipPayload.subarray(32 * 1024)), 5);
    });

    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as { port: number };
      const localTransport = (req: Parameters<typeof defaultHttpsStreamTransport>[0]) =>
        defaultHttpsStreamTransport({ ...req, url: new URL(`http://127.0.0.1:${port}${req.url.pathname}`), requestImpl: httpRequest });

      // Test 1: Async metadata/delay before iterating stream keeps leading gzip magic bytes intact
      const res1 = await localTransport({
        url: new URL('https://gds.oracle.com/full.tar.gz'),
        pinned: { address: '127.0.0.1', family: 4 },
        timeoutMs: 5000,
        idleTimeoutMs: 5000
      });
      await writeFile(join(dir, 'meta.json'), '{"ok":true}');
      await new Promise(r => setTimeout(r, 30));
      const got1: Buffer[] = [];
      for await (const chunk of res1.stream) got1.push(Buffer.from(chunk));
      const joined1 = Buffer.concat(got1);
      expect(joined1.length).toBe(gzipPayload.length);
      expect(joined1[0]).toBe(0x1f);
      expect(joined1[1]).toBe(0x8b);
      expect(sha256(joined1)).toBe(sha256(gzipPayload));

      // Test 2: Single-chunk 206 tail response preserves all 3223 bytes across writeFile await
      const partPath = join(dir, 'tail.part');
      await writeFile(partPath, Buffer.alloc(100, 0x11));
      await writeFile(`${partPath}.json`, JSON.stringify({ url: 'https://gds.oracle.com/tail.tar.gz', totalBytes: 100 + tailPayload.length }));
      const dl = await safeOfficialDownloadToFile('https://gds.oracle.com/tail.tar.gz', partPath, {
        allowlist: new Set(['gds.oracle.com']),
        maxBytes: 1024 * 1024,
        dnsLookup: async () => [{ address: '151.101.1.140', family: 4 }],
        streamTransport: async req => {
          const r = await localTransport(req);
          await writeFile(join(dir, 'pre-consume.tmp'), 'delay-check');
          return r;
        }
      });
      expect(dl.bytes).toBe(100 + tailPayload.length);
      expect((await readFile(partPath)).subarray(100)).toEqual(tailPayload);

      // Test 3: Server stall exceeds idleTimeoutMs -> rejects cleanly with timeout
      const resStall = await localTransport({
        url: new URL('https://gds.oracle.com/stall'),
        pinned: { address: '127.0.0.1', family: 4 },
        timeoutMs: 5000,
        idleTimeoutMs: 80
      });
      await expect((async () => {
        for await (const _chunk of resStall.stream) { /* drain */ }
      })()).rejects.toMatchObject({ reason: 'timeout' });
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it('supports progress-aware retries, backoff, 429/503 Retry-After, archive magic validation, and prefetch CLI args', async () => {
    const dir = temp.tempDir('dep-p0-p1-');
    const allowlist = new Set(DEFAULT_RUNTIME_ALLOWLIST);
    const full = Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from('abcdefghijklmnopqrstuv')]); // 24 bytes

    // Progress-aware retry: 6 drops advancing 4 bytes each succeed even with maxRetries=2
    const pProg = join(dir, 'prog.part');
    let drops = 0;
    const events: string[] = [];
    const resProg = await safeOfficialDownloadToFile('https://gds.oracle.com/p.tar.gz', pProg, {
      allowlist,
      maxBytes: 1024,
      maxRetries: 2,
      dnsLookup: publicDns,
      sleep: async () => {},
      onProgress: e => events.push(`${e.event}:${e.downloadedBytes}`),
      streamTransport: async ({ headers }) => {
        const start = headers.range ? Number(/^bytes=(\d+)-$/.exec(headers.range)![1]) : 0;
        const end = Math.min(full.length, start + 4);
        drops++;
        if (start === 0) {
          return { statusCode: 200, headers: { 'content-length': String(full.length) }, stream: asyncBytes(full.subarray(0, 4)) };
        }
        return {
          statusCode: 206,
          headers: { 'content-range': `bytes ${start}-${full.length - 1}/${full.length}` },
          stream: asyncBytes(full.subarray(start, end))
        };
      }
    });
    expect(drops).toBe(6);
    expect(resProg.attempts).toBe(6);
    expect(resProg.sha256).toBe(sha256(full));
    expect(events.at(-1)).toBe(`done:${full.length}`);

    // Zero-progress stall stops after maxRetries with exponential backoff delays
    const pStall = join(dir, 'stall.part');
    const sleeps: number[] = [];
    await expect(safeOfficialDownloadToFile('https://gds.oracle.com/s.tar.gz', pStall, {
      allowlist,
      maxBytes: 1024,
      maxRetries: 2,
      dnsLookup: publicDns,
      sleep: async ms => { sleeps.push(ms); },
      streamTransport: async () => { throw new Error('econnreset'); }
    })).rejects.toMatchObject({ reason: 'network:econnreset' });
    expect(sleeps).toEqual([2000, 4000]);

    // 429 / 503 Retry-After preserves .part and resumes via 206
    const p503 = join(dir, 'r503.part');
    const retryAfterSleeps: number[] = [];
    let call503 = 0;
    const res503 = await safeOfficialDownloadToFile('https://gds.oracle.com/r.tar.gz', p503, {
      allowlist,
      maxBytes: 1024,
      maxRetries: 2,
      dnsLookup: publicDns,
      sleep: async ms => { retryAfterSleeps.push(ms); },
      streamTransport: async () => {
        call503++;
        if (call503 === 1) {
          return { statusCode: 200, headers: { 'content-length': String(full.length) }, stream: asyncBytes(full.subarray(0, 10)) };
        }
        if (call503 === 2) {
          return { statusCode: 503, headers: { 'retry-after': '1' }, stream: asyncBytes() };
        }
        return { statusCode: 206, headers: { 'content-range': `bytes 10-${full.length - 1}/${full.length}` }, stream: asyncBytes(full.subarray(10)) };
      }
    });
    expect(res503.bytes).toBe(full.length);
    expect(retryAfterSleeps).toContain(1000);

    // Archive magic validation
    const gz = join(dir, 'ok.tar.gz'), bad = join(dir, 'bad.tar.gz'), zip = join(dir, 'ok.zip');
    await writeFile(gz, Buffer.from([0x1f, 0x8b, 0x08]));
    await writeFile(bad, Buffer.from([0x04, 0x51, 0x12, 0xd5]));
    await writeFile(zip, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    expect(await verifyArchiveMagic(gz, '.tar.gz')).toBe(true);
    expect(await verifyArchiveMagic(bad, '.tar.gz')).toBe(false);
    expect(await verifyArchiveMagic(zip, '.zip')).toBe(true);

    // Standalone prefetch CLI arg parser
    expect(parsePrefetchArgs([
      '--challenges', '/tmp/c.json',
      '--tool-image', 'ctf-tool-image:dev',
      '--state-dir', '/tmp/s',
      '--allow-fake-ip-proxy',
      '--verify-runtime',
      '--dep-proxy', 'http://127.0.0.1:7890',
      '--dep-timeout-ms', '2400000'
    ])).toMatchObject({
      challenges: '/tmp/c.json',
      toolImage: 'ctf-tool-image:dev',
      stateDir: '/tmp/s',
      allowFakeIpProxy: true,
      verifyRuntime: true,
      depProxy: 'http://127.0.0.1:7890',
      depTimeoutMs: 2400000
    });
  });
});

// ---------------------------------------------------------------- crates pinned by Cargo.lock

// Tool image design §7: crates pinned by a challenge Cargo.lock, checked against the lockfile before any mount.
const IO = 'registry+https://github.com/rust-lang/crates.io-index';
const sum = (s: string) => createHash('sha256').update(s).digest('hex');
const lock = (version: number | null, body: string) => `# generated\n${version === null ? '' : `version = ${version}\n`}\n${body}`;
const pkg = (name: string, v: string, extra = '') => `[[package]]\nname = "${name}"\nversion = "${v}"\n${extra}\n`;

describe('Cargo.lock reading', () => {
  it('reads v4 packages and skips dependency arrays', () => {
    const text = lock(4, pkg('app', '0.1.0', 'dependencies = [\n "itoa",\n "serde 1.0.1",\n]') +
      pkg('itoa', '1.0.0', `source = "${IO}"\nchecksum = "${sum('itoa')}"`));
    const parsed = parseCargoLock(text);
    expect(parsed.version).toBe(4);
    expect(parsed.packages).toEqual([{ name: 'app', version: '0.1.0' }, { name: 'itoa', version: '1.0.0', source: IO, checksum: sum('itoa') }]);
  });

  it('treats a lockfile without a version line as v1 and an empty text as nothing', () => {
    expect(parseCargoLock(lock(null, pkg('a', '1.0.0'))).version).toBe(1);
    expect(parseCargoLock('')).toEqual({ version: null, packages: [] });
  });

  it('keeps only crates.io packages with a checksum and counts the rest', () => {
    const { crates, skipped } = selectRegistryCrates([
      { name: 'app', version: '0.1.0' },
      { name: 'g', version: '0.1.0', source: 'git+https://example.invalid/g#abc' },
      { name: 'o', version: '1.0.0', source: 'registry+https://example.invalid/index', checksum: sum('o') },
      { name: 'n', version: '1.0.0', source: IO },
      { name: 'b', version: '2.0.0', source: IO, checksum: sum('b') },
      { name: 'b', version: '2.0.0', source: IO, checksum: sum('b') },
    ]);
    expect(crates).toEqual([{ name: 'b', version: '2.0.0', checksum: sum('b') }]);
    expect(skipped).toEqual({ path: 1, git: 1, otherRegistry: 1, missingChecksum: 1 });
  });

  it('refuses one crate version with two checksums', () => {
    expect(() => selectRegistryCrates([{ name: 'b', version: '1.0.0', source: IO, checksum: sum('x') },
      { name: 'b', version: '1.0.0', source: IO, checksum: sum('y') }])).toThrow('checksum conflict');
  });

  it('points crates.io to the read-only mount and turns cargo offline', () => {
    expect(cargoConfig()).toContain(`directory = "${CRATES_MOUNT}"`);
    expect(cargoConfig()).toContain('replace-with = "ctf-prefetched"');
    expect(cargoConfig()).toContain('offline = true');
  });
});

describe('prefetch outcome', () => {
  const base = async () => ({ image: 'unused', materials: [{ challenge: 'X', dir: '/unused' }],
    cacheDir: temp.tempDir('crate-cache-'), stateDir: temp.tempDir('crate-state-') });

  it('skips without mounts when the materials have no Cargo.lock', async () => {
    const r = await prefetchCrates({ ...await base(), find: async () => ({ files: [], skipped: 0 }), fetch: async () => { throw new Error('no fetch'); } });
    expect(r).toMatchObject({ result: 'skipped', reason: 'no Cargo.lock in materials', mounts: [] });
  });

  it('fails without mounts or cached bytes when a download does not match the lockfile checksum', async () => {
    const options = await base();
    const text = lock(4, pkg('itoa', '1.0.0', `source = "${IO}"\nchecksum = "${sum('expected')}"`));
    const fetched: string[] = [];
    const r = await prefetchCrates({ ...options, find: async () => ({ files: [{ challenge: 'X', path: 'a.zip!p/Cargo.lock', content: text }], skipped: 0 }),
      fetch: async url => { fetched.push(url); return new TextEncoder().encode('tampered'); } });
    expect(fetched).toEqual(['https://static.crates.io/crates/itoa/itoa-1.0.0.crate']);
    expect(r).toMatchObject({ result: 'failed', reason: 'checksum mismatch', crates: 1, downloaded: 0, mounts: [],
      lockfiles: [{ challenge: 'X', path: 'a.zip!p/Cargo.lock', version: 4 }] });
    expect(await readdir(options.cacheDir)).toEqual([]);
  });

  it('skips when the lockfile pins only path and git packages', async () => {
    const text = lock(4, pkg('app', '0.1.0') + pkg('g', '0.1.0', 'source = "git+https://example.invalid/g#abc"'));
    const r = await prefetchCrates({ ...await base(), find: async () => ({ files: [{ challenge: 'X', path: 'Cargo.lock', content: text }], skipped: 0 }) });
    expect(r).toMatchObject({ result: 'skipped', reason: 'no crates.io packages', skipped: { path: 1, git: 1 }, mounts: [] });
  });
});

it('parses --crate-cache', () => {
  expect(parseLaunchArgs(['--crate-cache', '/tmp/c']).crateCache).toBe('/tmp/c');
  expect(parseLaunchArgs([]).crateCache).toBeUndefined();
});
