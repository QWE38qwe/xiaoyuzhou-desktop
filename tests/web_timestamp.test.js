const assert = require("node:assert/strict");

const {
  prepareAudio,
  seekAudio,
  timestampFromUrl
} = require("../web_timestamp.js");

assert.equal(
  timestampFromUrl("https://www.xiaoyuzhoufm.com/episode/abc?t=512"),
  512
);
assert.equal(
  timestampFromUrl("https://www.xiaoyuzhoufm.com/episode/abc?t=12.9"),
  12
);
assert.equal(
  timestampFromUrl("https://www.xiaoyuzhoufm.com/episode/abc?t=-1"),
  null
);
assert.equal(
  timestampFromUrl("https://www.xiaoyuzhoufm.com/episode/abc?t=invalid"),
  null
);
assert.equal(
  timestampFromUrl("https://www.xiaoyuzhoufm.com/episode/abc"),
  null
);

const audio = {
  currentTime: 0,
  duration: 100,
  readyState: 1
};
assert.equal(
  seekAudio({ querySelector: () => audio }, 40),
  true
);
assert.equal(audio.currentTime, 40);

assert.equal(
  seekAudio({ querySelector: () => audio }, 200),
  true
);
assert.equal(audio.currentTime, 99.75);

assert.equal(
  seekAudio({ querySelector: () => ({ readyState: 0 }) }, 10),
  false
);

const listeners = {};
const lazyAudio = {
  currentTime: 0,
  duration: Number.NaN,
  readyState: 0,
  addEventListener(type, listener) {
    listeners[type] = listener;
  }
};
const lazyDocument = { querySelector: () => lazyAudio };
assert.equal(prepareAudio(lazyDocument, 30), false);
lazyAudio.duration = 100;
lazyAudio.readyState = 1;
listeners.loadedmetadata();
assert.equal(lazyAudio.currentTime, 30);

console.log("web timestamp fixtures passed");
