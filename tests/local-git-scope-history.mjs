import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'vite';
import { createLocalGitFixture } from './create-local-git-fixture.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');
const fixtureRoot = await createLocalGitFixture();
const vite = await createServer({ root: repositoryRoot, appType: 'custom', logLevel: 'error', server: { middlewareMode: true } });
const execFileAsync = promisify(execFile);

async function collectFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await collectFiles(resolve(directory, entry.name), path));
    else if (entry.isFile()) files.push({ path, file: new Blob([await readFile(resolve(directory, entry.name))]) });
  }
  return files;
}

try {
  await mkdir(resolve(fixtureRoot, 'notes'));
  await writeFile(resolve(fixtureRoot, 'notes/out-of-scope.md'), '# Outside docs scope\n');
  await execFileAsync(process.env.GIT_PATH || 'git', ['add', 'notes/out-of-scope.md'], { cwd: fixtureRoot, windowsHide: true });
  await execFileAsync(process.env.GIT_PATH || 'git', ['-c', 'user.name=Git MD Viewer Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'test: add out-of-scope document'], { cwd: fixtureRoot, windowsHide: true });

  const fixtureFiles = await collectFiles(fixtureRoot);
  const { LocalFolderProvider } = await vite.ssrLoadModule('/src/features/docs/providers/LocalFolderProvider.ts');
  const { LocalGitRepository } = await vite.ssrLoadModule('/src/features/docs/providers/LocalGitRepository.ts');
  const provider = new LocalFolderProvider(fixtureFiles, 'git');
  const query = { owner: 'fixture', repository: 'local-git' };
  const scopedTree = await provider.getTree({ ...query, rootPath: 'docs/guides' });
  assert.deepEqual(scopedTree.map((entry) => entry.path), ['docs/guides/getting-started.md']);
  const docsTree = await provider.getTree({ ...query, rootPath: 'docs' });
  assert.ok(docsTree.length > 0);
  assert.ok(docsTree.every((entry) => !entry.path.startsWith('notes/')));
  assert.deepEqual(await provider.getTree({ ...query, rootPath: 'docs/does-not-exist' }), []);

  const historyQuery = { ...query, path: 'docs/guides/getting-started.md', limit: 20 };
  const firstHistory = await provider.getFileHistory(historyQuery);
  assert.equal(firstHistory.length, 2);
  assert.equal(firstHistory[0].message, 'docs: add history fixture');
  assert.deepEqual(await provider.getFileHistory(historyQuery), firstHistory, 'repeat history reads return the cached result');

  let fileListEnumerations = 0;
  let objectFileReads = 0;
  const filesByPath = new Map(fixtureFiles.map(({ path, file }) => [path, file]));
  const localGitRepository = new LocalGitRepository(async (path) => {
    if (path.startsWith('.git/objects/')) objectFileReads += 1;
    const file = filesByPath.get(path);
    return file ? new Uint8Array(await file.arrayBuffer()) : null;
  }, () => {
    fileListEnumerations += 1;
    return filesByPath.keys();
  });
  const refs = await localGitRepository.getRefs();
  const defaultRef = refs.find((ref) => ref.isDefault)?.name || 'HEAD';
  const firstObjectHistory = await localGitRepository.log(historyQuery.path, defaultRef, historyQuery.limit);
  const objectReadsAfterFirstHistory = objectFileReads;
  assert.ok(objectReadsAfterFirstHistory > 0, 'the first history lookup must read Git objects');
  const repeatedObjectHistory = await localGitRepository.log(historyQuery.path, defaultRef, historyQuery.limit);
  assert.deepEqual(repeatedObjectHistory, firstObjectHistory);
  assert.equal(objectFileReads, objectReadsAfterFirstHistory, 'repeated history lookup may resolve refs but must not reread Git objects');
  assert.equal(fileListEnumerations, 1, 'the virtual file list is enumerated once when LocalGitRepository is constructed');

  process.stdout.write('Local Git scoped tree and history regression passed.\n');
} finally {
  await vite.close();
  await rm(fixtureRoot, { recursive: true, force: true });
}
