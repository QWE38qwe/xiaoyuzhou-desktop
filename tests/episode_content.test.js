const assert = require("node:assert/strict");
const {
  deepLink,
  extractTimeline,
  formatTimestamp,
  parseTimestamp
} = require("../episode_content.js");

assert.equal(parseTimestamp("01:42:37"), 6157);
assert.equal(parseTimestamp("19:07"), 1147);
assert.equal(parseTimestamp("12:99"), null);
assert.equal(formatTimestamp(6157), "1:42:37");

const timeline = extractTimeline(`
时间轴
19:07 第二部分
[00:01:50] 开场
00:01:50 重复时间点
`);

assert.deepEqual(
  timeline.map(({ seconds, text }) => ({ seconds, text })),
  [
    { seconds: 110, text: "开场" },
    { seconds: 1147, text: "第二部分" }
  ]
);

const dashPrefixedTimeline = extractTimeline(`
Part 1: AI社交的现状与形态
–02:05：AI社交产品现状：美国boardy AI等案例
06:31 社交异化与情感资本主义
–07:28：情感资本主义与社交异化
–09:44：AI社交两类分野与困境
–11:17：AI分身局限性
Part 2: AI社交的挑战与影响
–13:06：未来社交模式：AI管轻社交，真人管重社交
–17:36：社交负担与AI前台
–20:46：AI最容易取代的工作
–28:13：家庭场景的AI潜力与隐私风险
–32:58：数字永生与情感依赖警示
Part 3: AI社交的未来与伦理
–36:47：人类需要多元回应
−40:12：数学负号格式
－41:03：全角连字符格式
`);

assert.deepEqual(
  dashPrefixedTimeline.map(({ seconds, text }) => ({ seconds, text })),
  [
    { seconds: 125, text: "AI社交产品现状：美国boardy AI等案例" },
    { seconds: 391, text: "社交异化与情感资本主义" },
    { seconds: 448, text: "情感资本主义与社交异化" },
    { seconds: 584, text: "AI社交两类分野与困境" },
    { seconds: 677, text: "AI分身局限性" },
    { seconds: 786, text: "未来社交模式：AI管轻社交，真人管重社交" },
    { seconds: 1056, text: "社交负担与AI前台" },
    { seconds: 1246, text: "AI最容易取代的工作" },
    { seconds: 1693, text: "家庭场景的AI潜力与隐私风险" },
    { seconds: 1978, text: "数字永生与情感依赖警示" },
    { seconds: 2207, text: "人类需要多元回应" },
    { seconds: 2412, text: "数学负号格式" },
    { seconds: 2463, text: "全角连字符格式" }
  ]
);

assert.equal(
  deepLink("episode_123", 110.9),
  "https://www.xiaoyuzhoufm.com/episode/episode_123?t=110&utm_source=xiaoyuzhou_desktop"
);
assert.equal(deepLink("../unsafe", 1), "");

console.log("episode_content fixtures passed");
