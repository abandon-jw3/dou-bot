import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import ts from 'typescript';
import { root } from './paths.mjs';

const configuration = ts.readConfigFile(resolve(root, 'tsconfig.json'), ts.sys.readFile);
if (configuration.error) throw new Error('Cannot read the API check compiler configuration');
const parsed = ts.parseJsonConfigFileContent(configuration.config, ts.sys, root);
const entries = [
  ['root', 'src/index.ts', 'docs/public-api.d.ts'],
  ['testing', 'src/testing/index.ts', 'docs/testing-api.d.ts'],
];
const roots = entries.flatMap(([, actual, contract]) => [
  resolve(root, actual),
  resolve(root, contract),
]);
const sourceProgram = ts.createProgram(roots, parsed.options);
const checker = sourceProgram.getTypeChecker();
const checks = [];
let types = 0;
let exports = 0;
for (const [entry, actualPath, contractPath] of entries) {
  const symbols = (path) => {
    const file = sourceProgram.getSourceFile(resolve(root, path));
    const module = file && checker.getSymbolAtLocation(file);
    if (!module) throw new Error(`Cannot load API entry: ${path}`);
    return new Map(
      checker
        .getExportsOfModule(module)
        .map((symbol) => [
          symbol.name,
          symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
        ]),
    );
  };
  const actual = symbols(actualPath);
  const contract = symbols(contractPath);
  const missing = [...contract.keys()].filter((name) => !actual.has(name));
  const extra = [...actual.keys()].filter((name) => !contract.has(name));
  if (missing.length || extra.length)
    throw new Error(`${entry} export mismatch: missing [${missing}], undeclared [${extra}]`);
  exports += actual.size;
  checks.push(
    `import type * as Actual_${entry} from '../../${actualPath.replace(/\.ts$/, '.js')}';`,
    `import type * as Contract_${entry} from '../../${contractPath.replace(/\.d\.ts$/, '.js')}';`,
  );
  for (const [name, symbol] of contract) {
    if (!(symbol.flags & ts.SymbolFlags.Type)) continue;
    const declaration = symbol.declarations?.find(
      (node) =>
        ts.isTypeAliasDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isClassDeclaration(node),
    );
    const parameters = declaration?.typeParameters ?? [];
    const paramNames = new Set(parameters.map((node) => node.name.text));
    const qualify = (text) =>
      text.replace(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g, (id) =>
        contract.has(id) && !paramNames.has(id) ? `Contract_${entry}.${id}` : id,
      );
    const generic = parameters.length
      ? `<${parameters.map((node) => qualify(node.getText())).join(', ')}>`
      : '';
    const arguments_ = parameters.length
      ? `<${parameters.map((node) => node.name.text).join(', ')}>`
      : '';
    const a = `Actual_${entry}.${name}${arguments_}`;
    const b = `Contract_${entry}.${name}${arguments_}`;
    // Bind the same generic parameter on both sides; comparing unbound T symbols is incorrect.
    checks.push(
      `export function ${entry}_${name}_forward${generic}(value: ${a}): ${b} { return value; }`,
      `export function ${entry}_${name}_reverse${generic}(value: ${b}): ${a} { return value; }`,
    );
    types++;
  }
  const actualValues =
    entry === 'root' ? "Omit<typeof Actual_root, 'LOGGER'>" : `typeof Actual_${entry}`;
  const contractValues =
    entry === 'root' ? "Omit<typeof Contract_root, 'LOGGER'>" : `typeof Contract_${entry}`;
  checks.push(
    `export function ${entry}__values_forward(value: ${actualValues}): ${contractValues} { return value; }`,
    `export function ${entry}__values_reverse(value: ${contractValues}): ${actualValues} { return value; }`,
    ...(entry === 'root'
      ? [
          "export function root__LOGGER_actual(value: (typeof Actual_root)['LOGGER']): symbol { return value; }",
          "export function root__LOGGER_contract(value: (typeof Contract_root)['LOGGER']): symbol { return value; }",
        ]
      : []),
  );
  types++;
}
const directory = resolve(root, 'work/api-contract-check');
await mkdir(directory, { recursive: true });
const generated = resolve(directory, 'types.ts');
await writeFile(generated, checks.join('\n') + '\n');
const program = ts.createProgram([...roots, generated], parsed.options, undefined, sourceProgram);
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length)
  throw new Error(
    ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: (name) => name,
      getCurrentDirectory: () => root,
      getNewLine: () => '\n',
    }),
  );
console.log(
  `Public API contracts verified: ${exports} exports, ${types} bidirectional type checks, root and testing entries.`,
);
