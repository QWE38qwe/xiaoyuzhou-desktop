const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const SIDEBAR_COLLAPSED_KEY = "xyzSidebarCollapsed";
const AUTH_SESSION_KEY = "xyzAuthSession";
const PLAYBACK_QUEUE_KEY = "xyzPlaybackQueue";
const LAST_EPISODE_KEY = "xyzLastEpisode";
const LEGACY_POSITION_PREFIX = "xyzPlaybackPosition:";
const PROCESSING_TOOLS = {
  "doubao-cli": "豆包工作",
  workbuddy: "WorkBuddy",
  custom: "自配模型",
  local_qwen: "本地 Qwen3-ASR"
};
const SUMMARY_PROVIDERS = [
  { id: "custom", label: "OpenAI 兼容", keyField: "" },
  { id: "qwen", label: "Qwen", keyField: "summaryQwenApiKey" },
  { id: "doubao", label: "豆包", keyField: "summaryDoubaoApiKey" },
  { id: "deepseek", label: "DeepSeek", keyField: "summaryDeepseekApiKey" },
  { id: "kimi", label: "Kimi", keyField: "summaryKimiApiKey" },
  { id: "glm", label: "GLM", keyField: "summaryGlmApiKey" },
  { id: "openrouter", label: "OpenRouter", keyField: "" }
];
const SUMMARY_PROVIDER_DEFAULTS = {
  custom: { endpoint: "", model: "" },
  qwen: { endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions", model: "qwen-plus" },
  doubao: { endpoint: "https://ark.cn-beijing.volces.com/api/v3/chat/completions", model: "doubao-seed-2-1-pro-260628" },
  deepseek: { endpoint: "https://api.deepseek.com/chat/completions", model: "deepseek-v4-flash" },
  kimi: { endpoint: "https://api.moonshot.cn/v1/chat/completions", model: "kimi-k2.6" },
  glm: { endpoint: "https://open.bigmodel.cn/api/paas/v4/chat/completions", model: "glm-5.2" },
  openrouter: { endpoint: "https://openrouter.ai/api/v1/chat/completions", model: "qwen/qwen3.7-plus" }
};

const state = {
  route: "discover",
  searchType: "episode",
  feed: [],
  subscriptionPages: null,
  current: null,
  playbackRequest: 0,
  pendingPlayback: 0,
  playbackPosition: null,
  lastProgressSave: 0,
  queue: [],
  queueRefresh: null,
  removedQueueSuccessor: undefined,
  navigationRequest: 0,
  episodeDetails: new Map(),
  episodeDetailRequests: new Map(),
  auth: null,
  settings: null,
  settingsTab: "files",
  searchRequest: 0,
  searchKeyword: "",
  searchResultsByType: { episode: null, podcast: null },
  searchErrorsByType: {},
  podcastView: null,
  episodeView: null,
  subscribedPids: new Set(),
  transcriptPaths: new Map(),
  transcriptRuns: new Map(),
  summaryHistory: new Map(),
  summaryRuns: new Map(),
  processingHandoffs: new Map(),
  summaryModelDrafts: [],
  summaryModelCredentialStatus: {},
  summaryModelEditorId: "",
  summaryModelMutationPending: false,
  summaryPromptDrafts: [],
  summaryPromptActiveId: "",
  summaryPromptEditorId: ""
};

const routeMeta = {
  discover: ["EXPLORE", "发现"],
  search: ["FIND YOUR NEXT STORY", "搜索"],
  subscriptions: ["YOUR LIBRARY", "我的订阅"],
  queue: ["YOUR LIBRARY", "播放队列"],
  settings: ["PREFERENCES", "设置"]
};

const SEARCH_TYPES = ["episode", "podcast"];
const SEARCH_TYPE_LABELS = {
  episode: "单集",
  podcast: "节目"
};

function send(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...payload }, (response) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!response?.ok) return reject(new Error(response?.error || "请求失败"));
      resolve(response.data);
    });
  });
}

function api(endpoint, body = {}, method = "POST") {
  return send("api", { payload: { endpoint, body, method } });
}

function esc(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]));
}

function summaryRecordOf(item) {
  return state.summaryHistory.get(episodeIdOf(item)) || null;
}

function summaryActionButton(item, className, actionAttribute) {
  const eid = episodeIdOf(item);
  const completed = Boolean(eid && state.summaryHistory.has(eid));
  const run = state.summaryRuns.get(eid);
  return `<button
    class="${className}${completed ? " is-complete" : ""}"
    ${actionAttribute}
    ${eid ? `data-summary-eid="${esc(eid)}"` : ""}
    ${run?.pending ? "disabled" : ""}
    title="${completed ? "已有总结，再次点击可重新生成" : "生成 AI 总结"}"
  >${run?.pending ? esc(run.label) : completed ? "已 AI 总结" : "AI 总结"}</button><button class="range-trigger" title="选择总结范围" aria-label="选择总结范围">⌄</button>`;
}

function transcriptActionLabel() {
  return "仅转写";
}

function refreshSummaryIndicators(episodeId = "") {
  const eid = String(episodeId || "");
  $$("[data-summary-eid]").forEach((button) => {
    if (button.dataset.summaryEid !== eid) return;
    const run = state.summaryRuns.get(eid);
    const completed = state.summaryHistory.has(eid);
    button.disabled = Boolean(run?.pending);
    button.classList.toggle("is-complete", completed);
    button.textContent = run?.pending ? run.label : completed ? "已 AI 总结" : "AI 总结";
    button.title = completed ? "已有总结，再次点击可重新生成" : "生成 AI 总结";
  });
  if (episodeIdOf(state.current) === eid) updatePlayerLinkButtons(state.current);
}

function moreActions(content, className = "") {
  if (!content) return "";
  return `<details class="action-menu ${className}">
    <summary class="more-button" title="更多操作" aria-label="更多操作">⋮</summary>
    <div class="action-menu-panel" role="menu">${content}</div>
  </details>`;
}

function closeActionMenu(target) {
  target?.closest(".action-menu")?.removeAttribute("open");
}

function dataOf(response) {
  return response?.data ?? response?.list ?? response?.items ?? response ?? [];
}

function itemOf(value) {
  if (["EPISODE", "PODCAST", "USER"].includes(value?.type) || value?.eid || value?.pid) return value;
  return value?.episode || value?.podcast || value?.item || value;
}

function isContentItem(item) {
  return Boolean(item?.eid || item?.pid || item?.episode?.eid || item?.podcast?.pid || item?.podcast?.id ||
    (["EPISODE", "PODCAST"].includes(item?.type) && item?.id));
}

function listOf(response) {
  const data = dataOf(response);
  if (Array.isArray(data)) return data;
  return data?.data ?? data?.list ?? data?.items ?? data?.episodes ?? data?.podcasts ?? data?.picks ?? [];
}

function extractContent(response) {
  const items = [];
  const visited = new Set();
  const walk = (value) => {
    if (!value || typeof value !== "object" || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) return value.forEach(walk);
    const item = itemOf(value);
    if (item !== value && item && typeof item === "object") {
      if (isContentItem(item)) items.push(item);
      return;
    }
    if (isContentItem(value)) {
      items.push(value);
      return;
    }
    ["data", "list", "items", "picks", "target", "collections", "sections"].forEach((key) => walk(value[key]));
  };
  walk(response);
  return [...new Map(items.map((item) => [`${episodeIdOf(item)}:${podcastIdOf(item)}`, item])).values()];
}

function unwrapDiscovery(response) {
  const collections = listOf(response);
  return collections.flatMap((collection) => {
    if (collection?.type !== "DISCOVERY_COLLECTION") return [collection];
    const sections = Array.isArray(collection?.data) ? collection.data : [collection?.data || collection];
    return sections.flatMap((section) => {
      const targets = section?.target || collection?.target || [];
      return targets.map((target) => target?.episode || target?.podcast || target).filter(Boolean);
    });
  }).filter((item) => item?.type !== "HEADER" && item?.type !== "FOOTER");
}

function unwrapCollectionItems(response) {
  const items = listOf(response);
  return items.flatMap((item) => {
    if (item?.type !== "DISCOVERY_COLLECTION") return [item];
    const sections = Array.isArray(item.data) ? item.data : [item.data || item];
    return sections.flatMap((section) => section?.target || []).map((target) => target?.episode || target?.podcast || target).filter(Boolean);
  }).filter((item) => !["HEADER", "FOOTER"].includes(item?.type));
}

function unwrapDetail(response) {
  const data = dataOf(response);
  return data?.data || data?.episode || data;
}

function imageOf(item) {
  return item?.podcast?.image?.picUrl || item?.podcast?.image?.middlePicUrl || item?.podcast?.cover?.url || item?.podcast?.imageUrl || item?.image?.picUrl || item?.imageUrl || "";
}

function titleOf(item) {
  return item?.title || item?.name || item?.podcast?.title || item?.podcast?.name || "未命名节目";
}

function episodeMetricNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function formatEpisodeMetricCount(value) {
  const count = episodeMetricNumber(value);
  if (count === null) return "";
  if (count < 10_000) return String(Math.floor(count));
  if (count < 100_000_000) {
    const compact = Math.round(count / 1_000) / 10;
    return `${String(compact).replace(/\.0$/, "")}万`;
  }
  const compact = Math.round(count / 10_000_000) / 10;
  return `${String(compact).replace(/\.0$/, "")}亿`;
}

function formatEpisodePublishDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}.${month}.${day}`;
}

function episodeCardFacts(item) {
  const source = item?.episode?.eid ? item.episode : item;
  const duration = durationOf(source);
  const facts = [
    {
      className: "is-duration",
      label: "时长",
      value: duration ? formatTime(duration) : "",
      icon: ""
    },
    {
      className: "is-published",
      label: "发布日期",
      value: formatEpisodePublishDate(source?.pubDate || source?.publishedAt || source?.createdAt),
      icon: ""
    },
    {
      className: "is-listens",
      label: "收听数",
      value: formatEpisodeMetricCount(source?.playCount),
      icon: "metric-icon-listens"
    },
    {
      className: "is-comments",
      label: "评论数",
      value: formatEpisodeMetricCount(source?.commentCount),
      icon: "metric-icon-comments"
    }
  ].filter((fact) => fact.value);
  if (!facts.length) return "";
  return `<div class="episode-card-facts" aria-label="单集数据">${
    facts.map((fact) => `<span class="episode-card-metric ${fact.className}" aria-label="${esc(`${fact.label} ${fact.value}`)}" title="${esc(`${fact.label} ${fact.value}`)}">${
      fact.icon ? uiIcon(fact.className.slice(3)) : ""
    }<span>${esc(fact.value)}</span></span>`).join("")
  }</div>`;
}

function podcastIdOf(item) {
  return item?.pid || item?.podcast?.pid || item?.podcast?.id || (item?.type === "PODCAST" ? item.id : "") || "";
}

function episodeIdOf(item) {
  return item?.eid || item?.episode?.eid || item?.episode?.id || (item?.type === "EPISODE" ? item.id : "") || "";
}

function podcastOf(item) {
  return item?.podcast && podcastIdOf(item.podcast) ? item.podcast : item;
}

function isPodcastItem(item) {
  return Boolean(podcastIdOf(item) && !episodeIdOf(item));
}

function audioOf(item) {
  return item?.media?.source?.url || item?.media?.url || item?.enclosure?.url || item?.audioUrl || item?.url || "";
}

function episodeContentOf(item) {
  const html = String(item?.shownotes || "");
  if (html) {
    const documentValue = new DOMParser().parseFromString(html, "text/html");
    documentValue.querySelectorAll("[data-timestamp]").forEach((node) => {
      const seconds = Number(node.getAttribute("data-timestamp"));
      const label = Number.isFinite(seconds) ? formatTime(seconds) : "";
      if (label && !String(node.textContent || "").includes(label)) {
        node.prepend(`${label} `);
      }
      node.after(" ");
    });
    documentValue.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
    documentValue.querySelectorAll("p, li, h1, h2, h3, h4")
      .forEach((node) => node.append("\n"));
    const content = String(documentValue.body.textContent || "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (content) return content;
  }
  const plain = item?.description || item?.brief || item?.introduction || "";
  return String(plain).replace(/\\n/g, "\n").trim();
}

function durationOf(item) {
  const value = Number(item?.duration || item?.media?.duration || 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function audioExtensionOf(item) {
  try {
    const extension = new URL(audioOf(item)).pathname.match(/\.(mp3|m4a|wav|ogg|flac|aac|aiff|wma|webm)$/i)?.[1];
    return extension ? `.${extension.toLowerCase()}` : ".m4a";
  } catch {
    return ".m4a";
  }
}

function filenamePart(value, fallback) {
  const clean = String(value || fallback).replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim();
  return clean || fallback;
}

function audioFilenameOf(item) {
  const extension = audioExtensionOf(item);
  const filename = `${filenamePart(item?.podcast?.title || item?.podcast?.name, "小宇宙")} - ${filenamePart(titleOf(item), "单集")}`;
  return `${filename.slice(0, 160)}${extension}`;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return "0:00";
  return XYZEpisodeContent.formatTimestamp(seconds);
}

function notify(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("is-visible");
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => toast.classList.remove("is-visible"), 2600);
}

function setTranscriptionStatus(message = "", type = "pending") {
  const status = $("#transcription-status");
  status.hidden = !message;
  status.textContent = message;
  status.title = message;
  status.style.color = type === "success" ? "#377551" : type === "error" ? "#9a5146" : "#8a6a16";
}

function renderEpisodeSummaryStatus() {
  const status = $("#episode-summary-status");
  const retry = $("#retry-episode-summary");
  if (!status || !retry) return;
  const eid = episodeIdOf(state.episodeView?.episode);
  const summary = state.summaryRuns.get(eid);
  const transcript = state.transcriptRuns.get(eid);
  const run = summary?.pending ? summary : transcript?.pending ? transcript : (summary?.updated || 0) >= (transcript?.updated || 0) ? summary || transcript : transcript;
  status.hidden = !run?.message;
  status.textContent = run?.message || "";
  status.dataset.tone = run?.type || "";
  retry.hidden = summary?.type !== "error";
  const transcribeButton = $("#episode-transcribe-button");
  if (transcribeButton) {
    transcribeButton.disabled = Boolean(transcript?.pending);
    transcribeButton.textContent = transcript?.pending ? (transcript.label || "转写中…") : transcriptActionLabel();
  }
}

function setEpisodeSummaryRun(episodeId, run) {
  if (run) state.summaryRuns.set(episodeId, {...run,updated:Date.now()});
  else state.summaryRuns.delete(episodeId);
  refreshSummaryIndicators(episodeId);
  if (run && !run.pending) refreshFiles();
  renderEpisodeSummaryStatus();
  if (episodeIdOf(state.current) === episodeId) renderPlayerProcessingStatus();
}

function setEpisodeTranscriptRun(eid, run) {
  state.transcriptRuns.set(eid, {...run,updated:Date.now()});
  if (eid === episodeIdOf(state.episodeView?.episode)) renderEpisodeSummaryStatus();
  if (eid === episodeIdOf(state.current)) {
    renderPlayerProcessingStatus();
    updatePlayerLinkButtons(state.current);
  }
}

function renderPlayerProcessingStatus() {
  const eid = episodeIdOf(state.current);
  const summary = state.summaryRuns.get(eid);
  const transcript = state.transcriptRuns.get(eid);
  const run = summary?.pending ? summary : transcript?.pending ? transcript : (summary?.updated || 0) >= (transcript?.updated || 0) ? summary || transcript : transcript;
  setTranscriptionStatus(run?.message, run?.type);
  if (run && !run.pending) refreshFiles();
}

function setSidebarCollapsed(collapsed) {
  document.body.classList.toggle("sidebar-collapsed", collapsed);
  const toggle = $("#sidebar-toggle");
  toggle.setAttribute("aria-expanded", String(!collapsed));
  toggle.title = collapsed ? "展开侧栏" : "折叠侧栏";
  toggle.querySelector(".sr-only").textContent = toggle.title;
  toggle.querySelector('[aria-hidden="true"]').textContent = collapsed ? "›" : "‹";
  localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(collapsed));
}

function setRoute(route) {
  state.navigationRequest += 1;
  state.podcastView = null;
  state.episodeView = null;
  state.route = route;
  $$(".nav-item").forEach((item) => item.classList.toggle("is-active", item.dataset.route === route));
  const [eyebrow, title] = routeMeta[route];
  $("#route-eyebrow").textContent = eyebrow;
  $("#route-title").textContent = title;
  $("#back-button").hidden = true;
  renderRoute();
}

function markConnection() {
  const node = $("#connection-state");
  node.classList.toggle("is-online", Boolean(state.auth));
  $("#connection-state em").textContent = state.auth ? "已连接" : "未连接";
  const account = $("#account-button");
  const accountName = state.auth?.user?.nickname || state.auth?.user?.name || "";
  $("#account-label").textContent = state.auth
    ? accountName || "账号"
    : "登录";
  account.classList.toggle("is-logged", Boolean(state.auth));
}

function renderRoute() {
  const root = $("#page-content");
  document.body.classList.toggle("feed-view",state.route==="discover" && !state.podcastView && !state.episodeView);
  document.body.classList.toggle("episode-reading-layout", Boolean(state.episodeView));
  if (state.episodeView) return renderEpisodePage(root);
  if (state.podcastView) return renderPodcastPage(root);
  if (state.route === "search") return renderSearchPage(root);
  if (state.route === "subscriptions") return renderSubscriptionsPage(root);
  if (state.route === "queue") return renderQueuePage(root);
  if (state.route === "settings") return renderSettingsPage(root);
  $("#route-title").textContent="为你精选";
  return renderDiscoverPage(root);
}

function renderDiscoverPage(root) {
  root.innerHTML = `
    <section class="hero">
      <div><div class="route-eyebrow">THE DAILY FREQUENCY</div><h1>今天，听点<br /><span>不一样的。</span></h1><p>从精选节目、热门单集和你可能喜欢的声音里，挑一段刚好适合此刻的陪伴。</p></div>
      <div class="hero-figure" aria-hidden="true"></div>
    </section>
    <div class="section-heading"><h2>为你精选</h2><span>CURATED FOR YOU</span></div>
    <div id="discover-feed" class="feed-grid"><div class="loading">正在接收今天的声音……</div></div>`;
  loadDiscovery();
}

async function loadDiscovery() {
  const holder = $("#discover-feed");
  try {
    let lastError;
    if (!state.feed?.length) for (const [endpoint, body] of [["/editor_pick", {}], ["/discovery", {}], ["/top_list", { category: "HOT" }]]) {
      try {
        const items = extractContent(await api(endpoint, body));
        if (items.length) {
          state.feed = items;
          break;
        }
      } catch (error) {
        lastError = error;
      }
    }
    if (!state.feed.length && lastError) {
      throw lastError;
    }
    if (!state.feed.length) {
      holder.innerHTML = `<div class="empty">暂无发现内容。请确认登录状态或稍后重试。</div>`;
      return;
    }
    holder.innerHTML = state.feed.slice(0, 12).map((item, index) => podcastCard(item, index)).join("");
    bindCardActions(holder, state.feed);
  } catch (error) {
    holder.innerHTML = `<div class="empty">${esc(error.message)}<br /><button class="mini-button" data-action="login">去登录</button></div>`;
    holder.querySelector("[data-action=login]")?.addEventListener("click", openLogin);
  }
}

function podcastCard(item, index) {
  const image = imageOf(item);
  const pid = podcastIdOf(item);
  const canViewPodcast = Boolean(pid);
  const subscribed = state.subscribedPids.has(pid);
  const canResolveEpisode = Boolean(episodeIdOf(item) || pid);
  const viewPodcast = canViewPodcast ? `<button class="mini-button" data-card-action="view-podcast">查看节目</button>` : "";
  const summary = canResolveEpisode && episodeIdOf(item)
    ? summaryActionButton(item, "mini-button is-accent", 'data-card-action="summarize"')
    : "";
  const secondaryActions = [
    canViewPodcast ? `<button data-card-action="subscribe" role="menuitem" ${subscribed ? "disabled" : ""}>${subscribed ? "已订阅" : "订阅节目"}</button>` : "",
    canResolveEpisode ? `<button data-card-action="download" role="menuitem">下载音频</button>` : "",
    canResolveEpisode ? `<button data-card-action="transcribe" role="menuitem">${transcriptActionLabel()}</button>` : "",
    episodeIdOf(item) ? `<button data-card-action="queue" role="menuitem">加入播放队列</button>` : "",
    episodeIdOf(item) ? `<button data-card-action="copy-episode" role="menuitem">复制单集链接</button>` : "",
    canViewPodcast ? `<button data-card-action="copy-podcast" role="menuitem">复制节目链接</button>` : ""
  ].join("");
  return `<article class="podcast-card" data-index="${index}">
    <div class="cover">${image ? `<img src="${esc(image)}" alt="" loading="lazy" />` : ""}</div>
    <div class="card-main">
      <div class="card-copy"><strong title="${esc(titleOf(item))}">${esc(titleOf(item))}</strong>${item.podcast?.title ? `<button data-card-action="view-podcast" class="podcast-name">${esc(item.podcast.title)}</button>` : ""}${episodeCardFacts(item)}</div>
      <div class="card-actions"><button class="mini-button play-row" data-card-action="play" data-play-eid="${esc(episodeIdOf(item))}" aria-label="播放">${uiIcon("play")}</button>${episodeIdOf(item)?'<button class="mini-button quick-transcribe" data-card-action="transcribe">转写</button>':""}${item.podcast?.title?"":viewPodcast}${summary}${moreActions(secondaryActions, "action-menu-card")}</div>
    </div>
  </article>`;
}

function bindCardActions(holder, items) {
  syncPlayState();
  $$(".podcast-card", holder).forEach((card) => {
    card.addEventListener("click", (event) => {
      const item = items[Number(card.dataset.index)];
      const control = event.target.closest("button, summary");
      if (!control) return isPodcastItem(item) ? openPodcast(item) : openEpisode(item);
      if (control.tagName === "SUMMARY") return;
      const action = control.dataset.cardAction;
      closeActionMenu(control);
      if (control.matches(".range-trigger")) return openRange(item);
      if (action === "play") toggleRow(item);
      if (action === "view-podcast") openPodcast(item);
      if (action === "summarize") summarizeEpisode(item).catch((error) => notify(error.message));
      if (action === "subscribe") toggleSubscription(item, control);
      if (action === "download") downloadEpisodeAudio(item);
      if (action === "transcribe") exportEpisodeTranscript(item, control);
      if (action === "queue") addToQueue(item);
      if (action === "copy-episode") copyEpisodeLink(item);
      if (action === "copy-podcast") copyPodcastLink(item);
    });
  });
}

function renderSearchPage(root) {
  root.innerHTML = `
    <section><div class="route-eyebrow">SEARCH THE UNIVERSE</div><div class="search-bar"><input id="search-input" type="search" value="${esc(state.searchKeyword)}" placeholder="搜索单集或节目" autocomplete="off" /><button id="search-submit" title="搜索">⌕</button></div>
    <div class="filter-row"><button class="filter-button" data-search-type="episode">单集</button><button class="filter-button" data-search-type="podcast">节目</button></div><div id="search-results" class="result-list"></div></section>`;
  $$("[data-search-type]").forEach((button) => button.classList.toggle("is-active", button.dataset.searchType === state.searchType));
  $$("[data-search-type]").forEach((button) => button.addEventListener("click", () => {
    state.searchType = button.dataset.searchType;
    $$("[data-search-type]").forEach((item) => item.classList.toggle("is-active", item === button));
    renderSearchResults($("#search-results"));
  }));
  $("#search-submit").addEventListener("click", performSearch);
  $("#search-input").addEventListener("keydown", (event) => { if (event.key === "Enter") performSearch(); });
  renderSearchResults($("#search-results"));
}

async function performSearch() {
  const keyword = $("#search-input").value.trim();
  const holder = $("#search-results");
  if (!keyword) return notify("先输入一个关键词");
  state.searchKeyword = keyword;
  state.searchResultsByType = { episode: null, podcast: null };
  state.searchErrorsByType = {};
  const requestId = ++state.searchRequest;
  renderSearchResults(holder, { loading: true });
  const responses = await Promise.allSettled(
    SEARCH_TYPES.map(async (type) => {
      const response = await api("/search", {
        keyword,
        type: type.toUpperCase()
      });
      return {
        type,
        items: listOf(response)
          .map(itemOf)
          .filter((item) => item?.type === type.toUpperCase())
      };
    })
  );
  if (requestId !== state.searchRequest) return;
  responses.forEach((result, index) => {
    const type = SEARCH_TYPES[index];
    if (result.status === "fulfilled") {
      state.searchResultsByType[result.value.type] = result.value.items;
      delete state.searchErrorsByType[result.value.type];
    } else {
      state.searchResultsByType[type] = [];
      state.searchErrorsByType[type] = result.reason?.message || "搜索失败";
    }
  });
  renderSearchResults(holder);
}

function renderSearchResults(holder, { loading = false } = {}) {
  const activeType = state.searchType;
  const label = SEARCH_TYPE_LABELS[activeType] || "内容";
  const results = state.searchResultsByType[activeType];
  const inputValue = $("#search-input")?.value.trim() || state.searchKeyword;
  if (!state.searchKeyword || inputValue !== state.searchKeyword) {
    holder.innerHTML = `<div class="empty">输入关键词，去找到下一段想听的声音。</div>`;
    return;
  }
  if (loading || results === null) {
    holder.innerHTML = `<div class="loading">正在搜索「${esc(state.searchKeyword)}」相关${esc(label)}……</div>`;
    return;
  }
  const error = state.searchErrorsByType[activeType];
  if (error) {
    holder.innerHTML = `<div class="empty">${esc(label)}搜索失败：${esc(error)}<br /><button class="mini-button" data-retry-search>重新搜索</button></div>`;
    holder.querySelector("[data-retry-search]")?.addEventListener("click", performSearch);
    return;
  }
  holder.innerHTML = results.length
    ? results.map((item, index) => searchResultRow(item, index)).join("")
    : `<div class="empty">没有找到和「${esc(state.searchKeyword)}」相关的${esc(label)}。</div>`;
  bindSearchRows(holder, results);
}

function searchResultText(item, isPodcast) {
  return item?.description
    || item?.brief
    || item?.introduction
    || item?.podcast?.title
    || item?.podcast?.name
    || (isPodcast ? "播客节目" : "小宇宙单集");
}

function descriptionBlock(text) {
  const value = String(text || "").trim();
  const collapsible = value.length > 110;
  return `<div class="result-description-wrap${collapsible ? " is-collapsed" : ""}">
    <span class="result-description">${esc(value)}</span>
    ${collapsible ? '<button class="description-toggle" data-row-action="toggle-description" type="button">展开</button>' : ""}
  </div>`;
}

function searchResultRow(item, index) {
  const isPodcast = isPodcastItem(item);
  const pid = podcastIdOf(item);
  const canViewPodcast = Boolean(pid);
  const subscribed = state.subscribedPids.has(pid);
  const canResolveEpisode = item?.type !== "USER" && Boolean(episodeIdOf(item) || pid);
  const secondaryActions = item?.type === "USER" ? "" : [
    isPodcast ? `<button data-row-action="subscribe" role="menuitem" ${subscribed ? "disabled" : ""}>${subscribed ? "已订阅" : "订阅节目"}</button>` : "",
    canResolveEpisode ? `<button data-row-action="download" role="menuitem">下载音频</button>` : "",
    canResolveEpisode ? `<button data-row-action="transcribe" role="menuitem">${transcriptActionLabel()}</button>` : "",
    episodeIdOf(item) ? `<button data-row-action="queue" role="menuitem">加入播放队列</button>` : "",
    episodeIdOf(item) ? `<button data-row-action="copy-episode" role="menuitem">复制单集链接</button>` : "",
    canViewPodcast ? `<button data-row-action="copy-podcast" role="menuitem">复制节目链接</button>` : ""
  ].join("");
  const actions = item?.type === "USER" ? "" : isPodcast ? `<button class="row-action" data-row-action="view-podcast">查看单集</button><button class="row-action" data-row-action="subscribe">${subscribed?"已订阅":"订阅节目"}</button>` : `
    <button class="row-action play-row" data-row-action="play" aria-label="播放" data-play-eid="${esc(episodeIdOf(item))}">${uiIcon("play")}</button><button class="row-action quick-transcribe" data-row-action="transcribe">转写</button>
    <button class="row-action" data-row-action="view-podcast" ${canViewPodcast ? "" : "disabled"}>查看节目</button>
    ${summaryActionButton(item, "row-action is-primary", 'data-row-action="summarize"')}
    ${moreActions(secondaryActions, "action-menu-row")}`;
  return `<article class="episode-row" data-index="${index}">
    <div class="episode-thumb">${imageOf(item) ? `<img src="${esc(imageOf(item))}" alt="" />` : ""}</div>
    <div class="episode-meta"><strong>${esc(titleOf(item))}</strong>${isPodcast?"":episodeCardFacts(item)}${descriptionBlock(searchResultText(item, isPodcast))}</div>
    <div class="row-actions">${actions}</div>
  </article>`;
}

function bindSearchRows(holder, items) {
  syncPlayState();
  $$(".episode-row", holder).forEach((row) => row.addEventListener("click", (event) => {
    const item = items[Number(row.dataset.index)];
    const control = event.target.closest("button, summary");
    if (!control) {
      if (isPodcastItem(item)) openPodcast(item);
      else if (episodeIdOf(item)) openEpisode(item);
      return;
    }
    if (control.tagName === "SUMMARY") return;
    if (control.matches(".range-trigger")) return openRange(item);
    const action = control.dataset.rowAction;
    closeActionMenu(control);
    if (action === "toggle-description") {
      const wrapper = control.closest(".result-description-wrap");
      wrapper?.classList.toggle("is-collapsed");
      control.textContent = wrapper?.classList.contains("is-collapsed") ? "展开" : "收起";
      return;
    }
    if (action === "play") toggleRow(item);
    if (action === "view-podcast") openPodcast(item);
    if (action === "summarize") summarizeEpisode(item).catch((error) => notify(error.message));
    if (action === "subscribe") toggleSubscription(item, control);
    if (action === "download") downloadEpisodeAudio(item);
    if (action === "transcribe") exportEpisodeTranscript(item, control);
    if (action === "queue") addToQueue(item);
    if (action === "copy-episode") copyEpisodeLink(item);
    if (action === "copy-podcast") copyPodcastLink(item);
  }));
}

function renderSubscriptionsPage(root) {
  let page = state.subscriptionPages;
  if (!page || page.auth !== state.auth) {
    page = { auth: state.auth, items: [], cursor: "", seenCursors: new Set(), loaded: false, busy: false, error: "" };
    state.subscriptionPages = page;
  }
  root.innerHTML = `<section>
    <div class="section-heading"><h2>我的订阅</h2></div>
    <div id="subscriptions-list" class="feed-grid"></div>
    <p id="subscriptions-status" role="status"></p>
    <button id="subscriptions-more" class="mini-button" type="button" hidden>加载更多</button>
    <button id="subscriptions-login" class="mini-button" type="button" hidden>去登录</button>
  </section>`;
  $("#subscriptions-more").addEventListener("click", () => loadSubscriptions(page));
  $("#subscriptions-login").addEventListener("click", openLogin);
  renderSubscriptionItems(page);
  if (!page.loaded && !page.error) loadSubscriptions(page);
}

function renderSubscriptionItems(page) {
  const holder = $("#subscriptions-list");
  if (!holder || state.subscriptionPages !== page) return;
  holder.innerHTML = page.items.length
    ? page.items.map((item, index) => podcastCard(item, index)).join("")
    : page.loaded && !page.cursor ? '<div class="empty">还没有订阅节目。</div>' : "";
  bindCardActions(holder, page.items);
  $("#subscriptions-status").textContent = page.busy ? "正在读取你的订阅……" : page.error;
  const more = $("#subscriptions-more");
  more.hidden = !page.cursor && !page.error;
  more.disabled = page.busy;
  more.textContent = page.error ? "重试" : "加载更多";
  $("#subscriptions-login").hidden = !page.error || Boolean(page.auth);
}

async function loadSubscriptions(page) {
  if (page.busy || (page.loaded && !page.cursor)) return;
  page.busy = true;
  page.error = "";
  renderSubscriptionItems(page);
  try {
    const body = { limit: "20", sortOrder: "desc", sortBy: "subscribedAt" };
    if (page.cursor) body.loadMoreKey = page.cursor;
    const response = await api("/subscription", body);
    if (state.subscriptionPages !== page || state.auth !== page.auth) return;
    const items = listOf(response);
    const seen = new Set(page.items.map(podcastIdOf));
    for (const value of items) {
      const item = itemOf(value);
      const pid = podcastIdOf(item);
      if (!isPodcastItem(item) || seen.has(pid)) continue;
      page.items.push(item);
      seen.add(pid);
      state.subscribedPids.add(pid);
    }
    const key = response?.data?.loadMoreKey ?? response?.data?.loadNextKey
      ?? response?.loadMoreKey ?? response?.loadNextKey;
    page.cursor = items.length && typeof key === "string" && !page.seenCursors.has(key) ? key : "";
    if (page.cursor) page.seenCursors.add(page.cursor);
    page.loaded = true;
  } catch (error) {
    page.error = error.message;
  } finally {
    page.busy = false;
    renderSubscriptionItems(page);
  }
}

function renderQueuePage(root) {
  const currentEid = episodeIdOf(state.current);
  root.innerHTML = `<section>
    <div class="section-heading"><h2>播放队列</h2><span>${state.queue.length} 集</span></div>
    <div id="playback-queue" class="queue-list">
      ${state.queue.length ? state.queue.map((entry, index) => `
        <article class="queue-row" data-eid="${esc(entry.eid)}">
          <div class="episode-meta">
            <strong>${esc(entry.title)}</strong>
            <span>${[entry.podcastTitle, currentEid === entry.eid ? "当前单集" : ""].filter(Boolean).map(esc).join(" · ")}</span>
          </div>
          <div class="queue-actions">
            <button class="mini-button" type="button" data-queue-action="play">播放</button>
            <button class="mini-button" type="button" data-queue-action="up" aria-label="上移" ${index ? "" : "disabled"}>↑</button>
            <button class="mini-button" type="button" data-queue-action="down" aria-label="下移" ${index < state.queue.length - 1 ? "" : "disabled"}>↓</button>
            <button class="mini-button" type="button" data-queue-action="remove">移除</button>
          </div>
        </article>`).join("") : '<div class="empty">从单集的操作菜单加入待播放的内容。</div>'}
    </div>
  </section>`;
  $("#playback-queue").addEventListener("click", (event) => {
    const control = event.target.closest("[data-queue-action]");
    const entry = state.queue.find(({ eid }) => eid === control?.closest("[data-eid]")?.dataset.eid);
    if (!entry) return;
    const action = control.dataset.queueAction;
    if (action === "play") playEpisode(queuedEpisode(entry));
    else updateQueue({ action, eid: entry.eid }).catch((error) => notify(error.message));
  });
}

function queuedEpisode(entry) {
  return { eid: entry.eid, title: entry.title, podcast: { title: entry.podcastTitle }, type: "EPISODE" };
}

function syncQueue(list) {
  const previous = state.queue;
  const currentEid = episodeIdOf(state.current);
  if (list.some(({ eid }) => eid === currentEid) || !list.length) {
    state.removedQueueSuccessor = undefined;
  } else {
    const anchor = previous.findIndex(({ eid }) => eid === currentEid);
    const successor = state.removedQueueSuccessor;
    const removedIndex = anchor >= 0 ? anchor
      : list.some(({ eid }) => eid === successor) ? -1
      : previous.findIndex(({ eid }) => eid === successor);
    if (removedIndex >= 0) {
      state.removedQueueSuccessor = previous.slice(removedIndex + 1)
        .find(({ eid }) => list.some((entry) => entry.eid === eid))?.eid ?? null;
    }
  }
  state.queue = list;
  refreshQueueControls();
}

function nextQueueEntry() {
  const currentEid = episodeIdOf(state.current);
  const at = state.queue.findIndex(({ eid }) => eid === currentEid);
  if (at >= 0) return state.queue[at + 1];
  if (state.removedQueueSuccessor === undefined) return state.queue[0];
  return state.queue.find(({ eid }) => eid === state.removedQueueSuccessor);
}

function refreshQueueControls() {
  $("#queue-next-button").disabled = !nextQueueEntry();
  if (state.route === "queue" && !state.episodeView && !state.podcastView) {
    renderQueuePage($("#page-content"));
  }
}

function loadQueue() {
  const task = send("get-playback-queue").then((list) => {
    if (state.queueRefresh !== task) return state.queueRefresh;
    syncQueue(list);
  });
  state.queueRefresh = task;
  return task;
}

async function restorePlayback() {
  const storedQueue = JSON.parse(localStorage.getItem(PLAYBACK_QUEUE_KEY) || "[]");
  const queue = Array.isArray(storedQueue) ? storedQueue.filter((entry) => entry?.eid) : [];
  const positionKeys = Object.keys(localStorage).filter((key) => key.startsWith(LEGACY_POSITION_PREFIX));
  if (queue.length || positionKeys.length) {
    const entries = queue.map(({ eid, title, podcast }) => ({ eid, title, podcastTitle: podcast?.title }));
    const positions = positionKeys.map((key) => [key.slice(LEGACY_POSITION_PREFIX.length), Number(localStorage.getItem(key))]);
    await send("import-playback", { entries, positions });
    localStorage.removeItem(PLAYBACK_QUEUE_KEY);
    for (const key of positionKeys) localStorage.removeItem(key);
  }
  const episode = JSON.parse(localStorage.getItem(LAST_EPISODE_KEY) || "null");
  const eid = episodeIdOf(episode);
  if (!eid) return;
  const seconds = await send("get-playback-progress", { eid });
  if (!state.current && !state.pendingPlayback) showPlayerEpisode(episode, seconds);
}

async function updateQueue(payload) {
  await send("update-playback-queue", { payload });
  await loadQueue();
}

async function addToQueue(item) {
  const eid = episodeIdOf(item);
  if (!eid) return;
  try {
    await updateQueue({ action: "add", entry: {
      eid, title: titleOf(item), podcastTitle: item?.podcast?.title || item?.podcast?.name || ""
    } });
    notify("已加入播放队列");
  } catch (error) {
    notify(error.message);
  }
}

function openPodcast(item) {
  const podcast = podcastOf(item);
  const pid = podcastIdOf(podcast);
  if (!pid) return notify("无法识别这个节目");
  state.navigationRequest += 1;
  state.episodeView = null;
  state.podcastView = {
    podcast,
    episodes: null,
    sourceRoute: state.route,
    scrollY: window.scrollY
  };
  $("#route-eyebrow").textContent = "PROGRAM ARCHIVE";
  $("#route-title").textContent = titleOf(podcast);
  $("#back-button").hidden = false;
  renderRoute();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function closePodcast() {
  if (!state.podcastView) return;
  state.navigationRequest += 1;
  const { sourceRoute, scrollY } = state.podcastView;
  state.podcastView = null;
  state.route = sourceRoute;
  const [eyebrow, title] = routeMeta[sourceRoute];
  $("#route-eyebrow").textContent = eyebrow;
  $("#route-title").textContent = title;
  $("#back-button").hidden = true;
  renderRoute();
  requestAnimationFrame(() => window.scrollTo({ top: scrollY, behavior: "auto" }));
}

function closeEpisode() {
  if (!state.episodeView) return;
  state.navigationRequest += 1;
  const { scrollY } = state.episodeView;
  state.episodeView = null;
  if (state.podcastView) {
    $("#route-eyebrow").textContent = "PROGRAM ARCHIVE";
    $("#route-title").textContent = titleOf(state.podcastView.podcast);
    $("#back-button").hidden = false;
  } else {
    const [eyebrow, title] = routeMeta[state.route];
    $("#route-eyebrow").textContent = eyebrow;
    $("#route-title").textContent = title;
    $("#back-button").hidden = true;
  }
  renderRoute();
  requestAnimationFrame(() => window.scrollTo({ top: scrollY, behavior: "auto" }));
}

function timestampDeepLink(item, seconds) {
  return XYZEpisodeContent.deepLink(episodeIdOf(item), seconds);
}

async function seekToTimestamp(episode, seconds, { scroll = false } = {}) {
  const target = Number(seconds);
  if (!episodeIdOf(episode) || !Number.isFinite(target) || target < 0) return;
  const request = await playEpisode(episode, { startAt: target });
  if (scroll && request && request === state.playbackRequest
      && episodeIdOf(state.episodeView?.episode) === episodeIdOf(episode)) {
    document.querySelector(`[data-content-timestamp="${Math.floor(target)}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

function renderEpisodeContentBlocks(episode) {
  const content = episodeContentOf(episode);
  const blocks = XYZEpisodeContent.parseContent(content);
  if (!blocks.length) return `<div class="empty">这期暂时没有 Show Notes 正文。</div>`;
  let listOpen = false;
  const output = [];
  const closeList = () => {
    if (listOpen) output.push("</ul>");
    listOpen = false;
  };

  blocks.forEach((block) => {
    if (block.type !== "bullet") closeList();
    if (block.type === "heading") {
      output.push(`<h2>${esc(block.text)}</h2>`);
    } else if (block.type === "timestamp") {
      const deepLink = timestampDeepLink(episode, block.seconds);
      output.push(`<div class="episode-timestamp-row" data-content-timestamp="${block.seconds}">
        <button class="timestamp-button" type="button" data-seek-seconds="${block.seconds}" title="跳转到 ${esc(block.label)}">${esc(block.label)}</button>
        <p>${esc(block.text || "从这里继续收听")}</p>
        ${deepLink ? `<a href="${esc(deepLink)}" title="在小宇宙打开这个时间点">小宇宙 ↗</a>` : ""}
      </div>`);
    } else if (block.type === "bullet") {
      if (!listOpen) {
        output.push('<ul class="episode-content-list">');
        listOpen = true;
      }
      output.push(`<li>${esc(block.text)}</li>`);
    } else {
      output.push(`<p>${esc(block.text)}</p>`);
    }
  });
  closeList();
  return output.join("");
}

function renderEpisodePage(root) {
  const episode = state.episodeView.episode;
  const published = episode?.pubDate || episode?.publishedAt || episode?.createdAt || "";
  const publishedText = published ? new Date(published).toLocaleString("zh-CN", { dateStyle: "medium" }) : "";
  const sourceUrl = episodeLinkOf(episode);
  const timeline = XYZEpisodeContent.extractTimeline(episodeContentOf(episode));
  const duration = durationOf(episode);
  root.innerHTML = `
    <article class="episode-content-page">
      <header class="episode-reading-header">
        <h1>${esc(titleOf(episode))}</h1>
        <div class="episode-detail-toolbar">
          <div class="episode-detail-actions">
            <button id="episode-play-button" class="mini-button" type="button">播放</button>
            <button id="episode-queue-button" class="mini-button" type="button">加入播放队列</button>
            ${summaryActionButton(episode, "primary-button", 'id="episode-summary-button" type="button"')}
            <button id="episode-transcribe-button" class="mini-button" type="button">${transcriptActionLabel()}</button>
            <button id="retry-episode-summary" class="mini-button" type="button" hidden>重试总结</button>
          </div>
          <div class="episode-content-meta" aria-label="单集信息">
            ${duration ? `<span>${esc(formatTime(duration))}</span>` : ""}
            ${publishedText ? `<span>${esc(publishedText)}</span>` : ""}
            ${sourceUrl ? `<a href="${esc(sourceUrl)}" target="_blank" rel="noreferrer">在小宇宙打开 ↗</a>` : ""}
          </div>
        </div>
        <p id="episode-summary-status" class="processing-status" role="status" hidden></p>
        <div id="saved-files"></div>
      </header>
      ${timeline.length ? `<section class="episode-chapter-strip" aria-label="本期时间轴">
        ${timeline.map((item) => `<button type="button" data-seek-seconds="${item.seconds}"><strong>${esc(item.label)}</strong><span>${esc(item.text || "继续收听")}</span></button>`).join("")}
      </section>` : ""}
      <section class="episode-show-notes">
        <div class="section-heading"><h2>本期内容</h2><span>${timeline.length ? `${timeline.length} TIMESTAMPS` : "SHOW NOTES"}</span></div>
        <div class="episode-content-body">${renderEpisodeContentBlocks(episode)}</div>
      </section>
    </article>`;
  $$("[data-seek-seconds]", root).forEach((button) => button.addEventListener("click", () => seekToTimestamp(episode, button.dataset.seekSeconds)));
  $(".range-trigger",root)?.addEventListener("click",()=>openRange(episode));
  $$("[data-content-timestamp]",root).forEach(row=>{
    const button=document.createElement("button");
    button.className="chapter-summary";
    button.textContent="总结本章";
    button.onclick=()=>openRange(episode,Number(row.dataset.contentTimestamp));
    row.append(button);
  });
  $("#episode-play-button", root).addEventListener("click", () => {
    if (episodeIdOf(state.current)===episodeIdOf(episode) && !$("#audio").paused) $("#audio").pause();
    else playEpisode(episode);
  });
  $("#episode-queue-button", root).addEventListener("click", () => addToQueue(episode));
  $("#episode-transcribe-button", root).addEventListener("click", (event) => exportEpisodeTranscript(episode, event.currentTarget));
  $("#episode-summary-button", root).addEventListener("click", () => summarizeEpisode(episode).catch((error) => notify(error.message)));
  $("#retry-episode-summary", root).addEventListener("click", () => summarizeEpisode(episode, state.summaryRuns.get(episodeIdOf(episode))?.selection).catch((error) => notify(error.message)));
  renderEpisodeSummaryStatus();
  syncPlayState();
  refreshFiles();
}

function renderPodcastPage(root) {
  const view = state.podcastView;
  const podcast = view.podcast;
  const image = imageOf(podcast);
  const author = podcast?.author?.nickname || podcast?.author?.name || "小宇宙节目";
  const description = podcast?.description || podcast?.brief || podcast?.introduction || "暂无节目简介。";
  const subscribed = state.subscribedPids.has(podcastIdOf(podcast));
  root.innerHTML = `
    <section class="podcast-detail">
      <header class="podcast-detail-hero">
        <div class="podcast-detail-cover">${image ? `<img src="${esc(image)}" alt="${esc(titleOf(podcast))}" />` : "<span>◌</span>"}</div>
        <div class="podcast-detail-copy">
          <div class="route-eyebrow">PODCAST ARCHIVE</div>
          <h1>${esc(titleOf(podcast))}</h1>
          <p class="podcast-detail-author">${esc(author)}</p>
          <p class="podcast-detail-description">${esc(description)}</p>
          <div class="podcast-detail-actions">
            <button id="detail-subscribe" class="primary-button" type="button" ${subscribed ? "disabled" : ""}>${subscribed ? "已订阅" : "订阅节目"}</button>
            <button id="detail-copy-podcast" class="secondary-button" type="button">复制节目链接</button>
          </div>
        </div>
      </header>
      <div class="section-heading"><h2>全部单集</h2><span>EPISODE ARCHIVE</span></div>
      <div id="podcast-episodes" class="result-list">${view.episodes === null ? '<div class="loading">正在读取节目单集……</div>' : ""}</div>
    </section>`;
  $("#detail-subscribe").addEventListener("click", (event) => toggleSubscription(podcast, event.currentTarget));
  $("#detail-copy-podcast").addEventListener("click", () => copyPodcastLink(podcast));
  if (view.episodes === null) loadPodcastEpisodes(view);
  else renderPodcastEpisodes($("#podcast-episodes"), view.episodes);
}

async function loadPodcastEpisodes(view) {
  const holder = $("#podcast-episodes");
  try {
    const response = await api("/episode_list", { pid: podcastIdOf(view.podcast), order: "desc" });
    if (state.podcastView !== view) return;
    view.episodes = extractContent(response).filter((item) => episodeIdOf(item));
    renderPodcastEpisodes(holder, view.episodes);
  } catch (error) {
    if (state.podcastView !== view) return;
    holder.innerHTML = `<div class="empty">${esc(error.message)}<br /><button class="mini-button" data-retry-episodes>重新加载</button></div>`;
    holder.querySelector("[data-retry-episodes]")?.addEventListener("click", () => {
      holder.innerHTML = `<div class="loading">正在重新读取节目单集……</div>`;
      loadPodcastEpisodes(view);
    });
  }
}

function renderPodcastEpisodes(holder, episodes) {
  holder.innerHTML = episodes.length
    ? episodes.map((episode, index) => podcastEpisodeRow(episode, index)).join("")
    : `<div class="empty">这个节目暂时没有可展示的单集。</div>`;
  bindPodcastEpisodeRows(holder, episodes);
}

function podcastEpisodeRow(episode, index) {
  const published = episode?.pubDate || episode?.publishedAt || episode?.createdAt || "";
  const publishedText = published ? new Date(published).toLocaleDateString("zh-CN") : "节目单集";
  const secondaryActions = [
    `<button data-episode-action="download" role="menuitem">下载音频</button>`,
    `<button data-episode-action="transcribe" role="menuitem">${transcriptActionLabel()}</button>`,
    `<button data-episode-action="queue" role="menuitem">加入播放队列</button>`,
    `<button data-episode-action="copy-episode" role="menuitem">复制单集链接</button>`,
    `<button data-episode-action="copy-podcast" role="menuitem">复制节目链接</button>`
  ].join("");
  return `<article class="episode-row podcast-episode-row" data-index="${index}">
    <div class="episode-thumb">${imageOf(episode) ? `<img src="${esc(imageOf(episode))}" alt="" />` : ""}</div>
    <div class="episode-meta"><strong>${esc(titleOf(episode))}</strong><span>${esc(publishedText)}</span></div>
    <div class="row-actions">
      <button class="row-action play-row" data-episode-action="play" aria-label="播放" data-play-eid="${esc(episodeIdOf(episode))}">${uiIcon("play")}</button><button class="row-action quick-transcribe" data-episode-action="transcribe">转写</button>
      <button class="row-action" data-episode-action="view-podcast">查看节目</button>
      ${summaryActionButton(episode, "row-action is-primary", 'data-episode-action="summarize"')}
      ${moreActions(secondaryActions, "action-menu-row")}
    </div>
  </article>`;
}

function bindPodcastEpisodeRows(holder, episodes) {
  syncPlayState();
  $$(".podcast-episode-row", holder).forEach((row) => row.addEventListener("click", (event) => {
    const episode = episodes[Number(row.dataset.index)];
    const control = event.target.closest("button, summary");
    if (!control) return openEpisode(episode);
    if (control.tagName === "SUMMARY") return;
    if (control.matches(".range-trigger")) return openRange(episode);
    const action = control.dataset.episodeAction;
    closeActionMenu(control);
    if (action === "play") toggleRow(episode);
    if (action === "view-podcast") openPodcast(episode);
    if (action === "summarize") summarizeEpisode(episode).catch((error) => notify(error.message));
    if (action === "copy-episode") copyEpisodeLink(episode);
    if (action === "copy-podcast") copyPodcastLink(episode);
    if (action === "download") downloadEpisodeAudio(episode);
    if (action === "transcribe") exportEpisodeTranscript(episode, control);
    if (action === "queue") addToQueue(episode);
  }));
}

function summaryProviderMeta(providerId) {
  return SUMMARY_PROVIDERS.find((provider) => provider.id === providerId)
    || SUMMARY_PROVIDERS[0];
}

function summaryModelById(id) {
  return state.summaryModelDrafts.find((model) => model.id === id);
}

function summaryModelHost(endpoint) {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return "接口地址无效";
  }
}

