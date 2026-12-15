import dataclasses
from contextlib import contextmanager
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from pathlib import Path
from urllib.parse import urlparse

TOOL_NAMES = {"doubao-cli": "豆包 CLI", "workbuddy": "WorkBuddy"}
IS_WINDOWS = sys.platform == "win32"
WORKBUDDY_AUDIO_UNAVAILABLE = "当前 WorkBuddy CLI 未开放音频转写，请在设置中更换转写工具。"


@dataclasses.dataclass
class Tool:
    command: list
    environment: dict
    application: Path = None


def doubao_tool():
    name = "doubao.exe" if IS_WINDOWS else "doubao"
    if IS_WINDOWS:
        parent = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local")
    else:
        parent = Path.home() / "Library/Application Support"
    bundled = parent / "doubao_cli/app/current" / name
    executable = str(bundled) if bundled.is_file() else shutil.which(name)
    if not executable and sys.platform == "darwin":
        executable = next(
            (str(path) for path in (Path("/opt/homebrew/bin/doubao"), Path("/usr/local/bin/doubao"))
             if path.is_file() and os.access(path, os.X_OK)),
            None,
        )
    if not executable:
        raise RuntimeError("请安装 Node.js，然后在终端运行 npm install -g @bytedance/doubao-cli")
    return Tool([executable], os.environ.copy())


def windows_workbuddy_apps():
    import winreg

    key_name = r"Software\Microsoft\Windows\CurrentVersion\Uninstall"
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        try:
            with winreg.OpenKey(hive, key_name) as uninstall:
                for index in range(winreg.QueryInfoKey(uninstall)[0]):
                    try:
                        with winreg.OpenKey(uninstall, winreg.EnumKey(uninstall, index)) as item:
                            name = winreg.QueryValueEx(item, "DisplayName")[0]
                            if not isinstance(name, str) or not name.startswith("WorkBuddy"):
                                continue
                            icon = winreg.QueryValueEx(item, "DisplayIcon")[0]
                    except OSError:
                        continue
                    if not isinstance(icon, str):
                        continue
                    path = Path(os.path.expandvars(icon.rsplit(",", 1)[0].strip('" ')))
                    if path.name.lower() == "workbuddy.exe":
                        yield path
        except OSError:
            continue


def workbuddy_tool():
    if IS_WINDOWS:
        apps = list(windows_workbuddy_apps())
        resources = (
            (path, path.parent / "resources/app.asar.unpacked") for path in apps
        )
    else:
        apps = [Path("/Applications/WorkBuddy.app"), Path.home() / "Applications/WorkBuddy.app"]
        resources = ((path, path / "Contents/Resources/app.asar.unpacked") for path in apps)

    for application, directory in resources:
        cli = directory / "cli"
        runner = cli / "bin/codebuddy"
        if not runner.is_file() or not (cli / "product.json").is_file():
            continue
        config = Path.home() / ".workbuddy"
        managed_node = config / "binaries/node/current" / ("node.exe" if IS_WINDOWS else "bin/node")
        if managed_node.is_file():
            executable = str(managed_node)
        else:
            executable = shutil.which("node")
        environment = os.environ.copy()
        environment.pop("CODEBUDDY_AUTH_TOKEN", None)
        if (cli / "dist/codebuddy-lite-wb.mjs").is_file():
            environment["CODEBUDDY_FORCE_LITE_WB_BUNDLE"] = "1"
        if not executable:
            electron = application if IS_WINDOWS else application / "Contents/MacOS/WorkBuddy"
            if not electron.is_file():
                continue
            executable = str(electron)
            environment["ELECTRON_RUN_AS_NODE"] = "1"
        environment.update({
            "ACC_PRODUCT_CONFIG_PATH": str(cli / "product.json"),
            "CODEBUDDY_CONFIG_DIR": str(config),
            "WORKBUDDY_CONFIG_DIR": str(config),
            "WORKBUDDY_DATA_FOLDER_NAME": config.name,
            "CODEBUDDY_HOST": "workbuddy-desktop",
            "CODEBUDDY_DISABLE_AUTO_MEMORY": "1",
            "CODEBUDDY_DISABLE_EXTENDED_PLUGIN_HOOKS": "1",
            "CODEBUDDY_SKIP_GIT_BASH_CHECK": "1",
            "DISABLE_AUTOUPDATER": "1",
        })
        return Tool([executable, str(runner)], environment, application)
    raise RuntimeError("请安装含命令行组件的 WorkBuddy 桌面版，然后在客户端登录")


