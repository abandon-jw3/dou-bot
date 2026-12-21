import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { format } from 'prettier';
import ts from 'typescript';
import { root, repositoryRoot } from './paths.mjs';

// The website checks the installed release. Check the local build independently,
// using the same reviewed reference so the two checks cannot silently diverge.
const reference = await readFile(resolve(repositoryRoot, 'website/docs/api/types.md'), 'utf8');
const expected = new Map();
for (const [, key, body] of reference.matchAll(
  /^### \w+ \{#((?:root|testing)-\w+)\}\s+```ts\n([\s\S]*?)\n```/gm,
)) {
  expected.set(key, body);
}
const entries = {
  root: resolve(root, 'dist/index.d.ts'),
  testing: resolve(root, 'dist/testing/index.d.ts'),
};
const program = ts.createProgram(Object.values(entries), {
  module: ts.ModuleKind.NodeNext,
  types: ['node'],
});
const checker = program.getTypeChecker();
const differences = [];
const normalize = (text) =>
  format(text, { parser: 'typescript', singleQuote: true, printWidth: 100 });
for (const [entry, path] of Object.entries(entries)) {
  const file = program.getSourceFile(path);
  const symbol = file && checker.getSymbolAtLocation(file);
  if (!symbol) throw new Error(`Missing local API entry ${path}`);
  for (const exported of checker.getExportsOfModule(symbol)) {
    const key = entry + '-' + exported.name;
    const documented = expected.get(key);
    if (!documented) {
      differences.push('added ' + key);
      continue;
    }
    expected.delete(key);
    const target =
      exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    const declaration = target.declarations?.[0];
    if (!declaration) throw new Error('Missing declaration for ' + key);
    const actual = ts.isVariableDeclaration(declaration)
      ? 'export declare const ' + declaration.getText() + ';'
      : ts.isFunctionDeclaration(declaration)
        ? target.declarations
            .filter(ts.isFunctionDeclaration)
            .map((node) => node.getText())
            .join('\n')
        : declaration.getText();
    if ((await normalize(actual)) !== (await normalize(documented)))
      differences.push('changed ' + key);
  }
}
for (const key of expected.keys()) differences.push('removed ' + key);
if (differences.length)
  throw new Error('Local SDK differs from the public reference\n' + differences.join('\n'));
console.log('Local SDK exports and declarations match the public reference.');
