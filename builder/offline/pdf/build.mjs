// Puts the PDF import, the stop matching (../match), the feed update (../update), the route editor (../route) and the Timetable Studio (../times) into ../index.html: node build.mjs, or node build.mjs --check to compare only.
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
const MATCH_START = '<!-- stop-match:start (built by builder/offline/pdf/build.mjs) -->', MATCH_END = '<!-- stop-match:end -->';
const parts = ['feed-reader.js', 'stop-match.js', 'match-ui.js'].map((name) => read(`../match/${name}`).trim());
for (const code of parts) if (/<\/?script|<!--/i.test(code)) throw Error('Source contains script or comment markup.');
const match = [
  MATCH_START,
  `<style>\n${read('../match/match-ui.css').trim()}\n</style>`,
  `<script type="text/plain" id="feed-worker">\n${parts[0]}\n</script>`,
  `<script>\n${parts[1]}\n</script>`,
  `<script>\n${parts[2]}\n</script>`,
  MATCH_END,
].join('\n');
const UPDATE_START = '<!-- feed-update:start (built by builder/offline/pdf/build.mjs) -->', UPDATE_END = '<!-- feed-update:end -->';
const more = ['update-core.js', 'update-feed.js', 'update-view.js', 'update-ui.js', 'feed-client.js'].map((name) => read(`../update/${name}`).trim());
for (const code of more) if (/<\/?script|<!--/i.test(code)) throw Error('Source contains script or comment markup.');
const update = [
  UPDATE_START,
  `<style>\n${read('../update/update-ui.css').trim()}\n</style>`,
  `<script id="update-core">\n${more[0]}\n</script>`, // Also read as text for the worker.
  `<script type="text/plain" id="update-worker">\n${more[1]}\n</script>`,
  `<script>\n${more[4]}\n</script>`,
  `<script>\n${more[2]}\n</script>`,
  `<script>\n${more[3]}\n</script>`,
  UPDATE_END,
].join('\n');
const ROUTE_START = '<!-- route-editor:start (built by builder/offline/pdf/build.mjs) -->', ROUTE_END = '<!-- route-editor:end -->';
const editor = ['roads.js', 'route-core.js', 'route-view.js', 'route-ui.js'].map((name) => read(`../route/${name}`).trim());
for (const code of editor) if (/<\/?script|<!--/i.test(code)) throw Error('Source contains script or comment markup.');
const route = [ROUTE_START, `<style>\n${read('../route/route-ui.css').trim()}\n</style>`, ...editor.map((code) => `<script>\n${code}\n</script>`), ROUTE_END].join('\n');
const TIMES_START = '<!-- timetable-studio:start (built by builder/offline/pdf/build.mjs) -->', TIMES_END = '<!-- timetable-studio:end -->';
const studio = ['times-core.js', 'times-view.js', 'times-ui.js'].map((name) => read(`../times/${name}`).trim());
for (const code of studio) if (/<\/?script|<!--/i.test(code)) throw Error('Source contains script or comment markup.');
const times = [TIMES_START, `<style>\n${read('../times/times-ui.css').trim()}\n</style>`, ...studio.map((code) => `<script>\n${code}\n</script>`), TIMES_END].join('\n');
const BLOCKS_START = '<!-- vehicle-blocks:start (built by builder/offline/pdf/build.mjs) -->', BLOCKS_END = '<!-- vehicle-blocks:end -->';
const blkParts = ['blocks-core.js', 'blocks-view.js', 'blocks-ui.js'].map((name) => read(`../blocks/${name}`).trim());
for (const code of blkParts) if (/<\/?script|<!--/i.test(code)) throw Error('Source contains script or comment markup.');
const blocks = [BLOCKS_START, `<style>\n${read('../blocks/blocks-ui.css').trim()}\n</style>`, ...blkParts.map((code) => `<script>\n${code}\n</script>`), BLOCKS_END].join('\n');
const DUTIES_START = '<!-- driver-duties:start (built by builder/offline/pdf/build.mjs) -->', DUTIES_END = '<!-- driver-duties:end -->';
const dtyParts = ['duties-core.js', 'crew-optimizer.js', 'duties-view.js', 'duties-ui.js'].map((name) => read(`../duties/${name}`).trim());
for (const code of dtyParts) if (/<\/?script|<!--/i.test(code)) throw Error('Source contains script or comment markup.');
const duties = [DUTIES_START, `<style>\n${read('../duties/duties-ui.css').trim()}\n</style>`, ...dtyParts.map((code) => `<script>\n${code}\n</script>`), DUTIES_END].join('\n');
const TRF_START = '<!-- transfers:start (built by builder/offline/pdf/build.mjs) -->', TRF_END = '<!-- transfers:end -->';
const trfParts = ['transfers-core.js', 'transfers-view.js', 'transfers-ui.js'].map((name) => read(`../transfers/${name}`).trim());
for (const code of trfParts) if (/<\/?script|<!--/i.test(code)) throw Error('Source contains script or comment markup.');
const transfers = [TRF_START, `<style>\n${read('../transfers/transfers-ui.css').trim()}\n</style>`, ...trfParts.map((code) => `<script>\n${code}\n</script>`), TRF_END].join('\n');
const SCN_START = '<!-- scenarios:start -->', SCN_END = '<!-- scenarios:end -->';
const scnCore = read('../scenarios/scenarios-core.js').trim();
const scnRouting = read('../scenarios/scenarios-routing.js').trim();
const scnView = read('../scenarios/scenarios-view.js').trim();
const scnUi = read('../scenarios/scenarios-ui.js').trim();
for (const code of [scnCore, scnRouting, scnView, scnUi]) if (/<\/?script|<!--/i.test(code)) throw Error('Source contains script or comment markup.');
const scenarios = [
  SCN_START,
  `<style>\n${read('../scenarios/scenarios-ui.css').trim()}\n</style>`,
  `<script>\n${scnCore}\n</script>`,
  `<script id="scenarios-routing">\n${scnRouting}\n</script>`,
  `<script>\n${scnView}\n</script>`,
  `<script>\n${scnUi}\n</script>`,
  SCN_END,
].join('\n');
function place(text, start, end, content, before) {
  const at = text.indexOf(start), to = text.indexOf(end);
  const anchor = before && text.indexOf(before);
  const out = at >= 0
    ? text.slice(0, at) + content + text.slice(to + end.length)
    : anchor >= 0
      ? text.slice(0, anchor) + content + '\n' + text.slice(anchor)
      : text.replace(/\n<\/html>\n$/, () => `\n${content}\n</html>\n`);
  if (!out.includes(content)) throw Error('Could not place a part in index.html.');
  return out;
}
const next = [[START, END, block], [MATCH_START, MATCH_END, match], [UPDATE_START, UPDATE_END, update], [ROUTE_START, ROUTE_END, route], [TIMES_START, TIMES_END, times], [BLOCKS_START, BLOCKS_END, blocks, TIMES_START], [DUTIES_START, DUTIES_END, duties, TIMES_START], [TRF_START, TRF_END, transfers, TIMES_START], [SCN_START, SCN_END, scenarios]].reduce((text, part) => place(text, ...part), page);
if (process.argv.includes('--check')) {
  if (next !== page) { console.error('index.html does not match its sources. Run: node build.mjs'); process.exit(1); }
  console.log('index.html matches its sources.');
} else { writeFileSync(here('../index.html'), next); console.log(`index.html: ${Buffer.byteLength(next)} bytes, worker ${worker.length}`); }
