// pom.xml 解析、Maven 設定檔與座標工具。
// 純字串處理、無 I/O，與抓取流程分開。

import { join } from 'node:path';
import { MAVEN_CENTRAL_HOST, MAVEN_REPO_MOUNT, type ParsedPom, type PomDependency } from './types.js';

const SAFE_COORD_RE = /^[A-Za-z0-9._+-]+$/;
const SAFE_VERSION_RE = /^[A-Za-z0-9._+-]+$/;

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractFirstBlock(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
  return re.exec(xml)?.[1];
}

function extractAllBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  const out: string[] = [];
  for (const m of xml.matchAll(re)) out.push(m[1]!);
  return out;
}

function extractTagText(xml: string, tag: string): string | undefined {
  const raw = extractFirstBlock(xml, tag);
  if (raw === undefined) return undefined;
  const trimmed = decodeXmlEntities(raw).trim();
  return trimmed || undefined;
}

function stripNamedBlocks(xml: string, tags: ReadonlyArray<string>): string {
  let out = xml;
  for (const tag of tags) {
    out = out.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g'), '');
  }
  return out;
}

function parseDepEntry(block: string): PomDependency | undefined {
  const exclusionsBlock = extractFirstBlock(block, 'exclusions');
  const cleaned = stripNamedBlocks(block, ['exclusions']);
  const groupId = extractTagText(cleaned, 'groupId');
  const artifactId = extractTagText(cleaned, 'artifactId');
  if (!groupId || !artifactId) return undefined;
  const version = extractTagText(cleaned, 'version');
  const type = extractTagText(cleaned, 'type');
  const scope = extractTagText(cleaned, 'scope');
  const optionalRaw = extractTagText(cleaned, 'optional');
  const classifier = extractTagText(cleaned, 'classifier');
  const exclusions = exclusionsBlock
    ? extractAllBlocks(exclusionsBlock, 'exclusion')
        .map(ex => ({ groupId: extractTagText(ex, 'groupId') ?? '', artifactId: extractTagText(ex, 'artifactId') ?? '' }))
        .filter(ex => ex.groupId && ex.artifactId)
    : undefined;
  return {
    groupId,
    artifactId,
    ...(version ? { version } : {}),
    ...(type ? { type } : {}),
    ...(scope ? { scope } : {}),
    ...(optionalRaw ? { optional: optionalRaw.toLowerCase() === 'true' } : {}),
    ...(classifier ? { classifier } : {}),
    ...(exclusions?.length ? { exclusions } : {})
  };
}

/** Parses essential Maven coordinates, parent, properties, dependencyManagement, and dependencies from pom.xml. */
export function parsePomXml(xml: string): ParsedPom {
  const clean = stripXmlComments(xml);
  const projectBody = extractFirstBlock(clean, 'project') ?? clean;

  const parentBlock = extractFirstBlock(projectBody, 'parent');
  const parentG = parentBlock ? extractTagText(parentBlock, 'groupId') : undefined;
  const parentA = parentBlock ? extractTagText(parentBlock, 'artifactId') : undefined;
  const parentV = parentBlock ? extractTagText(parentBlock, 'version') : undefined;
  const parent = parentG && parentA && parentV ? { groupId: parentG, artifactId: parentA, version: parentV } : undefined;

  const properties: Record<string, string> = {};
  const propBlock = extractFirstBlock(projectBody, 'properties');
  if (propBlock) {
    for (const m of propBlock.matchAll(/<([A-Za-z0-9._-]+)>([^<]*)<\/\1>/g)) {
      properties[m[1]!] = decodeXmlEntities(m[2]!).trim();
    }
  }

  const depMgmtBlock = extractFirstBlock(projectBody, 'dependencyManagement');
  const depMgmtInner = depMgmtBlock ? extractFirstBlock(depMgmtBlock, 'dependencies') : undefined;
  const dependencyManagement = depMgmtInner
    ? extractAllBlocks(depMgmtInner, 'dependency').map(parseDepEntry).filter((d): d is PomDependency => Boolean(d))
    : [];

  const withoutContainers = stripNamedBlocks(projectBody, [
    'parent', 'properties', 'dependencyManagement', 'build', 'profiles', 'modules',
    'reporting', 'repositories', 'pluginRepositories', 'distributionManagement'
  ]);
  const depsBlock = extractFirstBlock(withoutContainers, 'dependencies');
  const dependencies = depsBlock
    ? extractAllBlocks(depsBlock, 'dependency').map(parseDepEntry).filter((d): d is PomDependency => Boolean(d))
    : [];

  const headerOnly = stripNamedBlocks(withoutContainers, ['dependencies']);
  return {
    groupId: extractTagText(headerOnly, 'groupId') ?? parent?.groupId,
    artifactId: extractTagText(headerOnly, 'artifactId'),
    version: extractTagText(headerOnly, 'version') ?? parent?.version,
    packaging: (extractTagText(headerOnly, 'packaging') ?? 'jar').toLowerCase(),
    parent,
    properties,
    dependencyManagement,
    dependencies
  };
}

export function mavenSettingsXml(localRepositoryMount = MAVEN_REPO_MOUNT): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.0.0 https://maven.apache.org/xsd/settings-1.0.0.xsd">
  <localRepository>${localRepositoryMount}</localRepository>
  <offline>true</offline>
</settings>
`;
}

export function resolveProps(raw: string | undefined, props: Readonly<Record<string, string>>): string | undefined {
  if (!raw) return undefined;
  let current = raw;
  for (let i = 0; i < 8; i++) {
    let changed = false;
    const next = current.replace(/\$\{([^}]+)\}/g, (full, key: string) => {
      const value = props[key];
      if (value === undefined) return full;
      changed = true;
      return value;
    });
    current = next;
    if (!changed) break;
  }
  return current.includes('${') ? undefined : current;
}

export function isPinnedVersion(v: string | undefined): v is string {
  return Boolean(v && SAFE_VERSION_RE.test(v) && !v.includes('$'));
}

export function isSafeCoord(s: string | undefined): s is string {
  return Boolean(s && SAFE_COORD_RE.test(s) && !s.includes('..'));
}

export function artifactExtension(depType: string | undefined, pomPackaging: string): string {
  const t = (depType || pomPackaging || 'jar').toLowerCase();
  if (t === 'pom') return 'pom';
  if (t === 'jar' || t === 'bundle' || t === 'ejb' || t === 'maven-plugin' || t === 'test-jar') return 'jar';
  if (SAFE_COORD_RE.test(t)) return t;
  return 'jar';
}

export function mavenArtifactUrl(groupId: string, artifactId: string, version: string, ext: string, classifier?: string): string {
  const gp = groupId.split('.').join('/');
  const suffix = classifier ? `-${classifier}` : '';
  return `https://${MAVEN_CENTRAL_HOST}/maven2/${gp}/${artifactId}/${version}/${artifactId}-${version}${suffix}.${ext}`;
}

export function mavenRelDir(groupId: string, artifactId: string, version: string): string {
  return join(...groupId.split('.'), artifactId, version);
}