function renderSummaryModelStatus() {
  const node = $("#summary-provider-status");
  if (!node) return;
  const enabled = state.summaryModelDrafts.filter((model) => model.enabled);
  const configured = enabled.filter((model) => state.summaryModelCredentialStatus[model.id]);
  node.classList.toggle("is-ready", enabled.length > 0 && configured.length > 0);
  node.textContent = !enabled.length
    ? "尚未启用模型，AI 总结暂不可用"
    : `已启用 ${enabled.length} 个模型 · ${configured.length} 个已有凭据 · 默认：${enabled[0].name}`;
}

function renderSummaryModelList() {
  const holder = $("#summary-model-list");
  if (!holder) return;
  const defaultModel = state.summaryModelDrafts.find((model) => model.enabled);
  holder.innerHTML = state.summaryModelDrafts.length
    ? state.summaryModelDrafts.map((model, index) => {
        const provider = summaryProviderMeta(model.provider);
        const configured = Boolean(state.summaryModelCredentialStatus[model.id]);
        return `<article class="summary-model-row${model.enabled ? "" : " is-disabled"}" draggable="true" data-summary-model-id="${esc(model.id)}">
          <span class="summary-model-drag" aria-hidden="true">⠿</span>
          <button class="summary-model-main" type="button" data-edit-summary-model="${esc(model.id)}">
            <strong>${esc(model.name)}${defaultModel?.id === model.id ? '<span class="default-model-badge">默认</span>' : ""}</strong>
            <span>${esc(provider.label)} · ${esc(model.model)} · ${esc(summaryModelHost(model.endpoint))}</span>
          </button>
          <span class="model-key-state${configured ? " is-ready" : ""}">${configured ? "已配置" : "缺少 Key"}</span>
          <label class="model-toggle" aria-label="${esc(`${model.name}启用状态`)}">
            <input type="checkbox" data-toggle-summary-model="${esc(model.id)}" ${model.enabled ? "checked" : ""} />
            <span></span>
          </label>
          <div class="model-order-actions">
            <button type="button" data-move-summary-model="${esc(model.id)}" data-direction="-1" aria-label="上移" ${index === 0 ? "disabled" : ""}>↑</button>
            <button type="button" data-move-summary-model="${esc(model.id)}" data-direction="1" aria-label="下移" ${index === state.summaryModelDrafts.length - 1 ? "disabled" : ""}>↓</button>
          </div>
          <button class="model-delete-button" type="button" data-delete-summary-model="${esc(model.id)}" aria-label="删除模型">×</button>
        </article>`;
      }).join("")
    : `<div class="empty">还没有 AI 总结模型。点击“添加模型”开始配置。</div>`;
  renderSummaryModelStatus();
  bindSummaryModelList();
  document.querySelector("#processing-library")?.refresh?.();
}

async function persistSummaryModels() {
  state.settings = await send("update-settings", {
    settings: {
      summaryModels: state.summaryModelDrafts.map((model) => ({ ...model })),
      activeSummaryModelId: state.settings.activeSummaryModelId || state.summaryModelDrafts.find(model => model.enabled)?.id || ""
    }
  });
  state.summaryModelDrafts = state.settings.summaryModels.map((model) => ({ ...model }));
}

function snapshotSummaryModels() {
  return state.summaryModelDrafts.map((model) => ({ ...model }));
}

async function commitSummaryModelMutation(previousModels) {
  if (state.summaryModelMutationPending) {
    throw new Error("模型配置正在保存，请稍后再试");
  }
  state.summaryModelMutationPending = true;
  try {
    await persistSummaryModels();
  } catch (error) {
    state.summaryModelDrafts = previousModels;
    throw error;
  } finally {
    state.summaryModelMutationPending = false;
    renderSummaryModelList();
  }
}

async function refreshSummaryModelCredentialStatus() {
  if (!state.summaryModelDrafts.length) {
    state.summaryModelCredentialStatus = {};
    renderSummaryModelList();
    return;
  }
  try {
    const result = await send("get-summary-model-credential-status", {
      models: state.summaryModelDrafts.map(({ id, provider }) => ({ id, provider }))
    });
    state.summaryModelCredentialStatus = result.configured || {};
  } catch {
    state.summaryModelCredentialStatus = {};
  }
  renderSummaryModelList();
}

function openSummaryModelEditor(modelId = "") {
  if (!modelId && state.summaryModelDrafts.length >= 20) {
    notify("最多配置 20 个 AI 总结模型");
    return;
  }
  const existing = summaryModelById(modelId);
  const provider = existing?.provider || "custom";
  const defaults = SUMMARY_PROVIDER_DEFAULTS[provider];
  const model = existing || {
    id: `model-${crypto.randomUUID()}`,
    name: "",
    provider,
    endpoint: defaults.endpoint,
    model: defaults.model,
    enabled: true
  };
  state.summaryModelEditorId = model.id;
  $("#summary-model-dialog-title").textContent = existing ? "编辑模型" : "添加模型";
  $("#summary-model-id").value = model.id;
  $("#summary-model-name").value = model.name;
  $("#summary-model-provider").value = model.provider;
  $("#summary-model-endpoint").value = model.endpoint;
  $("#summary-model-model").value = model.model;
  $("#summary-model-api-key").value = "";
  $("#summary-model-enabled").checked = model.enabled;
  $("#summary-model-status").className = "code-status";
  $("#summary-model-status").textContent = state.summaryModelCredentialStatus[model.id]
    ? "API Key 已安全保存；留空不会覆盖。"
    : "尚未保存 API Key。";
  $("#clear-summary-model-key").disabled = !state.summaryModelCredentialStatus[model.id];
  $("#summary-model-dialog").showModal();
}

function summaryModelFromEditor() {
  const provider = $("#summary-model-provider").value;
  return {
    id: $("#summary-model-id").value,
    name: $("#summary-model-name").value.trim(),
    provider,
    endpoint: $("#summary-model-endpoint").value.trim(),
    model: $("#summary-model-model").value.trim(),
    enabled: $("#summary-model-enabled").checked
  };
}

function validatedSummaryModelFromEditor() {
  const model = summaryModelFromEditor();
  if (!model.name) throw new Error("请输入模型名称");
  if (!model.endpoint) throw new Error("请输入 Base URL");
  if (!model.model) throw new Error("请输入 Model ID");
  let endpoint;
  try {
    endpoint = new URL(model.endpoint);
  } catch {
    throw new Error("Base URL 格式无效");
  }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) {
    throw new Error("Base URL 必须使用无凭据的 HTTPS 地址");
  }
  return model;
}

async function saveSummaryModelEditor({ close = true } = {}) {
  const model = validatedSummaryModelFromEditor();
  const apiKey = $("#summary-model-api-key").value.trim();
  const previousModels = snapshotSummaryModels();
  const index = state.summaryModelDrafts.findIndex((item) => item.id === model.id);
  if (index >= 0) state.summaryModelDrafts[index] = model;
  else state.summaryModelDrafts.push(model);
  await commitSummaryModelMutation(previousModels);
  if (apiKey) {
    try {
      const result = await send("save-summary-model-credential", {
        modelId: model.id,
        apiKey
      });
      state.summaryModelCredentialStatus[model.id] = Boolean(result.configured);
    } catch (error) {
      const failedModels = snapshotSummaryModels();
      state.summaryModelDrafts = previousModels;
      try {
        await commitSummaryModelMutation(failedModels);
      } catch (rollbackError) {
        throw new Error(`${error.message}；恢复原模型配置失败：${rollbackError.message}`);
      }
      throw error;
    }
  }
  renderSummaryModelList();
  if (close) $("#summary-model-dialog").close();
  return model;
}

