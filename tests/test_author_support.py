import unittest
from pathlib import Path

from playwright.sync_api import sync_playwright


class AuthorSupportTests(unittest.TestCase):
    def test_hover_click_settings_and_enlargement(self):
        root = Path(__file__).resolve().parents[1]
        with sync_playwright() as p, p.chromium.launch() as browser:
            page = browser.new_page(offline=True, viewport={'width':1280, 'height':900})
            page.set_default_timeout(5000)
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.add_init_script('''
              globalThis.chrome = {
                storage: {onChanged: {addListener() {}}},
                runtime: {sendMessage(message, respond) {
                  let data = {};
                  if (message.type === 'api' || message.type === 'get-playback-queue') data = [];
                  if (message.type === 'get-native-host-status') data = {available:false, platform:'windows',localQwen:{supported:false}};
                  if (message.type === 'get-summary-model-credential-status') data = {configured:{}};
                  respond({ok:true,data});
                }}
              };
            ''')
            page.goto((root / 'app.html').as_uri(), wait_until='domcontentloaded')
            button = page.locator('#author-support-button')
            popup = page.locator('#author-support-popover')
            button.hover()
            popup.wait_for(state='visible')
            self.assertEqual(button.get_attribute('aria-expanded'), 'true')
            self.assertEqual(popup.locator('.author-support-copy p').all_text_contents(), [
                '插件制作不易',
                '如果好用，感谢各位金主爹妈打赏助力回血',
            ])
            self.assertAlmostEqual(popup.locator('img').bounding_box()['width'], 280, delta=1)
            popup.locator('img').hover()
            page.wait_for_timeout(300)
            self.assertTrue(popup.is_visible(), 'Moving into the QR popup must not close it')
            page.locator('#route-title').hover()
            popup.wait_for(state='hidden')
            button.click()
            page.locator('#route-title').hover()
            page.wait_for_timeout(300)
            self.assertTrue(popup.is_visible(), 'A clicked popup stays open for scanning')
            popup.get_by_role('button',name='放大作者赞赏码').click()
            large = page.locator('#author-support-image-dialog')
            large.wait_for(state='visible')
            self.assertTrue(large.locator('img').evaluate('img => img.complete && img.naturalWidth > 1000'))
            page.keyboard.press('Escape')
            large.wait_for(state='hidden')
            button.click()
            page.keyboard.press('Escape')
            popup.wait_for(state='hidden')
            button.click()
            page.locator('#route-title').click()
            popup.wait_for(state='hidden')
            button.focus()
            popup.wait_for(state='visible')
            page.keyboard.press('Escape')
            popup.wait_for(state='hidden')
            page.locator('[data-route="settings"]').click()
            page.get_by_role('tab',name='支持作者').click()
            support = page.locator('[data-settings-panel="support"]')
            self.assertEqual(support.locator('.author-support-copy p').all_text_contents(), [
                '插件制作不易',
                '开发维护已报废n个周额度，上架也需要注册费且流程较为繁琐',
                '如果好用，感谢各位金主爹妈打赏助力回血',
            ])
            self.assertFalse(page.locator('.settings-save').is_visible())
            self.assertAlmostEqual(support.locator('img').bounding_box()['width'], 360, delta=1)
            support.get_by_role('button',name='放大作者赞赏码').click()
            large.wait_for(state='visible')
            large.get_by_role('button',name='关闭赞赏码大图').click()
            artifacts = root / 'output' / 'playwright'
            artifacts.mkdir(parents=True, exist_ok=True)
            for width in (1280, 480, 380):
                page.set_viewport_size({'width':width, 'height':900})
                page.mouse.move(10,700)
                page.keyboard.press('Escape')
                popup.wait_for(state='hidden')
                self.assertLessEqual(page.locator('.topbar-actions').bounding_box()['x'] + page.locator('.topbar-actions').bounding_box()['width'], width)
                image = support.locator('img').bounding_box()
                self.assertLessEqual(image['x'] + image['width'], width)
                page.screenshot(path=str(artifacts / f'author-support-settings-{width}.png'), full_page=True)
                button.click()
                popup.wait_for(state='visible')
                box = popup.bounding_box()
                self.assertLessEqual(popup.locator('img').bounding_box()['width'], 280)
                self.assertGreaterEqual(box['x'], 0)
                self.assertLessEqual(box['x'] + box['width'], width)
                self.assertLessEqual(box['y'] + box['height'], 900)
                page.screenshot(path=str(artifacts / f'author-support-popup-{width}.png'), full_page=True)
                page.keyboard.press('Escape')
            self.assertEqual(errors, [])
