import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { resolve } from 'node:path';

const repositoryRoot = resolve(import.meta.dirname, '..');
const vite = await createServer({ root: repositoryRoot, appType: 'custom', logLevel: 'error', server: { middlewareMode: true } });

try {
  const { parseFrontmatter } = await vite.ssrLoadModule('/src/features/docs/markdown.ts');
  const { normalizeDocumentUpdates } = await vite.ssrLoadModule('/src/features/docs/MetadataPanel.tsx');
  const parsed = parseFrontmatter(`---\ntitle: Release notes\nauthor: Ada\ntags:\n  - viewer\n  - markdown\nupdates:\n  - version: 1.1.0\n    date: 2026-12-14\n    summary: Faster history\n    breaking: false\n    changes:\n      - Cache commit objects\n  - version: 2.0.0\n    date: 2026-12-15\n    summary: New format\n    breaking: true\n---\n# Body\n`);

  assert.equal(parsed.title, 'Release notes');
  assert.equal(parsed.frontmatter.author, 'Ada');
  assert.deepEqual(parsed.frontmatter.tags, ['viewer', 'markdown']);
  const updates = normalizeDocumentUpdates(parsed.frontmatter.updates);
  assert.deepEqual(updates.map((entry) => entry.version), ['2.0.0', '1.1.0']);
  assert.equal(updates[0].breaking, true);
  assert.deepEqual(updates[1].changes, ['Cache commit objects']);
  assert.deepEqual(normalizeDocumentUpdates([{ version: 'ok', date: '2026-01-01', summary: 'valid' }, { version: 'bad' }]).map((entry) => entry.version), ['ok']);

  const malformed = parseFrontmatter('---\ntitle: [unterminated\n---\n# Still readable');
  assert.equal(malformed.title, '[unterminated');
  assert.match(malformed.content, /Still readable/);
  process.stdout.write('Frontmatter metadata regression passed.\n');
} finally {
  await vite.close();
}
