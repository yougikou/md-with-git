import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { resolve } from 'node:path';

const repositoryRoot = resolve(import.meta.dirname, '..');
const repoUrl = 'https://api.bitbucket.org/2.0/repositories/acme/docs';
const vite = await createServer({ root: repositoryRoot, appType: 'custom', logLevel: 'error', server: { middlewareMode: true } });

try {
  const { BitbucketProvider } = await vite.ssrLoadModule('/src/features/docs/providers/BitbucketProvider.ts');
  const originalFetch = globalThis.fetch;
  const requests = [];
  const input = { owner: 'acme', repository: 'docs' };
  const historyUrl = `${repoUrl}/filehistory/main/docs/guide.md?pagelen=2`;
  const nextHistoryUrl = `${repoUrl}/filehistory/main/docs/guide.md?page=2`;
  const beforeUrl = `${repoUrl}/src/old/docs/guide.md`;
  const afterUrl = `${repoUrl}/src/new/docs/guide.md`;

  globalThis.fetch = async (request, init) => {
    const url = String(request);
    requests.push({ url, accept: new Headers(init?.headers).get('accept') });
    if (url === `${repoUrl}`) return Response.json({ mainbranch: { name: 'main' } });
    if (url === `${repoUrl}/refs/branches?pagelen=100`) return Response.json({ values: [{ name: 'main', target: { hash: 'main-sha' } }] });
    if (url === `${repoUrl}/refs/tags?pagelen=100`) return Response.json({ values: [{ name: 'v1.0.0', target: { hash: 'tag-sha' } }] });
    if (url === `${repoUrl}/src/main/?max_depth=50&pagelen=100`) return Response.json({ values: [{ path: 'README.md', type: 'commit_file', size: 10 }] });
    if (url === historyUrl) return Response.json({ values: [
      { hash: 'history-1', message: 'newest', author: { raw: 'Ada' }, date: '2026-01-02T00:00:00Z' },
      { hash: 'history-2', message: 'older', author: { raw: 'Ada' }, date: '2026-01-01T00:00:00Z' },
    ], next: nextHistoryUrl });
    if (url === `${repoUrl}/commit/old`) return Response.json({ hash: 'old' });
    if (url === `${repoUrl}/commit/new`) return Response.json({ hash: 'new' });
    if (url === beforeUrl) return new Response('# Previous\n');
    if (url === afterUrl) return new Response('# Current\n');
    if (url.includes('/diff/')) throw new Error('compare must not request the full repository diff');
    throw new Error(`Unexpected request: ${url}`);
  };

  try {
    const provider = new BitbucketProvider();
    const refs = await provider.getRefs(input);
    assert.deepEqual(refs.map((ref) => ref.name), ['main', 'v1.0.0']);
    assert.deepEqual(await provider.getRefs(input), refs, 'refs should be served from the provider cache');
    const treeInput = { ...input, ref: 'main' };
    const tree = await provider.getTree(treeInput);
    assert.deepEqual(tree.map((entry) => entry.path), ['README.md']);
    assert.deepEqual(await provider.getTree(treeInput), tree, 'tree should be served from the provider cache');

    const history = await provider.getFileHistory({ ...input, path: 'docs/guide.md', ref: 'main', limit: 2 });
    assert.equal(history.length, 2);
    assert.equal(history.incomplete, true);
    assert.deepEqual(history.map((commit) => commit.sha), ['history-1', 'history-2']);
    assert.equal(requests.filter((request) => request.url === historyUrl).length, 1);
    assert.equal(requests.some((request) => request.url === nextHistoryUrl), false, 'history should not fetch every page');

    const diff = await provider.compare({ ...input, path: 'docs/guide.md', from: 'old', to: 'new' });
    assert.equal(diff.status, 'changed');
    assert.equal(diff.before, '# Previous\n');
    assert.equal(diff.after, '# Current\n');
    assert.match(diff.patch, /\+\# Current/);
    assert.equal(requests.some((request) => request.url.includes('/diff/')), false, 'compare should not download a full repository diff');
    assert.ok(requests.some((request) => request.url === beforeUrl));
    assert.ok(requests.some((request) => request.url === afterUrl));
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(requests.filter((request) => request.url === `${repoUrl}`).length, 1);
  assert.equal(requests.filter((request) => request.url === `${repoUrl}/refs/branches?pagelen=100`).length, 1);
  assert.equal(requests.filter((request) => request.url === `${repoUrl}/refs/tags?pagelen=100`).length, 1);
  assert.equal(requests.filter((request) => request.url === `${repoUrl}/src/main/?max_depth=50&pagelen=100`).length, 1);
  process.stdout.write('Bitbucket provider cache, history, and compare regression passed.\n');
} finally {
  await vite.close();
}
