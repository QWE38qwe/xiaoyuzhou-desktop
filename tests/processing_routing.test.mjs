import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const transcriptPath = "D:/transcripts/example.md";
const episode = { episodeId: "a", episodeTitle: "单集 A", url: "https://media.xyzcdn.net/a.mp3", filename: "a.mp3" };

function harness({ settings, backend, fetch, cookies, legacyHost = false } = {}) {
  const state = backend || { stored: {}, requests: [], nativeJobs: new Map(), sequence: 0 };
  if (settings) state.stored.xyzSettings = structuredClone(settings);
  const listener = { addListener() {} };
  const local = {
    async get(key) {
      const keys = Array.isArray(key) ? key : [key];
      return Object.fromEntries(keys.filter((name) => Object.hasOwn(state.stored, name))
        .map((name) => [name, structuredClone(state.stored[name])]));
    },
    async set(values) { Object.assign(state.stored, structuredClone(values)); },
    async remove(key) { delete state.stored[key]; }
  };
  let onInstalled;
  const context = vm.createContext({
    URL,
    fetch,
    crypto: { randomUUID: () => `test-job-id-${++state.sequence}`.padEnd(20, "0") },
    chrome: {
      action: { onClicked: listener },
      alarms: { onAlarm: listener, clear: async () => true, create() {} },
      cookies: { getAll: async () => cookies || [] },
      runtime: {
        onInstalled: { addListener(callback) { onInstalled = callback; } },
        onMessage: listener,
        onStartup: listener,
        sendNativeMessage(_host, input, callback) {
          const request = structuredClone(input);
          state.requests.push(request);
          if (legacyHost && request.action === "start_native_job") {
            callback({ ok: false, error: "未知的本地助手操作" });
            return;
          }
          if (legacyHost && ["transcribe_remote", "summarize_transcript"].includes(request.action)) {
            callback({ ok: true, data: { markdown: transcriptPath } });
            return;
          }
          let data = {};
          if (request.action === "start_native_job") {
            data = state.nativeJobs.get(request.jobId) || { status: "running" };
            state.nativeJobs.set(request.jobId, data);
          } else if (request.action === "get_native_job") {
            data = state.nativeJobs.get(request.jobId) || { status: "missing" };
          } else if (request.action === "cancel_native_job") {
            data = { status: "cancelled" };
            state.nativeJobs.set(request.jobId, data);
          }
          callback({ ok: true, data });
        }
      },
      storage: { local, session: local },
      windows: { onBoundsChanged: listener, onRemoved: listener }
    }
  });
  vm.runInContext(source, context);
  return {
    state,
    install: (reason) => onInstalled({ reason }),
    send: (type, args = {}) => Promise.resolve(context.handleMessage({ type, ...args }))
      .then((data) => structuredClone(data)),
    requestApi: (args) => context.requestJson(args),
    started: () => state.requests.filter(({ action }) => action === "start_native_job")
  };
}

async function consent(h) {
  const { processingConsentScope } = await h.send("get-settings");
  const updated = await h.send("update-settings", {
    settings: { summaryConsentAccepted: true, summaryConsentScope: processingConsentScope }
  });
  assert.equal(updated.summaryConsentAccepted, true);
  return processingConsentScope;
}

test("queue mutations serialize across windows and persist only display fields", async () => {
  const h = harness();
  const update = (payload) => h.send("update-playback-queue", { payload });
  const add = (eid) => update({ action: "add", entry: {
    eid, title: eid, podcastTitle: "节目", url: "https://media.example/audio"
  } });
  const mutations = [
    add("A"), add("B"), add("C"), add("A"),
    update({ action: "up", eid: "C" }), update({ action: "remove", eid: "B" }),
    update({ action: "down", eid: "A" })
  ];
  const read = h.send("get-playback-queue");
  await Promise.all(mutations);
  assert.deepEqual(await read, [
    { eid: "C", title: "C", podcastTitle: "节目" },
    { eid: "A", title: "A", podcastTitle: "节目" }
  ]);
  const reopened = harness({ backend: h.state });
  assert.deepEqual(await reopened.send("get-playback-queue"), await read);
  await assert.rejects(update({ action: "invalid" }), /未知播放队列操作/);
  await add("D");
  assert.deepEqual((await h.send("get-playback-queue")).map(({ eid }) => eid), ["C", "A", "D"]);
});

