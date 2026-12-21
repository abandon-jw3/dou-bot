import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './paths.mjs';
import { checkDocumentLinks } from './document-links.mjs';

const skillEntries = await readdir(resolve(root, 'skills'), {
  recursive: true,
  withFileTypes: true,
});
const documents = [
  resolve(root, 'README.md'),
  ...skillEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => resolve(entry.parentPath, entry.name)),
];
let links = 0;
for (const path of documents) {
  const content = await readFile(path, 'utf8');
  links += await checkDocumentLinks(path, content);
}
console.log(`Documents checked: ${documents.length} Markdown files and ${links} local links.`);
