import type {
  AssetQuery, CompareQuery, DiffResult, FileQuery, HistoryQuery, HistoryResult, RepositoryEntry, RepositoryProvider, RepositoryRef, TreeQuery,
} from '../types';
import { getAccessToken } from '../accessTokens';
import { createAssetUrl } from '../assetUrls';
import { readRepositoryMetadataCache, writeRepositoryMetadataCache } from '../cache';

interface BitbucketPage<T> {
  values: T[];
  next?: string;
}

interface BitbucketSourceEntry {
  path: string;
  type: string;
  size?: number;
  commit?: { hash?: string };
}

interface BitbucketRef {
  name: string;
  target?: { hash?: string };
}

interface BitbucketCommit {
  hash: string;
  message?: string;
  author?: { raw?: string };
  date?: string;
  links?: { html?: { href?: string } };
}

export class BitbucketProvider implements RepositoryProvider {
  readonly kind = 'bitbucket' as const;
  private readonly apiBase = 'https://api.bitbucket.org/2.0';
  private readonly treeCache = new Map<string, { value: RepositoryEntry[]; expiresAt: number }>();
  private readonly refsCache = new Map<string, { value: RepositoryRef[]; expiresAt: number }>();
  private readonly requests = new Map<string, Promise<unknown>>();

  private readCache<T>(cache: Map<string, { value: T; expiresAt: number }>, key: string): T | undefined {
    const entry = cache.get(key);
    if (!entry || entry.expiresAt <= Date.now()) { cache.delete(key); return undefined; }
    cache.delete(key);
    cache.set(key, entry);
    return entry.value;
  }

  private writeCache<T>(cache: Map<string, { value: T; expiresAt: number }>, key: string, value: T): T {
    cache.set(key, { value, expiresAt: Date.now() + 60_000 });
    while (cache.size > 24) cache.delete(cache.keys().next().value as string);
    return value;
  }

