// Maven Central 相依的解析、校驗與暫存。
// 組合 pom 解析與雜湊快取；網路呼叫由上層以 fetchFn 注入。

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Mount } from '../crate-prefetch.js';
import { fileExists, sha1Hex, sha256Hex } from './files.js';
import { artifactExtension, isPinnedVersion, isSafeCoord, mavenArtifactUrl, mavenRelDir, mavenSettingsXml, parsePomXml, resolveProps } from './pom.js';
import {
  DEP_CAPS, DepPrefetchFailed, MAVEN_CENTRAL_HOST, MAVEN_REPO_MOUNT, MAVEN_SETTINGS_MOUNT, type FoundMaterialFile, type MavenPrefetchSummary, type ParsedPom
} from './types.js';

async function fetchVerifiedMavenFile(params: {
  groupId: string;
  artifactId: string;
  version: string;
  ext: string;
  classifier?: string;
  cacheDir: string;
  stageDir: string;
  fetchFn: (url: string, opts: { allowlist: ReadonlySet<string>; maxBytes: number }) => Promise<Uint8Array>;
}): Promise<{ bytes: number; data: Uint8Array; cacheHit: boolean }> {
  const allowlist = new Set([MAVEN_CENTRAL_HOST]);
  const suffix = params.classifier ? `-${params.classifier}` : '';
  const filename = `${params.artifactId}-${params.version}${suffix}.${params.ext}`;
  const relDir = mavenRelDir(params.groupId, params.artifactId, params.version);
  const cacheSubdir = join(params.cacheDir, 'maven', relDir);
  const stageSubdir = join(params.stageDir, relDir);
  const cacheFile = join(cacheSubdir, filename);
  const cacheSha256 = `${cacheFile}.sha256`;
  const cacheSha1 = `${cacheFile}.sha1`;

  await mkdir(cacheSubdir, { recursive: true });
  await mkdir(stageSubdir, { recursive: true });

  // Cache hit: verify against stored sidecar digest before staging.
  if (await fileExists(cacheFile)) {
    const cached = await readFile(cacheFile);
    if (cached.length <= DEP_CAPS.mavenArtifactBytes) {
      if (await fileExists(cacheSha256)) {
        const expected = (await readFile(cacheSha256, 'utf8')).trim().split(/\s+/)[0]!.toLowerCase();
        if (/^[0-9a-f]{64}$/.test(expected) && sha256Hex(cached) === expected) {
          await writeFile(join(stageSubdir, filename), cached);
          await writeFile(join(stageSubdir, `${filename}.sha256`), `${expected}\n`);
          return { bytes: cached.length, data: cached, cacheHit: true };
        }
      } else if (await fileExists(cacheSha1)) {
        const expected = (await readFile(cacheSha1, 'utf8')).trim().split(/\s+/)[0]!.toLowerCase();
        if (/^[0-9a-f]{40}$/.test(expected) && sha1Hex(cached) === expected) {
          await writeFile(join(stageSubdir, filename), cached);
          await writeFile(join(stageSubdir, `${filename}.sha1`), `${expected}\n`);
          return { bytes: cached.length, data: cached, cacheHit: true };
        }
      }
    }
  }

  const baseUrl = mavenArtifactUrl(params.groupId, params.artifactId, params.version, params.ext, params.classifier);
  let algo: 'sha256' | 'sha1' = 'sha256';
  let expectedHex = '';
  try {
    const raw = Buffer.from(await params.fetchFn(`${baseUrl}.sha256`, { allowlist, maxBytes: 1024 })).toString('utf8').trim();
    const token = raw.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (!/^[0-9a-f]{64}$/.test(token)) throw new DepPrefetchFailed('bad_checksum');
    expectedHex = token;
  } catch {
    algo = 'sha1';
    let raw = '';
    try {
      raw = Buffer.from(await params.fetchFn(`${baseUrl}.sha1`, { allowlist, maxBytes: 1024 })).toString('utf8').trim();
    } catch {
      throw new DepPrefetchFailed('checksum_missing');
    }
    const token = raw.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (!/^[0-9a-f]{40}$/.test(token)) throw new DepPrefetchFailed('checksum_missing');
    expectedHex = token;
  }

  const data = await params.fetchFn(baseUrl, { allowlist, maxBytes: DEP_CAPS.mavenArtifactBytes });
  const actualHex = algo === 'sha256' ? sha256Hex(data) : sha1Hex(data);
  if (actualHex !== expectedHex) throw new DepPrefetchFailed('checksum_mismatch');

  await writeFile(cacheFile, data);
  await writeFile(`${cacheFile}.${algo}`, `${expectedHex}\n`);
  await writeFile(join(stageSubdir, filename), data);
  await writeFile(join(stageSubdir, `${filename}.${algo}`), `${expectedHex}\n`);
  return { bytes: data.length, data, cacheHit: false };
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
  stateDir: string;
  fetchFn: (url: string, opts: { allowlist: ReadonlySet<string>; maxBytes: number }) => Promise<Uint8Array>;
}): Promise<{ summary: MavenPrefetchSummary; mounts: Mount[] }> {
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
    if (summary.artifacts >= DEP_CAPS.mavenArtifacts) throw new DepPrefetchFailed('maven_artifact_limit');
    const fetched = await fetchVerifiedMavenFile({
      groupId, artifactId, version, ext, classifier, cacheDir: params.cacheDir, stageDir: mavenRepoDir, fetchFn: params.fetchFn
    });
    if (summary.bytes + fetched.bytes > DEP_CAPS.mavenTotalBytes) throw new DepPrefetchFailed('maven_byte_limit');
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
      // Already staged earlier
      const cachePom = join(params.cacheDir, 'maven', mavenRelDir(groupId, artifactId, version), `${artifactId}-${version}.pom`);
      const parsed = parsePomXml(await readFile(cachePom, 'utf8'));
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
    summary.reason = err instanceof DepPrefetchFailed ? err.reason : 'maven_error';
    return { summary, mounts: [] };
  }
}
