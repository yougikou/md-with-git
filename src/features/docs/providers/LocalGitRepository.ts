import { getBrowserGit } from './isomorphicGitBrowser';
import type { RepositoryRef } from '../types';

interface ParsedCommit {
  oid: string;
  tree: string;
  parents: string[];
  message: string;
  author: string;
  timestamp: number;
  authorTimestamp: number;
}

export interface LocalHistoryResult {
  commits: Array<{ oid: string; commit: { message: string; author: { name: string; timestamp: number } } }>;
  incomplete: boolean;
}

type ReadLocalFile = (path: string) => Promise<Uint8Array | null>;
type ListLocalFiles = () => Iterable<string>;

interface LocalStat {
  isFile: () => boolean;
  isDirectory: () => boolean;
}

function normalize(path: string | null | undefined): string {
  return (path || '').replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+/g, '/');
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function missingPath(path: string): Error & { code: 'ENOENT' } {
  const error = new Error(`本地 Git 路径不存在：${path}`) as Error & { code: 'ENOENT' };
  error.code = 'ENOENT';
  return error;
}

function missingGitPath(path: string): Error & { code: 'EMISSINGGITPATH' } {
  const error = new Error(`本地 Git 文件不存在：${path}`) as Error & { code: 'EMISSINGGITPATH' };
  error.code = 'EMISSINGGITPATH';
  return error;
}

function oidFromBytes(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function mapConcurrent<T, R>(items: T[], concurrency: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await map(items[index]);
    }
  }));
  return results;
}

interface GitTreeEntry {
  mode: string;
  path: string;
  oid: string;
}

function lineList(value: string): string[] {
  return value.replace(/\r\n/g, '\n').split('\n');
}

function createPatch(path: string, before: string, after: string): string {
  if (before === after) return '';
  const oldLines = lineList(before);
  const newLines = lineList(after);
  const oldCount = before ? oldLines.length : 0;
  const newCount = after ? newLines.length : 0;
  return [`--- a/${path}`, `+++ b/${path}`, `@@ -1,${oldCount} +1,${newCount} @@`, ...oldLines.map((line) => `-${line}`), ...newLines.map((line) => `+${line}`)].join('\n');
}

export class LocalGitRepository {
  private readonly dir = '/local-repository';
  private readonly gitdir = '/local-repository/.git';
  private readonly fs;
  private readonly gitCache = {};
  private readonly files = new Set<string>();
  private readonly directoryEntries = new Map<string, Set<string>>();
  private readonly historyCache = new Map<string, Promise<LocalHistoryResult>>();
  private readonly treeEntriesCache = new Map<string, Promise<GitTreeEntry[]>>();
  private lastReadFailure?: string;

  constructor(private readonly readLocalFile: ReadLocalFile, listLocalFiles: ListLocalFiles) {
    // isomorphic-git calls stat/readdir for many object reads. Re-scanning every
    // selected browser File for each call made those operations quadratic in the
    // size of a local repository (especially visible while reading file history).
    for (const rawPath of listLocalFiles()) {
      const path = normalize(rawPath);
      if (!path) continue;
      this.files.add(path);
      const parts = path.split('/');
      let parent = '';
      for (let index = 0; index < parts.length; index += 1) {
        const name = parts[index];
        let children = this.directoryEntries.get(parent);
        if (!children) {
          children = new Set<string>();
          this.directoryEntries.set(parent, children);
        }
        children.add(name);
        if (index < parts.length - 1) {
          parent = parent ? `${parent}/${name}` : name;
        }
      }
    }
    const readFile = async (path: string, options?: { encoding?: string } | string) => {
      const relativePath = this.relativePath(path);
      let bytes: Uint8Array | null;
      try {
        bytes = await this.readLocalFile(relativePath);
      } catch (reason) {
        this.lastReadFailure = `${relativePath}（${reason instanceof Error ? reason.message : String(reason)}）`;
        throw reason;
      }
      if (!bytes) {
        this.lastReadFailure = relativePath;
        throw missingPath(relativePath);
      }
      if (typeof options === 'string' || options?.encoding) return decode(bytes);
      return bytes;
    };
    const stat = async (path: string): Promise<LocalStat> => {
      const relative = this.relativePath(path);
      if (!relative) return { isFile: () => false, isDirectory: () => true };
      if (this.files.has(relative)) return { isFile: () => true, isDirectory: () => false };
      if (this.directoryEntries.has(relative)) return { isFile: () => false, isDirectory: () => true };
      throw missingPath(relative);
    };
    const readdir = async (path: string): Promise<string[]> => {
      const relative = this.relativePath(path);
      const children = this.directoryEntries.get(relative);
      if (!children && relative) throw missingPath(relative);
      return [...(children || [])];
    };
    const readOnly = async () => { throw new Error('本地 Git Provider 是只读的。'); };
    this.fs = { promises: { readFile, readdir, stat, lstat: stat, readlink: readOnly, writeFile: readOnly, unlink: readOnly, mkdir: readOnly, rmdir: readOnly, symlink: readOnly } };
  }

