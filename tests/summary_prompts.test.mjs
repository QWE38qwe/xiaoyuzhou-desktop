import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "background.js"), "utf8");
const listener = { addListener() {} };
const context = {
  URL,
  URLSearchParams,
  console,
  crypto,
  fetch,
  setTimeout,
  clearTimeout,
  chrome: {
    action: { onClicked: listener },
    alarms: { onAlarm: listener },
    runtime: {
      id: "test-extension",
      onInstalled: listener,
      onMessage: listener,
      onStartup: listener
    },
    windows: {
      onBoundsChanged: listener,
      onRemoved: listener
    }
  }
};

vm.runInNewContext(
  `${source}
globalThis.__summaryPromptTest = {
  BUILTIN_SUMMARY_PROMPTS,
  normalizeSummarySettings,
  transcriptBaseName
};`,
  context
);

const {
  BUILTIN_SUMMARY_PROMPTS,
  normalizeSummarySettings,
  transcriptBaseName
} = context.__summaryPromptTest;

assert.deepEqual(
  Array.from(BUILTIN_SUMMARY_PROMPTS, (prompt) => prompt.name),
  [
    "播客结构化总结",
    "按时间戳话题总结",
    "决策备忘录",
    "五问知识卡"
  ]
);

const normalized = normalizeSummarySettings({
  activeSummaryPromptId: "builtin-decision-memo-summary-v1",
  summaryPromptVersions: [
    {
      id: "builtin-decision-memo-summary-v1",
      name: "旧副本",
      content: "用户修改后的内置正文"
    },
    {
      id: "custom-review",
      name: "自定义审阅",
      version: "2.0.0",
      content: "保留自定义内容"
    }
  ]
});

assert.equal(
  normalized.activeSummaryPromptId,
  "builtin-decision-memo-summary-v1"
);
assert.equal(normalized.summaryPromptVersions.length, 2);
assert.equal(
  normalized.summaryPromptVersions.filter(
    (prompt) => prompt.id === "builtin-decision-memo-summary-v1"
  ).length,
  1
);
assert.equal(
  normalized.summaryPromptVersions.find(
    (prompt) => prompt.id === "builtin-decision-memo-summary-v1"
  ).content,
  "用户修改后的内置正文"
);

const reopened = normalizeSummarySettings(normalized);
assert.equal(reopened.summaryPromptVersions.length, 2);
assert.equal(reopened.summaryPromptVersions[0].content, "用户修改后的内置正文");
const removed = normalizeSummarySettings({ ...reopened, summaryPromptVersions: [] });
assert.equal(removed.summaryPromptVersions.length, 0);
assert.equal(removed.activeSummaryPromptId, "");
assert.equal(
  normalized.summaryPromptVersions.find(
    (prompt) => prompt.id === "custom-review"
  ).content,
  "保留自定义内容"
);

assert.equal(
  transcriptBaseName(
    "以鹅传鹅FM - 23.当AI攻入社交：我们是否还有灵魂碰撞？.m4a"
  ),
  "以鹅传鹅FM - 23.当AI攻入社交：我们是否还有灵魂碰撞？"
);

console.log("summary prompt migration fixtures passed");
