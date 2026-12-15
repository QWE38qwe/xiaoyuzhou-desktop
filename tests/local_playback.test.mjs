import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import content from "../episode_content.js";

const source = readFileSync(new URL("../app.js", import.meta.url), "utf8")
  .replace(/\ninit\(\)\.catch\(\(error\) => notify\(error\.message\)\);\s*$/, "");
const episode = (eid) => ({
  type: "EPISODE", eid, title: eid, podcast: { pid: "podcast", title: "节目" },
  audioUrl: `https://media.example/${eid}.mp3`, duration: 600, description: "00:30 开场"
});
const settle = () => new Promise(setImmediate);

class TestElement {
  setAttribute(name,value) { this[name] = value; }
  append() {}
  replaceChildren() {}
  get parentElement() { return this; }
  listeners = new Map();
  classList = { add() {}, remove() {}, toggle() {} };
  dataset = {};
  style = {};
  open = false;

  querySelectorAll() { return []; }

  addEventListener(type, callback) {
    this.listeners.set(type, [...this.listeners.get(type) || [], callback]);
  }

  async emit(type, event = {}) {
    await Promise.all((this.listeners.get(type) || []).map(
      (callback) => callback({ currentTarget: this, ...event })
    ));
  }
}

class TestAudio extends TestElement {
  resource = "";
  currentSrc = "";
  currentTime = 0;
  readyState = 0;
  paused = true;
  ended = false;
  sourceChanges = 0;

  get src() { return this.resource; }
  set src(value) {
    this.sourceChanges += 1;
    this.resource = value;
    this.currentTime = 0;
    this.readyState = 0;
    this.ended = false;
  }

  async play() {
    this.paused = false;
    await this.emit("play");
  }

  pause() {
    this.paused = true;
    return this.emit("pause");
  }

  async metadata() {
    this.currentSrc = this.src;
    this.readyState = 1;
    this.duration = 600;
    await this.emit("loadedmetadata");
  }
}

function harness({ api, send, stored = {} }) {
  const audio = new TestAudio();
  const nodes = new Map([["#audio", audio]]);
  const get = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, Object.assign(new TestElement(), { id: selector.slice(1) }));
    return nodes.get(selector);
  };
  const document = {
    createElement: () => new TestElement(), body: get("body"), querySelector: get, querySelectorAll: () => [], addEventListener() {}
  };
  const window = new TestElement();
  window.scrollTo = () => {};
  const summaries = [];
  const notifications = [];
  let onChange;
  const context = vm.createContext({
    document, window, URL, XYZEpisodeContent: content, summaries, notifications, testSend: send, testApi: api,
    localStorage: Object.defineProperties({ ...stored }, {
      getItem: { value(key) { return this[key] ?? null; } },
      setItem: { value(key, value) { this[key] = value; } },
      removeItem: { value(key) { delete this[key]; } }
    }),
    chrome: { storage: { onChanged: { addListener(callback) { onChange = callback; } } } }
  });
  vm.runInContext(`${source}
    notify = (message) => notifications.push(message);
    summarizeEpisode = async (item) => summaries.push(item.eid);
    renderRoute = () => {
      const root = $("#page-content");
      if (state.episodeView) renderEpisodePage(root);
      if (state.route === "subscriptions") renderSubscriptionsPage(root);
    };
    setSidebarCollapsed = () => {};
    markConnection = () => {};
    initializeSummaryModelDialog = () => {};
    initializeProcessingHandoff = () => {};
    restoreProcessingJobs = async () => {};
    send = async (type, body) => testSend?.(type, body)
      ?? ({ "get-settings": {}, "get-playback-progress": 0, "get-playback-queue": [] })[type];
    api = testApi;
    globalThis.app = { state, init, openEpisode, playEpisode, seekToTimestamp, setRoute };
  `, context);
  const root = get("#page-content");
  root.querySelector = get;
  Object.defineProperty(root, "innerHTML", {
    set(html) {
      for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) nodes.delete(`#${id}`);
    }
  });
  get("#player-more-menu").removeAttribute = () => {};
  return { ...context.app, audio, get, summaries, notifications, storageChanged: (...args) => onChange(...args) };
}

test("the last episode opens after upgrade without loading its audio", async () => {
  const last = episode("old");
  const imported = [];
  const app = harness({
    api: async () => last,
    stored: {
      xyzLastEpisode: JSON.stringify(last),
      xyzPlaybackQueue: JSON.stringify([last]),
      "xyzPlaybackPosition:old": "10"
    },
    send(type, body) {
      if (type === "import-playback") imported.push(structuredClone(body));
      if (type === "get-playback-progress") return 10;
    }
  });
  await app.init();
  assert.deepEqual(imported, [{ entries: [{ eid: "old", title: "old", podcastTitle: "节目" }], positions: [["old", 10]] }]);
  assert.equal(app.get("#player-episode-button").disabled, false);
  await app.get("#player-episode-button").emit("click");
  assert.equal(app.state.episodeView.episode.eid, "old");
  assert.equal(app.audio.sourceChanges, 0);
});