  private headers(accept: string): HeadersInit {
    const token = getAccessToken('bitbucket');
    return { Accept: accept, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  }

  private repo(input: TreeQuery) {
    return `${this.apiBase}/repositories/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repository)}`;
  }

  private async request<T>(url: string): Promise<T> {
    const token = getAccessToken('bitbucket');
    const key = `${token ? `token:${token}` : 'public'}:${url}`;
    let pending = this.requests.get(key);
    if (!pending) {
      pending = (async () => {
        const response = await fetch(url, { headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
        if (!response.ok) {
          if (response.status === 404) throw new Error('Bitbucket 工作区、仓库、版本或文件不存在；私有仓库请确认令牌已获授权。');
          if (response.status === 401 || response.status === 403) throw new Error('Bitbucket 资源需要登录，或当前访问令牌没有读取权限。');
          throw new Error(`Bitbucket API 请求失败（${response.status}）。`);
        }
        return response.json() as Promise<unknown>;
      })();
      this.requests.set(key, pending);
      void pending.then(() => { if (this.requests.get(key) === pending) this.requests.delete(key); }, () => { if (this.requests.get(key) === pending) this.requests.delete(key); });
    }
    return pending as Promise<T>;
  }

  private async paged<T>(url: string): Promise<T[]> {
    const values: T[] = [];
    let next: string | undefined = url;
    while (next) {
      const page: BitbucketPage<T> = await this.request<BitbucketPage<T>>(next);
      values.push(...page.values);
      next = page.next;
    }
    return values;
  }

  async getTree(input: TreeQuery): Promise<RepositoryEntry[]> {
    const refsCacheKey = `${getAccessToken('bitbucket') || 'public'}:${input.owner}:${input.repository}`;
    let knownDefault = input.ref || this.readCache(this.refsCache, refsCacheKey)?.find((item) => item.isDefault)?.name;
    if (!knownDefault && !getAccessToken('bitbucket')) {
      const persistedRefs = await readRepositoryMetadataCache<RepositoryRef[]>(`bitbucket:refs:${refsCacheKey}`);
      if (persistedRefs) knownDefault = this.writeCache(this.refsCache, refsCacheKey, persistedRefs).find((item) => item.isDefault)?.name;
    }
    const ref = knownDefault || (await this.request<{ mainbranch?: { name?: string } }>(this.repo(input))).mainbranch?.name || 'main';
    const rootPath = input.rootPath ? `${input.rootPath.replace(/^\/+|\/+$/g, '')}/` : '';
    const cacheKey = `${getAccessToken('bitbucket') || 'public'}:${input.owner}:${input.repository}:${ref}:${rootPath}`;
    const cached = this.readCache(this.treeCache, cacheKey);
    if (cached) return cached;
    const persistentKey = !getAccessToken('bitbucket') ? `bitbucket:tree:${cacheKey}` : undefined;
    if (persistentKey) {
      const persisted = await readRepositoryMetadataCache<RepositoryEntry[]>(persistentKey);
      if (persisted) return this.writeCache(this.treeCache, cacheKey, persisted);
    }
    const url = `${this.repo(input)}/src/${encodeURIComponent(ref)}/${rootPath}?max_depth=50&pagelen=100`;
    const entries = await this.paged<BitbucketSourceEntry>(url);
    const tree = entries.map((entry) => ({ path: entry.path.startsWith(rootPath) ? entry.path : `${rootPath}${entry.path}`, type: entry.type === 'commit_directory' ? 'directory' as const : 'file' as const, sha: entry.commit?.hash, size: entry.size }));
    const result = this.writeCache(this.treeCache, cacheKey, tree);
    if (persistentKey) void writeRepositoryMetadataCache(persistentKey, result);
    return result;
  }

  async getRefs(input: TreeQuery): Promise<RepositoryRef[]> {
    const cacheKey = `${getAccessToken('bitbucket') || 'public'}:${input.owner}:${input.repository}`;
    const cached = this.readCache(this.refsCache, cacheKey);
    if (cached) return cached;
    const persistentKey = !getAccessToken('bitbucket') ? `bitbucket:refs:${cacheKey}` : undefined;
    if (persistentKey) {
      const persisted = await readRepositoryMetadataCache<RepositoryRef[]>(persistentKey);
      if (persisted) return this.writeCache(this.refsCache, cacheKey, persisted);
    }
    const [repository, branches, tags] = await Promise.all([
      this.request<{ mainbranch?: { name?: string } }>(this.repo(input)),
      this.paged<BitbucketRef>(`${this.repo(input)}/refs/branches?pagelen=100`),
      this.paged<BitbucketRef>(`${this.repo(input)}/refs/tags?pagelen=100`),
    ]);
    const refs = [
      ...branches.map((ref) => ({ name: ref.name, type: 'branch' as const, sha: ref.target?.hash, isDefault: ref.name === repository.mainbranch?.name })),
      ...tags.map((ref) => ({ name: ref.name, type: 'tag' as const, sha: ref.target?.hash })),
    ];
    const result = this.writeCache(this.refsCache, cacheKey, refs);
    if (persistentKey) void writeRepositoryMetadataCache(persistentKey, result);
    return result;
  }

  async getFile(input: FileQuery): Promise<string> {
    const ref = input.ref || 'main';
    const url = `${this.repo(input)}/src/${encodeURIComponent(ref)}/${input.path.split('/').map(encodeURIComponent).join('/')}`;
    const response = await fetch(url, { headers: this.headers('text/plain') });
    if (!response.ok) throw new Error(`Bitbucket 文件读取失败（${response.status}）。`);
    return response.text();
  }

  async getAssetUrl(input: AssetQuery): Promise<string> {
    const ref = input.ref || 'main';
    const url = `${this.repo(input)}/src/${encodeURIComponent(ref)}/${input.path.split('/').map(encodeURIComponent).join('/')}`;
    const response = await fetch(url, { headers: this.headers('application/octet-stream') });
    if (!response.ok) throw new Error(`Bitbucket 资源读取失败（${response.status}）。`);
    return createAssetUrl(await response.blob());
  }

  async getFileHistory(input: HistoryQuery): Promise<HistoryResult> {
    const ref = input.ref || 'main';
    const limit = input.limit || 20;
    const page = await this.request<BitbucketPage<BitbucketCommit>>(`${this.repo(input)}/filehistory/${encodeURIComponent(ref)}/${input.path.split('/').map(encodeURIComponent).join('/')}?pagelen=${limit}`);
    return Object.assign(page.values.slice(0, limit).map((commit) => ({ sha: commit.hash, message: commit.message?.split('\n')[0] || '', author: commit.author?.raw || 'Unknown', date: commit.date || '', url: commit.links?.html?.href })), { incomplete: Boolean(page.next) });
  }

  async compare(input: CompareQuery): Promise<DiffResult> {
    // Resolve both refs first so a missing commit isn't mistaken for a missing
    // file. Reading just the selected file avoids downloading a full repo diff.
    await Promise.all([input.from, input.to].map((ref) => this.request(`${this.repo(input)}/commit/${encodeURIComponent(ref)}`)));
    const readVersion = async (ref: string): Promise<string | null> => {
      try { return await this.getFile({ ...input, ref }); }
      catch (reason) {
        if (reason instanceof Error && reason.message.includes('(404)')) return null;
        throw reason;
      }
    };
    const [before, after] = await Promise.all([readVersion(input.from), readVersion(input.to)]);
    if (before === null && after === null) throw new Error(`文件“${input.path}”在两个版本中都不存在，无法比较。`);
    const patch = createTextPatch(input.path, before || '', after || '');
    const same = before !== null && after !== null && before === after;
    return { from: input.from, to: input.to, path: input.path, patch, before, after, status: before === null ? 'added' : after === null ? 'removed' : same ? 'unchanged' : 'changed', message: same ? '两个版本的文件内容完全相同。' : patch ? undefined : '文件存在状态发生变化，但没有可显示的文本行差异。' };
  }
}

function createTextPatch(path: string, before: string, after: string): string {
  if (before === after) return '';
  const oldLines = before ? before.replace(/\r\n/g, '\n').split('\n') : [];
  const newLines = after ? after.replace(/\r\n/g, '\n').split('\n') : [];
  return [`--- a/${path}`, `+++ b/${path}`, `@@ -1,${oldLines.length} +1,${newLines.length} @@`, ...oldLines.map((line) => `-${line}`), ...newLines.map((line) => `+${line}`)].join('\n');
}
