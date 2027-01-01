import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { mkdir, readdir, readFile, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cargoConfig, CRATES_MOUNT, findLockfiles, parseCargoLock, prefetchCrates, selectRegistryCrates } from '../../apps/launcher/src/crate-prefetch.js';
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
  findDepsMaterials,
  isForbiddenIp,
  mavenSettingsXml,
  parsePomXml,
  prefetchDeps,
  safeOfficialDownloadToFile,
  safeOfficialFetch,
  safeUnpackInContainer,
  verifyArchiveMagic
} from '../../apps/launcher/src/dep-prefetch.js';
import { CRATE_LIMITS } from '../../apps/launcher/src/crate-prefetch.js';
import { parsePrefetchArgs } from '../../apps/launcher/src/prefetch-cli.js';
import { sleep } from '../helpers/async-utils.js';
import { fakeDocker } from '../helpers/fake-docker.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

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
    const runtimeFetchOptions = () => ({
      allowlist: new Set(DEFAULT_RUNTIME_ALLOWLIST),
      redirectHostPatterns: DEFAULT_RUNTIME_REDIRECT_ALLOWLIST,
      maxBytes: 64,
      dnsLookup: publicDns
    });
    await expect(safeOfficialFetch('https://objectstorage.uk-london-1.oraclecloud.com/a.tar.gz', runtimeFetchOptions())).rejects.toMatchObject({ reason: 'host_denied' });

    const oracleRedirected = await safeOfficialFetch('https://gds.oracle.com/download/a.tar.gz', {
      ...runtimeFetchOptions(),
      transport: async ({ url }) => {
        if (url.hostname === 'gds.oracle.com') {
          return { statusCode: 302, headers: { location: 'https://objectstorage.uk-london-1.oraclecloud.com/n/id/b/bin/o/a.tar.gz' }, chunks: [] };
        }
        return { statusCode: 200, headers: {}, chunks: [Buffer.from('oracle-cloud-ok')] };
      }
    });
    expect(Buffer.from(oracleRedirected).toString('utf8')).toBe('oracle-cloud-ok');

    await expect(safeOfficialFetch('https://gds.oracle.com/download/a.tar.gz', {
      ...runtimeFetchOptions(),
      transport: async ({ url }) => {
        if (url.hostname === 'gds.oracle.com') {
          return { statusCode: 302, headers: { location: 'https://objectstorage.uk-london-1.oraclecloud.com/n/id/o/a.tar.gz' }, chunks: [] };
        }
        return { statusCode: 302, headers: { location: 'https://evil.example.test/payload' }, chunks: [] };
      }
    })).rejects.toMatchObject({ reason: 'host_denied' });

    await expect(safeOfficialFetch('https://gds.oracle.com/download/a.tar.gz', {
      ...runtimeFetchOptions(),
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

    const prefetchMaven = (cacheDir: string, stateDir: string, path: string) => prefetchDeps({
      image: 'dummy', materials: [{ challenge: 'c1', dir: work }], cacheDir, stateDir,
      scan: async () => ({ poms: [{ challenge: 'c1', path, content: challengePom }], texts: [], skipped: 0 }),
      inspectArch: linuxArm64,
      fetch: mockFetch
    });
    const recA = await prefetchMaven(cacheDir, stateA, 'challenge.zip!app/pom.xml');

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
    const recB = await prefetchMaven(cacheDir, stateB, 'pom.xml');
    expect(networkFetches).toBe(fetchesBefore);
    expect(recB.maven.cacheHits).toBe(6);

    // Tampered checksum fails without throwing and mounts nothing
    const badCache = temp.tempDir('dep-bad-');
    files.set('https://repo1.maven.org/maven2/org/example/lib-b/4.5.6/lib-b-4.5.6.jar.sha1', Buffer.from('0'.repeat(40)));
    files.delete('https://repo1.maven.org/maven2/org/example/lib-b/4.5.6/lib-b-4.5.6.jar.sha256');
    const recBad = await prefetchMaven(badCache, join(badCache, 'state'), 'pom.xml');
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

    const runtimeOptions = (stateDir: string) => ({
      image: 'dummy', materials: [{ challenge: 'c1', dir: work }], cacheDir, stateDir,
      scan: async () => ({
        poms: [],
        texts: [{ challenge: 'c1', path: 'statement.md', content: 'Runtime: https://gds.oracle.com/download/graalvm-jdk-21_linux-aarch64_bin.tar.gz' }],
        skipped: 0
      }),
      inspectArch: linuxArm64
    });
    const okRec = await prefetchDeps({
      ...runtimeOptions(state1),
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
      ...runtimeOptions(state2),
      fetch: async () => { fetched++; return Buffer.from('should-not-refetch'); },
      unpack: async ({ destDir }) => { await mkdir(destDir, { recursive: true }); }
    });
    expect(fetched).toBe(1);
    expect(cachedRec.runtimes.items[0]?.cacheHit).toBe(true);

    // Unpack failure cleans staged dest and leaves no mounts
    const badState = join(work, 'state-bad');
    const badRec = await prefetchDeps({
      ...runtimeOptions(badState),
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
    const resumeOptions = { allowlist, maxBytes: 1024, dnsLookup: publicDns };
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
      ...resumeOptions,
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
      ...resumeOptions,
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
      ...resumeOptions,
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
      ...resumeOptions,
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
    const retryOptions = { allowlist: new Set(DEFAULT_RUNTIME_ALLOWLIST), maxBytes: 1024, maxRetries: 2, dnsLookup: publicDns };
    const full = Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from('abcdefghijklmnopqrstuv')]); // 24 bytes

    // Progress-aware retry: 6 drops advancing 4 bytes each succeed even with maxRetries=2
    const pProg = join(dir, 'prog.part');
    let drops = 0;
    const events: string[] = [];
    const resProg = await safeOfficialDownloadToFile('https://gds.oracle.com/p.tar.gz', pProg, {
      ...retryOptions,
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
      ...retryOptions,
      sleep: async ms => { sleeps.push(ms); },
      streamTransport: async () => { throw new Error('econnreset'); }
    })).rejects.toMatchObject({ reason: 'network:econnreset' });
    expect(sleeps).toEqual([2000, 4000]);

    // 429 / 503 Retry-After preserves .part and resumes via 206
    const p503 = join(dir, 'r503.part');
    const retryAfterSleeps: number[] = [];
    let call503 = 0;
    const res503 = await safeOfficialDownloadToFile('https://gds.oracle.com/r.tar.gz', p503, {
      ...retryOptions,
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

// ---------------------------------------------------------------- 唯讀預熱來源、本題累積額度與共用快取

/** 檔頭合法的合成壓縮檔；內容只用來分辨彼此。 */
const gzip = (text: string) => Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00]), Buffer.from(text)]);
const runtimeUrl = (name: string) => `https://gds.oracle.com/download/${name}_linux-aarch64_bin.tar.gz`;
const unpackTo = async ({ destDir }: { destDir: string }) => { await mkdir(destDir, { recursive: true }); await writeFile(join(destDir, 'ok'), ''); };
const noDownload = async (url: string): Promise<never> => { throw new Error(`unexpected download ${url}`); };

