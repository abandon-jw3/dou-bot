import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { root, repositoryRoot, runNode } from './paths.mjs';

await test('captured commands preserve split UTF-8 output and include diagnostics on failure', async () => {
  const result = await runNode(
    [
      '-e',
      `
    const bytes=Buffer.from('["测试"]');
    process.stdout.write(bytes.subarray(0,3));
    setTimeout(()=>process.stdout.write(bytes.subarray(3)),10);
  `,
    ],
    { capture: true },
  );
  assert.deepEqual(JSON.parse(result), ['测试']);
  await assert.rejects(
    runNode(['-e', "console.error('diagnostic', 23); process.exitCode=1"], { capture: true }),
    /diagnostic 23/,
  );
});

await test('the local API check rejects an unreferenced missing export', async (t) => {
  const read = ts.sys.readFile;
  t.mock.method(ts.sys, 'readFile', (path, ...options) => {
    const text = read(path, ...options);
    if (resolve(path) !== resolve(root, 'dist/index.d.ts')) return text;
    return text.replace(', postgresGroupMemberProfiles', '');
  });
  await assert.rejects(import('./check-api.mjs'), /removed root-postgresGroupMemberProfiles/);
});

await test('clean builds work through a linked workspace when the output is absent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dou-bot-linked-build-'));
  const project = join(dir, 'project');
  const alias = join(dir, 'alias');
  t.after(async () => {
    await unlink(alias).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(project, 'scripts'), { recursive: true });
  await mkdir(join(project, 'node_modules/typescript/bin'), { recursive: true });
  await writeFile(
    join(project, 'node_modules/typescript/bin/tsc'),
    "console.log('compiler reached')",
  );
  await symlink(project, alias, 'junction');
  for (const filename of ['build.mjs', 'paths.mjs', 'build-examples.mjs']) {
    const source = filename === 'build-examples.mjs' ? resolve(repositoryRoot, 'website') : root;
    await copyFile(resolve(source, 'scripts', filename), join(project, 'scripts', filename));
  }
  for (const script of ['build.mjs', 'build-examples.mjs']) {
    const result = await runNode(['--preserve-symlinks-main', join(alias, 'scripts', script)], {
      capture: true,
    });
    assert.match(result, /compiler reached/);
  }
});