  private relativePath(path: string | null | undefined): string {
    const normalized = normalize(path);
    const prefix = normalize(this.dir) + '/';
    return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
  }

  private options() {
    // isomorphic-git caches parsed pack indexes here. Keeping it for the life
    // of this immutable local repository avoids reparsing every .idx file for
    // each object read during tree loading and file history traversal.
    return { fs: this.fs, dir: this.dir, gitdir: this.gitdir, cache: this.gitCache };
  }

  async isRepository(): Promise<boolean> {
    const head = await this.readLocalFile('.git/HEAD');
    return Boolean(head && (decode(head).startsWith('ref: ') || /^[0-9a-f]{40}$/i.test(decode(head).trim())));
  }

  private async resolve(ref = 'HEAD'): Promise<string> {
    const git = await getBrowserGit();
    const oid = await git.resolveRef({ ...this.options(), ref });
    if (typeof oid !== 'string' || !oid) throw new Error(`无法解析本地 Git 引用：${ref}`);
    return oid;
  }

  private async readObject(oid: string): Promise<{ type: string; object: Uint8Array }> {
    const git = await getBrowserGit();
    const result = await git.readObject({ ...this.options(), oid, format: 'content' });
    return { type: result.type, object: new Uint8Array(result.object as Uint8Array) };
  }

  private async treeOidForRef(ref: string): Promise<string> {
    let oid = await this.resolve(ref);
    for (let depth = 0; depth < 8; depth += 1) {
      const { type, object } = await this.readObject(oid);
      if (type === 'tree') return oid;
      const source = decode(object);
      if (type === 'tag') {
        const target = source.match(/^object ([0-9a-f]{40})$/m)?.[1];
        if (!target) throw new Error(`无法解析本地 Git Tag 对象：${oid}`);
        oid = target;
        continue;
      }
      if (type === 'commit') {
        const tree = source.match(/^tree ([0-9a-f]{40})$/m)?.[1];
        if (!tree) throw new Error(`无法解析本地 Git Commit 的 tree：${oid}`);
        return tree;
      }
      throw new Error(`本地 Git 引用 ${ref} 未指向 Commit 或 Tree。`);
    }
    throw new Error(`本地 Git Tag 引用层级过深：${ref}`);
  }

  private readTreeEntries(oid: string): Promise<GitTreeEntry[]> {
    const cached = this.treeEntriesCache.get(oid);
    if (cached) {
      this.treeEntriesCache.delete(oid);
      this.treeEntriesCache.set(oid, cached);
      return cached;
    }
    const pending = (async () => {
      const { type, object } = await this.readObject(oid);
      if (type !== 'tree') throw new Error(`本地 Git 对象不是 Tree：${oid}`);
      const entries: GitTreeEntry[] = [];
      let offset = 0;
      while (offset < object.length) {
        const modeEnd = object.indexOf(0x20, offset);
        const pathEnd = object.indexOf(0, modeEnd + 1);
        const oidStart = pathEnd + 1;
        const oidEnd = oidStart + 20;
        if (modeEnd < 0 || pathEnd < 0 || oidEnd > object.length) throw new Error(`无法解析本地 Git Tree：${oid}`);
        entries.push({ mode: decode(object.slice(offset, modeEnd)), path: decode(object.slice(modeEnd + 1, pathEnd)), oid: oidFromBytes(object.slice(oidStart, oidEnd)) });
        offset = oidEnd;
      }
      return entries;
    })();
    this.treeEntriesCache.set(oid, pending);
    while (this.treeEntriesCache.size > 2048) this.treeEntriesCache.delete(this.treeEntriesCache.keys().next().value as string);
    void pending.catch(() => { if (this.treeEntriesCache.get(oid) === pending) this.treeEntriesCache.delete(oid); });
    return pending;
  }

  async getRefs(): Promise<RepositoryRef[]> {
    const git = await getBrowserGit();
    const options = this.options();
    const [branchNames, tagNames, currentBranch] = await Promise.all([
      git.listBranches(options),
      git.listTags(options),
      git.currentBranch({ ...options, fullname: false }),
    ]);
    const refs = await mapConcurrent([
      ...branchNames.map((name) => ({ name, type: 'branch' as const, ref: `refs/heads/${name}` })),
      ...tagNames.map((name) => ({ name, type: 'tag' as const, ref: `refs/tags/${name}` })),
    ], 8, async ({ name, type, ref }) => ({ name, type, sha: await this.resolve(ref), ...(type === 'branch' ? { isDefault: name === currentBranch } : {}) }));
    if (!refs.some((ref) => ref.isDefault)) {
      refs.unshift({ name: 'HEAD', type: 'branch' as const, sha: await this.resolve('HEAD'), isDefault: true });
    }
    return refs;
  }