/** 相對路徑 → 內容雜湊；用來比對預熱來源有沒有被改動。 */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path); else out[path.slice(root.length + 1)] = sha256(readFileSync(path));
    }
  };
  walk(root);
  return out;
}

/** 依名稱放進預熱來源：crate 以內容雜湊命名，runtime 有 URL 索引，maven 有校驗檔。 */
async function seedDirectory(content: { crates?: string[]; runtimes?: Record<string, Buffer>; maven?: Array<[string, string, 'sha256' | 'sha1']> }) {
  const dir = temp.tempDir('seed-');
  for (const text of content.crates ?? []) await writeFile(join(dir, `${sum(text)}.crate`), text);
  for (const [url, bytes] of Object.entries(content.runtimes ?? {})) {
    await mkdir(join(dir, 'runtime'), { recursive: true });
    await writeFile(join(dir, 'runtime', `url-${sum(url)}.json`), JSON.stringify({ url, sha256: sha256(bytes), ext: '.tar.gz', bytes: bytes.length }));
    await writeFile(join(dir, 'runtime', `${sha256(bytes)}.tar.gz`), bytes);
  }
  for (const [path, text, algo] of content.maven ?? []) {
    await mkdir(join(dir, 'maven', path, '..'), { recursive: true });
    await writeFile(join(dir, 'maven', path), text);
    await writeFile(join(dir, 'maven', `${path}.${algo}`), `${algo === 'sha256' ? sha256(text) : sha1(text)}\n`);
  }
  return dir;
}

