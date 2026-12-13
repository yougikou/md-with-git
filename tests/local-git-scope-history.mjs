import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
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
  assert.equal(firstHistory.incomplete, false);
  assert.equal(firstHistory.length, 2);
  assert.equal(firstHistory[0].message, 'docs: add history fixture');
  assert.deepEqual(await provider.getFileHistory(historyQuery), firstHistory, 'repeat history reads return the cached result');

  const [newest, previous] = firstHistory;
  const sameVersion = await provider.compare({ ...query, path: historyQuery.path, from: newest.sha, to: newest.sha });
  assert.equal(sameVersion.status, 'unchanged');
  assert.equal(sameVersion.before, sameVersion.after);
  assert.equal(sameVersion.patch, '');
  assert.match(sameVersion.message, /相同/);

  const changedVersion = await provider.compare({ ...query, path: historyQuery.path, from: previous.sha, to: newest.sha });
  assert.equal(changedVersion.status, 'changed');
  assert.notEqual(changedVersion.before, changedVersion.after);
  assert.match(changedVersion.patch, /\+## Git history check/);

  const changelogHistory = await provider.getFileHistory({ ...query, path: 'docs/CHANGELOG.md', limit: 20 });
  assert.equal(changelogHistory.length, 1);
  assert.equal(changelogHistory.incomplete, false);
  const addedFile = await provider.compare({ ...query, path: 'docs/CHANGELOG.md', from: previous.sha, to: changelogHistory[0].sha });
  assert.equal(addedFile.status, 'added');
  assert.equal(addedFile.before, null);
  assert.match(addedFile.after, /Local Git Fixture Changelog/);
  assert.match(addedFile.patch, /\+\# Local Git Fixture Changelog/);

  const removedFile = await provider.compare({ ...query, path: 'docs/CHANGELOG.md', from: changelogHistory[0].sha, to: previous.sha });
  assert.equal(removedFile.status, 'removed');
  assert.match(removedFile.before, /Local Git Fixture Changelog/);
  assert.equal(removedFile.after, null);
  await assert.rejects(provider.compare({ ...query, path: 'docs/missing.md', from: newest.sha, to: newest.sha }), /两个版本中都不存在/);
  await assert.rejects(provider.compare({ ...query, path: historyQuery.path, from: 'not-a-valid-ref', to: newest.sha }));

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
  assert.deepEqual(firstObjectHistory.commits.map((entry) => entry.commit.message), firstHistory.map((entry) => entry.message));
  assert.equal(objectFileReads, objectReadsAfterFirstHistory, 'repeated history lookup may resolve refs but must not reread Git objects');
  assert.equal(fileListEnumerations, 1, 'the virtual file list is enumerated once when LocalGitRepository is constructed');

  const objectFailureRepository = new LocalGitRepository(async (path) => {
    if (path.startsWith('.git/objects/')) return null;
    const file = filesByPath.get(path);
    return file ? new Uint8Array(await file.arrayBuffer()) : null;
  }, () => filesByPath.keys());
  await assert.rejects(
    objectFailureRepository.compare(historyQuery.path, newest.sha, newest.sha),
    (reason) => reason instanceof Error && !reason.message.includes('没有可显示') && !reason.message.includes('内容完全相同'),
    'Git object read failures must reject instead of becoming an empty/no-diff result',
  );

  const treeOid = (await execFileAsync(process.env.GIT_PATH || 'git', ['rev-parse', 'HEAD^{tree}'], { cwd: fixtureRoot, windowsHide: true })).stdout.trim();
  let parentOid = (await execFileAsync(process.env.GIT_PATH || 'git', ['rev-parse', 'HEAD'], { cwd: fixtureRoot, windowsHide: true })).stdout.trim();
  const objectDirectory = resolve(fixtureRoot, '.git', 'objects');
  for (let index = 0; index < 1550; index += 1) {
    const commit = `tree ${treeOid}\nparent ${parentOid}\nauthor Git MD Viewer Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Git MD Viewer Fixture <fixture@example.invalid> ${1700000000 + index} +0000\n\nsparse history ${index}\n`;
    const bytes = Buffer.from(`commit ${Buffer.byteLength(commit)}\0${commit}`);
    const oid = createHash('sha1').update(bytes).digest('hex');
    const objectPath = resolve(objectDirectory, oid.slice(0, 2), oid.slice(2));
    await mkdir(resolve(objectDirectory, oid.slice(0, 2)), { recursive: true });
    await writeFile(objectPath, deflateSync(bytes));
    parentOid = oid;
  }
  await writeFile(resolve(fixtureRoot, '.git', 'refs', 'heads', 'sparse-history'), `${parentOid}\n`);
  const sparseProvider = new LocalFolderProvider(await collectFiles(fixtureRoot), 'git');
  const sparseHistory = await sparseProvider.getFileHistory({ ...query, path: historyQuery.path, ref: 'refs/heads/sparse-history', limit: 20 });
  assert.equal(sparseHistory.length, 1, 'a sparse file history should still return known file changes');
  assert.equal(sparseHistory.incomplete, true, 'the history scan cap must be visible instead of silently pretending to return a complete history');

  process.stdout.write('Local Git scoped tree and history regression passed.\n');
} finally {
  await vite.close();
  await rm(fixtureRoot, { recursive: true, force: true });
}