  async listFiles(ref?: string, rootPath = ''): Promise<string[]> {
    this.lastReadFailure = undefined;
    const files: string[] = [];
    const root = normalize(rootPath);
    const visit = async (treeOid: string, prefix = ''): Promise<void> => {
      const entries = await this.readTreeEntries(treeOid);
      for (const entry of entries) {
        const path = prefix ? `${prefix}/${entry.path}` : entry.path;
        if (entry.mode === '40000') await visit(entry.oid, path);
        else files.push(path);
      }
    };
    try {
      let treeOid = await this.treeOidForRef(ref || 'HEAD');
      if (root) {
        const parts = root.split('/');
        for (let index = 0; index < parts.length; index += 1) {
          const part = parts[index];
          const entry = (await this.readTreeEntries(treeOid)).find((candidate) => candidate.path === part);
          if (!entry) return [];
          if (entry.mode !== '40000') return index === parts.length - 1 ? [root] : [];
          treeOid = entry.oid;
        }
      }
      await visit(treeOid, root);
    } catch (reason) {
      const detail = this.lastReadFailure ? `；无法读取 ${this.lastReadFailure}` : '';
      throw new Error(`${reason instanceof Error ? reason.message : String(reason)}${detail}`);
    }
    return files;
  }

  async readFile(path: string, ref?: string): Promise<Uint8Array> {
    this.lastReadFailure = undefined;
    const parts = normalize(path).split('/').filter(Boolean);
    let treeOid = await this.treeOidForRef(ref || 'HEAD');
    for (let index = 0; index < parts.length; index += 1) {
      const entry = (await this.readTreeEntries(treeOid)).find((candidate) => candidate.path === parts[index]);
      if (!entry) throw missingGitPath(normalize(path));
      if (index === parts.length - 1) {
        const { type, object } = await this.readObject(entry.oid);
        if (type !== 'blob') throw new Error(`本地 Git 路径不是文件：${normalize(path)}`);
        return object;
      }
      if (entry.mode !== '40000') throw new Error(`本地 Git 路径不是目录：${parts.slice(0, index + 1).join('/')}`);
      treeOid = entry.oid;
    }
    throw missingGitPath(normalize(path));
  }

  async log(path: string, ref?: string, limit = 20) {
    const resolvedRef = await this.resolve(ref || 'HEAD');
    const normalizedPath = normalize(path);
    const key = `${resolvedRef}\0${normalizedPath}\0${limit}`;
    const cached = this.historyCache.get(key);
    if (cached) {
      this.historyCache.delete(key);
      this.historyCache.set(key, cached);
      return cached;
    }
    const result = this.readPathHistory(resolvedRef, normalizedPath, limit);
    this.historyCache.set(key, result);
    if (this.historyCache.size > 64) this.historyCache.delete(this.historyCache.keys().next().value!);
    try {
      return await result;
    } catch (reason) {
      this.historyCache.delete(key);
      throw reason;
    }
  }