const LIB_POM = '<project><groupId>org.x</groupId><artifactId>lib</artifactId><version>1.0</version></project>';
const APP_POM = '<project><artifactId>app</artifactId><version>0</version><dependencies><dependency><groupId>org.x</groupId><artifactId>lib</artifactId><version>1.0</version></dependency></dependencies></project>';
const MAVEN_SEED: Array<[string, string, 'sha256' | 'sha1']> = [['org/x/lib/1.0/lib-1.0.pom', LIB_POM, 'sha256'], ['org/x/lib/1.0/lib-1.0.jar', 'LIB-JAR', 'sha1']];

type Limits = NonNullable<Parameters<typeof prefetchDeps>[0]['limits']>;
const limits = (over: Partial<Limits> = {}): Limits => ({ pomFiles: 16, textFiles: 64, textTotalBytes: 1 << 20, mavenArtifacts: 200, mavenTotalBytes: 1 << 29, runtimeUrls: 4, runtimeTotalBytes: 1 << 30, ...over });

/** 一題的相依預取：自己的可寫快取與 stage，掃描結果是合成的。 */
async function deps(input: { urls?: string[]; pom?: boolean; seed?: string; cacheDir?: string; limits?: Partial<Limits>; fetch?: Parameters<typeof prefetchDeps>[0]['fetch']; unpack?: Parameters<typeof prefetchDeps>[0]['unpack'] | 'container'; docker?: string; signal?: AbortSignal }) {
  const stateDir = temp.tempDir('dep-state-'), cacheDir = input.cacheDir ?? temp.tempDir('dep-private-');
  const record = await prefetchDeps({
    image: 'img', materials: [{ challenge: 'c', dir: stateDir }], cacheDir, stateDir, inspectArch: linuxArm64, limits: limits(input.limits),
    scan: async () => ({
      poms: input.pom ? [{ challenge: 'c', path: 'pom.xml', content: APP_POM }] : [],
      texts: input.urls ? [{ challenge: 'c', path: 'statement.md', content: input.urls.join('\n') }] : [], skipped: 0
    }),
    // 一律指定假指令：漏掉時會碰到本機真正的 docker。
    docker: input.docker ?? fakeDocker(temp).bin, fetch: input.fetch ?? noDownload, ...(input.seed ? { seedCacheDir: input.seed } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.unpack === 'container' ? {} : { unpack: input.unpack ?? unpackTo })
  });
  return { record, stateDir, cacheDir };
}