function bindSummaryModelList() {
  $$("[data-edit-summary-model]").forEach((button) => button.addEventListener("click", () => {
    openSummaryModelEditor(button.dataset.editSummaryModel);
  }));
  $$("[data-toggle-summary-model]").forEach((input) => input.addEventListener("change", async () => {
    if (state.summaryModelMutationPending) return renderSummaryModelList();
    const previousModels = snapshotSummaryModels();
    const model = summaryModelById(input.dataset.toggleSummaryModel);
    if (!model) return;
    model.enabled = input.checked;
    try {
      await commitSummaryModelMutation(previousModels);
    } catch (error) {
      notify(error.message);
    }
  }));
  $$("[data-move-summary-model]").forEach((button) => button.addEventListener("click", async () => {
    if (state.summaryModelMutationPending) return;
    const previousModels = snapshotSummaryModels();
    const index = state.summaryModelDrafts.findIndex((item) => item.id === button.dataset.moveSummaryModel);
    const target = index + Number(button.dataset.direction);
    if (index < 0 || target < 0 || target >= state.summaryModelDrafts.length) return;
    [state.summaryModelDrafts[index], state.summaryModelDrafts[target]] = [
      state.summaryModelDrafts[target],
      state.summaryModelDrafts[index]
    ];
    try {
      await commitSummaryModelMutation(previousModels);
    } catch (error) {
      notify(error.message);
    }
  }));
  $$("[data-delete-summary-model]").forEach((button) => button.addEventListener("click", async () => {
    if (state.summaryModelMutationPending) return;
    const model = summaryModelById(button.dataset.deleteSummaryModel);
    if (state.summaryModelDrafts.length === 1) return notify("至少保留一个模型配置");
    if (!model || !confirm(`确认删除模型“${model.name}”？`)) return;
    const previousModels = snapshotSummaryModels();
    state.summaryModelDrafts = state.summaryModelDrafts.filter((item) => item.id !== model.id);
    try {
      await commitSummaryModelMutation(previousModels);
      try {
        await send("save-summary-model-credential", { modelId: model.id, clear: true });
      } catch (error) {
        const deletedModels = snapshotSummaryModels();
        state.summaryModelDrafts = previousModels;
        try {
          await commitSummaryModelMutation(deletedModels);
        } catch (rollbackError) {
          throw new Error(`${error.message}；恢复模型配置失败：${rollbackError.message}`);
        }
        throw error;
      }
      delete state.summaryModelCredentialStatus[model.id];
      renderSummaryModelList();
    } catch (error) {
      notify(error.message);
    }
  }));
  $$(".summary-model-row").forEach((row) => {
    row.addEventListener("dragstart", (event) => event.dataTransfer.setData("text/plain", row.dataset.summaryModelId));
    row.addEventListener("dragover", (event) => event.preventDefault());
    row.addEventListener("drop", async (event) => {
      event.preventDefault();
      if (state.summaryModelMutationPending) return;
      const sourceId = event.dataTransfer.getData("text/plain");
      const targetId = row.dataset.summaryModelId;
      const source = state.summaryModelDrafts.findIndex((item) => item.id === sourceId);
      const target = state.summaryModelDrafts.findIndex((item) => item.id === targetId);
      if (source < 0 || target < 0 || source === target) return;
      const previousModels = snapshotSummaryModels();
      const [model] = state.summaryModelDrafts.splice(source, 1);
      state.summaryModelDrafts.splice(target, 0, model);
      try {
        await commitSummaryModelMutation(previousModels);
      } catch (error) {
        notify(error.message);
      }
    });
  });
}

function initializeSummaryModelDialog() {
  $("#summary-model-provider").addEventListener("change", (event) => {
    const defaults = SUMMARY_PROVIDER_DEFAULTS[event.target.value];
    $("#summary-model-endpoint").value = defaults.endpoint;
    $("#summary-model-model").value = defaults.model;
  });
  $("#summary-model-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("#save-summary-model");
    button.disabled = true;
    button.textContent = "保存中…";
    try {
      await saveSummaryModelEditor();
      notify("模型配置已保存");
    } catch (error) {
      $("#summary-model-status").className = "code-status is-error";
      $("#summary-model-status").textContent = error.message;
    } finally {
      button.disabled = false;
      button.textContent = "完成";
    }
  });
  $("#clear-summary-model-key").addEventListener("click", async (event) => {
    const modelId = $("#summary-model-id").value;
    if (!confirm("确认清除这个模型的 API Key？")) return;
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await send("save-summary-model-credential", {
        modelId,
        clear: true
      });
      state.summaryModelCredentialStatus[modelId] = Boolean(result.configured);
      $("#summary-model-status").className = "code-status";
      $("#summary-model-status").textContent = "API Key 已清除。";
      renderSummaryModelList();
    } catch (error) {
      $("#summary-model-status").className = "code-status is-error";
      $("#summary-model-status").textContent = error.message;
    } finally {
      button.disabled = !state.summaryModelCredentialStatus[modelId];
    }
  });
  $("#test-summary-model").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = "测试中…";
    $("#summary-model-status").className = "code-status is-pending";
    $("#summary-model-status").textContent = "正在连接模型服务…";
    try {
      const model = validatedSummaryModelFromEditor();
      const apiKey = $("#summary-model-api-key").value.trim();
      await send("test-summary-model", { model, apiKey });
      $("#summary-model-status").className = "code-status is-success";
      $("#summary-model-status").textContent = "连接成功。点击“完成”后保存配置。";
    } catch (error) {
      $("#summary-model-status").className = "code-status is-error";
      $("#summary-model-status").textContent = error.message;
    } finally {
      button.disabled = false;
      button.textContent = "测试连接";
    }
  });
}

function processingSelection(settings) {
  const sharedProcessingTool = settings.sharedProcessingTool || "doubao-cli";
  const transcriptionTool = settings.transcriptionTool
    || (settings.asrProvider === "local_qwen" ? "local_qwen" : "custom");
  const summaryTool = settings.summaryTool || "custom";
  return {
    processingMode: settings.processingMode || (settings.asrProvider ? "separate" : "shared"),
    sharedProcessingTool,
    transcriptionTool,
    summaryTool
  };
}

function effectiveProcessingTools(selection) {
  if (selection.processingMode === "shared") {
    return { transcription: selection.sharedProcessingTool, summary: selection.sharedProcessingTool };
  }
  return { transcription: selection.transcriptionTool, summary: selection.summaryTool };
}

function processingToolOptions({ includeLocal = false, selected = "" } = {}) {
  return Object.entries(PROCESSING_TOOLS)
    .filter(([id]) => id !== "local_qwen" || includeLocal)
    .map(([id, label]) => `<option value="${id}" ${id === selected ? "selected" : ""}>${label}</option>`)
    .join("");
}

function readProcessingSelection() {
  return {
    processingMode: $('input[name="processing-mode"]:checked').value,
    sharedProcessingTool: $("#shared-processing-tool").value,
    transcriptionTool: $("#transcription-tool").value,
    summaryTool: $("#summary-tool").value
  };
}

function savedAsrCredentialMessage(status, provider) {
  const configured = {
    qwen: status.qwenConfigured,
    doubao: status.doubaoConfigured,
    custom: status.customAsrConfigured
  }[provider];
  return configured ? "已保存 API Key" : "尚未保存 API Key";
}

