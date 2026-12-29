"""Static checks for the published single-file page. scripts/qa_offline.py tests it in a browser."""

import base64
import hashlib
import html
import json
import re
import unittest
from pathlib import Path

OFFLINE = Path(__file__).resolve().parent / "offline"
SHA256 = "3056bfcc8c8faec1913691be494342fc7ebe0a2f284323669e8d81f0ee6ba10d"


class OfflinePageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = (OFFLINE / "index.html").read_bytes()
        # The bundled PDF.js worker is checked separately: it contains unused loading code, which the page's policy blocks.
        page = cls.raw.decode("utf-8")
        found = re.findall(r'<script type="text/plain" id="pdf-worker">(.*?)</script>', page, re.DOTALL)
        assert len(found) == 1
        cls.worker = found[0]
        cls.page = page.replace(cls.worker, "")

    def test_is_the_reviewed_build(self):
        self.assertEqual(hashlib.sha256(self.raw).hexdigest(), SHA256)

    def test_has_no_network_or_storage_code(self):
        routing_blocks = re.findall(r'<script id="scenarios-routing">(.*?)</script>', self.page, re.DOTALL)
        self.assertEqual(len(routing_blocks), 1)
        routing = routing_blocks[0]
        outside_routing = self.page.replace(routing, "")
        for name in ("fetch", "XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "RTCPeerConnection",
                     "importScripts", "serviceWorker", "localStorage", "sessionStorage", "indexedDB"):
            self.assertEqual(re.findall(rf"\b{name}\b", outside_routing), [], name)
        self.assertEqual(re.findall(r"document\.cookie|\beval\s*\(|new Function|\bimport\s*\(", self.page), [])
        # The opt-in routing module may only contact the single allowlisted OSRM origin (no wildcards or other hosts).
        urls = set(re.findall(r"https?://[^\s'\"`)]+", routing))
        self.assertEqual(urls, {"https://router.project-osrm.org", "https://www.openstreetmap.org/fixthemap"})
        for name in ("XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "RTCPeerConnection",
                     "localStorage", "sessionStorage", "indexedDB"):
            self.assertEqual(re.findall(rf"\b{name}\b", routing), [], name)

    def test_loads_no_other_files(self):
        icons = re.findall(r'<link rel="icon" [^>]*href="data:image/svg\+xml,[^"]*">', self.page)
        self.assertEqual(len(icons), 1)
        page = self.page.replace(icons[0], "")
        self.assertEqual(re.findall(r"<(?:link|img|iframe|object|embed|base)\b|<script[^>]*\ssrc|@import|\burl\(", page), [])
        self.assertIn("connect-src https://router.project-osrm.org; worker-src blob:;", page)

    def test_includes_the_sax_license(self):
        text = (OFFLINE / "LICENSE-sax.md").read_text(encoding="utf-8").strip()
        self.assertIn("Blue Oak Model License", text)
        self.assertIn(text, self.page)

    def test_includes_the_pdf_reader_licenses(self):
        text = (OFFLINE / "LICENSE-pdfjs.txt").read_text(encoding="utf-8").strip()
        for name in ("PDF.js (pdfjs-dist) 6.5.438", "Apache License", "Denis Pushkarev"):
            self.assertIn(name, text)
        self.assertIn(text, html.unescape(self.page))

    def test_pdf_reader_is_the_pinned_version(self):
        package = json.loads((OFFLINE / "pdf" / "package.json").read_text(encoding="utf-8"))
        self.assertEqual(package["devDependencies"], {"esbuild": "0.28.2", "pdfjs-dist": "6.5.438"})
        self.assertIn('"6.5.438"', self.worker)
        self.assertNotIn("<!--", self.worker)

    def test_pdf_sources_are_embedded_unchanged(self):
        for name in ("pdf-table.js", "pdf-import.js", "pdf-import.css"):
            self.assertIn((OFFLINE / "pdf" / name).read_text(encoding="utf-8").strip(), self.page, name)
        for name in ("feed-reader.js", "stop-match.js", "match-ui.js", "match-ui.css"):
            self.assertIn((OFFLINE / "match" / name).read_text(encoding="utf-8").strip(), self.page, name)
        for name in ("update-core.js", "update-feed.js", "feed-client.js", "update-view.js", "update-ui.js", "update-ui.css"):
            self.assertIn((OFFLINE / "update" / name).read_text(encoding="utf-8").strip(), self.page, name)
        for name in ("roads.js", "route-core.js", "route-view.js", "route-ui.js", "route-ui.css"):
            self.assertIn((OFFLINE / "route" / name).read_text(encoding="utf-8").strip(), self.page, name)
        for name in ("blocks-core.js", "blocks-view.js", "blocks-ui.js", "blocks-ui.css"):
            self.assertIn((OFFLINE / "blocks" / name).read_text(encoding="utf-8").strip(), self.page, name)
        for name in ("duties-core.js", "crew-optimizer.js", "duties-view.js", "duties-ui.js", "duties-ui.css"):
            self.assertIn((OFFLINE / "duties" / name).read_text(encoding="utf-8").strip(), self.page, name)
        for name in ("transfers-core.js", "transfers-view.js", "transfers-ui.js", "transfers-ui.css"):
            self.assertIn((OFFLINE / "transfers" / name).read_text(encoding="utf-8").strip(), self.page, name)
        for name in ("scenarios-core.js", "scenarios-routing.js", "scenarios-view.js", "scenarios-ui.js", "scenarios-ui.css"):
            self.assertIn((OFFLINE / "scenarios" / name).read_text(encoding="utf-8").strip(), self.page, name)
        for name in ("times-core.js", "times-view.js", "times-ui.js", "times-ui.css"):
            self.assertIn((OFFLINE / "times" / name).read_text(encoding="utf-8").strip(), self.page, name)

    def test_embedded_downloads_match_their_hashes(self):
        samples = json.loads(re.search(r"^const data=(\{.*\});?$", self.page, re.MULTILINE).group(1))
        self.assertEqual(sorted(samples), ["Demo", "Example", "Network"])
        archives = [state for states in samples.values() for state in states if state.get("z")]
        self.assertEqual(len(archives), 6)
        for state in archives:
            self.assertEqual(hashlib.sha256(base64.b64decode(state["z"])).hexdigest(), state["hash"])

    def test_sample_map_data_is_labelled_synthetic(self):
        bundle = json.loads(re.search(r"^window\.__p6SampleBundle = (\{.*\});$", self.page, re.MULTILINE).group(1))
        self.assertEqual(sorted(bundle), ["basemap", "roads"])
        for layer in bundle.values():
            self.assertIn("synthetic", layer["name"])
            self.assertIn("Synthetic", layer["attribution"])


if __name__ == "__main__":
    unittest.main()