def discover_tool(provider):
    if provider == "doubao-cli":
        return doubao_tool()
    if provider == "workbuddy":
        return workbuddy_tool()
    raise ValueError("未知的处理工具")


def tool_status():
    status = {}
    for provider in TOOL_NAMES:
        try:
            discover_tool(provider)
        except (OSError, RuntimeError) as error:
            status[provider] = {"available": False, "reason": str(error)}
        else:
            status[provider] = {"available": True, "reason": ""}
    return {"tools": status}


def launch_tool(provider):
    tool = discover_tool(provider)
    if provider == "workbuddy":
        if IS_WINDOWS:
            os.startfile(str(tool.application))
        else:
            subprocess.Popen(
                ["/usr/bin/open", str(tool.application)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
    elif IS_WINDOWS:
        os.startfile(tool.command[0], arguments="login", cwd=str(Path.home()))
    else:
        import shlex
        command = shlex.join([*tool.command, "login"])
        subprocess.Popen(
            ["/usr/bin/osascript", "-e",
             "on run argv\ntell application \"Terminal\"\nactivate\n"
             "do script item 1 of argv\nend tell\nend run", command],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    return {"provider": provider, "launched": True}


@contextmanager
def temporary_work_directory(prefix):
    directory = Path(tempfile.mkdtemp(prefix=prefix))
    try:
        yield directory
    finally:
        # A desktop client may hold a Windows directory handle after it closes a task.
        for delay in (0, 0.1, 0.2):
            if delay:
                time.sleep(delay)
            shutil.rmtree(directory, ignore_errors=True)
            if not directory.exists():
                break


def cli_result(output):
    try:
        result = json.loads(output)
    except ValueError as error:
        raise RuntimeError("工具没有返回有效的 JSON") from error
    if isinstance(result, list):
        result = next(
            (event for event in reversed(result) if isinstance(event, dict) and event.get("type") == "result"),
            None,
        )
    if not isinstance(result, dict) or result.get("is_error") or result.get("ok") is False:
        raise RuntimeError("工具报告任务失败")
    value = result.get("result")
    if isinstance(value, dict):
        value = next((value[key] for key in ("text", "response", "answer", "content") if value.get(key)), "")
    if not isinstance(value, str) or not value.strip():
        raise RuntimeError("工具没有返回结果文本")
    return value.strip()


def run_command(provider, tool, arguments, directory, *, prompt=None, timeout=600):
    name = TOOL_NAMES[provider]
    cwd = Path(tool.command[0]).resolve().parent if provider == "doubao-cli" else directory
    try:
        call = subprocess.run(
            [*tool.command, *arguments],
            input=prompt,
            stdin=subprocess.DEVNULL if prompt is None else None,
            cwd=str(cwd),
            env=tool.environment,
            timeout=timeout,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            creationflags=subprocess.CREATE_NO_WINDOW if IS_WINDOWS else 0,
        )
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(f"{name} 执行超时，请检查工具状态后重试") from error
    except OSError as error:
        raise RuntimeError(f"无法启动 {name}，请检查安装") from error
    if call.returncode or not call.stdout.strip():
        # Only classify the error. A provider may echo account identifiers or prompt data.
        output = (call.stdout + call.stderr).lower()
        if re.search(
            r"not logged in|not authenticated|unauthorized|请登录|未登录|未认证|login required|authentication required",
            output,
        ):
            if provider == "workbuddy":
                raise RuntimeError("WorkBuddy 命令行尚未登录，请登录后重试")
            raise RuntimeError(f"请先登录 {name}，然后重试")
    if call.returncode:
        raise RuntimeError(f"{name} 执行失败（退出码 {call.returncode}），请检查登录、积分和工具版本")
    return call.stdout


@contextmanager
def workbuddy_session(directory, timeout, *, audio=False):
    tool = discover_tool("workbuddy")
    arguments = [
        "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
        "--permission-mode", "dontAsk", "--tools", "AudioTranscribe,NoDefer(AudioTranscribe)" if audio else "",
        "--strict-mcp-config", "--no-session-persistence", "--setting-sources", "project",
        "--max-turns", "2",
    ]
    if audio:
        arguments.extend(["--allowedTools", "AudioTranscribe"])
        # The WorkBuddy bundle registers this tool but disables it by default in headless sessions.
        tool.environment["CODEBUDDY_AUDIO_TRANSCRIBE_ENABLED"] = "1"
        tool.environment["CODEBUDDY_HIGH_CREDIT_APPROVAL_ENABLED"] = "1"
    try:
        process = subprocess.Popen(
            [*tool.command, *arguments], cwd=str(directory), env=tool.environment,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            encoding="utf-8", errors="replace",
            creationflags=subprocess.CREATE_NO_WINDOW if IS_WINDOWS else 0,
        )
    except OSError as error:
        raise RuntimeError("无法启动 WorkBuddy CLI，请检查安装。") from error
    received = queue.Queue()

    def read_stdout():
        try:
            with process.stdout as source:
                for line in source:
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(event, dict):
                        received.put(event)
        finally:
            received.put(None)

    reader = threading.Thread(target=read_stdout, daemon=True)
    reader.start()
    deadline = time.monotonic() + timeout

    def send(event):
        try:
            process.stdin.write(json.dumps(event, ensure_ascii=False) + "\n")
            process.stdin.flush()
        except OSError as error:
            raise RuntimeError("WorkBuddy CLI 已退出，请检查客户端版本后重试。") from error

    def events():
        first_event = True
        while (remaining := deadline - time.monotonic()) > 0:
            try:
                event = received.get(timeout=min(remaining, 45) if first_event else remaining)
            except queue.Empty:
                break
            if event is None:
                raise RuntimeError("WorkBuddy CLI 已退出，请检查登录和客户端版本后重试。")
            first_event = False
            yield event
        raise RuntimeError("WorkBuddy CLI 操作超时，请检查登录或任务状态后重试。")

    try:
        yield send, events()
    finally:
        if process.poll() is None:
            process.kill()
        process.wait()
        process.stdin.close()
        reader.join(timeout=1)


def workbuddy_request(send, events, operation, **params):
    send({"type": "control_request", "request_id": operation, "request": {"subtype": operation, **params}})
    for event in events:
        response = event.get("response")
        if event.get("type") == "control_response" and isinstance(response, dict) and response.get("request_id") == operation:
            if response.get("subtype") != "success" or not isinstance(response.get("response"), dict):
                raise RuntimeError("当前 WorkBuddy CLI 版本不支持此操作，请检查客户端版本。")
            return response["response"]


def open_workbuddy_login(url):
    target = urlparse(str(url or ""))
    host = target.hostname or ""
    domains = ("workbuddy.cn", "codebuddy.cn", "codebuddy.ai", "tencent.com", "qq.com")
    if target.scheme != "https" or target.username or target.password or not any(
        host == domain or host.endswith("." + domain) for domain in domains
    ):
        raise RuntimeError("WorkBuddy CLI 未提供可识别的腾讯登录页面。")
    if not webbrowser.open(target.geturl()):
        raise RuntimeError("无法打开 WorkBuddy 登录页面，请检查默认浏览器。")


def login_workbuddy_cli():
    with temporary_work_directory("xiaoyuzhou-workbuddy-login-") as directory:
        with workbuddy_session(directory, 180) as (send, events):
            workbuddy_request(send, events, "initialize")
            methods = workbuddy_request(send, events, "get_auth_methods").get("authMethods") or []
            if not any(isinstance(method, dict) and method.get("id") == "workbuddy-desktop" for method in methods):
                raise RuntimeError("当前 WorkBuddy CLI 版本未提供 WorkBuddy 账号登录入口。")
            send({
                "type": "control_request", "request_id": "authenticate",
                "request": {"subtype": "authenticate", "methodId": "workbuddy-desktop"},
            })
            opened = False
            for event in events:
                request = event.get("request") or {}
                if event.get("type") == "control_request" and request.get("subtype") == "auth_url_callback" and not opened:
                    open_workbuddy_login((request.get("authState") or {}).get("authUrl"))
                    opened = True
                response = event.get("response") or {}
                if event.get("type") == "control_response" and response.get("request_id") == "authenticate":
                    if response.get("subtype") == "success" and (response.get("response") or {}).get("success") is True:
                        return {"provider": "workbuddy", "authenticated": True}
                    raise RuntimeError("WorkBuddy CLI 登录未完成，请重新登录。")


def workbuddy_tool_text(event, call_id):
    if event.get("type") != "user" or not call_id:
        return None
    for part in (event.get("message") or {}).get("content") or []:
        if not isinstance(part, dict) or part.get("type") != "tool_result" or part.get("tool_use_id") != call_id:
            continue
        if part.get("is_error"):
            raise RuntimeError("WorkBuddy CLI 音频转写失败，请检查账号权限、积分或音频格式。")
        content = part.get("content")
        blocks = [{"text": content}] if isinstance(content, str) else content or []
        for block in blocks:
            try:
                result = json.loads(block["text"])
            except (KeyError, TypeError, ValueError):
                continue
            if isinstance(result, dict) and result.get("type") == "audio_transcribe_tool_result":
                text = result.get("text")
                if result.get("status") == "completed" and isinstance(text, str) and text.strip():
                    return text.strip()
    return None


def workbuddy_prompt(directory, prompt, *, timeout, audio=None):
    with workbuddy_session(directory, timeout, audio=audio is not None) as (send, events):
        hooks = {"PreToolUse": [{"hookCallbackIds": ["podcast-audio"]}]}
        account = workbuddy_request(send, events, "initialize", hooks=hooks)
        if "account" in account and not account["account"]:
            raise RuntimeError("WorkBuddy CLI 尚未登录，请在设置中登录后重试。")
        send({"type": "user", "message": {"role": "user", "content": prompt}})
        call_id = None
        for event in events:
            if audio is not None and event.get("type") == "system" and event.get("subtype") == "init":
                if "AudioTranscribe" not in (event.get("tools") or []):
                    raise RuntimeError(WORKBUDDY_AUDIO_UNAVAILABLE)
            request = event.get("request") or {}
            if audio is not None and event.get("type") == "control_request" and request.get("subtype") == "can_use_tool":
                raise RuntimeError("WorkBuddy CLI 要求交互授权，请在设置中更换转写工具。")
            if event.get("type") == "control_request" and request.get("subtype") == "hook_callback":
                data = request.get("input") or {}
                tool_input = data.get("tool_input") or {}
                requested = tool_input.get("filePath")
                allowed = (
                    audio is not None and request.get("callback_id") == "podcast-audio"
                    and data.get("tool_name") == "AudioTranscribe" and isinstance(requested, str)
                    and requested in {str(audio), audio.name} and call_id is None
                )
                if allowed:
                    call_id = request.get("tool_use_id") or data.get("tool_use_id")
                response = {} if call_id and allowed else {"decision": "block", "reason": "Only the selected episode audio is allowed."}
                send({"type": "control_response", "response": {
                    "subtype": "success", "request_id": event.get("request_id"), "response": response,
                }})
            if audio is not None:
                text = workbuddy_tool_text(event, call_id)
                if text:
                    return text
            if event.get("type") != "result":
                continue
            if audio is not None and event.get("permission_denials"):
                raise RuntimeError("WorkBuddy CLI 拒绝了音频转写或要求交互授权，请在设置中更换转写工具。")
            if event.get("is_error") or str(event.get("subtype", "")).startswith("error"):
                detail = json.dumps(event, ensure_ascii=False).lower()
                if re.search(r"authentication required|authentication failed|unauthorized|\b401\b", detail):
                    raise RuntimeError("WorkBuddy CLI 认证失败，请在设置中重新登录。")
                raise RuntimeError("WorkBuddy CLI 执行失败，请检查账号、模型和积分后重试。")
            if audio is not None:
                raise RuntimeError("WorkBuddy CLI 未返回实际音频识别结果，请在设置中更换转写工具。")
            return cli_result(json.dumps(event))


def transcribe_workbuddy_audio(directory, audio):
    audio = audio.resolve()
    prompt = (
        f"请使用 AudioTranscribe 工具逐字转写当前任务的音频 {json.dumps(str(audio), ensure_ascii=False)}。"
        "仅调用该工具一次，使用提供的实际文件路径。不要根据文件名生成文字，也不要总结。"
    )
    return workbuddy_prompt(directory, prompt, timeout=4 * 60 * 60, audio=audio)


def ask_tool(provider, directory, prompt, *, timeout=600, audio=False):
    if provider == "workbuddy":
        return workbuddy_prompt(directory, prompt, timeout=timeout)
    tool = discover_tool(provider)
    arguments = [
        "-C", str(directory), "-p", "-", "--output-format", "json",
        "--permission-mode", "ask_risky" if audio else "ask_always",
    ]
    return cli_result(run_command(provider, tool, arguments, directory, prompt=prompt, timeout=timeout))


def test_tool(provider):
    tool = discover_tool(provider)
    if provider == "doubao-cli":
        status = run_command(provider, tool, ["auth", "status", "--verify"], None, timeout=45)
        if "账号已通过验证" not in status:
            raise RuntimeError("豆包 CLI 未通过账号验证，请重新登录")
    else:
        with temporary_work_directory("xiaoyuzhou-tool-test-") as directory:
            response = ask_tool(provider, directory, "这是连接测试，请只回复 OK。", timeout=60)
            if response.strip().lower().rstrip(".。") != "ok":
                raise RuntimeError("WorkBuddy 没有返回预期的连接测试结果")
    return {"provider": provider, "connected": True}
