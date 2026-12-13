import type { DocumentFrontmatter, ParsedMarkdown } from './types';
import { parse as parseYaml } from 'yaml';

function scalar(value: string): string | number | boolean {
  const normalized = value.trim().replace(/^['"]|['"]$/g, '');
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(normalized)) return Number(normalized);
  return normalized;
}

function parseFrontmatterValues(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = parseYaml(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return Object.fromEntries(Object.entries(parsed));
  } catch {
    // Keep malformed frontmatter readable by falling back to the original scalar parser.
  }
  const fallback: Record<string, unknown> = {};
  for (const line of value.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    if (key) fallback[key] = scalar(line.slice(separator + 1));
  }
  return fallback;
}

export function parseFrontmatter(source: string): ParsedMarkdown {
  const match = source.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  let frontmatter: DocumentFrontmatter = {};
  const content = match ? source.slice(match[0].length) : source;
  if (match) frontmatter = parseFrontmatterValues(match[1]) as DocumentFrontmatter;
  const heading = content.match(/^\s*#\s+(.+?)\s*#*\s*$/m)?.[1].trim();
  const title = typeof frontmatter.title === 'string' && frontmatter.title ? frontmatter.title : heading || '未命名文档';
  return { content, frontmatter, title };
}

export function titleFromPath(path: string): string {
  const name = path.split('/').pop()?.replace(/\.md$/i, '') || path;
  return name.replace(/[-_]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

export function isMarkdown(path: string): boolean {
  return /\.md$/i.test(path);
}

export function isIndexFile(path: string): boolean {
  return /(^|\/)README\.md$|(^|\/)index\.md$/i.test(path);
}

export function resolveAssetPath(documentPath: string, assetPath: string): string {
  if (/^(?:[a-z]+:)?\/\//i.test(assetPath) || assetPath.startsWith('data:') || assetPath.startsWith('/')) return assetPath;
  const parts = [...documentPath.split('/').slice(0, -1), ...assetPath.split('/')];
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') normalized.pop();
    else normalized.push(part);
  }
  return normalized.join('/');
}
