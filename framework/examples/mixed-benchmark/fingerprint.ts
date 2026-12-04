import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';

export async function digestFiles(files: readonly string[]): Promise<string> {
  const hash = createHash('sha256');
  for (const file of files.map((path) => path.replaceAll('\\', '/')).sort())
    hash
      .update(file)
      .update('\0')
      .update(await readFile(file))
      .update('\0');
  return hash.digest('hex');
}

export async function sdkSourceFiles(): Promise<string[]> {
  return (await readdir('src', { recursive: true }))
    .filter((file) => file.endsWith('.ts'))
    .map((file) => `src/${file.replaceAll('\\', '/')}`);
}

export function gitStatus(): { gitHead: string; dirty: boolean } {
  return {
    gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    dirty: Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()),
  };
}

export async function fingerprint() {
  const sdk = await sdkSourceFiles();
  const harness = (await readdir('examples/mixed-benchmark'))
    .filter((file) => file.endsWith('.ts'))
    .map((file) => `examples/mixed-benchmark/${file.replaceAll('\\', '/')}`);
  return {
    ...gitStatus(),
    sdkSha256: await digestFiles(sdk),
    harnessSha256: await digestFiles(
      harness.concat('examples/benchmark-distributed.ts', 'examples/soak-support.ts'),
    ),
  };
}
