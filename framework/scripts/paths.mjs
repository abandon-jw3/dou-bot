import { access, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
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

export function runNode(args, { capture = false, ...options } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      ...options,
    });
    let output = '';
    let diagnostic = '';
    if (capture) {
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        output += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        diagnostic = (diagnostic + chunk).slice(-8192);
      });
    }
    child.once('error', reject);
    // stdout and stderr can still be open when the process emits "exit".
    child.once('close', (code, signal) => {
      if (code === 0) resolvePromise(capture ? output : undefined);
      else
        reject(
          new Error(
            `Command failed (${code ?? signal}): node ${args.join(' ')}\n${diagnostic.trim()}`,
          ),
        );
    });
  });
}
