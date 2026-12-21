import { mkdir, readFile, writeFile, access, rm } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute, posix } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
import { gunzipSync } from 'node:zlib';
import ts from 'typescript';
import { resolveNpmCli, root, runNode } from './paths.mjs';
import { localMarkdownLinks } from './document-links.mjs';

const arguments_ = process.argv.slice(2);
const requestedTarball = arguments_[0]?.startsWith('--tarball=')
  ? arguments_[0].slice('--tarball='.length)
  : undefined;
if (arguments_.length > 1 || (arguments_.length && !requestedTarball?.trim()))
  throw new Error('Expected no arguments or --tarball=<path>');

const output = resolve(root, 'work', 'package-check', randomUUID());
const consumer = resolve(output, 'consumer');
await access(resolve(root, 'dist', 'index.js'));
const npmCli = await resolveNpmCli();

function npm(args, cwd, capture = false) {
  return runNode([npmCli, ...args], { cwd, capture });
}

try {
  await mkdir(consumer, { recursive: true });

  const pack = JSON.parse(
    await npm(['pack', '--json', '--ignore-scripts', '--pack-destination', output], root, true),
  )[0];
  const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  if (pack.name !== 'dou-bot' || manifest.private || manifest.license !== 'MIT')
    throw new Error('Package identity, visibility or license is not ready for distribution');

  const packagePaths = new Set(pack.files.map((file) => file.path));
  for (const required of [
    'LICENSE',
    'NOTICE',
    'README.md',
    'package.json',
    ...Object.values(manifest.exports).flatMap((entry) => [entry.types, entry.import]),
  ]) {
    if (!packagePaths.has(required.replace(/^\.\//u, '')))
      throw new Error(`Missing required package file: ${required}`);
  }

  const env = await readFile(resolve(root, '.env'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const localEnv = parseEnv(env);
  const secrets = ['QQ_APP_SECRET', 'QQ_APP_SECRET_A', 'QQ_APP_SECRET_B', 'DATABASE_PASSWORD']
    .flatMap((key) => [localEnv[key], process.env[key]])
    .filter((value) => value && !value.startsWith('your-'));
  for (const file of pack.files) {
    if (!/^(dist\/|package\.json$|README\.md$|LICENSE$|NOTICE$)/.test(file.path))
      throw new Error(`Unexpected package file: ${file.path}`);
    const content = await readFile(resolve(root, file.path));
    for (const secret of secrets)
      if (secret && content.includes(Buffer.from(secret)))
        throw new Error(`Credential detected in package file: ${file.path}`);
    if (file.path.endsWith('.md')) {
      for (const { target, local } of localMarkdownLinks(content.toString('utf8'))) {
        const linked = posix.normalize(posix.join(posix.dirname(file.path), local));
        if (!packagePaths.has(linked))
          throw new Error(`Document link leaves the installed package: ${file.path} -> ${target}`);
      }
    }
  }

  const rebuiltTarball = resolve(output, pack.filename);
  const tarball = requestedTarball ? resolve(requestedTarball) : rebuiltTarball;
  let artifactIntegrity = pack.integrity;
  if (requestedTarball) {
    const artifact = await readFile(tarball);
    const rebuilt = await readFile(rebuiltTarball);
    const limits = { maxOutputLength: 64 * 1024 * 1024 };
    if (!gunzipSync(artifact, limits).equals(gunzipSync(rebuilt, limits)))
      throw new Error(
        'Supplied tarball contents differ from the checked build; rebuild or select the matching candidate',
      );
    artifactIntegrity = `sha512-${createHash('sha512').update(artifact).digest('base64')}`;
  }

  await writeFile(
    resolve(consumer, 'package.json'),
    JSON.stringify(
      {
        name: 'dou-bot-independent-consumer',
        private: true,
        type: 'module',
        dependencies: {
          'dou-bot': `file:${relative(consumer, tarball).replaceAll('\\', '/')}`,
        },
        devDependencies: { '@types/node': manifest.devDependencies['@types/node'] },
      },
      null,
      2,
    ),
  );
  await npm(
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--registry=https://registry.npmjs.org/',
      '--cache',
      resolve(root, 'work', 'npm-cache'),
    ],
    consumer,
  );

  await writeFile(
    resolve(consumer, 'consumer.ts'),
    await readFile(resolve(root, 'scripts/fixtures/consumer.ts')),
  );

  const skillExamples = [
    'minimal-module.ts',
    'minimal-module.test.ts',
    'attachments-module.ts',
    'attachments-module.test.ts',
    'context-module.ts',
    'context-module.test.ts',
    'moderation-module.ts',
    'moderation-module.test.ts',
    'notifications-module.ts',
    'notifications-module.test.ts',
  ];
  for (const name of skillExamples) {
    await writeFile(
      resolve(consumer, name),
      await readFile(resolve(root, 'skills', 'dou-bot', 'assets', name)),
    );
  }

  const compilerOptions = {
    target: ts.ScriptTarget.ES2023,
    lib: ['lib.es2023.d.ts'],
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    experimentalDecorators: true,
    emitDecoratorMetadata: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    typeRoots: [resolve(consumer, 'node_modules/@types')],
    types: ['node'],
    outDir: resolve(consumer, 'out'),
    skipLibCheck: false,
  };
  const program = ts.createProgram(
    [resolve(consumer, 'consumer.ts'), ...skillExamples.map((name) => resolve(consumer, name))],
    compilerOptions,
  );
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) {
    throw new Error(
      ts.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCanonicalFileName: (name) => name,
        getCurrentDirectory: () => consumer,
        getNewLine: () => '\n',
      }),
    );
  }
  const libraryRoot = dirname(ts.getDefaultLibFilePath(compilerOptions));
  for (const file of program.getSourceFiles()) {
    const local = relative(consumer, file.fileName);
    const library = relative(libraryRoot, file.fileName);
    if (
      (!local.startsWith('..') && !isAbsolute(local)) ||
      (!library.startsWith('..') && !isAbsolute(library))
    )
      continue;
    throw new Error(
      `Consumer resolved an undeclared dependency outside its installation: ${file.fileName}`,
    );
  }
  program.emit();

  await runNode([resolve(consumer, 'out', 'consumer.js')], { cwd: consumer });
  await runNode(
    [
      '--test',
      ...skillExamples
        .filter((name) => name.endsWith('.test.ts'))
        .map((name) => resolve(consumer, 'out', name.replace(/\.ts$/u, '.js'))),
    ],
    { cwd: consumer },
  );

  console.log(
    `Package consumer passed; ${pack.files.length} allowed files, no credential matches.`,
  );
  if (requestedTarball)
    console.log(`Validated artifact: ${requestedTarball} (${artifactIntegrity})`);
  else console.log(`Validated fresh package: ${pack.name}@${pack.version} (${artifactIntegrity})`);
} finally {
  await rm(output, { recursive: true, force: true, maxRetries: 3 });
}
