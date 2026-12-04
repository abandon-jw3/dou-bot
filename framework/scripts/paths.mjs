import { access, realpath, rm } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

export async function resolveNpmCli() {
  const executable = await realpath(process.execPath);
  for (const candidate of [
    process.env.npm_execpath,
    resolve(dirname(executable), 'node_modules/npm/bin/npm-cli.js'),
    resolve(dirname(executable), '../lib/node_modules/npm/bin/npm-cli.js'),
  ]) {
    if (!candidate?.endsWith('npm-cli.js')) continue;
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }
  throw new Error('Cannot locate the npm CLI; run this command through npm.');
}

export async function removeBuildDirectory(name) {
  if (!['dist', '.test-build', 'coverage'].includes(name))
    throw new Error('Unknown build directory');
  const target = resolve(root, name);
  const resolvedRoot = await realpath(root);
  const actual = await realpath(target).catch((error) => {
    if (error.code === 'ENOENT') return target;
    throw error;
  });
  const within = relative(resolvedRoot, actual);
  if (!within || within.startsWith('..') || isAbsolute(within)) {
    throw new Error(`Refusing to remove path outside workspace: ${actual}`);
  }
  await rm(target, { recursive: true, force: true });
}

export function runNode(args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`Command failed (${code ?? signal}): node ${args.join(' ')}`));
    });
  });
}
