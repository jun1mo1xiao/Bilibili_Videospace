// 后台：维护“工作台”状态（虚拟标签列表 + 宿主标签页），自动归并新开的 Bilibili 视频标签页。
//
// 工作原理：
// - 宿主标签页是一个真实的 bilibili.com/video 页面（所以 Bilibili 原有界面和功能都在，其它基于 Bilibili 的扩展也能正常工作）；
// - 其它 Bilibili 视频标签页一旦出现，就把它的 BV 号记进虚拟标签列表，然后关掉原标签，并让宿主页切到该视频；
// - 宿主页里的 content.js 负责画顶部标签栏，main-world.js 负责调用 Bilibili 页面自己的站内切换逻辑。

importScripts('video-part.js');

const STATE_KEY = 'biliWsState';
const SETTINGS_KEY = 'biliWsSettings';
const VIDEO_RE = /^https:\/\/www\.bilibili\.com\/video\/(BV[0-9A-Za-z]+)/;
const BLANK_URL = chrome.runtime.getURL('blank.html');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bvidFromUrl = (url) => {
  const m = String(url || '').match(VIDEO_RE);
  return m ? m[1] : null;
};

async function readSettings() {
  const got = await chrome.storage.sync.get(SETTINGS_KEY);
  return got[SETTINGS_KEY] || {};
}

// 同一个 BV 只保留一条。tabs 保留最早出现的位置（顺序稳定），closed 保留最后一次关闭（“最近关闭”只记最新一次）。
function uniqueByBvid(list, keepLast = false) {
  const arr = Array.isArray(list) ? list : [];
  const seen = new Set();
  const out = [];
  if (keepLast) {
    for (let i = arr.length - 1; i >= 0; i--) {
      const it = arr[i];
      if (!it || typeof it.bvid !== 'string' || !it.bvid || seen.has(it.bvid)) continue;
      seen.add(it.bvid);
      out.push(it);
    }
    return out.reverse();
  }
  for (const it of arr) {
    if (!it || typeof it.bvid !== 'string' || !it.bvid || seen.has(it.bvid)) continue;
    seen.add(it.bvid);
    out.push(it);
  }
  return out;
}

async function readState() {
  const got = await chrome.storage.local.get(STATE_KEY);
  const s = got[STATE_KEY];
  const st = s && Array.isArray(s.tabs) ? { closed: [], ...s } : { tabs: [], active: null, hostTabId: null, closed: [] };
  // 修复旧数据里的重复项：虚拟标签按 BV 去重；最近关闭保留最新的一条。
  st.tabs = uniqueByBvid(st.tabs);
  st.closed = uniqueByBvid(st.closed, true);
  return st;
}
async function writeState(s) {
  if (s && typeof s === 'object') {
    s.tabs = uniqueByBvid(s.tabs);
    s.closed = uniqueByBvid(s.closed, true);
  }
  await chrome.storage.local.set({ [STATE_KEY]: s });
}

const infoCache = new Map();
const infoFailUntil = new Map(); // bvid -> 允许重试的时间戳：失败的视频（已删除/风控）短时间内不再重复请求
async function fetchVideoInfo(bvid) {
  if (infoCache.has(bvid)) return infoCache.get(bvid);
  const retryAt = infoFailUntil.get(bvid);
  if (retryAt && Date.now() < retryAt) return null;
  try {
    const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, { credentials: 'include' });
    const j = await r.json();
    if (j && j.code === 0 && j.data) {
      const info = {
        title: j.data.title,
        cover: j.data.pic,
        up: (j.data.owner && j.data.owner.name) || '',
        upMid: (j.data.owner && j.data.owner.mid) || 0,
        parts: (j.data.pages || []).map((page) => page.part),
      };
      infoCache.set(bvid, info);
      infoFailUntil.delete(bvid);
      return info;
    }
    infoFailUntil.set(bvid, Date.now() + 5 * 60 * 1000);
  } catch (e) { /* 忽略：标题可以稍后再补 */ }
  return null;
}

function applyVideoInfo(t, info) {
  t.title = info.title || t.title;
  t.cover = info.cover || t.cover;
  t.up = info.up || t.up || '';
  t.upMid = info.upMid || t.upMid || 0;
  // 完整目录只留在后台缓存，标签仅保存当前分集和总数。
  t.partCount = info.parts.length;
  t.partTitle = t.partCount > 1 ? info.parts[(t.p || 1) - 1] || '' : '';
}

function upsertTab(state, bvid, p) {
  let t = state.tabs.find((x) => x.bvid === bvid);
  if (!t) {
    t = { bvid, title: bvid, cover: '', up: '', upMid: 0, p: 1 };
    state.tabs.push(t);
  }
  if (p && t.p !== p) {
    t.p = p;
    t.partTitle = '';
  }
  const info = infoCache.get(bvid);
  if (info) applyVideoInfo(t, info);
  return t;
}