function bindProcessingConnectionTest(buttonSelector, statusSelector, testConnection) {
  $(buttonSelector).addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const status = $(statusSelector);
    button.disabled = true;
    status.dataset.tone = "";
    status.textContent = "正在测试连接…";
    try {
      const result = await testConnection();
      if (!result?.connected) throw new Error("服务未确认连接成功");
      status.dataset.tone = "success";
      status.textContent = "连接成功";
    } catch (error) {
      status.dataset.tone = "error";
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

function authorSupportContent({ popover = false } = {}) {
  return `${popover ? '<button id="close-author-support" class="dialog-close" type="button" aria-label="关闭支持作者">×</button>' : ''}
    <h${popover ? '2 id="author-support-title"' : '3'}>支持作者</h${popover ? '2' : '3'}>
    <div class="author-support-copy">
      <p>插件制作不易</p>
      ${popover ? '' : '<p>开发维护已报废n个周额度，上架也需要注册费且流程较为繁琐</p>'}
      <p>如果好用，感谢各位金主爹妈打赏助力回血</p>
    </div>
    <button class="author-support-qr" type="button" data-enlarge-author-support aria-label="放大作者赞赏码">
      <img src="assets/author-support.png" alt="作者的微信赞赏码，请使用微信扫一扫" />
      <span>微信扫码 · 点击图片放大</span>
    </button>`;
}

function initializeAuthorSupport() {
  const button = $("#author-support-button");
  const popover = $("#author-support-popover");
  const imageDialog = $("#author-support-image-dialog");
  popover.innerHTML = authorSupportContent({ popover: true });
  let pinned = false;
  let closeTimer;
  const cancelClose = () => clearTimeout(closeTimer);
  const position = () => {
    if (popover.hidden) return;
    const anchor = button.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    popover.style.left = `${Math.max(12, Math.min(anchor.right - popover.offsetWidth, width - popover.offsetWidth - 12))}px`;
    popover.style.top = `${Math.max(12, Math.min(anchor.bottom + 10, window.innerHeight - popover.offsetHeight - 12))}px`;
  };
  const open = () => {
    cancelClose();
    popover.hidden = false;
    button.setAttribute("aria-expanded", "true");
    position();
  };
  const close = () => {
    cancelClose();
    pinned = false;
    popover.hidden = true;
    button.setAttribute("aria-expanded", "false");
  };
  const scheduleClose = () => {
    cancelClose();
    if (!pinned) closeTimer = setTimeout(close, 220);
  };
  for (const node of [button, popover]) {
    node.addEventListener("pointerenter", event => {
      if (event.pointerType !== "touch") open();
    });
    node.addEventListener("pointerleave", scheduleClose);
    node.addEventListener("focusin", open);
    node.addEventListener("focusout", event => {
      if (!button.contains(event.relatedTarget) && !popover.contains(event.relatedTarget)) scheduleClose();
    });
  }
  button.addEventListener("click", () => {
    if (pinned) close();
    else { pinned = true; open(); }
  });
  $("#close-author-support").addEventListener("click", close);
  document.addEventListener("pointerdown", event => {
    if (!popover.hidden && !button.contains(event.target) && !popover.contains(event.target)) close();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !imageDialog.open) close();
  });
  document.addEventListener("click", event => {
    const imageButton = event.target.closest("[data-enlarge-author-support]");
    if (!imageButton) return;
    close();
    imageDialog.showModal();
  });
  window.addEventListener("resize", position);
  window.addEventListener("scroll", position, { capture: true, passive: true });
}

function renderSettingsPage(root) {
  const settings = state.settings || {};
  const processing = processingSelection(settings);
  const allowedTabs = new Set(["files", "processing", "account", "support"]);
  const activeSettingsTab = allowedTabs.has(state.settingsTab) ? state.settingsTab : "files";
  state.settingsTab = activeSettingsTab;
  const panelHidden = (id) => activeSettingsTab === id ? "" : "hidden";
  const audioPath = String(settings.audioDownloadPath || "");
  const transcriptPath = String(settings.transcriptDownloadPath || "");
  const summaryPath = String(settings.summaryDownloadPath || "");
  state.summaryModelDrafts = (settings.summaryModels || []).map((model) => ({ ...model }));
  state.summaryPromptDrafts = (settings.summaryPromptVersions || []).map((prompt) => ({ ...prompt }));
  root.innerHTML = `
    <section class="settings-page">
      <nav class="settings-tabs" role="tablist" aria-label="设置分类">
        <button type="button" role="tab" aria-selected="${activeSettingsTab === "files"}" data-settings-tab="files" class="${activeSettingsTab === "files" ? "is-active" : ""}">文件与助手</button>
        <button type="button" role="tab" aria-selected="${activeSettingsTab === "processing"}" data-settings-tab="processing" class="${activeSettingsTab === "processing" ? "is-active" : ""}">转写与总结</button>
        <button type="button" role="tab" aria-selected="${activeSettingsTab === "account"}" data-settings-tab="account" class="${activeSettingsTab === "account" ? "is-active" : ""}">账号</button>
        <button type="button" role="tab" aria-selected="${activeSettingsTab === "support"}" data-settings-tab="support" class="${activeSettingsTab === "support" ? "is-active" : ""}">支持作者</button>
      </nav>
      <form id="settings-form" class="settings-form" novalidate>
        <section class="settings-section settings-panel" data-settings-panel="files" ${panelHidden("files")}>
          <div class="settings-section-heading"><h3>文件与本地助手</h3></div>
          <label>音频保存目录
            <div class="path-input-row"><input id="audio-download-path" type="text" value="${esc(audioPath)}" placeholder="留空使用浏览器默认下载目录/小宇宙音频" autocomplete="off" /><button type="button" class="secondary-button" data-choose-directory="audio-download-path">选择目录</button></div>
          </label>
          <label>文字稿保存目录
            <div class="path-input-row"><input id="transcript-download-path" type="text" value="${esc(transcriptPath)}" placeholder="留空使用浏览器默认下载目录/小宇宙转写稿" autocomplete="off" /><button type="button" class="secondary-button" data-choose-directory="transcript-download-path">选择目录</button></div>
          </label>
          <label>AI 总结稿保存目录
            <div class="path-input-row"><input id="summary-download-path" type="text" value="${esc(summaryPath)}" placeholder="留空使用文字稿保存目录" autocomplete="off" /><button type="button" class="secondary-button" data-choose-directory="summary-download-path">选择目录</button></div>
          </label>
          <label class="checkbox-row"><input id="download-save-as" type="checkbox" ${settings.downloadSaveAs ? "checked" : ""} /><span>使用浏览器默认目录时，每次下载询问保存位置</span></label>
          <div id="native-host-status" class="native-host-status">正在检测本地文件助手……</div>
          <div class="native-install-guide">
            <strong id="native-install-title">本地助手安装</strong>
            <p id="native-install-description">正在识别操作系统并生成安装指令……</p>
          </div>
          <div id="native-host-diagnostics" class="native-host-diagnostics">
            <div><span>系统</span><code id="native-platform">检测中…</code></div>
            <div><span>扩展 ID</span><code id="native-extension-id">检测中…</code></div>
            <div><span>Manifest</span><code id="native-manifest-path">检测中…</code></div>
            <div><span>Host</span><code id="native-host-path">检测中…</code></div>
            <div><span>安装命令</span><code id="native-install-command">检测中…</code></div>
            <div class="native-host-actions">
              <button id="copy-native-install-command" class="mini-button" type="button">复制安装命令</button>
              <a id="native-host-help" href="https://github.com/QWE38qwe/xiaoyuzhou-desktop#3-安装-native-host" target="_blank" rel="noreferrer">查看安装说明</a>
            </div>
          </div>
        </section>
        <section class="settings-section settings-panel processing-settings" data-settings-panel="processing" ${panelHidden("processing")}>
          <fieldset class="processing-mode">
            <legend>配置方式</legend>
            <label><input type="radio" name="processing-mode" value="shared" ${processing.processingMode === "shared" ? "checked" : ""} /><span>使用同一工具</span></label>
            <label><input type="radio" name="processing-mode" value="separate" ${processing.processingMode === "separate" ? "checked" : ""} /><span>分别设置</span></label>
          </fieldset>
          <div class="processing-tool-grid" data-processing-mode="shared" hidden>
            <label>转写与总结工具<select id="shared-processing-tool">${processingToolOptions({ selected: processing.sharedProcessingTool })}</select></label>
          </div>
          <div class="processing-tool-grid" data-processing-mode="separate" hidden>
            <label>转写工具<select id="transcription-tool">${processingToolOptions({ includeLocal: true, selected: processing.transcriptionTool })}</select></label>
            <label>总结工具<select id="summary-tool">${processingToolOptions({ selected: processing.summaryTool })}</select></label>
          </div>
          <div id="processing-assistant-setup" class="processing-actions" hidden>
            <p class="processing-status">请先安装并连接本地助手。</p>
            <button id="processing-install-help" class="mini-button" type="button">查看安装说明</button>
          </div>
          ${["doubao-cli", "workbuddy"].map((provider) => `
            <section class="provider-settings processing-provider" data-processing-cli="${provider}" hidden>
              <h3>${PROCESSING_TOOLS[provider]}</h3>
              <p class="processing-status" data-processing-status role="status"></p>
              ${provider === "workbuddy" ? '<p class="field-hint" id="workbuddy-transcription-guide" hidden>音频由 WorkBuddy CLI 在后台转写，可能消耗 WorkBuddy 积分。若当前版本不支持，请在音频转写列表中更换工具。</p>' : ""}
              <div class="processing-actions">
                <button type="button" class="secondary-button" data-processing-launch>${provider === "workbuddy" ? "登录 WorkBuddy CLI" : "打开或登录"}</button>
                <button type="button" class="mini-button" data-processing-test>${provider === "workbuddy" ? "测试总结连接" : "测试连接"}</button>
              </div>
            </section>`).join("")}
          <section class="provider-settings processing-provider" id="local-asr-settings" hidden>
            <h3>本地转写</h3>
            <label>本地模型<select id="local-qwen-model"><option value="Qwen/Qwen3-ASR-0.6B">Qwen3-ASR 0.6B（推荐，约 1.2GB 内存）</option><option value="Qwen/Qwen3-ASR-1.7B">Qwen3-ASR 1.7B（高精度，约 3.4GB 内存）</option></select></label>
            <div id="local-qwen-status" class="native-host-status">正在检查本地 Qwen ASR……</div>
            <div class="install-command-row"><code id="local-qwen-install-command">./install_local_asr.sh</code><button id="copy-local-asr-command" class="mini-button" type="button">复制安装命令</button></div>
          </section>
          <section class="provider-settings processing-provider" id="custom-asr-settings" hidden>
          <h3>转写模型</h3>
          <label>接口类型<select id="asr-provider"><option value="custom">OpenAI 兼容</option><option value="qwen">Qwen API</option><option value="doubao">豆包 API</option></select></label>
          <div class="processing-fields" data-asr-provider-settings="custom" hidden>
            <label>接口地址<input id="custom-asr-endpoint" type="url" value="${esc(settings.customAsrEndpoint || "")}" placeholder="https://api.example.com/v1" /></label>
            <label>模型 ID<input id="custom-asr-model" type="text" value="${esc(settings.customAsrModel || "")}" /></label>
            <label>API Key<input id="custom-asr-api-key" type="password" placeholder="留空保留已保存的 Key" autocomplete="new-password" /></label>
            <div class="processing-actions">
              <button id="test-custom-asr" type="button" class="mini-button">测试转写连接</button>
              <span class="field-hint">测试会发送约 1 秒的静音音频。</span>
              <span id="test-custom-asr-status" class="processing-status" role="status"></span>
            </div>
          </div>
          <div class="processing-fields" data-asr-provider-settings="qwen" hidden>
            <label>Qwen API Key<input id="qwen-api-key" type="password" placeholder="已保存则留空；输入新值会覆盖" autocomplete="new-password" /></label>
            <label>API Base URL 或完整地址<input id="qwen-asr-endpoint" type="url" value="${esc(settings.qwenAsrEndpoint || "")}" placeholder="https://dashscope.aliyuncs.com/api/v1" /></label>
            <label>模型<input id="qwen-asr-model" type="text" list="qwen-asr-model-options" value="${esc(settings.qwenAsrModel || "qwen-audio-3.0-asr-flash-filetrans")}" /></label>
            <datalist id="qwen-asr-model-options">
              <option value="qwen-audio-3.0-asr-flash-filetrans"></option>
              <option value="fun-asr"></option>
              <option value="fun-asr-flash-2026-06-15"></option>
              <option value="qwen3-asr-flash-filetrans"></option>
              <option value="qwen3-asr-flash"></option>
            </datalist>
            <p class="field-hint">程序会按模型自动选择异步文件转写、DashScope 同步或 OpenAI-compatible 路径。长播客推荐 <code>qwen-audio-3.0-asr-flash-filetrans</code>；Fun-ASR-Flash 单次最多 5 分钟。</p>
          </div>
          <div class="processing-fields" data-asr-provider-settings="doubao" hidden>
            <label>豆包 API Key<input id="doubao-api-key" type="password" placeholder="已保存则留空；输入新值会覆盖" autocomplete="new-password" /></label>
            <label>接口地址<input id="doubao-asr-endpoint" type="url" value="${esc(settings.doubaoAsrEndpoint || "")}" /></label>
            <label>Resource ID<input id="doubao-asr-resource-id" type="text" value="${esc(settings.doubaoAsrResourceId || "volc.bigasr.auc_turbo")}" /></label>
          </div>
          <p id="asr-provider-status" class="processing-status" role="status">正在检查 API Key…</p>
          </section>
          <section class="provider-settings processing-provider" id="custom-summary-settings" hidden>
          <div class="settings-section-heading model-list-heading">
            <h3>总结模型</h3>
            <button id="add-summary-model" class="secondary-button" type="button">添加模型</button>
          </div>
          <div id="reuse-asr-settings" class="processing-fields" hidden>
            <label class="checkbox-row"><input id="reuse-asr-connection" type="checkbox" ${settings.reuseAsrConnection ? "checked" : ""} /><span>复用转写接口地址和 API Key</span></label>
            <p id="reuse-asr-hint" class="field-hint" hidden>转写接口须使用 OpenAI 兼容格式才能复用。</p>
          </div>
          <div id="reused-summary-fields" class="processing-fields" hidden>
            <label>总结模型 ID<input id="reused-summary-model" type="text" maxlength="160" value="${esc(settings.reusedSummaryModel || "")}" /></label>
            <div class="processing-actions">
              <button id="test-reused-summary-model" type="button" class="mini-button">测试连接</button>
              <span id="reused-summary-status" class="processing-status" role="status"></span>
            </div>
          </div>
          <div id="independent-summary-models" class="processing-fields">
            <div id="summary-model-list" class="summary-model-list"></div>
            <p id="summary-provider-status" class="processing-status" role="status">正在检查模型凭据…</p>
          </div>
          </section>
          <div class="processing-prompt">
            <label for="active-summary-prompt-select">总结提示词</label>
            <select id="active-summary-prompt-select"></select>
            <button id="toggle-prompt-editor" class="mini-button" type="button" aria-expanded="false" aria-controls="prompt-manager">编辑</button>
          </div>
          <div class="prompt-manager" id="prompt-manager" hidden>
            <label>选择版本<select id="summary-prompt-select"></select></label>
            <div class="prompt-meta-grid">
              <label>名称<input id="summary-prompt-name" type="text" maxlength="80" /></label>
              <label>版本<input id="summary-prompt-version" type="text" maxlength="32" /></label>
            </div>
            <label>提示词<textarea id="summary-prompt-content" rows="12" maxlength="20000"></textarea></label>
            <div class="prompt-actions">
              <button id="restore-summary-prompts" class="mini-button" type="button">恢复内置模板</button>
              <button id="clone-summary-prompt" class="secondary-button" type="button">复制为新版本</button>
              <button id="activate-summary-prompt" class="mini-button" type="button">设为当前</button>
              <button id="delete-summary-prompt" class="mini-button is-danger" type="button">删除版本</button>
            </div>
            <p class="field-hint">所有模板均可编辑或删除，保存设置后生效。支持占位符 <code>{{title}}</code>。</p>
          </div>
          <label class="checkbox-row"><input type="checkbox" id="proofread" ${settings.proofread !== false ? "checked" : ""}>AI 校对逐字稿</label>
          <p class="field-hint">用总结模型参考本期内容校对错字和断句。单独转写也可能产生额外费用。</p>
        </section>
        <section class="settings-section settings-panel" data-settings-panel="account" ${panelHidden("account")}>
          <div class="settings-section-heading"><h3>账号与会话</h3></div>
          <div class="account-setting-row">
            <div><strong>${esc(state.auth?.user?.nickname || state.auth?.user?.name || "小宇宙账号")}</strong><span>${state.auth ? "已连接 · 60 分钟无账户请求后自动退出" : "当前未登录"}</span></div>
            ${state.auth ? '<button id="settings-logout-button" class="danger-button" type="button">退出登录</button>' : '<button id="settings-login-button" class="secondary-button" type="button">登录</button>'}
          </div>
        </section>
        <section class="settings-section settings-panel author-support-settings" data-settings-panel="support" ${panelHidden("support")}>
          ${authorSupportContent()}
        </section>
        <button class="primary-button settings-save" type="submit" ${["account", "support"].includes(activeSettingsTab) ? "hidden" : ""}>保存设置</button>
      </form>
    </section>`;
  $$("[data-settings-tab]").forEach((button) => button.addEventListener("click", () => {
    state.settingsTab = button.dataset.settingsTab;
    $$("[data-settings-tab]").forEach((item) => {
      const active = item === button;
      item.classList.toggle("is-active", active);
      item.setAttribute("aria-selected", String(active));
    });
    $$("[data-settings-panel]").forEach((panel) => {
      panel.hidden = panel.dataset.settingsPanel !== state.settingsTab;
    });
    $(".settings-save").hidden = ["account", "support"].includes(state.settingsTab);
    updateProcessingSettings();
  }));
  $("#asr-provider").value = settings.asrProvider === "local_qwen"
    ? "qwen"
    : settings.asrProvider || "custom";
  $("#local-qwen-model").value = settings.localQwenModel || "Qwen/Qwen3-ASR-0.6B";
  let nativeStatus = null;
  let toolStatusRequest = null;
  const settingsForm = $("#settings-form");
  const toolPanels = $$("[data-processing-cli]", settingsForm);
  const refreshToolStatus = () => {
    if (toolStatusRequest) return;
    toolPanels.forEach((panel) => {
      $("[data-processing-status]", panel).textContent = "正在检查安装状态…";
    });
    toolStatusRequest = send("get-processing-tool-status").then(({ tools }) => {
      toolPanels.forEach((panel) => {
        const tool = tools?.[panel.dataset.processingCli];
        $("[data-processing-status]", panel).textContent = tool?.available
          ? "已安装，可测试登录状态"
          : tool?.reason || "未检测到工具，请先安装";
      });
    }).catch((error) => {
      toolPanels.forEach((panel) => {
        $("[data-processing-status]", panel).textContent = "无法检查工具状态，可尝试测试连接";
        $("[data-processing-status]", panel).title = error.message;
      });
      toolStatusRequest = null;
    });
  };
  const renderAsrCredentialStatus = () => {
    if (!nativeStatus) return;
    $("#asr-provider-status").textContent = nativeStatus.available === false
      ? "请先连接本地助手"
      : savedAsrCredentialMessage(nativeStatus, $("#asr-provider").value);
  };
  const renderLocalQwenStatus = () => {
    const localNode = $("#local-qwen-status");
    if (!localNode || !nativeStatus) return;
    const model = $("#local-qwen-model").value;
    const cached = Boolean(nativeStatus.localQwen?.cachedModels?.[model]);
    const supported = nativeStatus.localQwen?.supported !== false;
    localNode.classList.toggle("is-ready", nativeStatus.localQwen?.available);
    localNode.textContent = !supported
      ? nativeStatus.localQwen?.reason || "当前系统不支持本地 Qwen3-ASR"
      : nativeStatus.localQwen?.available
      ? `本地运行时已安装 · 当前模型${cached ? "已缓存" : "将在首次使用时下载"}`
      : "本地运行时未安装，请执行 ./install_local_asr.sh";
  };
  $("#local-qwen-model").addEventListener("change", renderLocalQwenStatus);
  const updateProcessingSettings = () => {
    const selection = readProcessingSelection();
    const { transcription, summary } = effectiveProcessingTools(selection);
    $$("[data-processing-mode]").forEach((node) => {
      node.hidden = node.dataset.processingMode !== selection.processingMode;
    });
    toolPanels.forEach((node) => {
      node.hidden = nativeStatus?.available === false
        || ![transcription, summary].includes(node.dataset.processingCli);
      $(".processing-actions", node).hidden = !nativeStatus?.available;
    });
    $("#processing-assistant-setup").hidden = nativeStatus?.available !== false;
    if (state.settingsTab === "processing" && nativeStatus?.available && toolPanels.some((node) => !node.hidden)) {
      refreshToolStatus();
    }
    $("#local-asr-settings").hidden = transcription !== "local_qwen";
    $("#workbuddy-transcription-guide").hidden = transcription !== "workbuddy";
    $("#custom-asr-settings").hidden = transcription !== "custom";
    $("#custom-summary-settings").hidden = summary !== "custom";
    const asrProvider = $("#asr-provider").value;
    $$("[data-asr-provider-settings]").forEach((node) => {
      node.hidden = node.dataset.asrProviderSettings !== asrProvider;
    });
    const canShowReuse = transcription === "custom" && summary === "custom";
    const reuse = $("#reuse-asr-connection");
    const compatible = asrProvider === "custom";
    reuse.disabled = !compatible;
    if (!compatible) reuse.checked = false;
    const usingSharedConnection = canShowReuse && compatible && reuse.checked;
    $("#reuse-asr-settings").hidden = !canShowReuse;
    $("#reuse-asr-hint").hidden = compatible;
    $("#reused-summary-fields").hidden = !usingSharedConnection;
    $("#independent-summary-models").hidden = usingSharedConnection;
    $("#add-summary-model").hidden = usingSharedConnection;
    renderAsrCredentialStatus();
  };
  updateProcessingSettings();
  $("#processing-install-help").addEventListener("click", () => {
    $('[data-settings-tab="files"]').click();
    $(".native-install-guide").scrollIntoView({ block: "nearest" });
  });
  $("#toggle-prompt-editor").addEventListener("click", (event) => {
    const editor = $("#prompt-manager");
    editor.hidden = !editor.hidden;
    event.currentTarget.setAttribute("aria-expanded", String(!editor.hidden));
    event.currentTarget.textContent = editor.hidden ? "编辑" : "收起";
    if (!editor.hidden) $("#summary-prompt-select").focus();
  });
  for (const control of $$('input[name="processing-mode"], #shared-processing-tool, #transcription-tool, #summary-tool, #asr-provider, #reuse-asr-connection')) {
    control.addEventListener("change", updateProcessingSettings);
  }
  toolPanels.forEach((panel) => {
    const provider = panel.dataset.processingCli;
    const status = $("[data-processing-status]", panel);
    const launch = $("[data-processing-launch]", panel);
    const test = $("[data-processing-test]", panel);
    status.textContent = "正在检查安装状态…";
    const run = async (action, pending, success) => {
      launch.disabled = test.disabled = true;
      status.textContent = pending;
      try {
        await send(action, { provider });
        status.textContent = success;
      } catch (error) {
        status.textContent = error.message;
      } finally {
        launch.disabled = test.disabled = false;
      }
    };
    launch.addEventListener("click", () => {
      if (provider === "workbuddy") {
        return run("login-workbuddy-cli", "正在等待 WorkBuddy 网页授权…", "WorkBuddy CLI 已登录，可以测试总结连接");
      }
      return run("launch-processing-tool", "正在打开工具…", "请在工具中完成登录，然后测试连接");
    });
    test.addEventListener("click", () => run("test-processing-tool", "正在测试连接…", "连接成功"));
  });
  bindProcessingConnectionTest("#test-custom-asr", "#test-custom-asr-status", () => {
    const endpoint = $("#custom-asr-endpoint").value.trim();
    const model = $("#custom-asr-model").value.trim();
    if (!endpoint || !model) throw new Error("请填写转写接口地址和模型 ID");
    return send("test-custom-asr", { endpoint, model, apiKey: $("#custom-asr-api-key").value.trim() });
  });
  bindProcessingConnectionTest("#test-reused-summary-model", "#reused-summary-status", () => {
    const model = {
      provider: "custom",
      endpoint: $("#custom-asr-endpoint").value.trim(),
      model: $("#reused-summary-model").value.trim()
    };
    if (!model.endpoint || !model.model) throw new Error("请填写转写接口地址和总结模型 ID");
    return send("test-summary-model", {
      model,
      reuseAsrConnection: true,
      apiKey: $("#custom-asr-api-key").value.trim()
    });
  });
  renderSummaryModelList();
  $("#add-summary-model").addEventListener("click", () => openSummaryModelEditor());
  $("#settings-logout-button")?.addEventListener("click", openLogoutConfirmation);
  $("#settings-login-button")?.addEventListener("click", openLogin);
  initializeSummaryPromptManager(settings.activeSummaryPromptId);
  const updatePreview = () => {
    const audioValue = $("#audio-download-path").value.trim();
    $("#download-save-as").disabled = Boolean(audioValue);
  };
  updatePreview();
  $("#audio-download-path").addEventListener("input", updatePreview);
  $("#transcript-download-path").addEventListener("input", updatePreview);
  $("#summary-download-path").addEventListener("input", updatePreview);
  $$("[data-choose-directory]").forEach((button) => button.addEventListener("click", async () => {
    try {
      const prompts = {
        "audio-download-path": "请选择音频保存目录",
        "transcript-download-path": "请选择文字稿保存目录",
        "summary-download-path": "请选择 AI 总结稿保存目录"
      };
      const prompt = prompts[button.dataset.chooseDirectory] || "请选择保存目录";
      const data = await send("choose-native-directory", { prompt });
      $(`#${button.dataset.chooseDirectory}`).value = data.path;
      updatePreview();
    } catch (error) {
      notify(error.message);
    }
  }));
  $("#copy-native-install-command").addEventListener("click", async () => {
    const command = $("#native-install-command").textContent;
    try {
      await navigator.clipboard.writeText(command);
      notify("Native Host 安装命令已复制");
    } catch {
      notify(command);
    }
  });
  $("#copy-local-asr-command").addEventListener("click", async () => {
    const command = $("#local-qwen-install-command").textContent;
    if (!command || command === "当前系统不支持") {
      notify("Windows 暂不支持本地 Qwen3-ASR，请使用 API 模式");
      return;
    }
    try {
      await navigator.clipboard.writeText(command);
      notify("本地 Qwen 安装命令已复制");
    } catch {
      notify(command);
    }
  });
  $("#proofread").addEventListener("change", e => {
    if (!e.target.checked) localStorage.removeItem("proofApproved");
    if (e.target.checked && !approveProof()) e.target.checked = false;
  });
  settingsForm.addEventListener("submit", saveSettings);
  settingsForm.addEventListener("asr-credentials-saved", (event) => {
    nativeStatus = { ...nativeStatus, ...event.detail };
    renderAsrCredentialStatus();
  });
  send("get-native-host-status").then((status) => {
    if (!settingsForm.isConnected) return;
    nativeStatus = status;
    const node = $("#native-host-status");
    const [hostMajor = 0, hostMinor = 0, hostPatch = 0] = String(status.version || "0.0.0").split(".").map(Number);
    const needsUpdate = status.available && hostMajor === 0 && (hostMinor < 6 || (hostMinor === 6 && hostPatch < 1));
    node.classList.toggle("is-ready", status.available);
    node.textContent = status.available
      ? `本地文件助手已连接 · ${status.version || "可用"}${needsUpdate ? " · 建议更新以使用新增工具和独立转写凭据，原有配置保留" : ""}`
      : `本地文件助手未连接，目录选择、ASR 和 AI 总结不可用。${status.error || ""}`;
    $(".native-install-guide").hidden = status.available && !needsUpdate;
    $("#native-host-diagnostics").hidden = status.available && !needsUpdate;
    const isWindows = status.platform === "windows";
    $("#native-platform").textContent = isWindows ? "Windows" : "macOS";
    $("#native-install-title").textContent = isWindows
      ? "Windows 安装步骤"
      : "macOS 安装步骤";
    $("#native-install-description").textContent = isWindows
      ? "安装 Python 3 后执行下方命令；完成后彻底退出所有 Chrome 进程，再重新打开浏览器。"
      : "在项目目录用终端执行下方命令；完成后重新加载扩展。";
    $("#native-extension-id").textContent = status.extensionId || "未知";
    $("#native-manifest-path").textContent = status.manifestPath || "未知";
    $("#native-host-path").textContent = status.hostPath || "未知";
    $("#native-install-command").textContent = status.installCommand || "未知";
    $("#native-host-help").href = status.helpUrl;
    const localOption = $("#transcription-tool option[value=local_qwen]");
    const localSupported = status.localQwen?.supported !== false && !isWindows;
    localOption.disabled = !localSupported;
    $("#local-qwen-install-command").textContent = localSupported
      ? status.localAsrInstallCommand || "./install_local_asr.sh"
      : "当前系统不支持";
    $("#copy-local-asr-command").disabled = !localSupported;
    $$("[data-choose-directory]").forEach((button) => {
      button.disabled = !status.available;
      button.title = status.available ? "" : "请先安装并连接 Native Host";
    });

    updateProcessingSettings();
    renderLocalQwenStatus();
    refreshSummaryModelCredentialStatus();
  }).catch((error) => {
    if (!settingsForm.isConnected) return;
    $("#native-host-status").textContent = error.message;
    nativeStatus = { available: false };
    updateProcessingSettings();
  });
  mountProcessingLibrary(updateProcessingSettings);
}

function incrementPromptVersion(value) {
  const parts = String(value || "1.0.0").split(".");
  const last = Number(parts[parts.length - 1]);
  if (Number.isInteger(last)) {
    parts[parts.length - 1] = String(last + 1);
    return parts.join(".");
  }
  return `${value || "1.0.0"}.1`;
}

function summaryPromptById(id) {
  return state.summaryPromptDrafts.find((prompt) => prompt.id === id);
}

function syncSummaryPromptEditor() {
  const prompt = summaryPromptById(state.summaryPromptEditorId);
  if (!prompt || !$("#summary-prompt-content")) return;
  prompt.name = $("#summary-prompt-name").value.trim() || "自定义总结 Prompt";
  prompt.version = $("#summary-prompt-version").value.trim() || "1.0.0";
  prompt.content = $("#summary-prompt-content").value.trim();
}

function refreshSummaryPromptSelect(selectedId) {
  const options = state.summaryPromptDrafts.map((prompt) =>
    `<option value="${esc(prompt.id)}">${esc(prompt.name)} · v${esc(prompt.version)}${prompt.builtin ? "（内置）" : ""}</option>`
  ).join("");
  $("#summary-prompt-select").innerHTML = options;
  $("#summary-prompt-select").value = selectedId;
  $("#active-summary-prompt-select").innerHTML = options;
  $("#active-summary-prompt-select").value = state.summaryPromptActiveId;
}

function loadSummaryPromptEditor(id) {
  const prompt = summaryPromptById(id) || state.summaryPromptDrafts[0];
  if (!prompt) {
    state.summaryPromptEditorId = "";
    for (const id of ["summary-prompt-name", "summary-prompt-version", "summary-prompt-content"]) $("#" + id).value = "";
    $("#delete-summary-prompt").disabled = true;
    $("#activate-summary-prompt").disabled = true;
    return;
  }
  state.summaryPromptEditorId = prompt.id;
  $("#summary-prompt-select").value = prompt.id;
  $("#summary-prompt-name").value = prompt.name;
  $("#summary-prompt-version").value = prompt.version;
  $("#summary-prompt-content").value = prompt.content;
  $("#summary-prompt-name").readOnly = false;
  $("#summary-prompt-version").readOnly = false;
  $("#summary-prompt-content").readOnly = false;
  $("#delete-summary-prompt").disabled = false;
  $("#activate-summary-prompt").disabled = prompt.id === state.summaryPromptActiveId;
}

function initializeSummaryPromptManager(activeId) {
  state.summaryPromptActiveId = activeId || state.summaryPromptDrafts[0]?.id || "";
  refreshSummaryPromptSelect(state.summaryPromptActiveId);
  loadSummaryPromptEditor(state.summaryPromptActiveId);
  $("#active-summary-prompt-select").addEventListener("change", (event) => {
    syncSummaryPromptEditor();
    state.summaryPromptActiveId = event.target.value;
    loadSummaryPromptEditor(state.summaryPromptActiveId);
  });
  $("#summary-prompt-select").addEventListener("change", (event) => {
    syncSummaryPromptEditor();
    loadSummaryPromptEditor(event.target.value);
  });
  $("#restore-summary-prompts").addEventListener("click", async () => {
    syncSummaryPromptEditor();
    try {
      const builtins = await send("get-builtin-summary-prompts");
      const missing = builtins.filter(prompt => !summaryPromptById(prompt.id));
      if (state.summaryPromptDrafts.length + missing.length > 20) throw new Error("模板总数不能超过 20");
      state.summaryPromptDrafts.push(...missing);
      state.summaryPromptActiveId ||= state.summaryPromptDrafts[0]?.id || "";
      refreshSummaryPromptSelect(state.summaryPromptActiveId);
      loadSummaryPromptEditor(state.summaryPromptActiveId);
    } catch (error) { notify(error.message); }
  });
  $("#clone-summary-prompt").addEventListener("click", () => {
    syncSummaryPromptEditor();
    if (state.summaryPromptDrafts.length >= 20) return notify("模板总数不能超过 20");
    const source = summaryPromptById(state.summaryPromptEditorId) || state.summaryPromptDrafts[0];
    const copy = {
      id: `custom-${crypto.randomUUID()}`,
      name: `${source?.name || "总结模板"} 副本`,
      version: incrementPromptVersion(source?.version),
      content: source?.content || "请根据以下文字稿总结要点：{{title}}",
      builtin: false
    };
    state.summaryPromptDrafts.push(copy);
    refreshSummaryPromptSelect(copy.id);
    loadSummaryPromptEditor(copy.id);
  });
  $("#activate-summary-prompt").addEventListener("click", () => {
    syncSummaryPromptEditor();
    state.summaryPromptActiveId = state.summaryPromptEditorId;
    refreshSummaryPromptSelect(state.summaryPromptEditorId);
    loadSummaryPromptEditor(state.summaryPromptEditorId);
    notify("已设为当前 Prompt，保存设置后生效");
  });
  $("#delete-summary-prompt").addEventListener("click", () => {
    const prompt = summaryPromptById(state.summaryPromptEditorId);
    if (!prompt || !confirm(`确认删除 Prompt 版本“${prompt.name}”？`)) return;
    state.summaryPromptDrafts = state.summaryPromptDrafts.filter((item) => item.id !== prompt.id);
    if (state.summaryPromptActiveId === prompt.id) {
      state.summaryPromptActiveId = state.summaryPromptDrafts[0]?.id || "";
    }
    refreshSummaryPromptSelect(state.summaryPromptActiveId);
    loadSummaryPromptEditor(state.summaryPromptActiveId);
  });
}

function podcastLinkOf(item) {
  const pid = podcastIdOf(item);
  return pid ? `https://www.xiaoyuzhoufm.com/podcast/${pid}` : "";
}

function episodeLinkOf(item) {
  const eid = episodeIdOf(item);
  return eid ? `https://www.xiaoyuzhoufm.com/episode/${eid}` : "";
}

function showPlayerTimestampTooltip(button) {
  const tooltip = $("#player-timestamp-tooltip");
  const track = button.closest(".player-progress-track");
  if (!tooltip || !track) return;
  tooltip.textContent = button.dataset.label || "";
  tooltip.classList.add("is-visible");
  requestAnimationFrame(() => {
    const width = tooltip.offsetWidth;
    const trackRect = track.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    const center = buttonRect.left + buttonRect.width / 2;
    const viewportCenter = Math.max(width / 2 + 12, Math.min(window.innerWidth - width / 2 - 12, center));
    tooltip.style.left = `${viewportCenter - trackRect.left}px`;
  });
}

function hidePlayerTimestampTooltip() {
  $("#player-timestamp-tooltip")?.classList.remove("is-visible");
}

function renderPlayerAnchors(item = null) {
  const holder = $("#progress-anchors");
  if (!holder) return;
  const timeline = item ? XYZEpisodeContent.extractTimeline(episodeContentOf(item)) : [];
  const player = $("#audio");
  const audioDuration = player?.readyState >= 1 && player.currentSrc === player.src ? player.duration : 0;
  const duration = Number.isFinite(audioDuration) && audioDuration > 0
    ? audioDuration
    : durationOf(item) || (timeline.at(-1)?.seconds || 0);
  holder.innerHTML = duration > 0
    ? timeline.map((entry) => {
      const left = Math.max(0, Math.min(100, entry.seconds / duration * 100));
      const tooltip = `${entry.label} ${entry.text || "继续收听"}`;
      return `<button
        type="button"
        style="--anchor-position:${left}%"
        data-progress-seconds="${entry.seconds}"
        data-label="${esc(tooltip)}"
        aria-label="${esc(`跳转到 ${entry.label} ${entry.text || ""}`)}"
      ></button>`;
    }).join("")
    : "";
  $$("[data-progress-seconds]", holder).forEach((button) => {
    button.addEventListener("click", () => seekToTimestamp(item, button.dataset.progressSeconds, { scroll: true }));
    button.addEventListener("mouseenter", () => showPlayerTimestampTooltip(button));
    button.addEventListener("focus", () => showPlayerTimestampTooltip(button));
    button.addEventListener("mouseleave", hidePlayerTimestampTooltip);
    button.addEventListener("blur", hidePlayerTimestampTooltip);
  });
  updateActiveProgressAnchor($("#audio")?.currentTime || 0);
}

function updateActiveProgressAnchor(seconds) {
  const anchors = $$("[data-progress-seconds]");
  let active = null;
  anchors.forEach((anchor) => {
    anchor.classList.remove("is-active");
    if (Number(anchor.dataset.progressSeconds) <= seconds + 0.25) active = anchor;
  });
  active?.classList.add("is-active");
}

async function copyLink(url, label) {
  if (!url) return notify(`当前没有可复制的${label}链接`);
  try { await navigator.clipboard.writeText(url); notify("链接已复制"); } catch { notify(url); }
}

function copyEpisodeLink(item) {
  return copyLink(episodeLinkOf(item), "单集");
}

function copyPodcastLink(item) {
  return copyLink(podcastLinkOf(item), "节目");
}

function updatePlayerLinkButtons(item = null) {
  const hasAudio = Boolean(audioOf(item));
  const summaryButton = $("#summarize-button");
  const summarized = Boolean(summaryRecordOf(item));
  const run = state.summaryRuns.get(episodeIdOf(item));
  const transcript = state.transcriptRuns.get(episodeIdOf(item));
  const transcribing = transcript?.pending;
  $("#download-audio-button").disabled = !hasAudio;
  $("#transcribe-audio-button").disabled = !hasAudio || Boolean(transcribing);
  $("#transcribe-audio-button").textContent = transcribing ? (transcript.label || "转写中…") : transcriptActionLabel();
  $("#transcribe-audio-button").title = transcriptSourceLabel();
  $("#player-queue-add").disabled = !episodeIdOf(item);
  $("#quick-transcribe").disabled = !hasAudio || Boolean(transcribing);
  $("#range-button").disabled = !hasAudio;
  summaryButton.disabled = !hasAudio || Boolean(run?.pending);
  summaryButton.textContent = run?.pending ? run.label : summarized ? "已 AI 总结" : "AI 总结";
  summaryButton.classList.toggle("is-complete", summarized);
  summaryButton.title = summarized
    ? "已有总结，再次点击可重新生成"
    : "生成当前单集的 AI 总结";
  $("#view-podcast-button").disabled = !podcastIdOf(item);
  $("#copy-episode-link-button").disabled = !episodeLinkOf(item);
  $("#copy-podcast-link-button").disabled = !podcastLinkOf(item);
}

async function resolveEpisode(item) {
  if (!item) return;
  let eid = episodeIdOf(item);
  let episode = item;
  if (!eid && podcastIdOf(item)) {
    const response = await api("/episode_list", { pid: podcastIdOf(item), order: "desc" });
    const episodes = extractContent(response).filter((candidate) => episodeIdOf(candidate));
    episode = episodes[0] || item;
    eid = episodeIdOf(episode);
  }
  if (eid) {
    try {
      let detail = state.episodeDetails.get(eid);
      if (!detail) {
        if (!state.episodeDetailRequests.has(eid)) {
          const request = api("/episode_detail", { eid }, "GET").then((response) => {
            const result = unwrapDetail(response);
            if (!result || typeof result !== "object" || Array.isArray(result)
                || (episodeIdOf(result) && episodeIdOf(result) !== eid)) {
              throw new Error("服务返回了无效的单集详情");
            }
            state.episodeDetails.set(eid, result);
            return result;
          }).finally(() => state.episodeDetailRequests.delete(eid));
          state.episodeDetailRequests.set(eid, request);
        }
        detail = await state.episodeDetailRequests.get(eid);
      }
      episode = {
        ...episode,
        ...detail,
        eid,
        podcast: detail?.podcast || episode?.podcast
      };
    } catch (error) {
      if (!audioOf(episode)) throw error;
      episode = { ...episode, detailLoadError: error.message };
    }
  }
  return episode;
}

async function downloadEpisodeAudio(item) {
  try {
    const episode = await resolveEpisode(item);
    const audio = audioOf(episode);
    if (!audio) return notify("这集暂时没有可下载的音频地址");
    const result = await send("download-audio", { payload: { url: audio, filename: audioFilenameOf(episode) } });
    if (result?.path) notify(`音频已保存：${result.path}`);
    else notify(state.settings?.downloadSaveAs ? "请选择本地保存位置" : "已开始下载音频");
  } catch (error) {
    notify(error.message);
  }
}

function transcriptSourceLabel() {
  return asrProviderLabel();
}

function transcriptTimelineOf(episode) {
  return XYZEpisodeContent.extractTimeline(episodeContentOf(episode))
    .map((entry) => ({
      seconds: entry.seconds,
      label: entry.label,
      title: entry.text || ""
    }));
}

function rememberTranscriptExport(episode, result, directory) {
  const transcriptPath = result.markdown || result.md || result.txt;
  if (!transcriptPath) throw new Error("文字稿导出完成但未返回文件路径");
  const eid = episodeIdOf(episode);
  if (eid && directory === state.settings?.transcriptDownloadPath) {
    state.transcriptPaths.set(eid, transcriptPath);
  }
  return transcriptPath;
}

function renderProcessingHandoff() {
  const dialog = $("#processing-handoff-dialog");
  $("#processing-handoff-button").hidden = !state.processingHandoffs.size;
  if (dialog.open && !state.processingHandoffs.has(dialog.dataset.jobId)) dialog.close();
}

function initializeProcessingHandoff() {
  const dialog = $("#processing-handoff-dialog");
  $("#processing-handoff-button").addEventListener("click", () => {
    const jobs = [...state.processingHandoffs.values()];
    const currentEpisodeId = episodeIdOf(state.current);
    const job = jobs.find(({ episodeId }) => episodeId === currentEpisodeId) || jobs[0];
    if (!job) return;
    dialog.dataset.jobId = job.jobId;
    $("#handoff-audio-path").textContent = job.handoff.audioPath;
    $("#handoff-result-path").textContent = job.handoff.resultPath;
    $("#handoff-action-status").textContent = "";
    dialog.showModal();
  });
  const bind = (selector, action, success) => {
    $(selector).addEventListener("click", async (event) => {
      const button = event.currentTarget;
      const job = state.processingHandoffs.get(dialog.dataset.jobId);
      if (!job) return;
      const status = $("#handoff-action-status");
      button.disabled = true;
      try {
        await action(job);
        status.textContent = success;
      } catch (error) {
        status.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    });
  };
  bind("#launch-workbuddy-handoff", () => send("launch-processing-tool", { provider: "workbuddy" }), "已打开 WorkBuddy");
  bind("#open-handoff-directory", ({ jobId }) => send("open-processing-job-directory", { jobId }), "已打开任务目录");
  bind("#copy-handoff-prompt", ({ handoff }) => navigator.clipboard.writeText(handoff.prompt), "已复制转写指令");
  bind("#import-handoff-transcript", ({ jobId }) => send("import-workbuddy-transcript", { jobId }), "已导入，正在保存转写稿…");
  bind("#cancel-handoff-job", ({ jobId }) => send("cancel-processing-job", { jobId }), "正在取消转写…");
}

async function waitForProcessingJob(job) {
  if (!job?.jobId) return job;
  while (job.status === "running") {
    if (job.handoff && !state.processingHandoffs.has(job.jobId)) {
      state.processingHandoffs.set(job.jobId, job);
      renderProcessingHandoff();
      const message = "等待 WorkBuddy 转写稿，点击「继续转写」查看步骤";
      if (job.summaryIntent) {
        const run = state.summaryRuns.get(job.episodeId);
        if (run?.pending) setEpisodeSummaryRun(job.episodeId, { ...run, label: "待导入转写稿", message });
      } else {
        const run = state.transcriptRuns.get(job.episodeId);
        if (run?.pending) setEpisodeTranscriptRun(job.episodeId, { ...run, label: "待导入转写稿", message });
      }
      notify(message);
    }
    await new Promise((resolve) => setTimeout(resolve, 1200));
    job = await send("get-processing-job", { jobId: job.jobId });
  }
  if (state.processingHandoffs.delete(job.jobId)) renderProcessingHandoff();
  if (job.status !== "succeeded") throw new Error(job.error || "处理失败");
  return job.result;
}

async function transcribeEpisodeAudio(item, button = null, { onJobStarted, consentScope, selection, retryProof } = {}) {
  const originalText = button?.textContent;
  let eid = episodeIdOf(item);
  let standaloneRun = false;
  try {
    const episode = await resolveEpisode(item);
    eid = episodeIdOf(episode);
    const audio = audioOf(episode);
    if (!audio) throw new Error("这集暂时没有可转写的音频地址");
    if (!consentScope && eid) {
      if (state.transcriptRuns.get(eid)?.pending) return null;
      standaloneRun = true;
      setEpisodeTranscriptRun(eid, { pending: true, message: `${asrProviderLabel()} 正在转写音频` });
    }
    if (standaloneRun && button && !["transcribe-audio-button", "episode-transcribe-button"].includes(button.id)) {
      button.disabled = true;
      button.textContent = "转写中…";
    }
    const filename = audioFilenameOf(episode);
    const directory = state.settings?.transcriptDownloadPath;
    const job = await send("transcribe-audio", {
      payload: {
        url: audio,
        filename,
        baseName: filename.replace(/\.[^.]+$/, ""),
        language: "zh",
        episodeId: episodeIdOf(episode),
        episodeTitle: titleOf(episode),
        episodeUrl: episodeLinkOf(episode),
        timeline: transcriptTimelineOf(episode),
        ...proofOptions(episode, selection),
        ...(retryProof ? {retryProof} : {}),
        ...selection,
        ...(consentScope ? { consentScope, summaryIntent: true } : {})
      }
    });
    onJobStarted?.(job.jobId);
    const result = await waitForProcessingJob(job);
    const transcriptPath = selection ? result.markdown : rememberTranscriptExport(episode, result, directory);
    if (result.proofFailed && consentScope && !confirm("原稿已保存，校对未完成。用原稿继续总结？")) throw new Error("已保留原稿，未继续总结");
    if (consentScope) return transcriptPath;
    const timestampNote = retryProof ? " · 校对完成" : result.chapterCount
      ? ` · 已按节目时间轴整理为 ${result.chapterCount} 个章节`
      : " · 节目未提供时间轴，已输出连续文稿";
    if (standaloneRun) {
      setEpisodeTranscriptRun(eid, { type: "success", message: result.proofFailed ? "原稿已保存，校对未完成" : `转写完成${timestampNote}：${transcriptPath}`, original: result.original, retryProof: result.proofFailed ? job.jobId : null });
      refreshFiles();
    }
    notify(`转写完成：${transcriptPath}`);
    return transcriptPath;
  } catch (error) {
    if (consentScope) throw error;
    if (standaloneRun) setEpisodeTranscriptRun(eid, { type: "error", message: `转写失败：${error.message}` });
    notify(error.message);
    return null;
  } finally {
    if (standaloneRun && button && !["transcribe-audio-button", "episode-transcribe-button"].includes(button.id)) {
      button.disabled = false;
      button.textContent = originalText;
    }
  }
}

async function exportEpisodeTranscript(item, button = null, options = {}) {
  return transcribeEpisodeAudio(item, button, options);
}

function summaryProviderLabel() {
  const settings = state.settings || {};
  const summaryTool = effectiveProcessingTools(processingSelection(settings)).summary;
  if (summaryTool !== "custom") return PROCESSING_TOOLS[summaryTool];
  if (usesAsrConnection(settings)) return settings.reusedSummaryModel || "自配总结模型";
  const model = (state.settings?.summaryModels?.find(item => item.id === state.settings.activeSummaryModelId && item.enabled) || state.settings?.summaryModels?.find(item => item.enabled));
  return model?.name || "当前 AI 模型";
}

function usesAsrConnection(settings) {
  const { transcription, summary } = effectiveProcessingTools(processingSelection(settings));
  return transcription === "custom" && summary === "custom"
    && settings.asrProvider === "custom" && settings.reuseAsrConnection;
}

function asrProviderLabel() {
  const settings = state.settings || {};
  const transcriptionTool = effectiveProcessingTools(processingSelection(settings)).transcription;
  if (transcriptionTool !== "custom") return PROCESSING_TOOLS[transcriptionTool];
  return {
    qwen: "Qwen API",
    doubao: "豆包 API",
    custom: settings.customAsrModel || "自配转写模型"
  }[settings.asrProvider] || "自配转写模型";
}

function consentDestination(label, endpoint) {
  if (!endpoint) return label;
  return `${label}（${summaryModelHost(endpoint)}）`;
}

function ensureSummaryConsent({ fromTranscript = false } = {}) {
  const settings = state.settings;
  const consentScope = settings.processingConsentScope;
  if (settings.summaryConsentAccepted && settings.summaryConsentScope === consentScope) {
    return Promise.resolve(consentScope);
  }
  const dialog = $("#summary-consent-dialog");
  if (dialog.open) return Promise.resolve(null);
  const { transcription, summary } = effectiveProcessingTools(processingSelection(settings));
  const asrEndpoint = transcription === "custom" ? {
    qwen: settings.qwenAsrEndpoint,
    doubao: settings.doubaoAsrEndpoint,
    custom: settings.customAsrEndpoint
  }[settings.asrProvider] : "";
  const summaryEndpoint = summary === "custom"
    ? usesAsrConnection(settings)
      ? settings.customAsrEndpoint
      : (settings.summaryModels?.find(item => item.id === settings.activeSummaryModelId && item.enabled) || settings.summaryModels?.find(item => item.enabled))?.endpoint
    : "";
  $("#summary-consent-provider").textContent = consentDestination(summaryProviderLabel(), summaryEndpoint);
  $("#summary-consent-asr").textContent = consentDestination(transcriptSourceLabel(), asrEndpoint);
  $("#summary-consent-transcription").hidden = fromTranscript;
  const confirm = $("#summary-consent-confirm");
  const status = $("#summary-consent-status");
  status.textContent = "";
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    dialog.addEventListener("close", () => finish(false), { once: true });
    confirm.onclick = async () => {
      confirm.disabled = true;
      try {
        state.settings = await send("update-settings", {
          settings: { summaryConsentAccepted: true, summaryConsentScope: consentScope }
        });
        if (!state.settings.summaryConsentAccepted || state.settings.processingConsentScope !== consentScope) {
          finish(null);
          dialog.close();
          notify("转写与总结设置已变更，请重试");
          return;
        }
        finish(consentScope);
        dialog.close();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        confirm.disabled = false;
      }
    };
    dialog.showModal();
  });
}