const cargoLock = (...crates: string[]) => lock(4, crates.map((text, i) => pkg(`c${i}`, '1.0.0', `source = "${IO}"\nchecksum = "${sum(text)}"`)).join(''));
async function crates(input: { texts: string[]; seed?: string; cacheDir?: string; limits?: Partial<Record<'crates' | 'crateTotalBytes', number>>; fetch?: (url: string) => Promise<Uint8Array>; docker?: string; signal?: AbortSignal }) {
  const stateDir = temp.tempDir('crate-state-'), cacheDir = input.cacheDir ?? temp.tempDir('crate-private-');
  const record = await prefetchCrates({
    image: 'img', materials: [{ challenge: 'c', dir: stateDir }], cacheDir, stateDir, docker: input.docker ?? fakeDocker(temp).bin, fetch: input.fetch ?? noDownload,
    ...(input.signal ? { signal: input.signal } : {}),
    limits: { lockfiles: 16, lockfileTotal: 1 << 20, crates: 100, crateTotalBytes: 1 << 29, ...input.limits },
    find: async () => ({ files: [{ challenge: 'c', path: 'Cargo.lock', content: cargoLock(...input.texts) }], skipped: 0 }),
    ...(input.seed ? { seedCacheDir: input.seed } : {})
  });
  return { record, stateDir, cacheDir };
}

