"""Static checks for the published single-file page. scripts/qa_offline.py tests it in a browser."""

import base64
import hashlib
import json
import re
import unittest
from pathlib import Path

OFFLINE = Path(__file__).resolve().parent / "offline"
SHA256 = "ae902c423a5c549da43b3838c7df1bd80f5a4093a820dfe3bca716b7cedcbd7c"


class OfflinePageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = (OFFLINE / "index.html").read_bytes()
        cls.page = cls.raw.decode("utf-8")

    def test_is_the_reviewed_build(self):
        self.assertEqual(hashlib.sha256(self.raw).hexdigest(), SHA256)

    def test_has_no_network_or_storage_code(self):
        for name in ("fetch", "XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "RTCPeerConnection",
                     "importScripts", "serviceWorker", "localStorage", "sessionStorage", "indexedDB"):
            self.assertEqual(re.findall(rf"\b{name}\b", self.page), [])
        self.assertEqual(re.findall(r"document\.cookie|\beval\s*\(|new Function|\bimport\s*\(", self.page), [])

    def test_loads_no_other_files(self):
        icons = re.findall(r'<link rel="icon" [^>]*href="data:image/svg\+xml,[^"]*">', self.page)
        self.assertEqual(len(icons), 1)
        page = self.page.replace(icons[0], "")
        self.assertEqual(re.findall(r"<(?:link|img|iframe|object|embed|base)\b|<script[^>]*\ssrc|@import|\burl\(", page), [])
        self.assertIn("connect-src 'none'", page)

    def test_includes_the_sax_license(self):
        text = (OFFLINE / "LICENSE-sax.md").read_text(encoding="utf-8").strip()
        self.assertIn("Blue Oak Model License", text)
        self.assertIn(text, self.page)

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
