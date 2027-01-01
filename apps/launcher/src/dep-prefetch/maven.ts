// Maven Central 相依的解析、校驗與暫存。
// 組合 pom 解析與雜湊快取；網路呼叫由上層以 fetchFn 注入。
// 快取與唯讀預熱來源的成品都要通過完整校驗與本題額度後才進 stage；掛載只指向 stage。

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Mount } from '../crate-prefetch.js';
import { meteredFetch, readCacheFile, readSeed, sha1Hex, sha256Hex, withCacheLock } from './files.js';
import { artifactExtension, isPinnedVersion, isSafeCoord, mavenArtifactUrl, mavenRelDir, mavenSettingsXml, parsePomXml, resolveProps } from './pom.js';
import {
  ByteMeter, DEP_CAPS, DepPrefetchFailed, MAVEN_CENTRAL_HOST, MAVEN_REPO_MOUNT, MAVEN_SETTINGS_MOUNT, type DepPrefetchOptions, type FoundMaterialFile, type MavenPrefetchSummary, type ParsedPom
} from './types.js';

type FetchFn = NonNullable<DepPrefetchOptions['fetch']>;
interface Verified { data: Buffer; algo: 'sha256' | 'sha1'; hex: string }
const SIDECARS = [['sha256', /^[0-9a-f]{64}$/, sha256Hex], ['sha1', /^[0-9a-f]{40}$/, sha1Hex]] as const;
const OVER_BYTES = 'maven_byte_limit';

/**
 * 讀一組「成品＋校驗檔」並完整驗證。`.sha256` 存在就只認它，只有不存在時才看 `.sha1`，
 * 較弱的校驗檔不能蓋過已不符的 SHA-256。超過單件上限回 `too_large`，呼叫端直接拒絕、不改走下載。
 */
async function verified(read: (suffix: string, maxBytes: number) => Promise<Buffer | 'too_large' | undefined>): Promise<Verified | 'too_large' | undefined> {
  const data = await read('', DEP_CAPS.mavenArtifactBytes);
  if (data === 'too_large' || data === undefined) return data;
  for (const [algo, pattern, digest] of SIDECARS) {
    const sidecar = await read(`.${algo}`, 1024);
    if (sidecar === undefined) continue;
    if (sidecar === 'too_large') return undefined;
    const hex = sidecar.toString('utf8').trim().split(/\s+/)[0]!.toLowerCase();
    return pattern.test(hex) && digest(data) === hex ? { data, algo, hex } : undefined;
  }
  return undefined;
}

