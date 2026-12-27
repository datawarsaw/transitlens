// Puts the PDF import into ../index.html: node build.mjs, or node build.mjs --check to compare only.
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const read = (name) => readFileSync(here(name), 'utf8').replaceAll('\r\n', '\n');
const START = '<!-- pdf-import:start (built by builder/offline/pdf/build.mjs) -->', END = '<!-- pdf-import:end -->';

const bundle = await build({
  entryPoints: [here('worker.mjs')], bundle: true, write: false, format: 'iife', minify: true, charset: 'ascii', legalComments: 'none',
  platform: 'browser', target: ['chrome110', 'firefox115', 'safari16.4'], logLevel: 'error',
});
// The worker sits inside an HTML script element, so it must not contain text that ends or nests one.
const worker = bundle.outputFiles[0].text.trim().replaceAll('<!--', '<\\!--').replace(/<(\/?script)/gi, '\\x3c$1');
const table = read('pdf-table.js'), ui = read('pdf-import.js');
for (const code of [table, ui]) if (/<\/?script|<!--/i.test(code)) throw Error('Source contains script or comment markup.');
const esc = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const block = [
  START,
  `<style>\n${read('pdf-import.css').trim()}\n</style>`,
  `<script type="text/plain" id="pdf-worker">${worker}</script>`,
  `<script>\n${table.trim()}\n</script>`,
  `<script>\n${ui.trim()}\n</script>`,
  `<details class="licence"><summary>PDF reader licenses</summary><pre style="white-space:pre-wrap">${esc(read('../LICENSE-pdfjs.txt').trim())}</pre></details>`,
  END,
].join('\n');

const page = readFileSync(here('../index.html'), 'utf8');
const at = page.indexOf(START), to = page.indexOf(END);
const next = at < 0 ? page.replace(/\n<\/html>\n$/, () => `\n${block}\n</html>\n`) : page.slice(0, at) + block + page.slice(to + END.length);
if (!next.includes(block)) throw Error('Could not place the PDF import in index.html.');
if (process.argv.includes('--check')) {
  if (next !== page) { console.error('index.html does not match its sources. Run: node build.mjs'); process.exit(1); }
  console.log('index.html matches its sources.');
} else { writeFileSync(here('../index.html'), next); console.log(`index.html: ${Buffer.byteLength(next)} bytes, worker ${worker.length}`); }
