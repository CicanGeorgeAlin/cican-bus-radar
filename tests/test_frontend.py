from html.parser import HTMLParser
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]


class PageParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = []
        self.assets = []

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if "id" in values:
            self.ids.append(values["id"])
        if tag in ("script", "link"):
            target = values.get("src") if tag == "script" else values.get("href")
            if target and not target.startswith(("http://", "https://", "#", "mailto:")):
                self.assets.append(target)


class FrontendSmokeTests(unittest.TestCase):
    def test_required_interface_ids_are_unique(self):
        parser = PageParser()
        parser.feed((ROOT / "index.html").read_text(encoding="utf-8"))
        self.assertEqual(len(parser.ids), len(set(parser.ids)), "HTML element IDs must be unique")
        for required in ("map", "search", "locate", "bottom-sheet", "sheet-content",
                         "bus-count", "stop-count", "route-count", "selected-card"):
            self.assertIn(required, parser.ids)

    def test_local_assets_exist(self):
        parser = PageParser()
        parser.feed((ROOT / "index.html").read_text(encoding="utf-8"))
        for asset in parser.assets:
            self.assertTrue((ROOT / asset).exists(), f"Missing local asset: {asset}")

    def test_live_feed_is_guarded_and_not_exposed_in_client(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('health.configured === true', source)
        self.assertIn('"/api/vehicles"', source)
        self.assertNotIn("Ocp-Apim-Subscription-Key", source)
        self.assertNotIn("NTA_API_KEY", source)


if __name__ == "__main__":
    unittest.main()