// 网络请求不占用状态队列。写回时只补仍在列表中的视频，不新增标签或改变选中项。
async function fillVideoInfo(bvids) {
  const pending = [...new Set(bvids)];
  const results = new Map();
  async function worker() {
    while (pending.length) {
      const bvid = pending.shift();
      const info = await fetchVideoInfo(bvid);
      if (info) results.set(bvid, info);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
  return serial(async () => {
    const state = await readState();
    let changed = false;
    for (const t of state.tabs) {
      const info = results.get(t.bvid);
      if (!info) continue;
      applyVideoInfo(t, info);
      changed = true;
    }
    if (changed) await writeState(state);
    return state;
  });
}

function requestVideoInfo(bvid) {
  if (!infoCache.has(bvid)) fillVideoInfo([bvid]).catch(() => {});
}

// ---------- 关注分组（抽屉里的「关注分组」排序） ----------
// /x/relation/tags 拿分组列表；/x/relation?fid= 查单个 UP 在哪些分组里。
// 特别关注不在 tag 数组里，而是 data.special === 1，对应 B站 的虚拟分组 -10。
const FOLLOW_TAGS_KEY = 'biliWsFollowTags';
const FOLLOW_MEMBERS_KEY = 'biliWsFollowMembers';
const FOLLOW_TTL = 6 * 60 * 60 * 1000;      // 分组关系 6 小时内视为有效
const FOLLOW_KEEP = 7 * 24 * 60 * 60 * 1000; // 超过 7 天的记录清掉，避免缓存无限增长

async function fetchJson(url) {
  const r = await fetch(url, { credentials: 'include' });
  return r.json();
}

async function getFollowTags() {
  const got = await chrome.storage.local.get(FOLLOW_TAGS_KEY);
  const cached = got[FOLLOW_TAGS_KEY];
  if (cached && Array.isArray(cached.tags) && Date.now() - cached.at < FOLLOW_TTL) return cached.tags;
  try {
    const j = await fetchJson('https://api.bilibili.com/x/relation/tags');
    if (j && j.code === 0 && Array.isArray(j.data)) {
      const tags = j.data.map((t) => ({ tagid: t.tagid, name: t.name }));
      await chrome.storage.local.set({ [FOLLOW_TAGS_KEY]: { at: Date.now(), tags } });
      return tags;
    }
  } catch (e) { /* 离线/未登录：退回旧缓存 */ }
  return cached && Array.isArray(cached.tags) ? cached.tags : null;
}

async function getFollowMembers(mids) {
  const got = await chrome.storage.local.get(FOLLOW_MEMBERS_KEY);
  const cache = got[FOLLOW_MEMBERS_KEY] && typeof got[FOLLOW_MEMBERS_KEY] === 'object' ? got[FOLLOW_MEMBERS_KEY] : {};
  const now = Date.now();
  let loggedIn = true;
  const queue = mids.filter((m) => !cache[m] || now - cache[m].at > FOLLOW_TTL);
  const workers = [];
  // 并发 3 + 每次间隔 120ms：一次性打几十个请求容易触发 B站 的 412/风控
  for (let i = 0; i < Math.min(3, queue.length); i++) {
    workers.push((async () => {
      while (queue.length) {
        const mid = queue.shift();
        try {
          const j = await fetchJson(`https://api.bilibili.com/x/relation?fid=${encodeURIComponent(mid)}`);
          if (j && j.code === 0 && j.data) {
            const tags = Array.isArray(j.data.tag) ? j.data.tag.slice() : [];
            if (Number(j.data.special) === 1 && !tags.includes(-10)) tags.push(-10);
            cache[mid] = { tags, at: now };
          } else {
            if (j && j.code === -101) loggedIn = false; // 未登录
            cache[mid] = { tags: [], at: now };
          }
        } catch (e) {
          cache[mid] = { tags: [], at: now };
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    })());
  }
  await Promise.all(workers);
  for (const k of Object.keys(cache)) {
    if (!cache[k] || !cache[k].at || now - cache[k].at > FOLLOW_KEEP) delete cache[k];
  }
  await chrome.storage.local.set({ [FOLLOW_MEMBERS_KEY]: cache });
  return { cache, loggedIn };
}

// 独立标签的身份跟随真实标签，刷新页面或后台休眠后仍然有效。
const NATIVE_TABS_KEY = 'biliWsNativeTabIds';
const nativeTabIds = new Set();
let queue = chrome.storage.session.get(NATIVE_TABS_KEY).then((got) => {
  for (const id of got[NATIVE_TABS_KEY] || []) nativeTabIds.add(id);
});
function saveNativeTabs() {
  return chrome.storage.session.set({ [NATIVE_TABS_KEY]: [...nativeTabIds] });
}
function serial(fn) {
  queue = queue.then(fn, fn);
  return queue;
}

// Ctrl/Cmd+点击 Bilibili 视频链接时，浏览器会开一个原生新标签页。
// 按 BV 号记一个短时标记，由 tabs.onCreated 消费：比“全局时间窗口”更准，
// 连续点开多个视频时不会被别的标签页抢走标记。
const ARM_TTL = 8000;               // 有些页面会先开空白标签页再导航，ARM 要能撑到 content script 加载
const nativeArmed = new Map();      // bvid -> 过期时间
let nativeTabUntil = 0;             // 只带时间、没有 BV 号时的兜底
const handledAbsorb = new Set();    // 已归并处理过的 tabId（30 秒内不再重复处理）
// 从工作台标签栏把虚拟标签拖到浏览器标签栏：先按 BV 号放行新标签页，确认它出现后再把虚拟标签移出工作台。
let pendingDragOut = null;          // { bvid, dragId, tabId, until }
function markHandled(tabId) {
  handledAbsorb.add(tabId);
  setTimeout(() => handledAbsorb.delete(tabId), 30000);
}
function armNativeTab(bvid) {
  if (bvid) nativeArmed.set(bvid, Date.now() + ARM_TTL);
  else nativeTabUntil = Date.now() + ARM_TTL;
}
function consumeNativeArm(bvid) {
  if (!bvid) return false;
  const until = nativeArmed.get(bvid) || 0;
  nativeArmed.delete(bvid);
  return until > Date.now();
}

// 拖动与 Ctrl/Cmd 点击分别匹配，取消拖动不能留下或清掉另一次点击的标记。
async function keepNativeTab(tabId, bvid) {
  if (nativeTabIds.has(tabId)) return true;
  if (consumeNativeArm(bvid) || Date.now() < nativeTabUntil) {
    nativeTabUntil = 0;
  } else if (pendingDragOut && !pendingDragOut.tabId && pendingDragOut.bvid === bvid && Date.now() < pendingDragOut.until) {
    pendingDragOut.tabId = tabId;
  } else {
    return false;
  }
  nativeTabIds.add(tabId);
  await saveNativeTabs();
  return true;
}

function settingsOrDefault(s) {
  return Object.assign({ absorbSwitch: 'last', afterCloseAll: 'empty', autoRestoreTabs: false }, s || {});
}

// “下次启动工作台时自动恢复上次未关闭的虚拟标签页”关闭时，工作台一旦关闭就应清空标签页。
// 把虚拟标签移入“最近关闭”，之后仍可用 Alt+T 唤回。
function discardWorkspaceTabs(state) {
  state.closed = uniqueByBvid(state.closed, true).slice(-30);
  for (const t of state.tabs) state.closed.push({ ...t, index: 0 });
  state.closed = uniqueByBvid(state.closed, true);
  state.tabs = [];
  state.active = null;
}

// 宿主是否已经在显示一个 Bilibili 视频页（而不是空白工作台 blank.html）。
// 空白工作台没有“当前视频”可言，收进新视频时必须让宿主切过去，否则视频只会写进状态、界面上看不到。
function hostIsVideoPage(host) {
  return !!bvidFromUrl(host && (host.pendingUrl || host.url));
}

// 空白工作台（blank.html）也是合法宿主：它不显示虚拟标签，但可以被导航到视频。
function isBlankHost(host) {
  const url = String(host && (host.pendingUrl || host.url) || '');
  return url.startsWith(BLANK_URL);
}

// 宿主登记只有在“仍然是 B 站视频页或空白工作台”时才可信。
// 用户把宿主标签页导航到别的网站 / B 站动态页后，这条登记必须作废，
// 否则后面的收编逻辑会去关掉或导航一个无关标签页。
function isUsableHost(host) {
  return !!host && (hostIsVideoPage(host) || isBlankHost(host));
}

// 空白工作台上的“最近关闭”列表只记录状态；空白页本身不显示虚拟标签，
// 所以收进视频后必须把宿主导航到该视频，用户才能看见。
async function showFirstTabOnBlankHost() {
  const state = await readState();
  const host = await getHostTab(state);
  if (!host || hostIsVideoPage(host)) return;
  const tab = state.tabs.find((t) => t.bvid === state.active) || state.tabs[0];
  if (!tab) return;
  try { await chrome.tabs.update(host.id, { url: videoUrl(tab.bvid, tab.p) }); } catch (e) {}
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (e) {
    return null;
  }
}

async function getHostTab(state) {
  if (!state.hostTabId) return null;
  const host = await getTab(state.hostTabId);
  if (!host) return null;
  // 登记失效（宿主标签页已不是 B 站视频页/空白页）：只作废登记，虚拟标签原样保留。
  // 这里顺手写回存储，避免每个调用点各自记得清理。
  if (!isUsableHost(host)) {
    state.hostTabId = null;
    await writeState(state);
    return null;
  }
  return host;
}

// 归并期间用户可以导航任一标签。写入工作台后、关闭来源页前，重新核对两个标签。
async function closeMergedTab(hostId, tabId, bvid, p) {
  if (tabId === hostId || nativeTabIds.has(tabId)) return false;
  const [host, tab] = await Promise.all([getTab(hostId), getTab(tabId)]);
  if (!isUsableHost(host) || !tab || bvidFromUrl(tab.pendingUrl || tab.url) !== bvid) return false;
  if ((partFromUrl(tab.pendingUrl || tab.url) || 1) !== (p || 1)) return false;
  try {
    await chrome.tabs.remove(tabId);
    markHandled(tabId);
    return true;
  } catch (e) {
    return false;
  }
}

// 问一个标签页“你现在真的是工作台宿主吗”。PING 由 content.js 回答：
// 已经 stepDown 的原生标签页、普通 B 站页面都会失败或回答 false。
async function pingIsHost(tabId) {
  try {
    const resp = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    return !!(resp && resp.isHost);
  } catch (e) {
    return false;
  }
}

// 登记丢了、但窗口里可能还有一个仍在工作的宿主页（页面没刷新/没关）。
// 找到它就重新登记，避免同时出现两个工作台页面。
async function findExistingHost(windowId, exceptTabId) {
  let candidates = [];
  try {
    candidates = await chrome.tabs.query({ windowId, url: 'https://www.bilibili.com/video/*' });
  } catch (e) {
    return null;
  }
  for (const t of candidates) {
    if (t.id === exceptTabId) continue;
    if (nativeTabIds.has(t.id)) continue;
    if (await pingIsHost(t.id)) {
      // 旧文档在导航提交前仍可能回答 PING，以最新的 pendingUrl 为准。
      const current = await getTab(t.id);
      if (hostIsVideoPage(current)) return current;
    }
  }
  return null;
}

async function switchHostTo(bvid, activate = true) {
  const state = await readState();
  const p = state.tabs.find((t) => t.bvid === bvid)?.p || 1;
  const host = await getHostTab(state);
  if (!host) return false;
  if (activate) {
    try {
      await chrome.tabs.update(host.id, { active: true });
      await chrome.windows.update(host.windowId, { focused: true });
    } catch (e) { /* 窗口可能已关闭 */ }
  }
  const isVideoPage = !!bvidFromUrl(host.pendingUrl || host.url);
  if (!isVideoPage) {
    // getHostTab 已经校验过：不是视频页就只可能是空白工作台。
    // 其它页面绝不能被当成宿主导航走（用户可能正在那个标签页里做别的事）。
    if (!isBlankHost(await getTab(host.id))) return false;
    try { await chrome.tabs.update(host.id, { url: videoUrl(bvid, p) }); } catch (e) {}
    return true;
  }
  for (let i = 0; i < 20; i++) {
    try {
      await chrome.tabs.sendMessage(host.id, { type: 'SWITCH', bvid, p });
      return true;
    } catch (e) {
      await sleep(250);
    }
  }
  // 重试期间宿主可能已经导航离开，不能用旧地址覆盖用户刚打开的页面。
  const current = await getTab(host.id);
  if (!current || bvidFromUrl(current.pendingUrl || current.url) !== bvidFromUrl(host.pendingUrl || host.url)) return false;
  if (partFromUrl(current.pendingUrl || current.url) !== partFromUrl(host.pendingUrl || host.url)) return false;
  try { await chrome.tabs.update(host.id, { url: videoUrl(bvid, p) }); } catch (e) {}
  return false;
}

// 把窗口里其它已存在的 Bilibili 视频标签页合并进工作台
async function absorbExistingTabs() {
  const state = await readState();
  const host = await getHostTab(state);
  if (!host) return;
  let others = [];
  try {
    others = await chrome.tabs.query({ windowId: host.windowId, url: 'https://www.bilibili.com/video/*' });
  } catch (e) {
    return;
  }
  const merged = [];
  const previousByBvid = new Map();
  for (const t of others) {
    if (t.id === host.id) continue;
    if (nativeTabIds.has(t.id)) continue;
    // 页面自己回答“我是宿主”时绝不能当重复标签关掉：
    // 可能是登记丢了、但工作台其实还开着的那个页面。
    if (await pingIsHost(t.id)) continue;
    const bvid = bvidFromUrl(t.pendingUrl || t.url);
    if (!bvid) continue;
    const p = partFromUrl(t.pendingUrl || t.url);
    if (!previousByBvid.has(bvid)) {
      const prev = state.tabs.find((x) => x.bvid === bvid);
      previousByBvid.set(bvid, prev ? { ...prev } : null);
    }
    upsertTab(state, bvid, state.active === bvid ? undefined : p);
    merged.push({ tabId: t.id, bvid, p });
  }
  if (!merged.length) return;
  await writeState(state);
  const failed = new Set();
  for (const { tabId, bvid, p } of merged) {
    if (!await closeMergedTab(host.id, tabId, bvid, p)) failed.add(bvid);
  }
  if (failed.size) {
    // 关闭前来源页已关闭/跳走，撤销刚才写入的虚拟标签，避免“已关闭的视频又出现”。
    for (const bvid of failed) {
      const prev = previousByBvid.get(bvid);
      if (prev) {
        const idx = state.tabs.findIndex((x) => x.bvid === bvid);
        if (idx >= 0) state.tabs[idx] = prev;
        else state.tabs.push(prev);
      } else {
        state.tabs = state.tabs.filter((x) => x.bvid !== bvid);
      }
    }
    await writeState(state);
  }
  await showFirstTabOnBlankHost();
  fillVideoInfo(merged.map((t) => t.bvid)).catch(() => {});
}

// window.open 在 Edge 中可能先创建无 URL 的标签。只接收有来源页的新标签的首次导航。
const awaitingUrl = new Set();
chrome.tabs.onCreated.addListener((tab) => {
  const url = tab.pendingUrl || tab.url;
  if (tab.openerTabId && (!url || url === 'about:blank')) {
    awaitingUrl.add(tab.id);
    setTimeout(() => awaitingUrl.delete(tab.id), ARM_TTL);
    return;
  }
  return handleNewTab(tab, url);
});

function handleNewTab(tab, url) {
  const bvid = bvidFromUrl(url);
  if (!bvid) return;
  const deadline = Date.now() + 180;
  return serial(() => absorbNewVideo(tab, bvid, deadline));
}

async function absorbNewVideo(tab, bvid, deadline) {
  if (handledAbsorb.has(tab.id)) return;
  if (await keepNativeTab(tab.id, bvid)) return;
  const state = await readState();
  if (state.hostTabId === tab.id) return;
  // ARM_NATIVE_TAB 是异步消息：Service Worker 刚被唤醒、或页面在 click 里立刻 window.open 时，
  // tabs.onCreated 可能先于 ARM 到达。这里等一小会儿再决定是否收编，给 ARM 留出时间。
  const remaining = deadline - Date.now();
  if (remaining > 0) await sleep(remaining);
  if (await keepNativeTab(tab.id, bvid)) return;
  const current = await getTab(tab.id);
  if (!current || bvidFromUrl(current.pendingUrl || current.url) !== bvid) return;
  // 宿主失效时先找回窗口里仍在工作的宿主，找不到就保留新页并让它接管。
  const registered = await getHostTab(state);
  const host = registered || await findExistingHost(tab.windowId, tab.id);
  state.hostTabId = host ? host.id : tab.id;
  const previousActive = state.active;
  const index = state.tabs.findIndex((t) => t.bvid === bvid);
  const previous = index >= 0 ? { ...state.tabs[index] } : null;
  const p = partFromUrl(current.pendingUrl || current.url);
  const st = settingsOrDefault(await readSettings());
  // 宿主还停在空白工作台时没有“当前视频”可保持：无论 absorbSwitch 选什么，都必须让它切到这个视频。
  const shouldSwitch = !hostIsVideoPage(host) || st.absorbSwitch !== 'first';
  // 保持当前视频时，后台打开同 BV 的其他分集不能覆盖正在播放的集数。
  upsertTab(state, bvid, shouldSwitch || previousActive !== bvid ? p : undefined);
  if (shouldSwitch) state.active = bvid;
  await writeState(state);
  if (host && !await closeMergedTab(host.id, tab.id, bvid, p)) {
    // 保存期间来源页或宿主已离开，撤销本次归并，保留原来的选中项。
    if (previous) state.tabs[index] = previous;
    else state.tabs = state.tabs.filter((t) => t.bvid !== bvid);
    state.active = previousActive;
    await writeState(state);
    return;
  }
  requestVideoInfo(bvid);
  if (host && shouldSwitch) await switchHostTo(bvid, !!registered && current.active);
}

// 宿主标签页关闭：清空宿主标记（虚拟标签列表是否清空取决于“自动恢复”设置）
chrome.tabs.onRemoved.addListener((tabId) => serial(async () => {
  awaitingUrl.delete(tabId);
  if (nativeTabIds.delete(tabId)) await saveNativeTabs();
  const state = await readState();
  if (state.hostTabId !== tabId) return;
  state.hostTabId = null;
  const st = settingsOrDefault(await readSettings());
  if (st.autoRestoreTabs === false) {
    // 不自动恢复：把标签页全部移入“最近关闭”，下次启动是空工作台，Alt+T 可批量唤回。
    // 点窗口 × 导致的整窗关闭也走这里（宿主随之被移除）。
    discardWorkspaceTabs(state);
  }
  await writeState(state);
}));

// 宿主标签页被导航到别的网站 / B 站非视频页时，工作台宿主已经不存在了。
// 这里只作废登记、保留虚拟标签：用户下次打开视频标签页时可以重新长出一个宿主，
// 而不是让后台继续把一个无关标签页当成宿主（那会导致关错/导航错标签页）。
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = String(changeInfo.url || '');
  if (!url) return;
  if (url !== 'about:blank' && awaitingUrl.delete(tabId)) return handleNewTab(tab, url);
  serial(async () => {
    const state = await readState();
    if (state.hostTabId !== tabId) return;
    if (bvidFromUrl(url) || url.startsWith(BLANK_URL)) return;
    state.hostTabId = null;
    await writeState(state);
  });
});

// 整窗关闭（点窗口右上角 ×）可能在浏览器退出过程中发生：service worker 要么没被唤醒，
// 要么写了状态但进程先退出、storage 没落盘。这里在下次浏览器启动时按设置补做一次清理。
chrome.runtime.onStartup.addListener(() => serial(async () => {
  const state = await readState();
  // 上一个浏览器会话的标签页 id 在新会话里没有意义（还可能被别的标签复用）
  if (state.hostTabId) state.hostTabId = null;
  const st = settingsOrDefault(await readSettings());
  if (st.autoRestoreTabs === false && state.tabs.length) {
    discardWorkspaceTabs(state);
  }
  // 顺带把旧数据里的重复虚拟标签/重复“最近关闭”写回存储（readState 已经去过重）。
  await writeState(state);
}));

// 扩展更新/首次安装时也做一次状态归一化：旧版本可能留下重复记录，
// 不一定刚好赶上浏览器重启。
chrome.runtime.onInstalled.addListener(() => serial(async () => {
  const state = await readState();
  await writeState(state);
}));

async function openPopup(url, width, height) {
  try {
    await chrome.windows.create({ url, type: 'popup', width, height });
  } catch (e) {
    await chrome.tabs.create({ url });
  }
}

// 扩展图标：打开/聚焦工作台
chrome.action.onClicked.addListener(() => serial(async () => {
  const state = await readState();
  const host = await getHostTab(state);
  if (host) {
    await chrome.tabs.update(host.id, { active: true });
    await chrome.windows.update(host.windowId, { focused: true });
    await absorbExistingTabs();
    return;
  }
  const active = state.tabs.find((t) => t.bvid === state.active);
  const url = active ? videoUrl(active.bvid, active.p) : BLANK_URL;
  const tab = await chrome.tabs.create({ url, active: true });
  if (!active) {
    state.hostTabId = tab.id;
    await writeState(state);
  }
}));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;
  if (msg.type === 'INJECT_MAIN' && sender.tab && sender.tab.id) {
    chrome.scripting.executeScript({
      target: { tabId: sender.tab.id },
      world: 'MAIN',
      files: ['main-world.js'],
    }).then(() => sendResponse({ ok: true })).catch((e) => sendResponse({ ok: false, err: String(e) }));
    return true;
  }
  if (msg.type === 'CLOSE_WORKSPACE') {
    serial(async () => {
      const state = await readState();
      const host = await getHostTab(state);
      if (host && host.id === sender.tab?.id && !state.tabs.length) {
        try { await chrome.tabs.remove(host.id); } catch (e) {}
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === 'RESTORE_BVID' && typeof msg.bvid === 'string') {
    serial(async () => {
      const state = await readState();
      const closed = Array.isArray(state.closed) ? state.closed : [];
      const idx = closed.findIndex((t) => t.bvid === msg.bvid);
      if (idx < 0) return sendResponse({ ok: false, state });
      const { index, ...item } = closed.splice(idx, 1)[0];
      if (!state.tabs.some((t) => t.bvid === item.bvid)) {
        const at = Math.min(Number.isFinite(index) ? index : state.tabs.length, state.tabs.length);
        state.tabs.splice(at, 0, item);
      }
      state.active = item.bvid;
      await writeState(state);
      sendResponse({ ok: true, state, bvid: item.bvid });
    });
    return true;
  }
  if (msg.type === 'OPEN_OPTIONS') {
    openPopup(chrome.runtime.getURL('options.html'), 620, 720);
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'OPEN_DEBUG') {
    openPopup(chrome.runtime.getURL('debug.html'), 900, 640);
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'ARM_NATIVE_TAB') {
    // content script / arm.js 在 Ctrl/Cmd+点击链接时提前通知：这个 BV 的新标签页保持浏览器原生。
    // 非视频页是否发这条消息由 arm.js 按设置 keepNativeOnOtherPages 决定（默认关闭，照常收进工作台）。
    // 优先按 BV 号精确匹配；只有老版本内容脚本没带 bvid 时才退回时间窗口。
    if (typeof msg.bvid === 'string' && msg.bvid) armNativeTab(msg.bvid);
    else nativeTabUntil = Math.max(nativeTabUntil, Date.now() + ARM_TTL);
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'DRAG_OUT_ARM' && typeof msg.bvid === 'string') {
    // 虚拟标签开始往外拖：放行这个 BV 号的新标签页，并等 dragend 来确认
    pendingDragOut = { bvid: msg.bvid, dragId: msg.dragId, tabId: null, until: Date.now() + 10000 };
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'DRAG_OUT_END' && typeof msg.bvid === 'string') {
    // 不放进 serial：要一边等 onCreated 写 tabId，一边让事件队列继续跑
    (async () => {
      const pending = pendingDragOut;
      if (!pending || pending.bvid !== msg.bvid || pending.dragId !== msg.dragId) return sendResponse({ ok: false });
      const end = Date.now() + 2500;
      while (!msg.cancelled && pending === pendingDragOut && !pending.tabId && Date.now() < end) await sleep(100);
      if (pending === pendingDragOut) pendingDragOut = null;
      sendResponse({ ok: !!pending.tabId, tabId: pending.tabId || null });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'ADD_TAB' && typeof msg.bvid === 'string') {
    serial(async () => {
      const state = await readState();
      upsertTab(state, msg.bvid, msg.switchTo || msg.bvid !== state.active ? msg.p : undefined);
      if (msg.switchTo) state.active = msg.bvid;
      await writeState(state);
      requestVideoInfo(msg.bvid);
      sendResponse({ ok: true });
      if (msg.switchTo) await switchHostTo(msg.bvid);
    });
    return true;
  }
  if (msg.type === 'CLAIM_HOST' && sender.tab && sender.tab.id) {
    serial(async () => {
      const tabId = sender.tab.id;
      if (nativeTabIds.has(tabId) || handledAbsorb.has(tabId)) {
        sendResponse({ isHost: false, keep: true });
        return;
      }
      const state = await readState();
      const bvid = bvidFromUrl(sender.tab.url || '');
      // 新建时拿不到视频 URL 的页面，在首次登记时也要检查原生标签标记。
      if (state.hostTabId !== tabId && await keepNativeTab(tabId, bvid)) {
        sendResponse({ isHost: false, keep: true });
        return;
      }
      const selfTab = await getTab(tabId);
      if (!bvid || !selfTab || bvidFromUrl(selfTab.pendingUrl || selfTab.url) !== bvid) {
        return sendResponse({ isHost: false, keep: true });
      }

      // 在确认宿主时一次性登记当前视频。后续的标题更新无权新建或切换标签。
      const p = partFromUrl(selfTab.pendingUrl || selfTab.url) || 1;
      if (state.hostTabId === tabId) {
        if (state.active !== bvid || !state.tabs.some((t) => t.bvid === bvid && t.p === p)) {
          upsertTab(state, bvid, p);
          state.active = bvid;
          await writeState(state);
          requestVideoInfo(bvid);
        }
        sendResponse({ isHost: true, state });
        return;
      }
      const other = await getHostTab(state);
      // 登记丢了、但窗口里还有一个仍在工作的宿主页（页面没刷新/没关）：把登记找回来。
      // 当前标签当作普通 B 站页面，不关、也不收编，用户不会丢东西。
      if (!other) {
        const adopted = await findExistingHost(sender.tab.windowId, tabId);
        if (adopted) {
          state.hostTabId = adopted.id;
          await writeState(state);
          sendResponse({ isHost: false, keep: true });
          return;
        }
      }
      // 没有宿主，或当前标签是激活标签：让它当宿主，旧宿主让位。
      if (!other || selfTab.active) {
        state.hostTabId = tabId;
        upsertTab(state, bvid, p);
        state.active = bvid;
        await writeState(state);
        requestVideoInfo(bvid);
        sendResponse({ isHost: true, state });
        if (!other) return absorbExistingTabs();
        // 旧宿主让位：B 站视频页只卸任（保留标签页和播放进度），空白工作台是扩展自己的页面，关掉即可。
        if (isBlankHost(other)) {
          if (isBlankHost(await getTab(other.id))) {
            try { await chrome.tabs.remove(other.id); } catch (e) {}
          }
        } else {
          try { await chrome.tabs.sendMessage(other.id, { type: 'STEP_DOWN' }); } catch (e) {}
        }
        return;
      }
      // 非激活的重复 Bilibili 页面：并入工作台后关闭
      const previous = state.tabs.find((x) => x.bvid === bvid);
      const prev = previous ? { ...previous } : null;
      upsertTab(state, bvid, state.active === bvid ? undefined : p);
      await writeState(state);
      requestVideoInfo(bvid);
      sendResponse({ isHost: false, state });
      if (!await closeMergedTab(other.id, tabId, bvid, p)) {
        // 写入后来源页已关闭/跳走，撤销本次归并，避免已关闭的视频重新出现。
        if (prev) {
          const idx = state.tabs.findIndex((x) => x.bvid === bvid);
          if (idx >= 0) state.tabs[idx] = prev;
          else state.tabs.push(prev);
        } else {
          state.tabs = state.tabs.filter((x) => x.bvid !== bvid);
        }
        await writeState(state);
      }
    });
    return true;
  }
  if (msg.type === 'CLAIM_BLANK_HOST' && sender.tab && sender.tab.id) {
    serial(async () => {
      const tabId = sender.tab.id;
      const state = await readState();
      const host = await getHostTab(state);
      // 只认真正的工作台标签页（B站视频页或空白工作台），避免被复用的旧 tabId 挡住登记
      const hostAlive = host && isUsableHost(host);
      if (hostAlive && host.id !== tabId) {
        sendResponse({ isHost: false });
        return;
      }
      if (state.hostTabId !== tabId) {
        state.hostTabId = tabId;
        await writeState(state);
      }
      sendResponse({ isHost: true, state });
    });
    return true;
  }
  if (msg.type === 'SET_DIAG' && msg.info) {
    chrome.storage.local.set({ biliWsDiag: msg.info }).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'SET_ACTIVE' && typeof msg.bvid === 'string') {
    serial(async () => {
      const state = await readState();
      if (!sender.tab || state.hostTabId !== sender.tab.id) return sendResponse({ ok: false });
      if (state.tabs.some((t) => t.bvid === msg.bvid)) state.active = msg.bvid;
      await writeState(state);
      sendResponse({ ok: true, state });
    });
    return true;
  }
  if (msg.type === 'CLOSE_TAB' && typeof msg.bvid === 'string') {
    serial(async () => {
      const state = await readState();
      const idx = state.tabs.findIndex((t) => t.bvid === msg.bvid);
      if (idx < 0) return sendResponse({ ok: false, state });
      const [removed] = state.tabs.splice(idx, 1);
      // 同一个视频重复关闭时只保留最新的一次：先删掉旧记录，再追加到末尾。
      state.closed = uniqueByBvid(state.closed, true).filter((t) => t.bvid !== msg.bvid).slice(-19);
      state.closed.push({ ...removed, index: idx });
      let switchTo = null;
      if (state.active === msg.bvid) {
        const next = state.tabs[Math.min(idx, state.tabs.length - 1)];
        state.active = next ? next.bvid : null;
        switchTo = next ? next.bvid : null;
      }
      await writeState(state);
      sendResponse({ ok: true, state, switchTo });
      if (!state.tabs.length) {
        const st = settingsOrDefault(await readSettings());
        const hostNow = await getHostTab(state);
        if (hostNow && st.afterCloseAll === 'empty') {
          try { await chrome.tabs.update(hostNow.id, { url: chrome.runtime.getURL('blank.html') }); } catch (e) {}
        }
      }
    });
    return true;
  }
  if (msg.type === 'RESTORE_TAB') {
    serial(async () => {
      const state = await readState();
      const closed = Array.isArray(state.closed) ? state.closed : [];
      if (!closed.length) return sendResponse({ ok: false, state });
      if (!state.tabs.length) {
        // 空工作台：把“最近关闭”的全部恢复
        for (const { index, ...item } of closed.splice(0)) {
          if (!state.tabs.some((t) => t.bvid === item.bvid)) state.tabs.push(item);
        }
        const last = state.tabs[state.tabs.length - 1];
        state.active = last ? last.bvid : null;
        await writeState(state);
        return sendResponse({ ok: true, state, bvid: state.active });
      }
      const { index, ...tab } = closed.pop();
      if (!state.tabs.some((t) => t.bvid === tab.bvid)) {
        const at = Math.min(Number.isFinite(index) ? index : state.tabs.length, state.tabs.length);
        state.tabs.splice(at, 0, tab);
      }
      state.active = tab.bvid;
      await writeState(state);
      sendResponse({ ok: true, state, bvid: tab.bvid });
    });
    return true;
  }
  if (msg.type === 'USER_NAVIGATED' && typeof msg.bvid === 'string') {
    serial(async () => {
      const state = await readState();
      if (!sender.tab || state.hostTabId !== sender.tab.id) return sendResponse({ ok: false });
      const bvid = msg.bvid;
      if (!msg.ctrlHeld) {
        // 宿主页内跳转到一个已经在虚拟标签里的视频时，不能再加一条：
        // 把旧记录从原位置移走，用它的标题/封面替换当前激活标签，避免同一个视频出现两个。
        const existing = state.tabs.find((t) => t.bvid === bvid);
        const oldActive = state.active;
        if (bvid !== oldActive) {
          state.tabs = state.tabs.filter((t) => t.bvid !== bvid);
          const entry = existing || { bvid, title: bvid, cover: '' };
          const idx = state.tabs.findIndex((t) => t.bvid === oldActive);
          if (idx >= 0) state.tabs[idx] = entry;
          else state.tabs.push(entry);
        }
      }
      upsertTab(state, bvid, msg.p || 1);
      state.active = bvid;
      await writeState(state);
      requestVideoInfo(bvid);
      sendResponse({ ok: true, state });
    });
    return true;
  }
  // 抽屉里要显示“标题 - UP主”和封面：旧标签可能只存了 BV 号，打开抽屉时补一次
  if (msg.type === 'ENSURE_INFO' && Array.isArray(msg.bvids)) {
    (async () => {
      const state = await readState();
      const open = new Set(state.tabs.map((t) => t.bvid));
      const bvids = msg.bvids.filter((b) => open.has(b)).slice(0, 200);
      sendResponse({ ok: true, state: await fillVideoInfo(bvids) });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }
  // 抽屉「关注分组」排序：返回分组列表 + 每个 UP 所在分组
  if (msg.type === 'FOLLOW_INDEX' && Array.isArray(msg.mids)) {
    // 不放进 serial：这里可能连发几十个请求，不能挡住切标签等状态操作
    (async () => {
      const mids = [...new Set(msg.mids.filter((m) => Number.isFinite(m) && m > 0))].slice(0, 300);
      const tags = await getFollowTags();
      const { cache, loggedIn } = await getFollowMembers(mids);
      const map = {};
      for (const m of mids) map[m] = (cache[m] && Array.isArray(cache[m].tags)) ? cache[m].tags : [];
      sendResponse({ ok: true, tags: tags || [], map, loggedIn });
    })().catch(() => sendResponse({ ok: false, tags: [], map: {}, loggedIn: true }));
    return true;
  }
  return false;
});
