import unittest
from pathlib import Path

try:
    from playwright.sync_api import Error, sync_playwright
except ImportError:
    sync_playwright = None


class PlayerLayoutTests(unittest.TestCase):
    @unittest.skipIf(sync_playwright is None, "Playwright is required for browser layout tests")
    def test_progress_and_times_fit_at_narrow_and_medium_widths(self):
        app_page = Path(__file__).resolve().parents[1] / "app.html"
        with sync_playwright() as playwright:
            try:
                browser = playwright.chromium.launch()
            except Error as error:
                if "Executable doesn't exist" in str(error):
                    self.skipTest("Playwright Chromium is required for browser layout tests")
                raise

            with browser:
                page = browser.new_page(offline=True)
                page.goto(app_page.as_uri())
                page.locator("#current-time").evaluate("element => element.textContent = '123:45:56'")
                page.locator("#duration").evaluate("element => element.textContent = '124:00:00'")

                for width in (480, 850, 851):
                    with self.subTest(width=width):
                        page.set_viewport_size({"width": width, "height": 600})
                        boxes = []
                        for selector in ("#current-time", "#progress", "#duration"):
                            box = page.locator(selector).bounding_box()
                            self.assertIsNotNone(box, f"{selector} is hidden")
                            self.assertGreaterEqual(box["x"], 0)
                            self.assertGreaterEqual(box["y"], 0)
                            self.assertLessEqual(box["x"] + box["width"], width)
                            self.assertLessEqual(box["y"] + box["height"], 600)
                            boxes.append(box)

                        current, progress, duration = boxes
                        self.assertGreaterEqual(progress["width"], 50)
                        self.assertLessEqual(current["x"] + current["width"], progress["x"])
                        self.assertLessEqual(progress["x"] + progress["width"], duration["x"])