test("the player and the visible detail dispatch actions for their own episodes", async () => {
  const processed = [];
  let finishTranscription;
  const app = harness({
    api: async (_endpoint, { eid }) => episode(eid),
    send(type, body) {
      if (type !== "transcribe-audio") return;
      processed.push(body.payload.episodeId);
      if (body.payload.episodeId === "A") {
        return new Promise((resolve) => { finishTranscription = resolve; });
      }
      return { jobId: "transcribe-B", status: "succeeded", result: { markdown: "B.md" } };
    }
  });
  await app.init();
  await app.playEpisode(episode("A"));
  await app.audio.metadata();
  await app.openEpisode(episode("B"));
  assert.equal(app.state.episodeView.episode.eid, "B");
  assert.equal(app.state.current.eid, "A");
  assert.match(app.audio.src, /A\.mp3$/);
  assert.equal(app.audio.sourceChanges, 1);
  await app.get("#summarize-button").emit("click");
  await app.get("#episode-summary-button").emit("click");
  assert.deepEqual(app.summaries, ["A", "B"]);
  const transcribe = app.get("#transcribe-audio-button").emit("click");
  await settle();
  await app.get("#episode-transcribe-button").emit("click");
  assert.equal(app.get("#transcription-status").textContent.includes("B.md"), false);
  assert.deepEqual(processed, ["A", "B"]);
  await app.seekToTimestamp(episode("B"), 30);
  await app.audio.metadata();
  assert.equal(app.audio.currentTime, 30);
  finishTranscription({ jobId: "transcribe-A", status: "succeeded", result: { markdown: "A.md" } });
  await transcribe;
  assert.match(app.get("#transcription-status").textContent, /B\.md/);
  assert.equal(app.get("#transcribe-audio-button").disabled, false);
});

test("late browse, play, and resume results preserve the latest intent", async () => {
  let finishDetail;
  let finishResume;
  const app = harness({
    api: (_endpoint, { eid }) => eid === "Slow"
      ? new Promise((resolve) => { finishDetail = resolve; })
      : Promise.resolve(episode(eid)),
    send(type, body) {
      if (type === "get-playback-progress" && body.eid === "C") {
        return new Promise((resolve) => { finishResume = resolve; });
      }
    }
  });
  await app.init();
  const browse = app.openEpisode(episode("Slow"));
  const play = app.playEpisode(episode("Slow"), { showDetail: true });
  await app.openEpisode(episode("B"));
  await app.playEpisode(episode("B"));
  finishDetail({ ...episode("Slow"), title: "late detail" });
  await Promise.all([browse, play]);
  assert.equal(app.state.episodeView.episode.eid, "B");
  assert.equal(app.state.current.eid, "B");
  const resume = app.playEpisode(episode("C"), { showDetail: true });
  await settle();
  await app.seekToTimestamp(episode("B"), 90);
  finishResume(88);
  await resume;
  await app.audio.metadata();
  assert.equal(app.state.current.eid, "B");
  assert.equal(app.audio.currentTime, 90);
  assert.equal(app.audio.sourceChanges, 1);
  assert.deepEqual(app.notifications, []);
});

test("ended and next controls follow the updated queue and save the correct local progress", async () => {
  let list = ["A", "B", "C"].map((eid) => ({ eid, title: eid }));
  const positions = { B: 32 };
  const app = harness({
    api: async (_endpoint, { eid }) => episode(eid),
    send(type, body) {
      if (type === "get-playback-queue") return list;
      if (type === "get-playback-progress") return positions[body.eid] || 0;
      if (type === "save-playback-progress") positions[body.eid] = body.seconds;
    }
  });
  await app.init();
  await app.playEpisode(episode("A"));
  await app.audio.metadata();
  app.audio.currentTime = 121;
  await app.audio.pause();
  assert.equal(positions.A, 121);
  list = ["B", "C"].map((eid) => ({ eid, title: eid }));
  app.storageChanged({ xyzPlaybackQueue: { newValue: list } }, "local");
  await settle();
  app.audio.ended = true;
  await app.audio.emit("ended");
  await settle();
  await app.audio.metadata();
  assert.equal(positions.A, 0);
  assert.equal(positions.B, 32);
  assert.equal(app.state.current.eid, "B");
  assert.equal(app.audio.currentTime, 32);
  await app.get("#queue-next-button").emit("click");
  await settle();
  assert.equal(app.state.current.eid, "C");
  assert.equal(app.get("#queue-next-button").disabled, true);
});

test("subscriptions make one request per click and preserve the prior page through a retry", async () => {
  const cursors = [];
  const app = harness({
    api: async (endpoint, body) => {
      assert.equal(endpoint, "/subscription");
      cursors.push(body.loadMoreKey);
      if (cursors.length === 2) throw new Error("网络暂不可用");
      return body.loadMoreKey
        ? { data: [{ pid: "D1", title: "重复" }, { pid: "D2", title: "第二页" }], loadMoreKey: "next" }
        : { data: [{ pid: "D1", title: "第一页" }], loadMoreKey: "next" };
    }
  });
  await app.init();
  app.setRoute("subscriptions");
  await settle();
  assert.deepEqual(cursors, [undefined]);
  assert.match(app.get("#subscriptions-list").innerHTML, /第一页/);
  await app.get("#subscriptions-more").emit("click");
  assert.match(app.get("#subscriptions-list").innerHTML, /第一页/);
  assert.match(app.get("#subscriptions-status").textContent, /网络暂不可用/);
  await app.get("#subscriptions-more").emit("click");
  assert.deepEqual(cursors, [undefined, "next", "next"]);
  assert.match(app.get("#subscriptions-list").innerHTML, /第二页/);
  assert.doesNotMatch(app.get("#subscriptions-list").innerHTML, /重复/);
  assert.equal(app.get("#subscriptions-more").hidden, true);
});
