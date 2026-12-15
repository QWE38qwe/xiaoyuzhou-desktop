import io
import json
import tempfile
import time
import unittest
import wave
from pathlib import Path
from unittest import mock

import native_host
import processing_tools


def workbuddy_response(request_id, response):
    return {"type": "control_response", "response": {
        "request_id": request_id, "subtype": "success", "response": response,
    }}


class ProcessingToolTests(unittest.TestCase):
    @unittest.skipUnless(native_host.IS_WINDOWS, "requires Windows DPAPI")
    def test_windows_summary_credential_round_trip(self):
        value = "合成凭据🔑"
        with tempfile.TemporaryDirectory() as temporary:
            store = Path(temporary) / "credentials.dpapi.json"
            with mock.patch.object(native_host, "WINDOWS_CREDENTIALS_PATH", store), \
                 mock.patch.object(native_host, "CREDENTIALS_PATH", store.with_name("legacy.json")), \
                 mock.patch.object(native_host, "call_summary_api") as call:
                native_host.handle_message({
                    "action": "save_summary_model_credential", "modelId": "test-model-id", "apiKey": value,
                })
                self.assertNotIn("test-model-id", store.read_text(encoding="utf-8"))
                self.assertEqual(native_host.test_summary_model({
                    "provider": "qwen", "endpoint": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                    "model": "qwen4-max", "credentialId": "test-model-id",
                }), {"connected": True})
                self.assertEqual(call.call_args.args[3], value)

    def test_workbuddy_windows_discovers_lite_bundle(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            application = root / "WorkBuddy.exe"
            cli = root / "resources/app.asar.unpacked/cli"
            runner = cli / "bin/codebuddy"
            runner.parent.mkdir(parents=True)
            runner.touch()
            (cli / "product.json").touch()
            bundle = cli / "dist/codebuddy-lite-wb.mjs"
            bundle.parent.mkdir()
            bundle.touch()
            with mock.patch.object(processing_tools, "IS_WINDOWS", True), \
                 mock.patch.object(processing_tools, "windows_workbuddy_apps", return_value=[application]), \
                 mock.patch.object(processing_tools.Path, "home", return_value=root), \
                 mock.patch.object(processing_tools.shutil, "which", return_value="node.exe"):
                tool = processing_tools.workbuddy_tool()
            self.assertEqual(tool.command, ["node.exe", str(runner)])
            self.assertEqual(tool.environment["CODEBUDDY_FORCE_LITE_WB_BUNDLE"], "1")

    def test_workbuddy_reports_login_needed_when_cli_exits_zero(self):
        tool = processing_tools.Tool(["tested-binary"], {})
        completed = mock.Mock(returncode=0, stdout="", stderr="Authentication required. Please use /login.")
        with mock.patch.object(processing_tools.subprocess, "run", return_value=completed):
            with self.assertRaisesRegex(RuntimeError, "WorkBuddy 命令行尚未登录"):
                processing_tools.run_command("workbuddy", tool, ["-p"], ".", prompt="OK")

    def test_workbuddy_enables_the_direct_audio_tool_only_for_transcription(self):
        for audio in (True, False):
            with self.subTest(audio=audio):
                tool = processing_tools.Tool(["tested-binary"], {})
                with mock.patch.object(processing_tools, "discover_tool", return_value=tool), \
                     mock.patch.object(processing_tools.subprocess, "Popen") as popen:
                    popen.return_value.stdout = io.StringIO()
                    popen.return_value.stdin = io.StringIO()
                    with processing_tools.workbuddy_session(".", 1, audio=audio):
                        pass
                arguments = popen.call_args.args[0]
                environment = popen.call_args.kwargs["env"]
                enabled_tools = arguments[arguments.index("--tools") + 1]
                if audio:
                    self.assertEqual(enabled_tools, "AudioTranscribe,NoDefer(AudioTranscribe)")
                    self.assertEqual(environment["CODEBUDDY_AUDIO_TRANSCRIBE_ENABLED"], "1")
                    self.assertEqual(environment["CODEBUDDY_HIGH_CREDIT_APPROVAL_ENABLED"], "1")
                    self.assertEqual(arguments[arguments.index("--allowedTools") + 1], "AudioTranscribe")
                else:
                    self.assertEqual(enabled_tools, "")
                    self.assertNotIn("CODEBUDDY_AUDIO_TRANSCRIBE_ENABLED", environment)

    def test_supports_both_cli_json_result_formats(self):
        self.assertEqual(processing_tools.cli_result(
            '{"type":"result","is_error":false,"result":{"type":"text","content":"你好"}}'
        ), "你好")
        self.assertEqual(processing_tools.cli_result(
            '[{"type":"result","result":"草稿"},{"type":"assistant"},'
            '{"type":"result","subtype":"success","is_error":false,"result":"你好"}]'
        ), "你好")
        with self.assertRaises(RuntimeError):
            processing_tools.cli_result('{"type":"result","is_error":true,"result":"failure"}')

    def test_cli_uses_stdin_for_podcast_text(self):
        tool = processing_tools.Tool(["tested-binary"], {})
        prompt = "例：\n" + ("测试文本" * 8192)
        with mock.patch.object(processing_tools, "discover_tool", return_value=tool), \
             mock.patch.object(processing_tools, "run_command", return_value='{"result":"正文"}') as run:
            self.assertEqual(processing_tools.ask_tool("doubao-cli", ".", prompt), "正文")
            self.assertNotIn(prompt, run.call_args.args[2])
            self.assertEqual(run.call_args.kwargs["prompt"], prompt)
        with mock.patch.object(processing_tools, "workbuddy_session") as session:
            send = mock.Mock()
            session.return_value.__enter__.return_value = send, iter([
                workbuddy_response("initialize", {"account": {"signedIn": True}}),
                {"type": "result", "subtype": "success", "result": "正文"},
            ])
            self.assertEqual(processing_tools.ask_tool("workbuddy", ".", prompt), "正文")
            self.assertEqual(send.call_args.args[0]["message"]["content"], prompt)

    def test_workbuddy_cli_login_opens_provider_page_and_returns_status_only(self):
        url = "https://www.workbuddy.cn/login?state=synthetic"
        with mock.patch.object(processing_tools, "workbuddy_session") as session, \
             mock.patch.object(processing_tools.webbrowser, "open", return_value=True) as browser:
            send = mock.Mock()
            session.return_value.__enter__.return_value = send, iter([
                workbuddy_response("initialize", {}),
                workbuddy_response("get_auth_methods", {"authMethods": [{"id": "workbuddy-desktop"}]}),
                {"type": "control_request", "request": {"subtype": "auth_url_callback", "authState": {"authUrl": url}}},
                workbuddy_response("authenticate", {"success": True, "userinfo": {"token": "synthetic-only"}}),
            ])
            self.assertEqual(native_host.handle_message({"action": "login_workbuddy_cli"}), {
                "provider": "workbuddy", "authenticated": True,
            })
            self.assertEqual(send.call_args.args[0]["request"]["methodId"], "workbuddy-desktop")
            browser.assert_called_once_with(url)

    def test_workbuddy_reported_audio_requires_a_matching_completed_tool_call(self):
        audio = Path("audio.wav").resolve()
        def callback(filename, call_id):
            return {"type": "control_request", "request_id": f"hook-{call_id}", "request": {
                "subtype": "hook_callback", "callback_id": "podcast-audio", "tool_use_id": call_id,
                "input": {"tool_name": "AudioTranscribe", "tool_input": {"filePath": filename}},
            }}

        def result(call_id, text):
            return {"type": "user", "message": {"content": [{
                "type": "tool_result", "tool_use_id": call_id,
                "content": json.dumps({"type": "audio_transcribe_tool_result", "status": "completed", "text": text}),
            }]}}

        with mock.patch.object(processing_tools, "workbuddy_session") as session:
            send = mock.Mock()
            session.return_value.__enter__.return_value = send, iter([
                workbuddy_response("initialize", {"account": {"signedIn": True}}),
                {"type": "system", "subtype": "init", "tools": ["AudioTranscribe"]},
                callback("unrelated.wav", "wrong"), result("wrong", "不应保存"),
                callback(str(audio), "right"), result("right", "实际合成识别结果"),
            ])
            self.assertEqual(processing_tools.transcribe_workbuddy_audio(".", audio), "实际合成识别结果")
            sent = [call.args[0] for call in send.call_args_list]
            self.assertEqual(sent[2]["response"]["response"]["decision"], "block")
            self.assertEqual(sent[3]["response"]["response"], {})

    def test_workbuddy_unavailable_audio_and_chat_text_fail_without_export(self):
        for tools, error in (([], "未开放音频转写"), (["AudioTranscribe"], "未返回实际音频识别结果")):
            with self.subTest(tools=tools), mock.patch.object(processing_tools, "workbuddy_session") as session:
                session.return_value.__enter__.return_value = mock.Mock(), iter([
                    workbuddy_response("initialize", {"account": {"signedIn": True}}),
                    {"type": "system", "subtype": "init", "tools": tools},
                    {"type": "result", "subtype": "success", "result": "不能用聊天回复冒充转写"},
                ])
                with self.assertRaisesRegex(RuntimeError, error):
                    processing_tools.transcribe_workbuddy_audio(".", Path("audio.wav"))

    def test_doubao_cli_requires_segment_output_from_the_work_directory(self):
        def acquire_audio(message, directory):
            path = directory / "audio.wav"
            path.write_bytes(b"synthetic-data")
            return path

        def doubao(provider, directory, prompt, **options):
            self.assertEqual(provider, "doubao-cli")
            self.assertIn("MediaKit", prompt)
            self.assertIn("audio.wav", prompt)
            (directory / "transcript.json").write_text(
                '{"segments":[{"start":0.8,"end":1.6,"text":"合成测试"}]}', encoding="utf-8"
            )
            return "OK"

        with mock.patch.object(native_host, "acquire_audio", side_effect=acquire_audio), \
             mock.patch.object(processing_tools, "ask_tool", side_effect=doubao):
            result = native_host.transcribe_doubao_cli({})
        self.assertEqual(result["text"], "合成测试")
        self.assertEqual(result["segments"][0]["start"], 0.8)

        with mock.patch.object(native_host, "acquire_audio", side_effect=acquire_audio), \
             mock.patch.object(processing_tools, "ask_tool", return_value="This is not an ASR result"):
            with self.assertRaisesRegex(RuntimeError, "未写回"):
                native_host.transcribe_doubao_cli({})

    def test_workbuddy_cli_exports_without_desktop_handoff(self):
        with tempfile.TemporaryDirectory() as temporary:
            with mock.patch.object(native_host, "acquire_audio", side_effect=lambda event, directory: directory / "audio.wav"), \
                 mock.patch.object(processing_tools, "discover_tool"), \
                 mock.patch.object(processing_tools, "transcribe_workbuddy_audio", return_value="这是合成样本。") as transcribe, \
                 mock.patch.object(native_host, "write_native_job") as write_state:
                result = native_host.transcribe_remote({
                    "provider": "workbuddy", "baseName": "合成播客", "transcriptDirectory": temporary,
                })
            self.assertIn("这是合成样本。", Path(result["markdown"]).read_text(encoding="utf-8"))
            directory, audio = transcribe.call_args.args
            self.assertEqual(audio, directory / "audio.wav")
            self.assertFalse(directory.exists())
            write_state.assert_not_called()

    def test_custom_asr_uploads_real_file_bytes_as_multipart(self):
        def custom_request(request, timeout, label):
            body = b"".join(request.data)
            self.assertIn(b'name="model"\r\n\r\nwhisper-1', body)
            self.assertIn(b'filename="audio.wav"', body)
            self.assertIn(b"synthetic-audio", body)
            self.assertEqual(int(request.get_header("Content-length")), len(body))
            self.assertEqual(request.full_url, "https://example.invalid/v1/audio/transcriptions")
            return {"text": "合成音频", "segments": [{"text": "音频", "start": 2, "end": 3}]}, {}

        with tempfile.TemporaryDirectory() as temporary:
            audio = Path(temporary) / "audio.wav"
            audio.write_bytes(b"synthetic-audio")
            with mock.patch.object(native_host, "custom_asr_key", return_value="test-placeholder"), \
                 mock.patch.object(native_host, "acquire_audio", return_value=audio), \
                 mock.patch.object(native_host, "custom_api_request", side_effect=custom_request):
                result = native_host.transcribe_custom({
                    "endpoint": "https://example.invalid/v1", "model": "whisper-1",
                })
        self.assertEqual(result["segments"], [{"text": "音频", "start": 2.0, "end": 3.0}])

    def test_custom_summary_reuses_asr_credential_and_preserves_endpoint(self):
        with mock.patch.object(native_host, "custom_asr_key", return_value="test-placeholder"), \
             mock.patch.object(native_host, "load_credentials") as load:
            key = native_host.summary_request_key(
                {"reuseAsrConnection": True}, "custom", "", "unused-placeholder",
            )
        load.assert_not_called()
        self.assertEqual(key, "test-placeholder")
        self.assertEqual(
            native_host.validate_summary_endpoint("https://example.invalid/openai/v1", "custom"),
            "https://example.invalid/openai/v1/chat/completions",
        )
        with self.assertRaises(ValueError):
            native_host.validate_custom_endpoint("http://example.invalid", "audio/transcriptions")

    def test_custom_asr_connection_sends_only_generated_silence(self):
        request = {
            "action": "test_custom_asr", "endpoint": "https://example.invalid/v1",
            "model": "asr-example", "apiKey": "temporary-placeholder",
        }

        def custom_request(payload, timeout, label):
            self.assertEqual(payload.get_header("Authorization"), "Bearer temporary-placeholder")
            self.assertEqual(timeout, 45)
            prefix, audio, _ = payload.data
            self.assertIn(b'filename="connection-test.wav"', prefix)
            with wave.open(io.BytesIO(audio), "rb") as sample:
                self.assertEqual(sample.getframerate(), 16_000)
                self.assertEqual(sample.getnframes(), 16_000)
                self.assertEqual(sample.readframes(16_000), bytes(32_000))
            return {"text": ""}, {}

        with mock.patch.object(native_host, "custom_asr_key") as stored, \
             mock.patch.object(native_host, "custom_api_request", side_effect=custom_request):
            self.assertEqual(native_host.handle_message(request), {"connected": True})
            stored.assert_not_called()
        with mock.patch.object(native_host, "custom_api_request", return_value=({"err": "unsupported"}, {})):
            with self.assertRaisesRegex(RuntimeError, "转写格式"):
                native_host.handle_message(request)

    def test_background_job_start_is_idempotent_and_stores_no_request(self):
        with tempfile.TemporaryDirectory() as temporary:
            with mock.patch.object(native_host, "JOB_STORE", Path(temporary)), \
                 mock.patch.object(native_host.subprocess, "Popen") as popen:
                popen.return_value.stdin = io.BytesIO()
                job_id = "synthetic-native-job"
                request = {"action": "summarize_transcript", "prompt": "sensitive synthetic prompt"}
                self.assertEqual(native_host.get_native_job(job_id)["status"], "missing")
                self.assertEqual(native_host.start_native_job(job_id, request)["status"], "running")
                self.assertEqual(native_host.start_native_job(job_id, request)["status"], "running")
                popen.assert_called_once()
                state_path = Path(temporary) / job_id / "state.json"
                state = json.loads(state_path.read_text(encoding="utf8"))
                self.assertEqual(state["status"], "running")
                self.assertNotIn("sensitive synthetic prompt", json.dumps(state))

    def test_reused_pid_does_not_keep_a_stale_job_running(self):
        job_id = "synthetic-crashed-job"
        with tempfile.TemporaryDirectory() as temporary:
            with mock.patch.object(native_host, "JOB_STORE", Path(temporary)), \
                 mock.patch.object(native_host, "native_job_process_identity", return_value=202):
                native_host.native_job_directory(job_id).mkdir()
                native_host.write_native_job(job_id, {
                    "jobId": job_id, "status": "running", "pid": 101, "processIdentity": 100,
                })
                self.assertEqual(native_host.get_native_job(job_id)["status"], "failed")

    def test_workbuddy_handoff_can_be_cancelled(self):
        job_id = "synthetic-cancelled-job"
        with tempfile.TemporaryDirectory() as temporary:
            with mock.patch.object(native_host, "JOB_STORE", Path(temporary)):
                native_host.native_job_directory(job_id).mkdir()
                native_host.write_native_job(job_id, {
                    "status": "running", "startedAt": time.time(), "handoff": {"provider": "workbuddy"},
                })
                self.assertEqual(native_host.cancel_native_job(job_id)["status"], "cancelled")

    def test_workbuddy_import_feeds_the_waiting_job(self):
        job_id = "synthetic-workbuddy-import"
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            exported = root / "播客原文.md"
            request = {"action": "import_workbuddy_transcript", "jobId": job_id}
            with mock.patch.object(native_host, "JOB_STORE", root), \
                 mock.patch.object(native_host, "choose_markdown_file", return_value=str(exported)):
                directory = native_host.native_job_directory(job_id)
                directory.mkdir()
                destination = directory / "transcript.md"
                native_host.write_native_job(job_id, {
                    "status": "running", "startedAt": time.time(),
                    "handoff": {"provider": "workbuddy", "directory": str(directory)},
                })
                exported.write_bytes(b"\xff")
                with self.assertRaisesRegex(RuntimeError, "UTF-8"):
                    native_host.handle_message(request)
                self.assertFalse(destination.exists())
                exported.write_text("# 转写\n\n导入的合成样本。", encoding="utf-8-sig")
                self.assertEqual(native_host.handle_message(request), {"imported": True})
                self.assertEqual(destination.read_bytes(), exported.read_bytes())
            self.assertTrue(exported.is_file())

    def test_workbuddy_summary_writes_markdown_from_existing_transcript(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            transcript = directory / "合成播客.md"
            transcript.write_text("# 合成播客\n\n本期介绍种植番茄。", encoding="utf-8")
            with mock.patch.object(processing_tools, "ask_tool", return_value="- 节目介绍了种植番茄。") as ask, \
                 mock.patch.object(native_host, "load_credentials") as load:
                output = native_host.summarize_remote({
                    "provider": "workbuddy",
                    "prompt": "为 {{title}} 生成摘要",
                    "transcriptPath": str(transcript),
                    "transcriptDirectory": str(directory),
                })
            load.assert_not_called()
            self.assertEqual(ask.call_args.args[0], "workbuddy")
            self.assertIn("为 合成播客 生成摘要", ask.call_args.args[2])
            self.assertIn("本期介绍种植番茄", ask.call_args.args[2])
            self.assertEqual(Path(output["markdown"]).read_text(encoding="utf-8"),
                             "# 合成播客｜AI 总结\n\n- 节目介绍了种植番茄。\n")


if __name__ == "__main__":
    unittest.main()