/** 先寫自己的暫存檔，再在該成品的鎖內原子發布成品與校驗檔；讀取者也持同一把鎖。 */
async function publishArtifact(cacheFile: string, { data, algo, hex }: Verified, signal: AbortSignal | undefined): Promise<void> {
  const temp = `${cacheFile}.${randomUUID()}.tmp`, sidecar = `${cacheFile}.${algo}`, sidecarTemp = `${sidecar}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { flag: 'wx' });
    await writeFile(sidecarTemp, `${hex}\n`, { flag: 'wx' });
    await withCacheLock(`${cacheFile}.lock`, async () => {
      // 另一種演算法的舊校驗檔不可留著：它會讓新成品一直不命中，或被舊值認可。
      await rm(`${cacheFile}.${algo === 'sha256' ? 'sha1' : 'sha256'}`, { force: true });
      await rename(temp, cacheFile);
      await rename(sidecarTemp, sidecar);
    }, signal);
  } finally {
    await rm(temp, { force: true });
    await rm(sidecarTemp, { force: true });
  }
}

async function fetchVerifiedMavenFile(params: {
  groupId: string;
  artifactId: string;
  version: string;
  ext: string;
  classifier?: string;
  cacheDir: string;
  seed?: string;
  stageDir: string;
  meter: ByteMeter;
  signal?: AbortSignal;
  fetchFn: FetchFn;
}): Promise<{ bytes: number; data: Uint8Array; cacheHit: boolean }> {
  const allowlist = new Set([MAVEN_CENTRAL_HOST]);
  const suffix = params.classifier ? `-${params.classifier}` : '';
  const filename = `${params.artifactId}-${params.version}${suffix}.${params.ext}`;
  const relDir = mavenRelDir(params.groupId, params.artifactId, params.version);
  const cacheSubdir = join(params.cacheDir, 'maven', relDir);
  const stageSubdir = join(params.stageDir, relDir);
  const cacheFile = join(cacheSubdir, filename);
  const { meter, signal, seed } = params;

  await mkdir(cacheSubdir, { recursive: true });
  await mkdir(stageSubdir, { recursive: true });
  const stage = async ({ data, algo, hex }: Verified, cacheHit: boolean) => {
    await writeFile(join(stageSubdir, filename), data);
    await writeFile(join(stageSubdir, `${filename}.${algo}`), `${hex}\n`);
    return { bytes: data.length, data, cacheHit };
  };
  const accept = (data: Uint8Array) => { if (!meter.take(data.length)) throw new DepPrefetchFailed(OVER_BYTES); };

  // Cache hit: verify against stored sidecar digest before staging.
  const cached = await withCacheLock(`${cacheFile}.lock`, () => verified((ext, max) => readCacheFile(`${cacheFile}${ext}`, max)), signal);
  if (cached === 'too_large') throw new DepPrefetchFailed('size_limit');
  if (cached) {
    accept(cached.data);
    return stage(cached, true);
  }
  if (seed) {
    const seeded = await verified((ext, max) => readSeed(seed, join('maven', relDir, `${filename}${ext}`), max));
    if (seeded === 'too_large') throw new DepPrefetchFailed('size_limit');
    if (seeded) {
      accept(seeded.data);
      await publishArtifact(cacheFile, seeded, signal);
      return stage(seeded, true);
    }
  }

  const fetchBytes = (url: string, maxBytes: number) => meteredFetch(params.fetchFn, url, { allowlist, maxBytes, ...(signal ? { signal } : {}) }, meter, OVER_BYTES);
  const baseUrl = mavenArtifactUrl(params.groupId, params.artifactId, params.version, params.ext, params.classifier);
  /** 取消與超額不是「這個校驗檔不存在」，不可改試下一種。 */
  const rethrowFinal = (error: unknown) => {
    if (signal?.aborted) throw new DepPrefetchFailed('cancelled');
    if (error instanceof DepPrefetchFailed && error.reason === OVER_BYTES) throw error;
  };
  let algo: 'sha256' | 'sha1' = 'sha256';
  let expectedHex = '';
  try {
    const raw = Buffer.from(await fetchBytes(`${baseUrl}.sha256`, 1024)).toString('utf8').trim();
    const token = raw.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (!/^[0-9a-f]{64}$/.test(token)) throw new DepPrefetchFailed('bad_checksum');
    expectedHex = token;
  } catch (error) {
    rethrowFinal(error);
    algo = 'sha1';
    let raw = '';
    try {
      raw = Buffer.from(await fetchBytes(`${baseUrl}.sha1`, 1024)).toString('utf8').trim();
    } catch (sha1Error) {
      rethrowFinal(sha1Error);
      throw new DepPrefetchFailed('checksum_missing');
    }
    const token = raw.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (!/^[0-9a-f]{40}$/.test(token)) throw new DepPrefetchFailed('checksum_missing');
    expectedHex = token;
  }

  const data = Buffer.from(await fetchBytes(baseUrl, DEP_CAPS.mavenArtifactBytes));
  if (data.length > DEP_CAPS.mavenArtifactBytes) throw new DepPrefetchFailed('size_limit');
  const actualHex = algo === 'sha256' ? sha256Hex(data) : sha1Hex(data);
  if (actualHex !== expectedHex) throw new DepPrefetchFailed('checksum_mismatch');

  const artifact = { data, algo, hex: expectedHex };
  await publishArtifact(cacheFile, artifact, signal);
  return stage(artifact, false);
}

interface EffectivePom {
  parsed: ParsedPom;
  props: Record<string, string>;
  managed: Map<string, string>;
}

export async function prefetchMaven(params: {
  poms: FoundMaterialFile[];
  skippedScan: number;
  cacheDir: string;
  /** 已解析的唯讀預熱根目錄。 */
  seed?: string;
  stateDir: string;
  /** 本題上限；省略即全部上限。 */
  limits?: { mavenArtifacts: number; mavenTotalBytes: number };
  signal?: AbortSignal;
  fetchFn: FetchFn;
}): Promise<{ summary: MavenPrefetchSummary; mounts: Mount[] }> {
  const limits = params.limits ?? DEP_CAPS, meter = new ByteMeter(limits.mavenTotalBytes);
  const summary: MavenPrefetchSummary = {
    result: 'skipped',
    pomFiles: [],
    pomSkipped: params.skippedScan,
    artifacts: 0,
    downloaded: 0,
    cacheHits: 0,
    bytes: 0,
    skippedDependencies: 0
  };
  if (!params.poms.length) {
    if (params.skippedScan > 0) summary.reason = 'pom_scan_skipped';
    return { summary, mounts: [] };
  }

  const mavenRoot = join(params.stateDir, 'deps');
  const mavenRepoDir = join(mavenRoot, 'maven');
  const settingsPath = join(mavenRoot, 'settings.xml');
  await rm(mavenRepoDir, { recursive: true, force: true });
  await mkdir(mavenRepoDir, { recursive: true });

  // Index local challenge POMs so multi-module parents/siblings resolve without network requests.
  const localPoms = new Map<string, ParsedPom>();
  const seedQueue: Array<{ parsed: ParsedPom; depth: number; exclusions: Set<string> }> = [];
  for (const file of params.poms) {
    const parsed = parsePomXml(file.content);
    const coords = parsed.groupId && parsed.artifactId && parsed.version
      ? `${parsed.groupId}:${parsed.artifactId}:${parsed.version}` : undefined;
    summary.pomFiles.push({ challenge: file.challenge, path: file.path, ...(coords ? { coords } : {}) });
    if (coords) localPoms.set(coords, parsed);
    seedQueue.push({ parsed, depth: 0, exclusions: new Set() });
  }

  const remotePomCache = new Map<string, ParsedPom>();
  const resolvedEffCache = new Map<string, EffectivePom>();
  const seenArtifacts = new Set<string>();
  const stagedCoords = new Set<string>();

  const stageBinary = async (groupId: string, artifactId: string, version: string, ext: string, classifier?: string) => {
    const key = `${groupId}:${artifactId}:${version}:${ext}:${classifier ?? ''}`;
    if (stagedCoords.has(key)) return;
    if (summary.artifacts >= limits.mavenArtifacts) throw new DepPrefetchFailed('maven_artifact_limit');
    if (params.signal?.aborted) throw new DepPrefetchFailed('cancelled');
    const fetched = await fetchVerifiedMavenFile({
      groupId, artifactId, version, ext, classifier, cacheDir: params.cacheDir, ...(params.seed ? { seed: params.seed } : {}),
      stageDir: mavenRepoDir, meter, ...(params.signal ? { signal: params.signal } : {}), fetchFn: params.fetchFn
    });
    stagedCoords.add(key);
    summary.artifacts++;
    summary.bytes += fetched.bytes;
    if (fetched.cacheHit) summary.cacheHits++; else summary.downloaded++;
    return fetched.data;
  };

  const loadPom = async (groupId: string, artifactId: string, version: string): Promise<ParsedPom> => {
    const key = `${groupId}:${artifactId}:${version}`;
    const local = localPoms.get(key);
    if (local) return local;
    const mem = remotePomCache.get(key);
    if (mem) return mem;
    const raw = await stageBinary(groupId, artifactId, version, 'pom');
    if (!raw) {
      // 本題 stage 已有它；不回頭讀快取（快取內容可能已被其他寫入者更新）。
      const stagedPom = join(mavenRepoDir, mavenRelDir(groupId, artifactId, version), `${artifactId}-${version}.pom`);
      const parsed = parsePomXml(await readFile(stagedPom, 'utf8'));
      remotePomCache.set(key, parsed);
      return parsed;
    }
    const parsed = parsePomXml(Buffer.from(raw).toString('utf8'));
    remotePomCache.set(key, parsed);
    return parsed;
  };

  const resolveEffective = async (parsed: ParsedPom, trail: Set<string>, localOnly = false): Promise<EffectivePom> => {
    const cacheKey = parsed.groupId && parsed.artifactId && parsed.version
      ? `${parsed.groupId}:${parsed.artifactId}:${parsed.version}` : undefined;
    if (cacheKey && !localOnly && resolvedEffCache.has(cacheKey)) return resolvedEffCache.get(cacheKey)!;

    let props: Record<string, string> = {};
    const managed = new Map<string, string>();
    if (parsed.parent && isSafeCoord(parsed.parent.groupId) && isSafeCoord(parsed.parent.artifactId) && isPinnedVersion(parsed.parent.version)) {
      const pKey = `${parsed.parent.groupId}:${parsed.parent.artifactId}:${parsed.parent.version}`;
      if (!trail.has(pKey)) {
        trail.add(pKey);
        const parentPom = await loadPom(parsed.parent.groupId, parsed.parent.artifactId, parsed.parent.version);
        const effParent = await resolveEffective(parentPom, trail);
        props = { ...effParent.props };
        for (const [k, v] of effParent.managed) managed.set(k, v);
      }
    }

    const g = parsed.groupId ?? parsed.parent?.groupId ?? '';
    const v = parsed.version ?? parsed.parent?.version ?? '';
    if (g) { props['project.groupId'] = g; props['pom.groupId'] = g; }
    if (parsed.artifactId) { props['project.artifactId'] = parsed.artifactId; props['pom.artifactId'] = parsed.artifactId; }
    if (v) { props['project.version'] = v; props['pom.version'] = v; }
    if (parsed.parent) {
      props['project.parent.groupId'] = parsed.parent.groupId;
      props['project.parent.artifactId'] = parsed.parent.artifactId;
      props['project.parent.version'] = parsed.parent.version;
    }
    for (const [k, rawVal] of Object.entries(parsed.properties)) props[k] = rawVal;
    for (const [k, rawVal] of Object.entries(props)) {
      const resolved = resolveProps(rawVal, props);
      if (resolved !== undefined) props[k] = resolved;
    }

    // Resolve BOM imports (<scope>import</scope><type>pom</type>) first so explicit dependencyManagement overrides them.
    for (const dm of parsed.dependencyManagement) {
      if (dm.scope?.toLowerCase() === 'import' && (dm.type?.toLowerCase() ?? 'jar') === 'pom') {
        const dg = resolveProps(dm.groupId, props);
        const da = resolveProps(dm.artifactId, props);
        const dv = resolveProps(dm.version, props);
        if (isSafeCoord(dg) && isSafeCoord(da) && isPinnedVersion(dv)) {
          const bKey = `${dg}:${da}:${dv}`;
          if (!trail.has(bKey)) {
            trail.add(bKey);
            const bomPom = await loadPom(dg, da, dv);
            const effBom = await resolveEffective(bomPom, trail);
            for (const [k, ver] of effBom.managed) {
              if (!managed.has(k)) managed.set(k, ver);
            }
          }
        }
      }
    }

    for (const dm of parsed.dependencyManagement) {
      if (dm.scope?.toLowerCase() === 'import') continue;
      const dg = resolveProps(dm.groupId, props);
      const da = resolveProps(dm.artifactId, props);
      const dv = resolveProps(dm.version, props);
      if (isSafeCoord(dg) && isSafeCoord(da) && isPinnedVersion(dv)) {
        managed.set(`${dg}:${da}`, dv);
      }
    }

    const res: EffectivePom = { parsed, props, managed };
    if (cacheKey && !localOnly) resolvedEffCache.set(cacheKey, res);
    return res;
  };

  try {
    const queue = [...seedQueue];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const eff = await resolveEffective(current.parsed, new Set(), current.depth === 0);
      if (current.depth >= DEP_CAPS.mavenMaxDepth) continue;

      for (const dep of current.parsed.dependencies) {
        if (dep.optional) { summary.skippedDependencies++; continue; }
        const scope = (resolveProps(dep.scope, eff.props) ?? dep.scope ?? 'compile').toLowerCase();
        if (scope === 'test' || scope === 'system') { summary.skippedDependencies++; continue; }

        const dg = resolveProps(dep.groupId, eff.props);
        const da = resolveProps(dep.artifactId, eff.props);
        if (!isSafeCoord(dg) || !isSafeCoord(da)) { summary.skippedDependencies++; continue; }
        if (current.exclusions.has(`${dg}:${da}`) || current.exclusions.has(`${dg}:*`) || current.exclusions.has(`*:${da}`)) {
          summary.skippedDependencies++; continue;
        }

        const rawVersion = dep.version ? resolveProps(dep.version, eff.props) : eff.managed.get(`${dg}:${da}`);
        if (!isPinnedVersion(rawVersion)) { summary.skippedDependencies++; continue; }

        const classifier = dep.classifier ? resolveProps(dep.classifier, eff.props) : undefined;
        const depKey = `${dg}:${da}:${dep.type ?? 'jar'}:${classifier ?? ''}`;
        if (seenArtifacts.has(depKey)) continue;
        seenArtifacts.add(depKey);

        // Local multi-module sibling: walk its dependencies without fetching from Central.
        const localTarget = localPoms.get(`${dg}:${da}:${rawVersion}`);
        if (localTarget) {
          queue.push({ parsed: localTarget, depth: current.depth + 1, exclusions: current.exclusions });
          continue;
        }

        const depPom = await loadPom(dg, da, rawVersion);
        const ext = artifactExtension(dep.type, depPom.packaging);
        if (ext !== 'pom') await stageBinary(dg, da, rawVersion, ext, classifier);

        const nextExclusions = new Set(current.exclusions);
        for (const ex of dep.exclusions ?? []) nextExclusions.add(`${ex.groupId}:${ex.artifactId}`);
        queue.push({ parsed: depPom, depth: current.depth + 1, exclusions: nextExclusions });
      }
    }

    if (summary.artifacts === 0) {
      await rm(mavenRepoDir, { recursive: true, force: true });
      summary.result = 'skipped';
      summary.reason = 'no_maven_artifacts';
      return { summary, mounts: [] };
    }

    await writeFile(settingsPath, mavenSettingsXml(MAVEN_REPO_MOUNT));
    summary.result = 'ready';
    return {
      summary,
      mounts: [
        { source: mavenRepoDir, target: MAVEN_REPO_MOUNT },
        { source: settingsPath, target: MAVEN_SETTINGS_MOUNT }
      ]
    };
  } catch (err) {
    await rm(mavenRepoDir, { recursive: true, force: true });
    await rm(settingsPath, { force: true });
    summary.result = 'failed';
    summary.reason = params.signal?.aborted ? 'cancelled' : err instanceof DepPrefetchFailed ? err.reason : 'maven_error';
    return { summary, mounts: [] };
  }
}
