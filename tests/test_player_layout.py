import json
import unittest
import wave
from base64 import b64encode
from contextlib import contextmanager
from io import BytesIO
from pathlib import Path

try:
    from playwright.sync_api import Error, sync_playwright
except ImportError:
    sync_playwright = None


@unittest.skipIf(sync_playwright is None, "Playwright is required for browser layout tests")
class PlayerLayoutTests(unittest.TestCase):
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

    @contextmanager
    def open_sample_app(self):
        audio = BytesIO()
        with wave.open(audio, "wb") as recording:
            recording.setparams((1, 1, 8000, 0, "NONE", "not compressed"))
            recording.writeframes(b"\x80" * 8000 * 35)
        episode = {
            "type": "EPISODE",
            "eid": "sample-episode",
            "title": "从城市街巷漫步到山海之间，一起听见远方的声音与日常生活",
            "duration": 35,
            "pubDate": "2026-10-29T12:00:00Z",
            "description": "00:08 开场\n00:20 散步",
            "podcast": {"pid": "sample-podcast", "title": "散步节目"},
            "audioUrl": "data:audio/wav;base64," + b64encode(audio.getvalue()).decode(),
        }
        other = {**episode, "eid": "other-episode", "title": "另一集"}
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
                page.set_default_timeout(10000)
                page.add_init_script(f"""
                    const [episode, other] = {json.dumps([episode, other])};
                    globalThis.chrome ??= {{}};
                    chrome.storage = {{onChanged: {{addListener() {{}}}}}};
                    chrome.runtime = {{sendMessage(message, respond) {{
                        const {{type, payload}} = message;
                        let data;
                        if (type === "api") {{
                            if (payload.endpoint === "/editor_pick") data = [episode, other];
                            else if (payload.endpoint === "/episode_detail") {{
                                data = payload.body.eid === episode.eid ? episode : other;
                            }} else data = [];
                        }} else if (type === "get-settings") data = {{}};
                        else if (type === "get-playback-queue") data = [other];
                        else if (type === "get-playback-progress") data = 0;
                        respond({{ok: true, data}});
                    }}}};
                """)
                page.goto(app_page.as_uri())
                page.locator("#discover-feed .podcast-card").nth(1).wait_for()
                yield page, episode

    def test_episode_toolbar_wraps_below_full_width_title(self):
        with self.open_sample_app() as (page, episode):
            page.locator("#discover-feed .card-copy").first.click()
            toolbar = page.locator(".episode-detail-toolbar")
            title = page.get_by_role("heading", name=episode["title"])
            chapter_strip = page.locator(".episode-timestamp-row").first
            source = toolbar.get_by_role("link", name="在小宇宙打开 ↗")
            self.assertEqual(source.get_attribute("href"), "https://www.xiaoyuzhoufm.com/episode/sample-episode")

            for width in (1280, 850, 480, 380):
                with self.subTest(width=width):
                    page.set_viewport_size({"width": width, "height": 900})
                    bar = toolbar.bounding_box()
                    heading = title.bounding_box()
                    actions = toolbar.locator(".episode-detail-actions").bounding_box()
                    meta = toolbar.locator(".episode-content-meta").bounding_box()
                    self.assertAlmostEqual(heading["x"], bar["x"], delta=1)
                    self.assertAlmostEqual(heading["width"], bar["width"], delta=1)
                    notes = page.locator('.episode-show-notes').bounding_box()
                    body = page.locator('.episode-content-body').bounding_box()
                    self.assertAlmostEqual(notes['x'], heading['x'], delta=1)
                    self.assertAlmostEqual(notes['width'], heading['width'], delta=1)
                    self.assertAlmostEqual(body['width'], heading['width'], delta=1)
                    self.assertLessEqual(heading["y"] + heading["height"], bar["y"])
                    self.assertLessEqual(bar["y"] + bar["height"], chapter_strip.bounding_box()["y"])
                    for item in toolbar.locator("button:visible, a, .episode-content-meta span").all():
                        box = item.bounding_box()
                        self.assertGreaterEqual(box["x"], bar["x"])
                        self.assertLessEqual(box["x"] + box["width"], min(bar["x"] + bar["width"], width) + 1)
                    for control in toolbar.locator("button:visible, a").all():
                        self.assertAlmostEqual(control.bounding_box()["height"], 34, delta=1)
                    if width == 1280:
                        self.assertAlmostEqual(actions["y"], meta["y"], delta=1)
                        self.assertLessEqual(actions["x"] + actions["width"], meta["x"])
                    elif width <= 480:
                        self.assertGreaterEqual(meta["y"], actions["y"] + actions["height"])

    def test_opening_current_episode_from_player_preserves_playback(self):
        with self.open_sample_app() as (page, episode):
            player = page.get_by_role("button", name="打开当前单集详情")
            self.assertTrue(player.is_disabled())
            player.evaluate("button => button.click()")
            self.assertFalse(page.locator(".episode-content-page").is_visible())

            page.locator('#discover-feed [data-card-action="play"]').first.click()
            page.wait_for_function("() => !document.querySelector('#audio').paused && document.querySelector('#audio').readyState >= 2")
            page.locator("#audio").evaluate("audio => { audio.currentTime = 10; }")
            page.wait_for_function("() => !document.querySelector('#audio').seeking")
            page.locator('[data-route="discover"]').click()
            page.locator("#discover-feed .card-copy").nth(1).click()
            page.get_by_role("heading", name="另一集").wait_for()

            source, time, queue = page.evaluate("""() => {
                const audio = document.querySelector("#audio");
                window.playbackEvents = [];
                for (const event of ["play", "pause", "loadstart", "seeking"]) {
                    audio.addEventListener(event, () => playbackEvents.push(event));
                }
                return [audio.src, audio.currentTime, state.queue];
            }""")
            self.assertEqual([item["eid"] for item in queue], ["other-episode"])
            player.press("Enter")
            page.get_by_role("heading", name=episode["title"]).wait_for()
            self.assertTrue(player.evaluate("button => button.matches(':focus-visible')"))
            page.locator("#back-button").click()
            page.locator("#discover-feed").wait_for()
            player.locator("#player-cover").click()
            page.get_by_role("heading", name=episode["title"]).wait_for()
            current_source, current_time, paused, current_queue, events = page.evaluate("""() => {
                const audio = document.querySelector("#audio");
                return [audio.src, audio.currentTime, audio.paused, state.queue, playbackEvents];
            }""")
            self.assertEqual(current_source, source)
            self.assertGreaterEqual(current_time, time)
            self.assertFalse(paused)
            self.assertEqual(current_queue, queue)
            self.assertEqual(events, [])


    def test_scope_volume_and_speed(self):
        with self.open_sample_app() as (p, episode):
            p.locator('[data-card-action="play"]').first.click()
            p.wait_for_function("document.querySelector('#audio').readyState >= 2")
            p.click("#speed-button")
            p.click('#rates button[value="1.5"]')
            p.locator("#volume").fill("8")
            p.click("#mute")
            self.assertTrue(p.eval_on_selector("#audio", "a=>a.muted"))
            p.click("#mute")
            p.locator(".chapter-summary").first.click()
            self.assertEqual(p.locator(".chapter-options input:checked").count(), 1)
            p.locator(".chapter-options input").last.check()
            self.assertIn("2 章", p.inner_text(".commit"))
            p.click("[data-mode=time]")
            rail = p.locator(".cut-track").bounding_box()
            p.mouse.move(rail["x"]+100,rail["y"]+20)
            p.mouse.down()
            p.mouse.move(rail["x"]+300,rail["y"]+20)
            p.mouse.up()
            self.assertEqual(p.locator(".cut-fields input").first.input_value(), "00:06")
            p.locator(".cut-fields input").last.fill("00:01")
            self.assertTrue(p.is_disabled(".commit"))
            p.keyboard.press("Escape")
            for w in (380,480,850,851,1000,1280):
                p.set_viewport_size(dict(width=w,height=800))
                self.assertLessEqual(p.eval_on_selector(".player-bar","el=>el.scrollWidth"),w)
            p.click("#queue-next-button")
            p.wait_for_function("state.current.eid==='other-episode'")
            self.assertEqual(p.eval_on_selector("#audio","a=>[a.volume,a.playbackRate]"),[.08,1.5])
            p.reload()
            self.assertEqual(p.locator("#volume").input_value(),"8")
