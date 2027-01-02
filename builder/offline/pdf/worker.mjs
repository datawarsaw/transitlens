// Runs in a Web Worker without network access. The page stops the worker when a step takes too long.
import * as pdfWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { getDocument, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';
import PdfTable from './pdf-table.js';

globalThis.pdfjsWorker = pdfWorker; // PDF.js then parses in this thread and never loads a script.
let doc = null;

const actions = {
  async open({ bytes }) {
    // Only text positions are read: no fonts, forms, scripts, images or linked files.
    doc = await getDocument({ data: bytes, verbosity: 0, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, useWasm: false, useWorkerFetch: false, enableXfa: false, stopAtErrors: false }).promise;
    return { pages: doc.numPages };
  },
  async page({ number }) {
    const page = await doc.getPage(number), view = page.getViewport({ scale: 1 }), items = [];
    const reader = page.streamTextContent().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const item of value.items) {
        if (!item.str || !item.str.trim()) continue;
        const m = Util.transform(view.transform, item.transform);
        items.push({ s: item.str.slice(0, 500), x: m[4], y: m[5], w: item.width, h: Math.hypot(m[2], m[3]) || 1, turned: m[0] <= 0 || Math.abs(m[1]) > 0.05 * m[0] });
      }
      if (items.length > PdfTable.LIMIT.items) { await reader.cancel(new Error('limit')); break; }
    }
    page.cleanup();
    const found = PdfTable.findTables({ width: view.width, height: view.height, items });
    const cells = found.tables.length ? found.cells.slice(0, 6000).map((c) => ({ s: c.s, x: c.x, y: c.y, h: c.h, kind: c.time ? 'time' : c.mark ? 'mark' : 'text' })) : [];
    return { width: view.width, height: view.height, tables: found.tables, problem: found.problem, text: found.text, turned: found.turned, cells };
  },
};

self.onmessage = async ({ data }) => {
  try { self.postMessage({ id: data.id, result: await actions[data.action](data) }); } catch (e) { self.postMessage({ id: data.id, error: { name: e && e.name, message: String((e && e.message) || e).slice(0, 200) } }); }
};
