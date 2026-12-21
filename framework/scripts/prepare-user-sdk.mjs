import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { repositoryRoot, resolveNpmCli, root, runNode } from './paths.mjs';

// 用户入口安装同一份独立 tarball；不会链接 framework/src 或改变发行版本。
await runNode(['scripts/build.mjs']);
const output = resolve(root, 'work/user-sdk', randomUUID());
try {
  await mkdir(output, { recursive: true });
  const npmCli = await resolveNpmCli();
  const packed = spawnSync(
    process.execPath,
    [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', output],
    {
      cwd: root,
      encoding: 'utf8',
    },
  );
  if (packed.status !== 0) throw new Error(packed.stderr || 'npm pack failed');
  const [record] = JSON.parse(packed.stdout);
  const tarball = resolve(output, record.filename);
  const bytes = await readFile(tarball);
  const entries = await readdir(resolve(root, 'dist'), { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => resolve(entry.parentPath, entry.name).replaceAll(sep, '/'))
    .sort();
  const distHash = createHash('sha256');
  for (const file of files) {
    distHash.update(relative(root, file).replaceAll('\\', '/')).update('\0');
    distHash.update(await readFile(file)).update('\0');
  }
  const metadata = {
    package: 'dou-bot',
    channel: 'source',
    version: record.version,
    dependency: 'file:vendor/dou-bot-source.tgz',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    distSha256: distHash.digest('hex'),
  };
  const vendor = resolve(repositoryRoot, 'website', 'vendor');
  await mkdir(vendor, { recursive: true });
  await copyFile(tarball, resolve(vendor, 'dou-bot-source.tgz'));
  await writeFile(resolve(vendor, 'sdk.json'), JSON.stringify(metadata, null, 2) + '\n');
  console.log(
    'Source SDK snapshot prepared. Reinstall ./vendor/dou-bot-source.tgz in website with --save-dev to update lockfile.',
  );
} finally {
  await rm(output, { recursive: true, force: true, maxRetries: 3 });
}