function ensureResummarize(episode) {
  const record = summaryRecordOf(episode);
  if (!record) return Promise.resolve(true);
  const dialog = $("#resummarize-dialog");
  if (dialog.open) return Promise.resolve(false);
  const createdAt = record.createdAt
    ? new Date(record.createdAt).toLocaleString("zh-CN")
    : "此前";
  $("#resummarize-detail").textContent = `${createdAt} 已生成过总结。`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    dialog.addEventListener("close", () => finish(false), { once: true });
    $("#resummarize-confirm").onclick = () => {
      finish(true);
      dialog.close();
    };
    dialog.showModal();
  });
}

async function summarizeTranscriptPath(
  transcriptPath,
  button = null,
  statusNode = null,
  { consentScope, episodeId = "", episodeTitle = "", sourceJobId, retry, episode } = {}
) {
  if (!transcriptPath) throw new Error("请先生成转写稿");
  const scope = consentScope || await ensureSummaryConsent({ fromTranscript: true });
  if (!scope) return null;
  const originalText = button?.textContent;
  try {
    if (button) {
      button.disabled = true;
      button.textContent = "总结中…";
    }
    if (statusNode) statusNode.textContent = `${summaryProviderLabel()} 正在总结`;
    if (!episodeId && !state.current) setTranscriptionStatus(`${summaryProviderLabel()} 正在总结`);
    const job = await send("summarize-transcript", {
      payload: { transcriptPath, episodeId, episodeTitle, consentScope: scope, sourceJobId, retry, ...(!sourceJobId && episode ? proofOptions(episode) : {}) }
    });
    const result = await waitForProcessingJob(job);
    const summaryPath = recordSummaryResult(episodeId, result);
    if (statusNode) statusNode.textContent = `总结完成：${summaryPath}`;
    if (!episodeId) {
      if (!state.current) setTranscriptionStatus(`AI 总结完成：${summaryPath}`, "success");
      notify("AI 总结完成");
    }
    return result;
  } catch (error) {
    if (statusNode) statusNode.textContent = `总结失败：${error.message}`;
    if (!episodeId && !state.current) setTranscriptionStatus(`AI 总结失败：${error.message}`, "error");
    throw error;
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = originalText;
    }
  }
}

