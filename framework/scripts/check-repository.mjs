import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root, repositoryRoot, runNode } from './paths.mjs';
import { checkDocumentLinks } from './document-links.mjs';

execFileSync('git', ['check-ignore', '--quiet', 'website/docs/.vitepress/cache/probe.js'], {
  cwd: repositoryRoot,
});
const manifest = JSON.parse(await readFile(resolve(repositoryRoot, 'package.json'), 'utf8'));
assert.equal(manifest.name, 'dou-bot-repository');
assert.equal(manifest.private, true);
for (const key of [
  'dependencies',
  'devDependencies',
  'workspaces',
  'exports',
  'main',
  'types',
  'publishConfig',
])
  assert.equal(key in manifest, false, `Repository root must not own ${key}`);
for (const name of [
  'install:all',
  'check:all',
  'docs:dev',
  'docs:build',
  'docs:check',
  'docs:test:browser',
])
  assert.ok(manifest.scripts[name]?.trim(), `Missing root script: ${name}`);
await assert.rejects(access(resolve(repositoryRoot, 'package-lock.json')), { code: 'ENOENT' });
const packages = await Promise.all(
  ['framework', 'website'].map(async (name) => {
    const path = resolve(repositoryRoot, name);
    await access(resolve(path, 'package-lock.json'));
    const pkg = JSON.parse(await readFile(resolve(path, 'package.json'), 'utf8'));
    assert.equal(pkg.workspaces, undefined);
    return pkg;
  }),
);
assert.equal(packages[0].name, 'dou-bot');
assert.equal(packages[0].repository.directory, 'framework');
assert.equal(packages[1].private, true);
const websiteSdk = JSON.parse(
  await readFile(resolve(repositoryRoot, 'website/vendor/sdk.json'), 'utf8'),
);
assert.equal(websiteSdk.package, 'dou-bot');
assert.equal(websiteSdk.version, packages[0].version);
for (const name of ['LICENSE', 'NOTICE'])
  assert.equal(
    await readFile(resolve(root, name), 'utf8'),
    await readFile(resolve(repositoryRoot, name), 'utf8'),
  );
let links = 0;
for (const name of ['README.md', 'CONTRIBUTING.md']) {
  const file = resolve(repositoryRoot, name);
  links += await checkDocumentLinks(file, await readFile(file, 'utf8'));
}
await runNode(
  [
    resolve(root, 'node_modules/prettier/bin/prettier.cjs'),
    '--check',
    'README.md',
    'CONTRIBUTING.md',
    'package.json',
    '.prettierrc.json',
    '.github/workflows',
  ],
  { cwd: repositoryRoot },
);
console.log(`Repository layout, package boundaries and ${links} root document links verified.`);
