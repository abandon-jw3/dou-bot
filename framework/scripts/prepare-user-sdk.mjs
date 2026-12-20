import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, copyFile, writeFile } from 'node:fs/promises';
import { resolve, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveNpmCli, root, repositoryRoot, runNode } from './paths.mjs';

// 用户入口安装同一份独立 tarball；不会链接 framework/src 或改变发行版本。
await runNode(['scripts/build.mjs']);
const output = resolve(root, 'work/user-sdk');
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
  contract: record.version.split('.').slice(0, 2).join('.'),
  version: record.version,
  dependency: 'file:vendor/dou-bot-source.tgz',
  sha256: createHash('sha256').update(bytes).digest('hex'),
  integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  distSha256: distHash.digest('hex'),
};
for (const project of ['website']) {
  const vendor = resolve(repositoryRoot, project, 'vendor');
  await mkdir(vendor, { recursive: true });
  await copyFile(tarball, resolve(vendor, 'dou-bot-source.tgz'));
  await writeFile(resolve(vendor, 'sdk.json'), JSON.stringify(metadata, null, 2) + '\n');
}
console.log(
  'Source SDK snapshot prepared. Reinstall ./vendor/dou-bot-source.tgz in website with --save-dev to update lockfile.',
);
