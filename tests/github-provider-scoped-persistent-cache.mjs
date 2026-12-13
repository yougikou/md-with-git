import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { resolve } from 'node:path';

const repositoryRoot = resolve(import.meta.dirname, '..');
const repositoryUrl = 'https://api.github.com/repos/acme/docs';
const scopedContentsUrl = `${repositoryUrl}/contents/docs/guide?ref=main`;
const scopedTreeUrl = `${repositoryUrl}/git/trees/guide-tree?recursive=1`;
const persistedKey = 'github:tree:acme:docs:main:docs/cached';

function createIndexedDb(seedKey, seedValue) {
  const stores = new Map();
  const names = new Set();
  const objectStoreNames = { contains: (name) => names.has(name) };
  const database = {
    objectStoreNames,
    onversionchange: undefined,
    onclose: undefined,
    createObjectStore(name) { names.add(name); stores.set(name, new Map()); },
    transaction(name) {
      const store = stores.get(name) || new Map();
      stores.set(name, store);
      const requestFor = (operation) => {
        const request = {};
        queueMicrotask(() => { request.result = operation(); request.onsuccess?.({ target: request }); });
        return request;
      };
      return { objectStore: () => ({
        get: (key) => requestFor(() => store.get(key)),
        put: (value, key) => requestFor(() => { store.set(key, value); return key; }),
        delete: (key) => requestFor(() => { store.delete(key); return undefined; }),
        getAll: () => requestFor(() => [...store.values()]),
        getAllKeys: () => requestFor(() => [...store.keys()]),
      }) };
    },
  };
  const indexedDB = {
    open() {
      const request = {};
      queueMicrotask(() => {
        request.result = database;
        request.onupgradeneeded?.({ target: request });
        const metadata = stores.get('repository-metadata');
        if (seedKey && metadata) metadata.set(seedKey, seedValue);
        request.onsuccess?.({ target: request });
      });
      return request;
    },
  };
  return indexedDB;
}

const cachedTree = [{ path: 'docs/cached/README.md', type: 'file', sha: 'cached-sha', size: 15 }];
const cachedValue = JSON.stringify(cachedTree);
const originalIndexedDb = globalThis.indexedDB;
globalThis.indexedDB = createIndexedDb(persistedKey, {
  value: cachedValue,
  storedAt: Date.now(),
  accessedAt: Date.now(),
  bytes: new TextEncoder().encode(cachedValue).byteLength,
});

const vite = await createServer({ root: repositoryRoot, appType: 'custom', logLevel: 'error', server: { middlewareMode: true } });
try {
  const { GitHubProvider } = await vite.ssrLoadModule('/src/features/docs/providers/GitHubProvider.ts');
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (request) => {
    const url = String(request);
    requests.push(url);
    if (url === scopedContentsUrl) return Response.json({ type: 'dir', path: 'docs/guide', sha: 'guide-tree' });
    if (url === scopedTreeUrl) return Response.json({ tree: [{ path: 'intro.md', type: 'blob', sha: 'intro-sha', size: 18 }] });
    throw new Error(`Unexpected request: ${url}`);
  };

  try {
    const provider = new GitHubProvider();
    const scopedInput = { owner: 'acme', repository: 'docs', ref: 'main', rootPath: 'docs/guide' };
    const scopedTree = await provider.getTree(scopedInput);
    assert.deepEqual(scopedTree, [{ path: 'docs/guide/intro.md', type: 'file', sha: 'intro-sha', size: 18 }]);
    assert.deepEqual(await provider.getTree(scopedInput), scopedTree, 'the scoped tree should be served from memory on repeat');

    const persistentHit = await provider.getTree({ owner: 'acme', repository: 'docs', ref: 'main', rootPath: 'docs/cached' });
    assert.deepEqual(persistentHit, cachedTree, 'a persistent metadata entry should satisfy a new provider instance without a network request');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(requests, [scopedContentsUrl, scopedTreeUrl]);
  process.stdout.write('GitHub scoped tree and persistent metadata cache regression passed.\n');
} finally {
  await vite.close();
  if (originalIndexedDb === undefined) delete globalThis.indexedDB;
  else globalThis.indexedDB = originalIndexedDb;
}