test("public playback data is imported without overwriting saved queue items or progress", async () => {
  const h = harness();
  await h.send("update-playback-queue", { payload: { action: "add", entry: { eid: "A", title: "现有单集" } } });
  await h.send("save-playback-progress", { eid: "A", seconds: 25 });
  const legacy = {
    entries: [{ eid: "A", title: "旧标题" }, { eid: "B", title: "旧单集", podcastTitle: "节目", url: "discard" }],
    positions: [["A", 5], ["B", 10]]
  };
  await Promise.all([h.send("import-playback", legacy), h.send("import-playback", legacy)]);
  assert.deepEqual(await h.send("get-playback-queue"), [
    { eid: "A", title: "现有单集", podcastTitle: "" }, { eid: "B", title: "旧单集", podcastTitle: "节目" }
  ]);
  assert.equal(await h.send("get-playback-progress", { eid: "A" }), 25);
  assert.equal(await h.send("get-playback-progress", { eid: "B" }), 10);
});

test("0.5.11 settings retain model IDs, endpoints, prompts, paths and selection after repeated saves", async () => {
  const old = {
    asrProvider: "qwen", qwenAsrModel: "my-asr", qwenAsrEndpoint: "https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription",
    summarySettingsVersion: 5,
    summaryModels: [
      { id: "my-model", name: "我的总结", provider: "deepseek", endpoint: "https://api.deepseek.com/chat/completions", model: "saved-model", enabled: true },
      { id: "backup-model", name: "备用", provider: "qwen", endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions", model: "saved-qwen", enabled: false }
    ],
    summaryPromptVersions: [{ id: "custom-kept", name: "旧模板", version: "2", content: "旧内容", builtin: false }], activeSummaryPromptId: "custom-kept",
    transcriptDownloadPath: "D:/transcripts", audioDownloadPath: "D:/audio", summaryDownloadPath: "D:/summary"
  };
  const h = harness({ settings: old });
  await h.install("update");
  const migrated = await h.send("get-settings");
  await h.send("update-settings", { settings: migrated });
  const reopened = await harness({ backend: h.state }).send("get-settings");
  for (const key of Object.keys(old)) assert.deepEqual(reopened[key], old[key], key);
  assert.equal(reopened.activeSummaryModelId, "my-model");
  assert.equal(reopened.summaryTool, "custom");
  assert.ok(!h.state.requests.some(r => /credential/.test(r.action)));
});

test("explicit summary selection survives ordering and empty libraries stay empty", async () => {
  const h = harness({ settings: { asrProvider: "qwen", summarySettingsVersion: 5, summaryModels: [
    { id: "one", provider: "qwen", model: "qwen-one", enabled: true },
    { id: "two", provider: "deepseek", model: "deepseek-two", enabled: true }
  ] } });
  const original = await h.send("get-settings");
  await h.send("update-settings", { settings: { summaryModels: [...original.summaryModels].reverse() } });
  assert.equal((await h.send("get-settings")).activeSummaryModelId, "one");
  await h.send("update-settings", { settings: { summaryModels: [], summaryPromptVersions: [] } });
  const reopened = await harness({ backend: h.state }).send("get-settings");
  assert.deepEqual(reopened.summaryModels, []);
  assert.deepEqual(reopened.summaryPromptVersions, []);
  assert.equal(reopened.activeSummaryPromptId, "");
});

test("legacy helper continues the existing API transcription and summary calls", async () => {
  const h = harness({ legacyHost: true, settings: { asrProvider: "qwen" } });
  const scope = await consent(h);
  assert.equal((await h.send("transcribe-audio", { payload: episode })).status, "succeeded");
  assert.equal((await h.send("summarize-transcript", { payload: { transcriptPath, consentScope: scope } })).status, "succeeded");
  assert.deepEqual(h.state.requests.filter(r => ["transcribe_remote","summarize_transcript"].includes(r.action)).map(r => r.provider), ["qwen","qwen"]);
});

test("playback positions persist independently and finishing clears only that episode", async () => {
  const h = harness();
  await Promise.all([
    h.send("save-playback-progress", { eid: "A", seconds: 121 }),
    h.send("save-playback-progress", { eid: "B", seconds: 32 })
  ]);
  await h.send("save-playback-progress", { eid: "A", seconds: 0 });
  const reopened = harness({ backend: h.state });
  assert.equal(await reopened.send("get-playback-progress", { eid: "A" }), 0);
  assert.equal(await reopened.send("get-playback-progress", { eid: "B" }), 32);
  assert.deepEqual(h.state.stored, { "xyzPlaybackProgress:B": 32 });
  assert.deepEqual(h.state.requests, []);
});

test("authenticated API, refresh and official profile reject redirects at their official origins", async () => {
  const requests = [];
  const auth = { accessToken: "fixture-access", refreshToken: "fixture-refresh" };
  const h = harness({
    cookies: [
      { name: "x-jike-access-token", value: auth.accessToken },
      { name: "x-jike-refresh-token", value: auth.refreshToken }
    ],
    async fetch(url, options) {
      requests.push({ url, options });
      if (requests.length === 1) return new Response(null, { status: 401 });
      if (requests.length === 2) return Response.json({ data: { accessToken: "fixture-refreshed" } });
      return Response.json({ data: [] });
    }
  });
  await assert.rejects(h.requestApi({ path: "/v1/unknown", auth }), /不支持/);
  assert.equal(requests.length, 0);
  await h.requestApi({ path: "/episode_detail", method: "GET", body: { eid: "A" }, auth });
  await h.send("sync-official-login");
  assert.deepEqual(requests.map(({ url, options }) => [url.origin, url.pathname, options.redirect]), [
    ["https://api.xiaoyuzhoufm.com", "/v1/episode/get", "error"],
    ["https://api.xiaoyuzhoufm.com", "/app_auth_tokens.refresh", "error"],
    ["https://api.xiaoyuzhoufm.com", "/v1/episode/get", "error"],
    ["https://podcaster-api.xiaoyuzhoufm.com", "/v1/profile/get", "error"]
  ]);
  assert.equal(requests[1].options.headers["x-jike-refresh-token"], auth.refreshToken);
  assert.equal(requests[2].options.headers["x-jike-access-token"], "fixture-refreshed");
});

test("fresh install starts with empty model libraries and waits for user configuration", async () => {
  const h = harness();
  await h.install("install");
  const settings = await h.send("get-settings");
  assert.equal(settings.processingMode, "shared");
  assert.equal(settings.sharedProcessingTool, "doubao-cli");
  assert.deepEqual(settings.asrProfiles, []);
  assert.deepEqual(settings.summaryToolProfiles, []);
  assert.deepEqual(settings.summaryModels, []);
  const consentScope = await consent(h);
  await assert.rejects(h.send("transcribe-audio", { payload: episode }), /添加转写工具/);
  await assert.rejects(h.send("summarize-transcript", { payload: { transcriptPath, consentScope } }), /添加总结工具/);
  assert.deepEqual(h.started(), []);
});

for (const asrProvider of ["qwen", "doubao", "local_qwen"]) {
  test(`upgrade retains ${asrProvider} and the saved summary model identity`, async () => {
    const h = harness({ settings: {
      asrProvider,
      asrSettingsVersion: 2,
      qwenAsrModel: "saved-qwen-asr",
      summarySettingsVersion: 5,
      summaryConsentAccepted: true,
      summaryModels: [{
        id: "kept-model", provider: "deepseek", name: "旧模型",
        endpoint: "https://api.deepseek.com/chat/completions", model: "deepseek-v4-flash", enabled: true
      }]
    } });
    await h.install("update");
    assert.equal(h.state.stored.xyzSettings.processingMode, undefined);
    const settings = await h.send("get-settings");
    assert.equal(settings.processingMode, "separate");
    assert.equal(settings.transcriptionTool, asrProvider === "local_qwen" ? "local_qwen" : "custom");
    assert.equal(settings.summaryTool, "custom");
    assert.equal(settings.qwenAsrModel, "saved-qwen-asr");
    assert.equal(settings.summaryModels[0].id, "kept-model");
    assert.equal(settings.summaryConsentAccepted, false);
    const consentScope = await consent(h);
    await h.send("transcribe-audio", { payload: episode });
    await h.send("summarize-transcript", { payload: { transcriptPath, consentScope } });
    assert.deepEqual(h.started().map(({ request }) => request.provider), [asrProvider, "deepseek"]);
    assert.equal(h.started()[1].request.credentialId, "kept-model");
  });
}

for (const processingMode of ["shared", "separate"]) {
  test(`${processingMode} custom ASR reuses the same connection for summary and model test`, async () => {
    const h = harness();
    const endpoint = processingMode === "shared"
      ? "https://provider.example.org/v1/audio/transcriptions" : "https://provider.example.org";
    await h.send("update-settings", { settings: {
      processingMode, sharedProcessingTool: "custom", transcriptionTool: "custom", summaryTool: "custom",
      asrProvider: "custom", customAsrEndpoint: endpoint, customAsrModel: "speech",
      reuseAsrConnection: true, reusedSummaryModel: "chat"
    } });
    const consentScope = await consent(h);
    await h.send("transcribe-audio", { payload: episode });
    await h.send("summarize-transcript", { payload: { transcriptPath, consentScope } });
    await h.send("test-summary-model", {
      model: { provider: "custom", endpoint, model: "chat" }, reuseAsrConnection: true
    });
    const [{ request: asr }, { request: summary }] = h.started();
    const modelTest = h.state.requests.at(-1);
    assert.equal(asr.endpoint, endpoint);
    assert.equal(asr.model, "speech");
    assert.equal(summary.endpoint, "https://provider.example.org/v1/chat/completions");
    assert.equal(summary.model, "chat");
    assert.equal(summary.reuseAsrConnection, true);
    assert.equal(modelTest.endpoint, summary.endpoint);
    assert.equal(modelTest.reuseAsrConnection, true);
  });
}

test("settings changes invalidate an older UI's consent before it can submit", async () => {
  const h = harness();
  const consentScope = await consent(h);
  const save = h.send("update-settings", { settings: { sharedProcessingTool: "workbuddy" } });
  const submit = h.send("summarize-transcript", { payload: { transcriptPath, consentScope } });
  assert.equal((await save).summaryConsentAccepted, false);
  await assert.rejects(submit, /重新确认/);
  assert.equal(h.started().length, 0);
});

test("the custom ASR connection test accepts only a valid endpoint and does not store credentials", async () => {
  const h = harness();
  await assert.rejects(h.send("test-custom-asr", {
    endpoint: "https://provider.example.org/v1?extra=value", model: "speech"
  }), /查询参数/);
  await assert.rejects(h.send("test-custom-asr", {
    endpoint: "https://provider.example.org/v1", model: ""
  }), /模型 ID/);
  assert.equal(h.state.requests.length, 0);
  const payload = { endpoint: "https://provider.example.org/v1", model: "speech", apiKey: "fixture-key" };
  await h.send("test-custom-asr", payload);
  assert.deepEqual(h.state.requests[0], { action: "test_custom_asr", ...payload });
  assert.deepEqual(h.state.stored, {});
});

test("reopened windows recover a completed transcription and start its summary once", async () => {
  const h = harness();
  const consentScope = await consent(h);
  const payload = { ...episode, summaryIntent: true, consentScope };
  const [first, duplicate] = await Promise.all([
    h.send("transcribe-audio", { payload }), h.send("transcribe-audio", { payload })
  ]);
  assert.equal(first.jobId, duplicate.jobId);
  assert.equal(h.started().length, 1);
  h.state.nativeJobs.set(first.jobId, { status: "succeeded", result: { markdown: transcriptPath } });
  const reopened = harness({ backend: h.state });
  const [recovered] = await reopened.send("list-processing-jobs");
  assert.equal(recovered.episodeId, "a");
  assert.equal(recovered.episodeTitle, "单集 A");
  assert.equal(recovered.result.markdown, transcriptPath);
  assert.equal(recovered.consentScope, consentScope);
  const summaryPayload = { episodeId: "a", transcriptPath, consentScope, sourceJobId: first.jobId };
  await assert.rejects(reopened.send("summarize-transcript", {
    payload: { ...summaryPayload, episodeId: "b" }
  }), /找不到与当前单集/);
  const [summary, duplicateSummary] = await Promise.all([
    reopened.send("summarize-transcript", { payload: summaryPayload }),
    reopened.send("summarize-transcript", { payload: summaryPayload })
  ]);
  assert.equal(summary.jobId, duplicateSummary.jobId);
  assert.equal(h.started().length, 2);
});

test("resuming after a directory change reads the prior job's exact file and uses the new output directory", async () => {
  const h = harness();
  const consentScope = await consent(h);
  const { jobId } = await h.send("transcribe-audio", { payload: { ...episode, summaryIntent: true, consentScope } });
  const originalFile = "D:\\previous\\原文.md";
  h.state.nativeJobs.set(jobId, { status: "succeeded", result: { markdown: originalFile } });
  await h.send("update-settings", { settings: { transcriptDownloadPath: "D:/new" } });
  const reopened = harness({ backend: h.state });
  await reopened.send("list-processing-jobs");
  await reopened.send("summarize-transcript", {
    payload: { episodeId: "a", transcriptPath: originalFile, consentScope, sourceJobId: jobId }
  });
  assert.equal(h.started()[1].request.transcriptPath, originalFile);
  assert.equal(h.started()[1].request.transcriptDirectory, "D:\\previous\\");
  assert.equal(h.started()[1].request.summaryDirectory, "D:/new");
});

test("a changed tool requires explicit retry and fresh consent before continuing an earlier transcription", async () => {
  const h = harness();
  const originalScope = await consent(h);
  const { jobId } = await h.send("transcribe-audio", {
    payload: { ...episode, summaryIntent: true, consentScope: originalScope }
  });
  h.state.nativeJobs.set(jobId, { status: "succeeded", result: { markdown: transcriptPath } });
  await h.send("get-processing-job", { jobId });
  await h.send("update-settings", { settings: { sharedProcessingTool: "workbuddy" } });
  const newScope = await consent(h);
  const payload = { episodeId: "a", transcriptPath, sourceJobId: jobId };
  await assert.rejects(h.send("summarize-transcript", { payload: { ...payload, consentScope: originalScope } }), /重新确认/);
  await assert.rejects(h.send("summarize-transcript", { payload: { ...payload, consentScope: newScope } }), /找不到与当前单集/);
  await h.send("summarize-transcript", { payload: { ...payload, consentScope: newScope, retry: true } });
  assert.equal(h.started()[1].request.provider, "workbuddy");
});

test("the desktop handoff is visible while running and cancellation is terminal", async () => {
  const h = harness();
  await h.send("update-settings", { settings: { sharedProcessingTool: "workbuddy" } });
  const { jobId } = await h.send("transcribe-audio", { payload: episode });
  const handoff = { provider: "workbuddy", directory: "D:/work", prompt: "本地测试指令" };
  h.state.nativeJobs.set(jobId, { status: "running", handoff });
  assert.deepEqual((await h.send("get-processing-job", { jobId })).handoff, handoff);
  await h.send("open-processing-job-directory", { jobId });
  assert.equal(h.state.requests.at(-1).action, "open_job_directory");
  await h.send("import-workbuddy-transcript", { jobId });
  assert.deepEqual(h.state.requests.at(-1), { action: "import_workbuddy_transcript", jobId });
  assert.equal((await h.send("cancel-processing-job", { jobId })).status, "cancelled");
  assert.equal((await h.send("get-processing-job", { jobId })).status, "cancelled");
});

test("WorkBuddy CLI login uses the native helper", async () => {
  const h = harness();
  await h.send("login-workbuddy-cli");
  assert.deepEqual(h.state.requests, [{ action: "login_workbuddy_cli" }]);
});

test("retrying a missing native launch uses the same job ID", async () => {
  const h = harness();
  const first = await h.send("transcribe-audio", { payload: episode });
  h.state.nativeJobs.delete(first.jobId);
  const reopened = harness({ backend: h.state });
  assert.equal((await reopened.send("get-processing-job", { jobId: first.jobId })).status, "failed");
  const retried = await reopened.send("transcribe-audio", { payload: episode });
  assert.equal(retried.jobId, first.jobId);
  assert.equal(retried.status, "running");
  assert.equal((await reopened.send("list-processing-jobs")).length, 1);
});

test("an existing summary job for an episode cannot be mistaken for a different file's result", async () => {
  const h = harness();
  const consentScope = await consent(h);
  await h.send("summarize-transcript", { payload: { episodeId: "a", transcriptPath, consentScope } });
  await assert.rejects(h.send("summarize-transcript", {
    payload: { episodeId: "a", transcriptPath: "D:/transcripts/other.md", consentScope }
  }), /其他文字稿/);
  assert.equal(h.started().length, 1);
});

test("simultaneous summary completion preserves the history for both episodes", async () => {
  const h = harness();
  const consentScope = await consent(h);
  const jobs = await Promise.all(["a", "b"].map((episodeId) => h.send("summarize-transcript", {
    payload: { episodeId, transcriptPath, consentScope }
  })));
  for (const job of jobs) {
    h.state.nativeJobs.set(job.jobId, {
      status: "succeeded", result: { markdown: `D:/summaries/${job.episodeId}.md`, provider: "doubao-cli" }
    });
  }
  await Promise.all(jobs.map(({ jobId }) => h.send("get-processing-job", { jobId })));
  assert.deepEqual(Object.keys(await h.send("get-summary-history")).sort(), ["a", "b"]);
});


test("range summary keeps its scope through recovery without replacing full history", async () => {
  const h = harness();
  const consentScope = await consent(h);
  assert.equal((await h.send("get-settings")).proofread, true);
  const ranges = [{start:10, end:25, title:"小节"}];
  const payload = {...episode, consentScope, proofScope: consentScope, notes:"小节", ranges, rangeLabel:"00:10–00:25"};
  const first = await h.send("transcribe-audio",{payload});
  assert.equal(h.started()[0].request.action,"enhanced_transcription");
  assert.deepEqual(h.started()[0].request.ranges,ranges);
  assert.equal(h.started()[0].request.notes,"小节");
  h.state.nativeJobs.set(first.jobId,{status:"succeeded",result:{markdown:transcriptPath}});
  const next = harness({backend:h.state});
  await next.send("list-processing-jobs");
  const job = await next.send("summarize-transcript",{payload:{episodeId:"a",transcriptPath,sourceJobId:first.jobId,consentScope}});
  next.state.nativeJobs.set(job.jobId,{status:"succeeded",result:{markdown:"summary.md"}});
  await next.send("list-processing-jobs");
  assert.equal((await next.send("partial-results"))[0].label,payload.rangeLabel);
  assert.deepEqual(await next.send("get-summary-history"),{});
});