function recordSummaryResult(episodeId, result) {
  const summaryPath = result?.markdown;
  if (!summaryPath) throw new Error("AI 总结完成但未返回 Markdown 路径");
  if (result.rangeLabel) {
    notify(result.rangeLabel + " 总结已保存");
    refreshFiles();
    return summaryPath;
  }
  if (episodeId) {
    state.summaryHistory.set(episodeId, {
      markdown: summaryPath,
      provider: result.provider,
      model: result.model,
      modelName: result.modelName || result.model,
      createdAt: result.createdAt || new Date().toISOString(),
      commentCount: 0
    });
  }
  return summaryPath;
}

async function finishEpisodeSummary(episodeId, transcriptPath, { episodeTitle, consentScope, sourceJobId, retry, episode }) {
  if (!consentScope || consentScope !== state.settings.processingConsentScope) {
    throw new Error("转写与总结设置已变更，请确认后重试");
  }
  setEpisodeSummaryRun(episodeId, { pending: true, label: "总结中…", message: `${summaryProviderLabel()} 正在总结` });
  const result = await summarizeTranscriptPath(transcriptPath, null, null, {
    consentScope, episodeId, episodeTitle, sourceJobId, retry, episode
  });
  setEpisodeSummaryRun(episodeId, { type: "success", message: `AI 总结已保存：${result.markdown}` });
  notify("AI 总结完成");
  return result;
}

async function summarizeEpisode(item, selection = null) {
  const episode = await resolveEpisode(item);
  const eid = episodeIdOf(episode);
  if (!eid) throw new Error("无法识别需要总结的单集");
  const previous = state.summaryRuns.get(eid);
  if (previous?.pending) return null;
  const retry = previous?.type === "error" && selection === (previous.selection || null);
  let sourceJobId;
  let transcriptPath;
  let consentScope;
  const transcriptDirectory = state.settings.transcriptDownloadPath || "";
  setEpisodeSummaryRun(eid, { pending: true, label: "准备中…", message: "正在查找已有文字稿" });
  try {
    if (!selection && !retry && !await ensureResummarize(episode)) {
      setEpisodeSummaryRun(eid, previous);
      return null;
    }
    const previousPath = previous?.sourceJobId || previous?.transcriptDirectory === transcriptDirectory
      ? previous?.transcriptPath : "";
    transcriptPath = selection ? (retry ? previousPath : "") : (previous?.selection ? "" : previousPath) || state.transcriptPaths.get(eid);
    if (!selection && !transcriptPath) {
      const existing = await send("find-existing-transcript", { episodeId: eid });
      transcriptPath = existing?.path || "";
    }
    consentScope = await ensureSummaryConsent({ fromTranscript: Boolean(transcriptPath) });
    if (!consentScope) {
      setEpisodeSummaryRun(eid, previous);
      return null;
    }
    if (transcriptPath) {
      if (previousPath && retry) sourceJobId = previous.sourceJobId;
    } else {
      setEpisodeSummaryRun(eid, { pending: true, label: "转写中…", message: `${asrProviderLabel()} 正在转写音频` });
      transcriptPath = await exportEpisodeTranscript(episode, null, {
        consentScope,
        selection,
        onJobStarted: (jobId) => { sourceJobId = jobId; }
      });
    }
    return await finishEpisodeSummary(eid, transcriptPath, {
      episodeTitle: titleOf(episode), consentScope, sourceJobId, retry, episode
    });
  } catch (error) {
    setEpisodeSummaryRun(eid, {
      type: "error", message: `AI 总结失败：${error.message}`, transcriptPath, sourceJobId, transcriptDirectory, selection
    });
    throw error;
  }
}

async function restoreProcessingJobs() {
  const jobs = await send("list-processing-jobs");
  const seen = new Set();
  for (const job of jobs) {
    const { episodeId, kind } = job;
    if (!episodeId || (kind === "transcription" && !job.summaryIntent)) continue;
    if (seen.has(episodeId) || state.summaryRuns.has(episodeId)) continue;
    seen.add(episodeId);
    if (job.status === "succeeded" && kind === "summary") continue;
    resumeEpisodeJob(job);
  }
  for (const job of jobs) {
    if (job.status === "running" && ((job.kind === "transcription" && !job.summaryIntent) || !job.episodeId)) {
      resumeStandaloneJob(job);
    }
  }
}

async function resumeEpisodeJob(job) {
  const { episodeId, kind, episodeTitle, consentScope } = job;
  let { transcriptPath, sourceJobId } = job;
  const transcribing = kind === "transcription";
  setEpisodeSummaryRun(episodeId, {
    pending: true,
    label: transcribing ? "转写中…" : "总结中…",
    message: `${episodeTitle || "单集"}${transcribing ? "正在转写" : "正在总结"}`
  });
  try {
    const result = await waitForProcessingJob(job);
    if (transcribing) {
      if (result.proofFailed && !confirm("校对未完成，是否使用原稿继续？")) throw new Error("未继续总结");
      transcriptPath = result?.markdown || result?.md || result?.txt;
      sourceJobId = job.jobId;
      await finishEpisodeSummary(episodeId, transcriptPath, { episodeTitle, consentScope, sourceJobId });
    } else {
      const summaryPath = recordSummaryResult(episodeId, result);
      setEpisodeSummaryRun(episodeId, { type: "success", message: `AI 总结已保存：${summaryPath}` });
    }
  } catch (error) {
    setEpisodeSummaryRun(episodeId, {
      type: "error", message: `AI 总结失败：${error.message}`, transcriptPath, sourceJobId, consentScope, selection: job.rangeLabel ? job.selection : null
    });
  }
}

async function resumeStandaloneJob(job) {
  const eid = job.episodeId;
  const showStatus = (run) => {
    if (eid) setEpisodeTranscriptRun(eid, run);
    else if (!state.current) setTranscriptionStatus(run.message, run.type);
  };
  try {
    const isSummary = job.kind === "summary";
    const stage = isSummary ? "总结" : "转写";
    showStatus({ pending: true, message: `${job.episodeTitle || ""}正在${stage}` });
    const result = await waitForProcessingJob(job);
    showStatus({ type: "success", message: `${stage}已保存：${result.markdown || result.md || result.txt}` });
  } catch (error) {
    showStatus({ type: "error", message: error.message });
  }
}

function showEpisode(episode) {
  state.navigationRequest += 1;
  const view = { episode, scrollY: state.episodeView?.scrollY ?? window.scrollY };
  state.episodeView = view;
  $("#route-eyebrow").textContent = "EPISODE NOTES";
  $("#route-title").textContent = titleOf(episode);
  $("#back-button").hidden = false;
  renderRoute();
  window.scrollTo({ top: 0, behavior: "smooth" });
  return view;
}

async function openEpisode(item) {
  if (!episodeIdOf(item)) return;
  const view = showEpisode(item);
  try {
    const episode = await resolveEpisode(item);
    if (state.episodeView !== view) return;
    view.episode = episode;
    $("#route-title").textContent = titleOf(episode);
    renderRoute();
  } catch (error) {
    if (state.episodeView === view) notify(error.message);
  }
}

function updatePlaybackTime(player) {
  $("#current-time").textContent = formatTime(player.currentTime);
  $("#progress").max = Number.isFinite(player.duration) ? Math.ceil(player.duration) : 1;
  $("#progress").value = player.currentTime;
  const times = $$("[data-content-timestamp]");
  const active = times.filter(el=>Number(el.dataset.contentTimestamp)<=player.currentTime).at(-1);
  times.forEach(el=>el.classList.toggle("current-chapter",el===active && episodeIdOf(state.current)===episodeIdOf(state.episodeView?.episode)));
  updateActiveProgressAnchor(player.currentTime);
}

function applyPlaybackPosition(player) {
  const position = state.playbackPosition;
  if (position === null || player.readyState < 1 || player.currentSrc !== player.src) return;
  state.playbackPosition = null;
  const duration = Number.isFinite(player.duration) ? player.duration : Infinity;
  player.currentTime = Math.min(position, duration);
  updatePlaybackTime(player);
}

function savePlaybackProgress(player, { force = false, finished = false } = {}) {
  const eid = episodeIdOf(state.current);
  if (!eid || state.playbackPosition !== null || player.currentSrc !== player.src || player.readyState < 1) return;
  const seconds = finished || player.ended ? 0 : player.currentTime;
  if (!Number.isFinite(seconds)) return;
  const now = Date.now();
  if (!force && (player.paused || now - state.lastProgressSave < 5000)) return;
  state.lastProgressSave = now;
  send("save-playback-progress", { eid, seconds }).catch((error) => console.warn("无法保存本地播放进度", error.message));
}

function showPlayerEpisode(episode, seconds = 0) {
  state.current = episode;
  $("#player-episode-button").disabled = !episodeIdOf(episode);
  $("#player-title").textContent = titleOf(episode);
  $("#player-subtitle").textContent = episode?.podcast?.title || episode?.podcast?.name || "小宇宙单集";
  const image = imageOf(episode);
  $("#player-cover").innerHTML = image ? `<img src="${esc(image)}" alt="" />` : "<span>◌</span>";
  $("#duration").textContent = formatTime(durationOf(episode));
  $("#current-time").textContent = formatTime(seconds);
  $("#progress").value = 0;
  hidePlayerTimestampTooltip();
  renderPlayerAnchors(episode);
  updatePlayerLinkButtons(episode);
  renderPlayerProcessingStatus();
  refreshQueueControls();
}

async function playEpisode(item, { showDetail = false, startAt = null, next = false, automatic = false } = {}) {
  if (automatic && state.pendingPlayback) return;
  const request = ++state.playbackRequest;
  const navigation = state.navigationRequest;
  state.pendingPlayback = request;
  try {
    if (next) {
      await loadQueue();
      if (request !== state.playbackRequest) return;
      const entry = nextQueueEntry();
      if (!entry) return;
      item = queuedEpisode(entry);
    }
    const episode = await resolveEpisode(item);
    if (!episode || request !== state.playbackRequest) return;
    const player = $("#audio");
    const eid = episodeIdOf(episode);
    const sameEpisode = eid && eid === episodeIdOf(state.current) && player.src;
    if (!sameEpisode) {
      const audio = audioOf(episode);
      if (!audio) return notify("这集暂时没有可播放的音频地址");
      const saved = startAt === null && eid
        ? await send("get-playback-progress", { eid }).catch(() => 0) : 0;
      if (request !== state.playbackRequest) return;
      savePlaybackProgress(player, { force: true });
      player.pause();
      state.removedQueueSuccessor = undefined;
      state.lastProgressSave = 0;
      state.playbackPosition = startAt ?? saved;
      player.defaultPlaybackRate = Number($("#speed-button").dataset.speed || 1);
      player.src = audio;
      player.playbackRate = player.defaultPlaybackRate;
      showPlayerEpisode(episode);
      if (eid) {
        try {
          localStorage.setItem(LAST_EPISODE_KEY, JSON.stringify({
            type: "EPISODE", eid, title: titleOf(episode), duration: durationOf(episode),
            image: { picUrl: imageOf(episode) },
            podcast: { pid: podcastIdOf(episode), title: episode.podcast?.title || episode.podcast?.name }
          }));
        } catch {
          // The episode can still play when local storage is unavailable.
        }
      }
    } else if (startAt !== null || player.ended) {
      state.playbackPosition = startAt ?? 0;
    }
    applyPlaybackPosition(player);
    if (showDetail && navigation === state.navigationRequest) showEpisode(episode);
    try {
      await player.play();
    } catch {
      if (request === state.playbackRequest) notify("无法开始播放，请点击播放按钮重试");
    }
    return request;
  } catch (error) {
    if (request === state.playbackRequest) notify(error.message);
  } finally {
    if (state.pendingPlayback === request) state.pendingPlayback = 0;
  }
}

async function toggleSubscription(item, button = null) {
  const pid = podcastIdOf(item);
  if (!pid) return notify("无法识别这个节目");
  const originalText = button?.textContent;
  if (button) {
    button.disabled = true;
    button.textContent = "订阅中…";
  }
  try {
    await api("/subscription_update", { pid, mode: "ON" });
    state.subscribedPids.add(pid);
    if (button) button.textContent = "已订阅";
    notify("已加入订阅");
  } catch (error) {
    if (button) {
      button.disabled = false;
      button.textContent = originalText;
    }
    notify(error.message);
  }
}

function openLogin() {
  $("#login-error").textContent = "";
  $("#code-status").className = "code-status";
  $("#code-status").textContent = "在官方窗口完成登录后，返回这里点击“同步官方登录”。";
  $("#login-dialog").showModal();
}

function openLogoutConfirmation() {
  $("#logout-dialog").showModal();
}

async function confirmLogout() {
  const button = $("#logout-confirm");
  button.disabled = true;
  button.textContent = "正在退出…";
  try {
    await send("logout");
    state.auth = null;
    $("#logout-dialog").close();
    markConnection();
    renderRoute();
    notify("已退出登录");
  } catch (error) {
    notify(`退出失败：${error.message}`);
  } finally {
    button.disabled = false;
    button.textContent = "确认退出登录";
  }
}

async function openOfficialLogin() {
  const errorNode = $("#login-error");
  const statusNode = $("#code-status");
  const button = $("#open-official-login-button");
  errorNode.textContent = "";
  button.disabled = true;
  button.textContent = "打开中…";
  statusNode.className = "code-status is-pending";
  statusNode.textContent = "正在打开小宇宙官方登录窗口…";
  try {
    await send("open-official-login");
    statusNode.className = "code-status is-success";
    statusNode.textContent = "请在官方窗口完成登录，完成后返回这里点击“同步官方登录”。";
    notify("已打开小宇宙官方登录窗口");
  } catch (error) {
    statusNode.className = "code-status is-error";
    statusNode.textContent = "无法打开小宇宙官方登录窗口，请重试。";
    errorNode.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "重新打开官方登录";
  }
}

async function syncOfficialLogin() {
  const errorNode = $("#login-error");
  const statusNode = $("#code-status");
  const button = $("#sync-official-login-button");
  errorNode.textContent = "";
  button.disabled = true;
  button.textContent = "同步中…";
  statusNode.className = "code-status is-pending";
  statusNode.textContent = "正在验证小宇宙官方登录态…";
  try {
    state.auth = await send("sync-official-login");
    statusNode.className = "code-status is-success";
    statusNode.textContent = "官方登录态已同步。";
    markConnection();
    $("#login-dialog").close();
    notify("登录成功");
    renderRoute();
  } catch (error) {
    statusNode.className = "code-status is-error";
    statusNode.textContent = "未能同步官方登录态。请确认已在官方窗口完成登录后重试。";
    errorNode.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "同步官方登录";
  }
}

async function saveSettings(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const saveButton = $(".settings-save", form);
  if (saveButton.disabled) return;
  saveButton.disabled = true;
  try {
    syncSummaryPromptEditor();
    if (state.summaryPromptDrafts.some((prompt) => !String(prompt.content || "").trim())) {
      throw new Error("AI 总结 Prompt 内容不能为空");
    }
    const processing = readProcessingSelection();
    const asrProvider = $("#asr-provider").value;
    const asrFields = {
      customAsrEndpoint: $("#custom-asr-endpoint").value.trim(),
      customAsrModel: $("#custom-asr-model").value.trim(),
      qwenAsrEndpoint: $("#qwen-asr-endpoint").value.trim(),
      qwenAsrModel: $("#qwen-asr-model").value.trim(),
      doubaoAsrEndpoint: $("#doubao-asr-endpoint").value.trim(),
      doubaoAsrResourceId: $("#doubao-asr-resource-id").value.trim()
    };
    const credentials = {
      customAsrApiKey: $("#custom-asr-api-key").value.trim(),
      qwenApiKey: $("#qwen-api-key").value.trim(),
      doubaoApiKey: $("#doubao-api-key").value.trim()
    };
    const tools = effectiveProcessingTools(processing);
    if (tools.transcription === "custom") {
      const field = $(`[data-asr-provider-settings="${asrProvider}"] input[type="url"]`);
      if (field?.validity.typeMismatch) throw new Error("请输入有效的转写接口地址");
    }
    const previousTranscriptDirectory = state.settings.transcriptDownloadPath;
    state.settings = await send("update-settings", {
      settings: {
        ...processing,
        ...asrFields,
        downloadFolder: "小宇宙音频",
        transcriptFolder: "小宇宙转写稿",
        audioDownloadPath: $("#audio-download-path").value.trim(),
        transcriptDownloadPath: $("#transcript-download-path").value.trim(),
        summaryDownloadPath: $("#summary-download-path").value.trim(),
        downloadSaveAs: $("#download-save-as").checked,
        transcriptSource: "asr",
        asrProvider,
        localQwenModel: $("#local-qwen-model").value,
        reuseAsrConnection: $("#reuse-asr-connection").checked,
        reusedSummaryModel: $("#reused-summary-model").value.trim(),
        summaryModels: state.summaryModelDrafts.map((model) => ({ ...model })),
        proofread: $("#proofread").checked,
        summaryPromptVersions: state.summaryPromptDrafts.map((prompt) => ({ ...prompt })),
        activeSummaryPromptId: state.summaryPromptActiveId,
        summaryIncludeComments: false
      }
    });
    if (previousTranscriptDirectory !== state.settings.transcriptDownloadPath) {
      state.transcriptPaths.clear();
    }
    updatePlayerLinkButtons(state.current);
    if (Object.values(credentials).some(Boolean)) {
      const status = await send("save-asr-credentials", { credentials });
      if (form.isConnected) {
        for (const selector of ["#custom-asr-api-key", "#qwen-api-key", "#doubao-api-key"]) {
          $(selector, form).value = "";
        }
        form.dispatchEvent(new CustomEvent("asr-credentials-saved", { detail: status }));
      }
    }
    if (form.isConnected) {
      refreshSummaryModelCredentialStatus();
      $("#audio-download-path", form).value = state.settings.audioDownloadPath;
      $("#transcript-download-path", form).value = state.settings.transcriptDownloadPath;
      $("#summary-download-path", form).value = state.settings.summaryDownloadPath;
    }
    notify("设置已保存");
  } catch (error) {
    notify(error.message);
  } finally {
    saveButton.disabled = false;
  }
}