describe('唯讀預熱來源', () => {
  it('兩題用同一份 Cargo、Maven SHA-256／SHA-1 與 runtime 預熱：全部命中、各有私有副本與掛載、來源原封不動', async () => {
    const url = runtimeUrl('rt'), seed = await seedDirectory({ crates: ['crate-one'], runtimes: { [url]: gzip('runtime') }, maven: MAVEN_SEED });
    const before = tree(seed);
    const [a, b] = await Promise.all([1, 2].map(() => deps({ urls: [url], pom: true, seed })));
    for (const { record, cacheDir } of [a!, b!]) {
      expect(record).toMatchObject({ result: 'ready', maven: { result: 'ready', downloaded: 0, cacheHits: 2 }, runtimes: { result: 'ready', items: [{ cacheHit: true }] }, errors: [] });
      expect(existsSync(join(cacheDir, 'runtime', `${sha256(gzip('runtime'))}.tar.gz`))).toBe(true);
      expect(await readFile(join(cacheDir, 'maven', 'org/x/lib/1.0/lib-1.0.jar'), 'utf8')).toBe('LIB-JAR');
    }
    expect(a!.record.mounts.map(m => m.source)).not.toEqual(b!.record.mounts.map(m => m.source));
    const [c, d] = await Promise.all([1, 2].map(() => crates({ texts: ['crate-one'], seed })));
    for (const { record, cacheDir } of [c!, d!]) {
      expect(record).toMatchObject({ result: 'ready', downloaded: 0, cacheHits: 1 });
      expect(await readFile(join(cacheDir, `${sum('crate-one')}.crate`), 'utf8')).toBe('crate-one');
    }
    expect(c!.record.mounts[0]!.source).not.toBe(d!.record.mounts[0]!.source);
    expect(tree(seed)).toEqual(before);
  });

  it.each(['下載可用', '下載不可用'] as const)('毀損或不符的預熱成品不使用（%s）：只在私有位置重新取得或不掛載，來源不變', async download => {
    const url = runtimeUrl('rt'), good = gzip('runtime');
    const seed = await seedDirectory({ crates: ['crate-one'], runtimes: { [url]: good }, maven: MAVEN_SEED });
    // crate 內容毀損、jar 與 sidecar 不符、runtime 索引的位元組數錯誤，另放一個偽造的解壓完成標記。
    await writeFile(join(seed, `${sum('crate-one')}.crate`), 'corrupted');
    await writeFile(join(seed, 'maven', 'org/x/lib/1.0/lib-1.0.jar'), 'TAMPERED');
    await writeFile(join(seed, 'runtime', `url-${sum(url)}.json`), JSON.stringify({ url, sha256: sha256(good), ext: '.tar.gz', bytes: good.length + 1 }));
    await mkdir(join(seed, 'runtime', 'unpacked', sha256(good)), { recursive: true });
    await writeFile(join(seed, 'runtime', 'unpacked', sha256(good), '.ctf-ready'), '{}');
    const before = tree(seed), requested: string[] = [];
    const fetch = async (target: string) => {
      requested.push(target);
      if (download === '下載不可用') throw new Error('offline');
      if (target === url) return good;
      if (target.endsWith('.jar.sha256')) return Buffer.from(sha256('LIB-JAR'));
      return Buffer.from('LIB-JAR');
    };
    const got = await deps({ urls: [url], pom: true, seed, fetch, unpack: 'container' });
    const crate = await crates({ texts: ['crate-one'], seed, fetch: async () => { if (download === '下載不可用') throw new Error('offline'); return Buffer.from('crate-one'); } });
    if (download === '下載可用') {
      expect(got.record).toMatchObject({ result: 'ready', maven: { downloaded: 1, cacheHits: 1 }, runtimes: { items: [{ cacheHit: false, status: 'ready' }] } });
      expect(got.record.mounts.every(m => !m.source.startsWith(seed))).toBe(true);
      expect(crate.record).toMatchObject({ result: 'ready', downloaded: 1, cacheHits: 0 });
    } else {
      expect(got.record).toMatchObject({ result: 'failed', mounts: [] });
      expect(crate.record).toMatchObject({ result: 'failed', mounts: [] });
    }
    expect(requested).toContain(url);
    expect(tree(seed)).toEqual(before);
  });

  it('命中但超過單件上限、本題剩餘總額或數量份額時拒絕，不解壓、不掛載、也不改走下載', async () => {
    const url = runtimeUrl('rt'), second = runtimeUrl('rt2');
    const seed = await seedDirectory({ crates: ['crate-one', 'crate-two'], runtimes: { [url]: gzip('runtime'), [second]: gzip('another') }, maven: MAVEN_SEED });
    const bytes = gzip('runtime').length + gzip('another').length, mavenBytes = Buffer.byteLength(LIB_POM) + 'LIB-JAR'.length, crateBytes = 'crate-onecrate-two'.length;

    // 恰好等於上限：接受，且按實際位元組計一次。
    expect((await deps({ urls: [url, second], seed, limits: { runtimeTotalBytes: bytes } })).record.runtimes).toMatchObject({ result: 'ready', bytes, items: [{ status: 'ready' }, { status: 'ready' }] });
    expect((await deps({ pom: true, seed, limits: { mavenTotalBytes: mavenBytes, mavenArtifacts: 2 } })).record.maven).toMatchObject({ result: 'ready', bytes: mavenBytes });
    expect((await crates({ texts: ['crate-one', 'crate-two'], seed, limits: { crateTotalBytes: crateBytes, crates: 2 } })).record).toMatchObject({ result: 'ready', bytes: crateBytes });

    // 剩餘總額少一個位元組。
    const runtime = await deps({ urls: [url, second], seed, limits: { runtimeTotalBytes: bytes - 1 } });
    expect(runtime.record.runtimes.items.map(i => [i.status, i.reason ?? null])).toEqual([['ready', null], ['failed', 'runtime_total_limit']]);
    expect(runtime.record.mounts).toHaveLength(1);
    expect(existsSync(join(runtime.cacheDir, 'runtime', `${sha256(gzip('another'))}.tar.gz`))).toBe(false);
    expect((await deps({ pom: true, seed, limits: { mavenTotalBytes: mavenBytes - 1 } })).record).toMatchObject({ maven: { result: 'failed', reason: 'maven_byte_limit' }, mounts: [] });
    expect((await crates({ texts: ['crate-one', 'crate-two'], seed, limits: { crateTotalBytes: crateBytes - 1 } })).record).toMatchObject({ result: 'failed', reason: 'limit', mounts: [] });

    // 數量份額。
    expect((await deps({ urls: [url, second], seed, limits: { runtimeUrls: 1 } })).record.runtimes.items.map(i => i.url)).toEqual([url]);
    expect((await deps({ pom: true, seed, limits: { mavenArtifacts: 1 } })).record.maven).toMatchObject({ result: 'failed', reason: 'maven_artifact_limit' });
    expect((await crates({ texts: ['crate-one', 'crate-two'], seed, limits: { crates: 1 } })).record).toMatchObject({ result: 'failed', reason: 'limit', mounts: [] });

    // 單件上限（稀疏檔案只佔檔名與長度）。
    await truncate(join(seed, 'runtime', `${sha256(gzip('runtime'))}.tar.gz`), DEP_CAPS.runtimeFileBytes + 1);
    await truncate(join(seed, 'maven', 'org/x/lib/1.0/lib-1.0.jar'), DEP_CAPS.mavenArtifactBytes + 1);
    await truncate(join(seed, `${sum('crate-one')}.crate`), CRATE_LIMITS.crateBytes + 1);
    expect((await deps({ urls: [url], seed })).record).toMatchObject({ result: 'failed', runtimes: { items: [{ reason: 'size_limit' }] }, mounts: [] });
    expect((await deps({ pom: true, seed })).record).toMatchObject({ maven: { result: 'failed', reason: 'size_limit' }, mounts: [] });
    expect((await crates({ texts: ['crate-one'], seed })).record).toMatchObject({ result: 'failed', reason: 'limit', mounts: [] });
  });

  it('不存在的預熱路徑當作未命中且不代為建立；與可寫快取重疊時拒絕', async () => {
    const missing = join(temp.tempDir('no-seed-'), 'absent'), url = runtimeUrl('rt');
    expect((await deps({ urls: [url], seed: missing, fetch: async () => gzip('runtime') })).record.result).toBe('ready');
    expect(existsSync(missing)).toBe(false);
    const cacheDir = temp.tempDir('dep-shared-');
    await mkdir(join(cacheDir, 'inner'));
    expect((await deps({ urls: [url], seed: join(cacheDir, 'inner'), cacheDir })).record).toMatchObject({ result: 'failed', reason: 'seed_overlap' });
  });
});

