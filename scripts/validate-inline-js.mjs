import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const matches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
if (!matches.length) {
  throw new Error('No inline JavaScript script blocks found in index.html.');
}

for (let index = 0; index < matches.length; index += 1) {
  new vm.Script(matches[index][1], { filename: 'index.html:inline-script-' + (index + 1) });
}

console.log('Validated ' + matches.length + ' inline JavaScript block(s).');
