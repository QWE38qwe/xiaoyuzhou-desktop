import json
import unittest
from pathlib import Path
from playwright.sync_api import sync_playwright


class SettingsLibraryTests(unittest.TestCase):
    def test_libraries_edit_order_delete_and_reopen(self):
        root = Path(__file__).resolve().parents[1]
        settings = {
            'asrProvider': 'qwen', 'processingMode': 'separate',
            'transcriptionTool': 'custom', 'summaryTool': 'custom',
            'qwenAsrEndpoint': 'https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription',
            'qwenAsrModel': 'kept-asr', 'localQwenModel': 'Qwen/Qwen3-ASR-0.6B',
            'summaryModels': [{'id': 'kept-model', 'provider': 'deepseek', 'name': '旧总结',
                               'endpoint': 'https://api.deepseek.com/chat/completions', 'model': 'saved-model', 'enabled': True},
                              {'id': 'summary-qwen', 'provider': 'qwen', 'name': 'Qwen',
                               'endpoint': 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', 'model': 'qwen-plus', 'enabled':False}],
            'summaryPromptVersions': [{'id': 'builtin-test', 'name': '内置模板', 'version': '1', 'content': '原始正文', 'builtin': True}],
            'activeSummaryPromptId': 'builtin-test'
        }
        with sync_playwright() as p, p.chromium.launch() as browser:
            page = browser.new_page(offline=True)
            page.set_default_timeout(5000)
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.add_init_script('''
              globalThis.chrome = {
                storage: {onChanged: {addListener() {}}},
                runtime: {sendMessage(message, respond) {
                  const saved = JSON.parse(localStorage.getItem('fixture-settings') || 'null') || FIXTURE;
                  let data = {};
                  if (message.type === 'get-settings') data = saved;
                  if (message.type === 'update-settings') {
                    data = {...saved, ...message.settings};
                    localStorage.setItem('fixture-settings', JSON.stringify(data));
                  }
                  if (message.type === 'get-native-host-status') data = {available:false, platform:'windows',localQwen:{supported:false}};
                  if (message.type === 'get-playback-queue') data = [];
                  if (message.type === 'get-summary-model-credential-status') data = {configured:{'kept-model':true}};
                  if (message.type === 'api') data = [];
                  respond({ok:true,data});
                }}
              };
            '''.replace('FIXTURE', json.dumps(settings)))
            page.goto((root / 'app.html').as_uri(), wait_until='domcontentloaded')
            page.locator('[data-route="settings"]').click()
            page.get_by_role('tab', name='转写与总结').click()
            page.locator('#processing-library').wait_for()
            self.assertTrue(page.locator('#proofread').is_visible())
            self.assertTrue(page.locator('#proofread').is_checked())
            self.assertEqual(page.locator('#choose-summary-transcript').count(), 0)
            self.assertEqual(page.locator('[data-stage="summary"] article').count(), 1)
            self.assertEqual(page.evaluate('state.settings.summaryModels.length'), 2)
            for width in (1280, 850, 480):
                page.set_viewport_size({'width': width, 'height': 900})
                self.assertFalse(page.locator('.processing-mode').is_visible())
                self.assertFalse(page.locator('#custom-asr-settings').is_visible())
                for row in page.locator('.processing-library-row').all():
                    box = row.bounding_box()
                    self.assertLessEqual(box['x'] + box['width'], width)
            page.set_viewport_size({'width':1280, 'height':900})
            artifacts = root / 'output' / 'playwright'
            artifacts.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(artifacts / 'settings-desktop.png'), full_page=True)
            page.set_viewport_size({'width':480, 'height':900})
            page.screenshot(path=str(artifacts / 'settings-narrow.png'), full_page=True)
            page.set_viewport_size({'width':1280, 'height':900})
            asr = page.locator('[data-stage="asr"]')
            asr.get_by_role('button', name='＋ 添加').click()
            page.locator('#profile-name').fill('备用 Qwen')
            page.locator('#profile-provider').select_option('qwen')
            page.locator('#processing-profile-form').get_by_role('button', name='完成').click()
            page.locator('#processing-profile-dialog').wait_for(state='hidden')
            self.assertEqual(asr.locator('article').count(), 2)
            asr.locator('article').nth(1).get_by_role('button', name='上移').click()
            page.wait_for_function("state.settings.asrProfiles?.[0].name === '备用 Qwen'")
            self.assertEqual(asr.locator('article').nth(1).get_by_role('button',name='当前使用').count(),1)
            asr.locator('article').first.get_by_role('button',name='设为默认').click()
            page.wait_for_function("state.settings.activeAsrCredentialId?.startsWith('asr-')")
            summary = page.locator('[data-stage="summary"]')
            summary.get_by_role('button', name='＋ 添加').click()
            page.locator('#profile-name').fill('备用 WorkBuddy')
            page.locator('#profile-provider').select_option('workbuddy')
            page.locator('#processing-profile-form').get_by_role('button',name='完成').click()
            page.locator('#processing-profile-dialog').wait_for(state='hidden')
            self.assertEqual(page.evaluate('state.settings.summaryTool'), 'custom')
            backup = summary.locator('article').filter(has_text='备用 WorkBuddy')
            backup.get_by_role('button',name='设为默认').click()
            page.wait_for_function("state.settings.summaryTool === 'workbuddy'")
            backup.get_by_role('button',name='下移').click()
            page.wait_for_function("state.settings.summaryEntryOrder?.length === 2")
            self.assertEqual(page.evaluate('state.settings.summaryTool'), 'workbuddy')
            page.locator('#prompt-library').get_by_role('button', name='编辑', exact=True).click()
            page.locator('#summary-prompt-content').fill('修改后的内置正文')
            page.get_by_role('button', name='保存模板', exact=True).click()
            page.wait_for_function("state.settings.summaryPromptVersions[0].content === '修改后的内置正文'")
            page.on('dialog', lambda d: d.accept())
            page.locator('#prompt-library').get_by_role('button', name='删除', exact=True).click()
            page.wait_for_function('state.settings.summaryPromptVersions.length === 0')
            page.reload(wait_until='domcontentloaded')
            page.locator('[data-route="settings"]').click()
            self.assertEqual(page.locator('#active-summary-prompt-select option').count(),0)
            self.assertEqual(page.locator('[data-stage="asr"] article').count(),2)
            self.assertEqual(errors, [])