describe('本題累積額度與共用快取', () => {
  it('失敗前已接受的內容仍占本題總額，下一項超出剩餘額度時拒絕', async () => {
    const first = runtimeUrl('a'), second = runtimeUrl('b'), body = gzip('b'.repeat(56));
    const fetch = async (url: string, options: { accept?: (bytes: number) => void }) => {
      if (url === second) return body;
      options.accept?.(60);
      throw new Error('synthetic transport failure');
    };
    const over = await deps({ urls: [first, second], fetch, limits: { runtimeTotalBytes: 100 } });
    expect(over.record.runtimes.items.map(i => i.reason)).toEqual(['runtime_error', 'runtime_total_limit']);
    expect(over.record.mounts).toEqual([]);
    const enough = await deps({ urls: [first, second], fetch, limits: { runtimeTotalBytes: 60 + body.length } });
    expect(enough.record.runtimes.items.map(i => i.status)).toEqual(['failed', 'ready']);
  });

  it('續傳只計新接受的位元組；伺服器忽略 Range 而整份重送時照實再計', async () => {
    for (const [resumes, expected] of [[true, 10], [false, 16]] as const) {
      let accepted = 0, attempt = 0;
      const full = Buffer.from('0123456789');
      await safeOfficialDownloadToFile(runtimeUrl('rt'), join(temp.tempDir('resume-'), 'x.part'), {
        allowlist: new Set(DEFAULT_RUNTIME_ALLOWLIST), maxBytes: 1024, dnsLookup: publicDns, sleep: async () => {},
        accept: bytes => { accepted += bytes; },
        streamTransport: async ({ headers }) => {
          // 稍等讓第一段落盤，續傳檔才有內容可接。
          if (++attempt === 1) return { statusCode: 200, headers: { 'content-length': '10' }, stream: (async function* () { yield full.subarray(0, 6); await new Promise(resolve => setTimeout(resolve, 50)); throw new Error('reset'); })() };
          expect(headers.range).toBe('bytes=6-');
          return resumes
            ? { statusCode: 206, headers: { 'content-range': 'bytes 6-9/10' }, stream: asyncBytes(full.subarray(6)) }
            : { statusCode: 200, headers: { 'content-length': '10' }, stream: asyncBytes(full) };
        }
      });
      expect(accepted).toBe(expected);
    }
  });

  it('同行程兩個預取共用可寫快取：成品完整、沒有殘留暫存或鎖', async () => {
    const url = runtimeUrl('rt'), cacheDir = temp.tempDir('dep-shared-'), slow = <T>(value: T) => new Promise<T>(resolve => setTimeout(() => resolve(value), 30));
    const fetch = async (target: string) => {
      if (target === url) return slow(gzip('runtime'));
      const text = target.includes('.pom') ? LIB_POM : 'LIB-JAR';
      return slow(Buffer.from(target.endsWith('.sha256') ? sha256(text) : text));
    };
    const runs = await Promise.all([1, 2].map(() => deps({ urls: [url], pom: true, cacheDir, fetch })));
    for (const { record } of runs) expect(record).toMatchObject({ result: 'ready', errors: [] });
    const crateCache = temp.tempDir('crate-shared-');
    const both = await Promise.all([1, 2].map(() => crates({ texts: ['crate-one'], cacheDir: crateCache, fetch: async () => slow(Buffer.from('crate-one')) })));
    for (const { record } of both) expect(record.result).toBe('ready');
    const files = [...Object.keys(tree(cacheDir)), ...Object.keys(tree(crateCache))];
    expect(files.filter(name => /\.(tmp|lock)$|tmp-/.test(name))).toEqual([]);
    expect(await readFile(join(cacheDir, 'maven', 'org/x/lib/1.0/lib-1.0.jar'), 'utf8')).toBe('LIB-JAR');
    expect(tree(cacheDir)[join('runtime', `${sha256(gzip('runtime'))}.tar.gz`)]).toBe(sha256(gzip('runtime')));
  });

  it('不同 URL 指向同一內容時，後一次發布不刪除已掛載的解壓目錄', async () => {
    const cacheDir = temp.tempDir('dep-shared-'), fetch = async () => gzip('same-content');
    const first = await deps({ urls: [runtimeUrl('one')], cacheDir, fetch, unpack: 'container' });
    const mounted = first.record.mounts[0]!.source;
    await writeFile(join(mounted, 'in-use'), 'mounted');
    const second = await deps({ urls: [runtimeUrl('two')], cacheDir, fetch, unpack: 'container' });
    expect(second.record.mounts[0]!.source).toBe(mounted);
    expect(await readFile(join(mounted, 'in-use'), 'utf8')).toBe('mounted');
  });
});

