import { realpath, rm } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { root, runNode } from './paths.mjs';

const BUILD_DIRECTORIES = ['dist', '.test-build', 'coverage'];

async function removeBuildDirectory(name) {
  if (!BUILD_DIRECTORIES.includes(name)) throw new Error('Unknown build directory');
  const target = resolve(root, name);
  const resolvedRoot = await realpath(root);
  const actual = await realpath(target).catch((error) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (actual === undefined) return;
  const within = relative(resolvedRoot, actual);
  if (!within || within.startsWith('..') || isAbsolute(within)) {
    throw new Error(`Refusing to remove path outside workspace: ${actual}`);
  }
  await rm(target, { recursive: true, force: true });
}

const mode = process.argv[2] ?? 'build';
if (mode === 'clean') {
  for (const directory of BUILD_DIRECTORIES) await removeBuildDirectory(directory);
} else if (mode === 'test') {
  await removeBuildDirectory('.test-build');
  await runNode(['node_modules/typescript/bin/tsc', '-p', 'tsconfig.test.json']);
} else if (mode === 'build') {
  await removeBuildDirectory('dist');
  await runNode(['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json']);
} else {
  throw new Error(`Unknown build mode: ${mode}`);
}