  private async parseCommit(oid: string): Promise<ParsedCommit> {
    const { type, object } = await this.readObject(oid);
    if (type !== 'commit') throw new Error(`本地 Git 对象不是 Commit：${oid}`);
    const source = decode(object);
    const [headers, ...messageParts] = source.split(/\r?\n\r?\n/);
    const tree = headers.match(/^tree ([0-9a-f]{40})$/m)?.[1];
    if (!tree) throw new Error(`无法解析本地 Git Commit 的 tree：${oid}`);
    const parents = [...headers.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((match) => match[1]);
    const authorLine = headers.match(/^author (.+) <[^>]*> (\d+) [+-]\d{4}$/m);
    const committerLine = headers.match(/^committer .+ <[^>]*> (\d+) [+-]\d{4}$/m);
    return {
      oid,
      tree,
      parents,
      message: messageParts.join('\n\n').split('\n')[0] || '',
      author: authorLine?.[1] || 'Unknown',
      timestamp: Number(committerLine?.[1] || authorLine?.[2] || 0),
      authorTimestamp: Number(authorLine?.[2] || 0),
    };
  }

  private async blobOidAtPath(treeOid: string, path: string): Promise<string | undefined> {
    let currentTree = treeOid;
    const parts = path.split('/').filter(Boolean);
    for (let index = 0; index < parts.length; index += 1) {
      const entry = (await this.readTreeEntries(currentTree)).find((candidate) => candidate.path === parts[index]);
      if (!entry) return undefined;
      if (index === parts.length - 1) return entry.mode === '40000' ? undefined : entry.oid;
      if (entry.mode !== '40000') return undefined;
      currentTree = entry.oid;
    }
    return undefined;
  }

  private async readPathHistory(ref: string, path: string, limit: number): Promise<LocalHistoryResult> {
    // `git.log({ filepath, depth })` counts matching file changes, not commits
    // inspected. Sparse files can therefore force a walk through the full repo.
    // Bound inspected commits so a single history view stays responsive, and
    // tell the UI when the bound prevented us from finding the requested depth.
    const scanBudget = 1500;
    let commitOid = ref;
    for (let depth = 0; depth < 8; depth += 1) {
      const target = await this.readObject(commitOid);
      if (target.type === 'commit') break;
      if (target.type !== 'tag') throw new Error(`本地 Git 引用未指向 Commit：${ref}`);
      const taggedObject = decode(target.object).match(/^object ([0-9a-f]{40})$/m)?.[1];
      if (!taggedObject) throw new Error(`无法解析本地 Git Tag 对象：${commitOid}`);
      commitOid = taggedObject;
      if (depth === 7) throw new Error(`本地 Git Tag 引用层级过深：${ref}`);
    }
    const first = await this.parseCommit(commitOid);
    const pending = [first];
    const parsed = new Map([[first.oid, first]]);
    const visited = new Set<string>();
    const shallowBytes = await this.readLocalFile('.git/shallow');
    const shallowCommits = new Set(shallowBytes ? decode(shallowBytes).split(/\r?\n/).filter(Boolean) : []);
    const blobCache = new Map<string, Promise<string | undefined>>();
    const blobAt = (tree: string) => {
      let value = blobCache.get(tree);
      if (!value) { value = this.blobOidAtPath(tree, path); blobCache.set(tree, value); }
      return value;
    };
    const commits: LocalHistoryResult['commits'] = [];
    let lastFileOid: string | undefined;
    let lastCommit: ParsedCommit | undefined;
    let isOk = false;
    let scanned = 0;
    while (pending.length && scanned < scanBudget && commits.length < limit) {
      pending.sort((left, right) => right.timestamp - left.timestamp);
      const current = pending.shift()!;
      if (visited.has(current.oid)) continue;
      visited.add(current.oid);
      scanned += 1;
      const currentBlob = await blobAt(current.tree);
      if (currentBlob !== undefined) {
        if (lastCommit && lastFileOid !== currentBlob) {
          commits.push({ oid: lastCommit.oid, commit: { message: lastCommit.message, author: { name: lastCommit.author, timestamp: lastCommit.authorTimestamp } } });
        }
        lastFileOid = currentBlob;
        lastCommit = current;
        isOk = true;
      } else {
        if (isOk && lastFileOid && lastCommit) {
          commits.push({ oid: lastCommit.oid, commit: { message: lastCommit.message, author: { name: lastCommit.author, timestamp: lastCommit.authorTimestamp } } });
          isOk = false;
          break;
        }
        lastCommit = current;
        isOk = false;
      }
      if (!shallowCommits.has(current.oid)) {
        const parents = await Promise.all(current.parents.map(async (oid) => {
          let parent = parsed.get(oid);
          if (!parent) { parent = await this.parseCommit(oid); parsed.set(oid, parent); }
          return parent;
        }));
        for (const parent of parents) if (!visited.has(parent.oid)) pending.push(parent);
      }
    }
    if (isOk && lastCommit && commits.length < limit) commits.push({ oid: lastCommit.oid, commit: { message: lastCommit.message, author: { name: lastCommit.author, timestamp: lastCommit.authorTimestamp } } });
    return { commits, incomplete: pending.length > 0 };
  }

  async compare(path: string, from: string, to: string): Promise<{ patch: string; message?: string; before: string | null; after: string | null; status: 'changed' | 'unchanged' | 'added' | 'removed' }> {
    const readVersion = async (ref: string): Promise<string | null> => {
      try { return decode(await this.readFile(path, ref)); }
      catch (reason) {
        if (reason && typeof reason === 'object' && 'code' in reason && reason.code === 'EMISSINGGITPATH') return null;
        throw reason;
      }
    };
    const [before, after] = await Promise.all([readVersion(from), readVersion(to)]);
    if (before === null && after === null) throw new Error(`文件“${normalize(path)}”在两个版本中都不存在，无法比较。`);
    const patch = createPatch(normalize(path), before || '', after || '');
    return {
      patch,
      before,
      after,
      status: before === null ? 'added' : after === null ? 'removed' : before === after ? 'unchanged' : 'changed',
      message: patch ? undefined : before === after ? '两个版本的文件内容完全相同。' : '文件存在状态发生变化，但没有可显示的文本行差异。',
    };
  }
}