// ---------------------------------------------------------------- 取消時等容器行程退出

/** 假容器收到 SIGTERM 後仍持續寫掛載目錄這麼久，才自己退出。 */
const STUBBORN_MS = 300;

/** 等假容器開始寫檔後中止；`work` 一返回就核對假行程收過 SIGTERM 且已自己退出，再交回原結果。 */
async function abortOnceRunning<T>(docker: ReturnType<typeof fakeDocker>, controller: AbortController, work: Promise<T>): Promise<T> {
  const settled = work.then(() => {}, () => {});
  await vi.waitFor(() => expect(docker.runs().map(r => r.event)).toContain('start'), { timeout: 10_000 });
  controller.abort();
  await settled;
  expect(docker.runs().map(r => r.event)).toEqual(['start', 'sigterm', 'exit']);
  expect(() => process.kill(docker.runs()[0]!.pid, 0)).toThrow('ESRCH');
  return work;
}

/** 返回之後目錄內容不得再變動。 */
async function expectSettled(root: string) {
  const files = tree(root);
  await sleep(100);
  expect(tree(root)).toEqual(files);
}

describe('取消時等容器行程退出', () => {
  const materials = () => [{ challenge: 'c', dir: temp.tempDir('materials-') }];
  const unpackParams = (destDir: string, docker: string, signal: AbortSignal) =>
    ({ archivePath: join(temp.tempDir('unpack-in-'), 'a.tar.gz'), destDir, image: 'img', docker, signal });

  it('解壓：中止後等容器退出才拒絕，返回後目的目錄不再變動', async () => {
    const docker = fakeDocker(temp), controller = new AbortController(), destDir = temp.tempDir('unpack-out-');
    docker.stubbornRuns(':/out', STUBBORN_MS);
    await expect(abortOnceRunning(docker, controller, safeUnpackInContainer(unpackParams(destDir, docker.bin, controller.signal))))
      .rejects.toMatchObject({ name: 'AbortError' });
    await expectSettled(destDir);
  });

  type Scan = (docker: string, signal: AbortSignal) => Promise<unknown>;
  it.each<[string, Scan]>([
    ['相依掃描', (docker, signal) => findDepsMaterials('img', materials(), docker, undefined, signal)],
    ['lockfile 掃描', (docker, signal) => findLockfiles('img', materials(), docker, undefined, signal)]
  ])('%s：中止後等容器退出才拒絕', async (_name, scan) => {
    const docker = fakeDocker(temp), controller = new AbortController();
    docker.stubbornRuns(':/m/0:ro', STUBBORN_MS);
    await expect(abortOnceRunning(docker, controller, scan(docker.bin, controller.signal))).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('訊號已中止時不啟動任何容器，也不建立目的目錄', async () => {
    const docker = fakeDocker(temp), signal = AbortSignal.abort(), destDir = join(temp.tempDir('unpack-out-'), 'out');
    for (const work of [
      () => safeUnpackInContainer(unpackParams(destDir, docker.bin, signal)),
      () => findDepsMaterials('img', materials(), docker.bin, undefined, signal),
      () => findLockfiles('img', materials(), docker.bin, undefined, signal)
    ]) await expect(work()).rejects.toMatchObject({ name: 'AbortError' });
    expect(docker.calls()).toEqual([]);
    expect(existsSync(destDir)).toBe(false);
  });

  it('runtime 解壓中取消：返回時容器已退出，不留掛載與暫存解壓目錄', async () => {
    const url = runtimeUrl('rt'), seed = await seedDirectory({ runtimes: { [url]: gzip('runtime') } });
    const docker = fakeDocker(temp), controller = new AbortController(), cacheDir = temp.tempDir('dep-private-');
    docker.stubbornRuns(':/out', STUBBORN_MS);
    const { record } = await abortOnceRunning(docker, controller, deps({ urls: [url], seed, cacheDir, docker: docker.bin, signal: controller.signal, unpack: 'container' }));
    expect(record).toMatchObject({ result: 'failed', mounts: [], runtimes: { items: [{ status: 'failed', reason: 'cancelled' }] } });
    expect(readdirSync(join(cacheDir, 'runtime', 'unpacked'))).toEqual([]);
    await expectSettled(cacheDir);
  });

  it('crate 解包中取消：容器忽略 SIGTERM 後正常結束，仍回報取消且不留掛載與成品目錄', async () => {
    const docker = fakeDocker(temp), controller = new AbortController();
    docker.stubbornRuns(':/vendor', STUBBORN_MS);
    const { record, stateDir } = await abortOnceRunning(docker, controller, crates({ texts: ['crate-one'], docker: docker.bin, signal: controller.signal, fetch: async () => Buffer.from('crate-one') }));
    expect(record).toMatchObject({ result: 'failed', reason: 'cancelled', mounts: [] });
    expect(existsSync(join(stateDir, 'crates'))).toBe(false);
  });
});