function initPlayer() {
  const audio = $("#audio");
  const closePlayerMenu = () => $("#player-more-menu").removeAttribute("open");
  $("#player-episode-button").addEventListener("click", () => {
    const eid = episodeIdOf(state.current);
    if (eid && eid !== episodeIdOf(state.episodeView?.episode)) return openEpisode(state.current);
  });
  $("#play-button").addEventListener("click", () => {
    if (!state.current) return notify("先选择一集播客");
    if (audio.paused) playEpisode(state.current);
    else audio.pause();
  });
  $("#queue-next-button").addEventListener("click", () => playEpisode(null, { next: true }));
  $("#player-queue-add").addEventListener("click", () => {
    closePlayerMenu();
    addToQueue(state.current);
  });
  $("#skip-back").addEventListener("click", () => { audio.currentTime = Math.max(0, audio.currentTime - 15); });
  $("#skip-forward").addEventListener("click", () => { audio.currentTime = Math.min(audio.duration || Infinity, audio.currentTime + 30); });
  initSound(audio);
  $("#view-podcast-button").addEventListener("click", () => state.current ? openPodcast(state.current) : notify("当前没有正在播放的节目"));
  $("#download-audio-button").addEventListener("click", () => {
    closePlayerMenu();
    return state.current ? downloadEpisodeAudio(state.current) : notify("当前没有正在播放的单集");
  });
  $("#transcribe-audio-button").addEventListener("click", (event) => {
    closePlayerMenu();
    return state.current ? exportEpisodeTranscript(state.current, event.currentTarget) : notify("当前没有正在播放的单集");
  });
  $("#summarize-button").addEventListener("click", () => {
    if (!state.current) return notify("当前没有正在播放的单集");
    summarizeEpisode(state.current).catch((error) => notify(error.message));
  });
  $("#copy-episode-link-button").addEventListener("click", () => {
    closePlayerMenu();
    return state.current ? copyEpisodeLink(state.current) : notify("当前没有正在播放的单集");
  });
  $("#copy-podcast-link-button").addEventListener("click", () => {
    closePlayerMenu();
    return state.current ? copyPodcastLink(state.current) : notify("当前没有正在播放的节目");
  });
  audio.addEventListener("play", () => {
    $("#play-button").innerHTML = uiIcon("pause");
    syncPlayState();
  });
  audio.addEventListener("pause", () => {
    if (audio.paused) $("#play-button").innerHTML = uiIcon("play");
    syncPlayState();
    if (audio.paused) savePlaybackProgress(audio, { force: true });
  });
  audio.addEventListener("loadedmetadata", () => {
    if (audio.readyState < 1 || audio.currentSrc !== audio.src) return;
    applyPlaybackPosition(audio);
    $("#duration").textContent = formatTime(audio.duration);
    renderPlayerAnchors(state.current);
  });
  audio.addEventListener("timeupdate", () => {
    if (audio.readyState < 1 || audio.currentSrc !== audio.src) return;
    updatePlaybackTime(audio);
    savePlaybackProgress(audio);
  });
  audio.addEventListener("seeked", () => savePlaybackProgress(audio, { force: true }));
  audio.addEventListener("ended", () => {
    if (!audio.ended || audio.currentSrc !== audio.src) return;
    savePlaybackProgress(audio, { force: true, finished: true });
    playEpisode(null, { next: true, automatic: true });
  });
  window.addEventListener("pagehide", () => savePlaybackProgress(audio, { force: true }));
  $("#progress").addEventListener("input", (event) => { if (audio.duration) audio.currentTime = Number(event.target.value); });
}

async function init() {
  initializeAuthorSupport();
  const [auth, settings, history] = await Promise.all([
    send("get-auth"),
    send("get-settings"),
    send("get-summary-history")
  ]);
  state.auth = auth;
  state.settings = settings;
  state.summaryHistory = new Map(Object.entries(history || {}));
  setSidebarCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true");
  $("#back-button").hidden = true;
  initIcons(); markConnection(); initPlayer(); initializeSummaryModelDialog(); initializeProcessingHandoff(); renderRoute();
  restoreProcessingJobs().catch((error) => console.warn("无法恢复转写与总结作业", error.message));
  $$(".nav-item").forEach((item) => item.addEventListener("click", () => setRoute(item.dataset.route)));
  $("#back-button").addEventListener("click", () => {
    if (state.episodeView) closeEpisode();
    else closePodcast();
  });
  $("#sidebar-toggle").addEventListener("click", () => setSidebarCollapsed(!document.body.classList.contains("sidebar-collapsed")));
  $("#account-button").addEventListener("click", () => {
    if (!state.auth) return openLogin();
    state.settingsTab = "account";
    setRoute("settings");
  });
  $("#logout-confirm").addEventListener("click", confirmLogout);
  $("#open-official-login-button").addEventListener("click", openOfficialLogin);
  $("#sync-official-login-button").addEventListener("click", syncOfficialLogin);
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes[PLAYBACK_QUEUE_KEY]) {
      loadQueue().catch((error) => notify(error.message));
      return;
    }
    if (areaName !== "session" || !changes[AUTH_SESSION_KEY] || changes[AUTH_SESSION_KEY].newValue) return;
    state.auth = null;
    markConnection();
    renderRoute();
    notify("登录已超时，请重新授权");
  });
  await restorePlayback().catch((error) => console.warn("无法恢复本地播放状态", error.message));
  loadQueue().catch((error) => notify(error.message));
  $$("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => button.closest("dialog").close()));
  document.addEventListener("click", (event) => {
    const activeMenu = event.target.closest(".action-menu");
    $$(".action-menu[open]").forEach((menu) => {
      if (menu !== activeMenu) menu.removeAttribute("open");
    });
  });
}



function approveProof() {
  const scope = state.settings.processingConsentScope;
  if (!scope) return false;
  if (localStorage.getItem("proofApproved") === scope) return true;
  if (!confirm("AI 校对逐字稿将把转写文字和本期参考资料发送给 " + summaryProviderLabel() +
    "，包括单独转写任务，可能产生额外费用。确认启用？取消则本次不校对。")) return false;
  localStorage.setItem("proofApproved", scope);
  return true;
}

function proofOptions(episode, selection) {
  if (state.settings.proofread === false || !approveProof()) return {};
  const notes = selection ? selection.ranges.map(r => r.title).join("\n") :
    [titleOf(episode), episode.podcast?.title, episodeContentOf(episode)].join("\n");
  return { proofScope: state.settings.processingConsentScope,
    notes: notes.replace(/https?:\/\/\S+/g, "").split("\n").filter(v => !/商务合作|添加微信|赞助商/.test(v)).join("\n").slice(0,6000) };
}

async function refreshFiles() {
  const box = $("#saved-files");
  if (!box) return;
  const eid = episodeIdOf(state.episodeView?.episode);
  const files = [ ["转写稿",state.transcriptPaths.get(eid)], ["原稿",state.transcriptRuns.get(eid)?.original],
    ["整集总结",state.summaryHistory.get(eid)?.markdown] ];
  const parts = await send("partial-results").catch(() => []);
  if (Array.isArray(parts)) for (const part of parts.filter(p => p.episodeId === eid)) files.push([part.label,part.markdown]);
  if (!box.isConnected) return;
  box.replaceChildren();
  const retryProof=state.transcriptRuns.get(eid)?.retryProof;
  if (retryProof) {
    const retry=document.createElement("button");
    retry.className="mini-button";
    retry.textContent="重试校对";
    const episode=state.episodeView.episode;
    retry.onclick=()=>transcribeEpisodeAudio(episode,retry,{retryProof});
    box.append(retry);
  }
  for (const [label,path] of files) {
    if (!path) continue;
    const button = document.createElement("button");
    button.className = "mini-button";
    button.title = path;
    button.textContent = label + " · 复制路径";
    button.onclick = () => navigator.clipboard.writeText(path).then(() => notify("路径已复制"), () => notify(path));
    box.append(button);
  }
}

function parseClock(value) {
  if (!/^(?:\d+:)?\d{1,2}:[0-5]\d$/.test(value.trim())) return NaN;
  const fields = value.split(":").map(Number);
  if (fields.length === 3 && fields[1] >= 60) return NaN;
  return fields.reduce((n, v) => n * 60 + v, 0);
}

async function chooseRange(item, chapterStart) {
  const episode = await resolveEpisode(item);
  const duration = Math.floor(durationOf(episode));
  if (!(duration > 0)) throw new Error("无法读取本集时长，请稍后重试");
  const marks = XYZEpisodeContent.extractTimeline(episodeContentOf(episode)).filter(m => m.seconds >= 0 && m.seconds < duration);
  if (marks[0]?.seconds > 0) marks.unshift({ seconds: 0, text: "开场" });
  const chapters = marks.map((m,i) => ({ start:m.seconds, end:marks[i+1]?.seconds ?? duration, title:m.text || "章节 " + (i+1) }));
  const dialog = document.createElement("dialog");
  dialog.className = "range-dialog";
  dialog.setAttribute("aria-label", "选择总结范围");
  dialog.innerHTML = `<header>选择总结范围<button aria-label="关闭" data-close>×</button></header>
    <nav><button data-mode="chapters">指定章节</button><button data-mode="time">自定义区间</button><button data-clear>清空选择</button></nav>
    <div class="chapter-options">${chapters.map((m,i)=>`<label><input type="checkbox" value="${i}" ${m.start===chapterStart?"checked":""}><span>${formatTime(m.start)} – ${formatTime(m.end)}</span><strong>${esc(m.title)}</strong></label>`).join("")}</div>
    <section class="time-options"><div class="cut-track"><i></i><button aria-label="开始时间" role="slider"></button><button aria-label="结束时间" role="slider"></button></div>
    <div class="cut-scale"><span>00:00</span><span>${formatTime(duration)}</span></div>
    <div class="cut-fields"><label>开始时间<input></label><label>结束时间<input></label><label>已选时长<strong></strong></label></div></section>
    <footer><span role="status"></span><button data-close>取消</button><button class="commit"></button></footer>`;
  document.body.append(dialog);
  const find = s => dialog.querySelector(s);
  const all = s => Array.from(dialog.querySelectorAll(s));
  const track = find(".cut-track"), handles = all(".cut-track button"), fields = all(".cut-fields input");
  const submit = find(".commit");
  let time = !chapters.length;
  let bounds = [0,duration];
  let ranges = [];
  function update() {
    const [a,b] = bounds;
    const valid = a >= 0 && b > a && b <= duration;
    ranges = time ? (valid ? [{start:a,end:b,title:""}] : []) : all("input:checked").map(n=>chapters[n.value]);
    const length = ranges.reduce((sum,m)=>sum+m.end-m.start,0);
    find("footer span").textContent = time ? (valid ? "" : "请检查起止时间") : "已选 " + ranges.length + " 章 · " + formatTime(length);
    find(".cut-fields strong").textContent = valid ? formatTime(length) : "—";
    submit.disabled = !ranges.length;
    submit.textContent = time ? "总结此区间" : ranges.length > 1 ? "合并总结 " + ranges.length + " 章" : "总结本章";
    if (!valid) return;
    handles.forEach((el,i)=>{
      el.style.left = bounds[i]*100/duration + "%";
      el.setAttribute("aria-valuenow",bounds[i]);
      el.setAttribute("aria-valuemax",duration);
      el.dataset.value = formatTime(bounds[i]);
    });
    find(".cut-track i").style.cssText = "left:"+a*100/duration+"%;right:"+(100-b*100/duration)+"%";
  }
  function sync() {
    fields.forEach((el,i)=>el.value=formatTime(bounds[i]));
    update();
  }
  function switchMode(value) {
    time = value;
    find(".chapter-options").hidden = find("[data-clear]").hidden = time;
    find(".time-options").hidden = !time;
    all("[data-mode]").forEach((el,i)=>el.classList.toggle("active",Boolean(i)===time));
    update();
  }
  find("[data-mode=chapters]").disabled = !chapters.length;
  all("[data-mode]").forEach((el,i)=>el.onclick=()=>switchMode(Boolean(i)));
  all("[data-close]").forEach(el=>el.onclick=()=>dialog.close());
  find("[data-clear]").onclick=()=>{ all("input:checked").forEach(el=>el.checked=false); update(); };
  find(".chapter-options").onchange=update;
  fields.forEach(el=>el.oninput=()=>{bounds=fields.map(f=>parseClock(f.value));update();});
  function move(i,n) {
    if (!ranges.length) bounds=[0,duration];
    bounds[i] = i ? Math.max(bounds[0]+1,Math.min(duration,n)) : Math.min(bounds[1]-1,Math.max(0,n));
    sync();
  }
  handles.forEach((el,i)=>el.onkeydown=e=>{
    if (["ArrowLeft","ArrowRight"].includes(e.key)) {
      e.preventDefault();
      move(i,bounds[i]+(e.key==="ArrowLeft"?-1:1));
    }
  });
  track.onpointerdown=e=>{
    const rect=track.getBoundingClientRect();
    const read=ev=>Math.min(duration,Math.max(0,Math.round((ev.clientX-rect.left)*duration/rect.width)));
    const anchor=read(e), side=handles.indexOf(e.target);
    track.setPointerCapture(e.pointerId);
    track.onpointermove=ev=>{
      const n=read(ev);
      if(side>=0) move(side,n);
      else if(n!==anchor) {bounds=[Math.min(anchor,n),Math.max(anchor,n)];sync();}
    };
    track.onlostpointercapture=()=>track.onpointermove=null;
  };
  submit.onclick=()=>{
    if (!ranges.length) return;
    const label=ranges.map(m=>formatTime(m.start)+"–"+formatTime(m.end)).join("、");
    if (ranges.reduce((n,r)=>n+r.end-r.start,0)===duration) {
      if (!confirm("已选中整集，按整集流程处理？")) return;
      dialog.close();
      summarizeEpisode(episode).catch(err=>notify(err.message));
      return;
    }
    dialog.close();
    send("partial-results").then(history=>{
      if (Array.isArray(history) && history.some(x=>x.episodeId===episodeIdOf(episode) && x.label===label)
          && !confirm("该范围已有总结，是否另存一份新总结？")) return;
      return summarizeEpisode(episode,{ranges,rangeLabel:label});
    }).catch(err=>notify(err.message));
  };
  dialog.onclose=()=>dialog.remove();
  sync();
  switchMode(time);
  dialog.showModal();
}
function openRange(item, seconds) {
  chooseRange(item, seconds).catch(error=>notify(error.message));
}

function uiIcon(name) {
  const shapes = {
    discover:'<circle cx="12" cy="12" r="9"/><path d="m16 8-3 5-5 3 3-5z"/>',
    search:'<circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>',
    subscriptions:'<rect x="3" y="8" width="18" height="13" rx="2"/><path d="M6 5h12M9 2h6"/>',
    queue:'<path d="M3 6h18M3 12h10M3 18h10M17 11l5 4-5 4z"/>',
    settings:'<path d="M3 7h4m5 0h9M3 17h10m5 0h3"/><circle cx="9.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/>',
    listens:'<path d="M3 15v-3a9 9 0 0 1 18 0v3"/><rect x="3" y="12" width="4" height="8" rx="1"/><rect x="17" y="12" width="4" height="8" rx="1"/>',
    comments:'<path d="M6 4h12q3 0 3 3v8q0 3-3 3h-7l-5 3v-3q-3 0-3-3V7q0-3 3-3Z"/>',
    play:'<path fill="currentColor" d="M7 5v14l12-7Z"/>',
    pause:'<path stroke-width="3" d="M8 5v14m8-14v14"/>',
    next:'<path d="M5 6v12l9-6Z" fill="currentColor"/><path d="M19 5v14"/>',
    sound:'<path d="M3 9h4l5-4v14l-5-4H3zM16 9q3 3 0 6m3-9q6 6 0 12"/>',
    mute:'<path d="M3 9h4l5-4v14l-5-4H3zM16 10l5 5m0-5-5 5"/>'
  };
  const skip = '<path d="M6 5.5a9 9 0 1 1-3 6M6 1v5H1" transform="'+(name==="30"?"translate(24 0) scale(-1 1)":"translate(0 0)")+'"/><text x="12" y="16" text-anchor="middle" font-size="8" stroke="none" fill="currentColor" font-weight="bold">'+name+'</text>';
  return '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+(shapes[name]||skip)+'</svg>';
}

function initIcons() {
  $$(".nav-item").forEach(button=>{
    const name=button.lastElementChild.textContent;
    button.title=name;
    button.setAttribute("aria-label",name);
    $(".nav-icon",button).innerHTML=uiIcon(button.dataset.route);
  });
  for (const [id,icon] of Object.entries({"skip-back":"15","skip-forward":"30","play-button":"play","queue-next-button":"next"})){
    const button=$("#"+id);
    button.setAttribute("aria-label",button.title);
    button.innerHTML=uiIcon(icon);
  }
}

function toggleRow(item) {
  if (episodeIdOf(item) && episodeIdOf(state.current)===episodeIdOf(item) && !$("#audio").paused) $("#audio").pause();
  else playEpisode(item,{showDetail:true});
}

function syncPlayState() {
  $$("[data-play-eid]").forEach(button=>{
    const playing = button.dataset.playEid && button.dataset.playEid===episodeIdOf(state.current) && !$("#audio").paused;
    button.classList.toggle("playing",Boolean(playing));
    button.innerHTML=uiIcon(playing?"pause":"play");
    button.setAttribute("aria-label",playing?"暂停":"播放");
  });
  const active = !$("#audio").paused && episodeIdOf(state.current)===episodeIdOf(state.episodeView?.episode);
  if ($("#episode-play-button")) $("#episode-play-button").textContent=active?"暂停":"播放";
}

function initSound(audio) {
  const volume=$("#volume"), mute=$("#mute"), rate=$("#speed-button");
  const saved=Number(localStorage.getItem("playerVolume"));
  let last=saved>0 && saved<=100?saved:100;
  function change(value) {
    if (value>0) last=value;
    audio.volume=value/100;
    audio.muted=!value;
    volume.value=value;
    $("#volume-value").textContent=value+"%";
    mute.innerHTML=uiIcon(value?"sound":"mute");
    mute.title=value?"静音":"恢复音量";
    mute.setAttribute("aria-label",mute.title);
    localStorage.setItem("playerVolume",String(last));
    localStorage.setItem("playerMuted",String(!value));
  }
  change(localStorage.getItem("playerMuted")==="true"?0:last);
  mute.onclick=()=>change(audio.muted?last:0);
  volume.oninput=()=>change(Number(volume.value));
  $("#quick-transcribe").onclick=()=>exportEpisodeTranscript(state.current);
  $("#range-button").onclick=()=>openRange(state.current);
  function showSpeed() {
    rate.dataset.speed=audio.playbackRate;
    rate.textContent=audio.playbackRate+"×";
    rate.setAttribute("aria-label","播放速度 "+rate.textContent);
    $$("#rates button").forEach(b=>b.setAttribute("aria-pressed",String(+b.value===audio.playbackRate)));
  }
  for(const speed of [.75,1,1.25,1.5,1.75,2]){
    const button=document.createElement("button");
    button.value=speed;
    button.textContent=speed+"×"+(speed===1?" 原速":"");
    button.onclick=()=>{
      audio.defaultPlaybackRate=speed;
      audio.playbackRate=speed;
      showSpeed();
      closeActionMenu(button);
      rate.focus();
    };
    $("#rates").append(button);
  }
  rate.parentElement.onkeydown=e=>{
    const list=$$("#rates button");
    if(e.key==="Escape"){rate.parentElement.open=false;rate.focus();}
    if(["ArrowDown","ArrowUp"].includes(e.key)){
      e.preventDefault();
      rate.parentElement.open=true;
      list[(list.indexOf(e.target)+(e.key==="ArrowDown"?1:-1)+list.length)%list.length].focus();
    }
  };
  audio.addEventListener("ratechange",showSpeed);
  showSpeed();
}
init().catch((error) => notify(error.message));
