import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../app.js", import.meta.url), "utf8")
  .replace(/\ninit\(\)\.catch\(\(error\) => notify\(error\.message\)\);\s*$/, "");

function loadApp() {
  const context = vm.createContext({ URL, setTimeout: (callback) => callback() });
  vm.runInContext(`${source}
    globalThis.app = {
      state,
      processingSelection,
      effectiveProcessingTools,
      usesAsrConnection,
      summarizeEpisode,
      resumeEpisodeJob,
      waitForProcessingJob,
      stub(overrides) {
        refreshFiles = async () => {};
        notify = () => {};
        renderProcessingHandoff = () => {};
        refreshSummaryIndicators = () => {};
        renderEpisodeSummaryStatus = () => {};
        setTranscriptionStatus = () => {};
        resolveEpisode = async (item) => item;
        send = overrides.send;
        ensureSummaryConsent = overrides.ensureSummaryConsent;
        ensureResummarize = async () => true;
      }
    };
  `, context);
  return context.app;
}

test("shared, separate, and legacy tool choices resolve independently", () => {
  const app = loadApp();
  const tools = (settings) => ({ ...app.effectiveProcessingTools(app.processingSelection(settings)) });
  assert.deepEqual(tools({}), { transcription: "doubao-cli", summary: "doubao-cli" });
  assert.deepEqual(tools({ asrProvider: "local_qwen" }), { transcription: "local_qwen", summary: "custom" });
  assert.deepEqual(tools({
    processingMode: "separate",
    sharedProcessingTool: "doubao-cli",
    transcriptionTool: "workbuddy",
    summaryTool: "custom"
  }), { transcription: "workbuddy", summary: "custom" });
  assert.ok(app.usesAsrConnection({
    processingMode: "separate", transcriptionTool: "custom", summaryTool: "custom",
    asrProvider: "custom", reuseAsrConnection: true
  }));
  assert.equal(app.usesAsrConnection({
    processingMode: "shared", sharedProcessingTool: "custom",
    asrProvider: "qwen", reuseAsrConnection: true
  }), false);
});

test("a failed summary retries from the same transcript without transcribing again", async () => {
  const app = loadApp();
  const calls = [];
  let failed = false;
  app.state.settings = { processingConsentScope: "selected providers", proofread: false };
  app.stub({
    async ensureSummaryConsent(options) {
      assert.equal(options.fromTranscript, true);
      return "selected providers";
    },
    async send(type, body) {
      calls.push({ type, body });
      if (type === "find-existing-transcript") return { path: "/podcasts/existing.md" };
      if (!failed) {
        failed = true;
        return { jobId: "summary-1", status: "failed", error: "网络错误" };
      }
      return { jobId: "summary-2", status: "succeeded", result: { markdown: "/podcasts/summary.md" } };
    }
  });
  const episode = { eid: "one", title: "单集" };
  await assert.rejects(app.summarizeEpisode(episode), /网络错误/);
  assert.equal(app.state.summaryRuns.get("one").type, "error");
  await app.summarizeEpisode(episode);
  assert.deepEqual(calls.map(({ type }) => type), ["find-existing-transcript", "summarize-transcript", "summarize-transcript"]);
  assert.equal(calls[2].body.payload.transcriptPath, "/podcasts/existing.md");
  assert.equal(calls[2].body.payload.retry, true);
  assert.equal(app.state.summaryHistory.get("one").markdown, "/podcasts/summary.md");
});

test("restoring a finished transcribe job starts its summary only under the original consent", async () => {
  const app = loadApp();
  const requests = [];
  const job = {
    jobId: "transcription-one", kind: "transcription", episodeId: "one",
    status: "succeeded", consentScope: "original",
    result: { markdown: "/podcasts/existing.md" }
  };
  app.stub({
    async send(type, body) {
      requests.push({ type, body });
      return { jobId: "summary-one", status: "succeeded", result: { markdown: "/podcasts/summary.md" } };
    }
  });
  app.state.settings = { processingConsentScope: "changed" };
  await app.resumeEpisodeJob(job);
  assert.equal(requests.length, 0);
  assert.equal(app.state.summaryRuns.get("one").type, "error");

  app.state.settings.processingConsentScope = "original";
  await app.resumeEpisodeJob(job);
  assert.equal(requests[0].type, "summarize-transcript");
  assert.equal(requests[0].body.payload.sourceJobId, "transcription-one");
  assert.equal(requests[0].body.payload.consentScope, "original");
  assert.equal(app.state.summaryRuns.get("one").type, "success");
});

test("waiting for WorkBuddy exposes the manual handoff until the job finishes", async () => {
  const app = loadApp();
  const running = {
    jobId: "handoff-one", status: "running", episodeId: "one", summaryIntent: true,
    handoff: { provider: "workbuddy", prompt: "测试指令" }
  };
  app.state.summaryRuns.set("one", { pending: true, label: "转写中…" });
  app.stub({
    async send(type, { jobId }) {
      assert.equal(type, "get-processing-job");
      assert.equal(jobId, "handoff-one");
      assert.equal(app.state.processingHandoffs.get(jobId).handoff.prompt, "测试指令");
      assert.equal(app.state.summaryRuns.get("one").label, "待导入转写稿");
      return { jobId, status: "succeeded", result: { markdown: "/podcasts/existing.md" } };
    }
  });
  assert.equal((await app.waitForProcessingJob(running)).markdown, "/podcasts/existing.md");
  assert.equal(app.state.processingHandoffs.size, 0);
});


test("first proofread requires consent and a changed model requires fresh consent", () => {
  const store = new Map();
  const prompts = [];
  const context = vm.createContext({ URL, localStorage: {
    getItem:key=>store.get(key), setItem:(key,v)=>store.set(key,v)
  },confirm:msg=>{prompts.push(msg);return true;} });
  vm.runInContext(source, context);
  vm.runInContext('state.settings={processingConsentScope:"first"};approveProof();approveProof()',context);
  assert.equal(prompts.length,1);
  assert.match(prompts[0],/额外费用/);
  vm.runInContext('state.settings.processingConsentScope="second";approveProof()',context);
  assert.equal(prompts.length,2);
});