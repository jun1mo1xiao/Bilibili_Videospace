// 后台：维护“工作台”状态（虚拟标签列表 + 宿主标签页），自动归并新开的 Bilibili 视频标签页。
//
// 工作原理：
// - 宿主标签页是一个真实的 bilibili.com/video 页面（所以 Bilibili 原有界面和功能都在，其它基于 Bilibili 的扩展也能正常工作）；
// - 其它 Bilibili 视频标签页一旦出现，就把它的 BV 号记进虚拟标签列表，然后关掉原标签，并让宿主页切到该视频；
// - 宿主页里的 content.js 负责画顶部标签栏，main-world.js 负责调用 Bilibili 页面自己的站内切换逻辑。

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
      };
      infoCache.set(bvid, info);
      infoFailUntil.delete(bvid);
      return info;
    }
    infoFailUntil.set(bvid, Date.now() + 5 * 60 * 1000);
  } catch (e) { /* 忽略：标题可以稍后再补 */ }
  return null;
}

function upsertTab(state, bvid, info) {
  let t = state.tabs.find((x) => x.bvid === bvid);
  if (!t) {
    t = { bvid, title: (info && info.title) || bvid, cover: (info && info.cover) || '', up: (info && info.up) || '', upMid: (info && info.upMid) || 0 };
    state.tabs.push(t);
  } else if (info) {
    t.title = info.title || t.title;
    t.cover = info.cover || t.cover;
    t.up = info.up || t.up || '';
    t.upMid = info.upMid || t.upMid || 0;
  }
  return t;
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

let queue = Promise.resolve();
function serial(fn) {
  queue = queue.then(fn, fn);
  return queue;
}

// Ctrl/Cmd+点击 Bilibili 视频链接时，浏览器会开一个原生新标签页。
// 按 BV 号记一个 4 秒有效的标记，由 tabs.onCreated 消费：比“全局时间窗口”更准，
// 连续点开多个视频时不会被别的标签页抢走标记。
const ARM_TTL = 8000;               // 有些页面会先开空白标签页再导航，ARM 要能撑到 content script 加载
const nativeArmed = new Map();      // bvid -> 过期时间
let nativeTabUntil = 0;             // 只带时间、没有 BV 号时的兜底
const nativeTabIds = new Set();     // 已按“浏览器原生标签页”放行过的 tabId
const handledAbsorb = new Set();    // 已归并处理过的 tabId（30 秒内不再重复处理）
// 从工作台标签栏把虚拟标签拖到浏览器标签栏：先按 BV 号放行新标签页，确认它出现后再把虚拟标签移出工作台。
let pendingDragOut = null;          // { bvid, tabId, until }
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

function settingsOrDefault(s) {
  return Object.assign({ absorbSwitch: 'last', afterCloseAll: 'empty', autoRestoreTabs: false }, s || {});
}

// “下次启动工作台时自动恢复上次未关闭的虚拟标签页”关闭时，工作台一旦关闭就应清空标签页。
// 把虚拟标签移入“最近关闭”，之后仍可用 Alt+T 唤回。
function discardWorkspaceTabs(state) {
  state.closed = uniqueByBvid(state.closed, true).slice(-30);
  for (const t of state.tabs) state.closed.push({ bvid: t.bvid, title: t.title, cover: t.cover, up: t.up, upMid: t.upMid, index: 0 });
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
  const bvid = state.active || (state.tabs[0] && state.tabs[0].bvid);
  if (!bvid) return;
  try { await chrome.tabs.update(host.id, { url: `https://www.bilibili.com/video/${bvid}/` }); } catch (e) {}
}

async function getHostTab(state) {
  if (!state.hostTabId) return null;
  let host = null;
  try {
    host = await chrome.tabs.get(state.hostTabId);
  } catch (e) {
    return null;
  }
  // 登记失效（宿主标签页已不是 B 站视频页/空白页）：只作废登记，虚拟标签原样保留。
  // 这里顺手写回存储，避免每个调用点各自记得清理。
  if (!isUsableHost(host)) {
    state.hostTabId = null;
    writeState(state).catch(() => {});
    return null;
  }
  return host;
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
    if (await pingIsHost(t.id)) return t;
  }
  return null;
}

async function switchHostTo(bvid, activate = true) {
  const state = await readState();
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
    if (!isBlankHost(host)) return false;
    try { await chrome.tabs.update(host.id, { url: `https://www.bilibili.com/video/${bvid}/` }); } catch (e) {}
    return true;
  }
  for (let i = 0; i < 20; i++) {
    try {
      await chrome.tabs.sendMessage(host.id, { type: 'SWITCH', bvid });
      return true;
    } catch (e) {
      await sleep(250);
    }
  }
  try { await chrome.tabs.update(host.id, { url: `https://www.bilibili.com/video/${bvid}/` }); } catch (e) {}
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
  let changed = false;
  for (const t of others) {
    if (t.id === host.id) continue;
    if (nativeTabIds.has(t.id)) continue;
    // 页面自己回答“我是宿主”时绝不能当重复标签关掉：
    // 可能是登记丢了、但工作台其实还开着的那个页面。
    if (await pingIsHost(t.id)) continue;
    const bvid = bvidFromUrl(t.url);
    if (!bvid) continue;
    const info = await fetchVideoInfo(bvid);
    upsertTab(state, bvid, info);
    changed = true;
    try { await chrome.tabs.remove(t.id); } catch (e) {}
  }
  if (changed) await writeState(state);
  if (changed) await showFirstTabOnBlankHost();
}

// 新标签页出现：如果是 Bilibili 视频页就归并
chrome.tabs.onCreated.addListener((tab) => serial(async () => {
  const bvid = bvidFromUrl(tab.pendingUrl || tab.url);
  if (!bvid) return;
  if (handledAbsorb.has(tab.id)) return;
  // CLAIM_HOST 可能先于 onCreated 到达（页面从缓存秒开）：它已经把这个标签页按原生放行了
  if (nativeTabIds.has(tab.id)) return;
  // Ctrl/Cmd+点击打开的原生标签页：不归并，保留为普通 Bilibili 页面
  if (consumeNativeArm(bvid) || Date.now() < nativeTabUntil) {
    nativeTabUntil = 0;
    nativeTabIds.add(tab.id);
    // 这次原生标签页正是从工作台标签栏拖出去的：记下 tabId，DRAG_OUT_END 用它确认拖动成功
    if (pendingDragOut && pendingDragOut.bvid === bvid && Date.now() < pendingDragOut.until) {
      pendingDragOut.tabId = tab.id;
    }
    return;
  }
  const state = await readState();
  if (state.hostTabId === tab.id) {
    upsertTab(state, bvid);
    state.active = bvid;
    await writeState(state);
    return;
  }
  const host = await getHostTab(state);
  if (!host) {
    // 宿主登记丢失/失效（宿主标签页被导航去了别的网站，或旧会话的 id 指到了别的页）。
    // 这时绝不能把这个新视频标签页关掉：让它当新的宿主页，视频数据和虚拟标签全部保留。
    // 如果窗口里其实还有活着的宿主页（只是登记丢了），优先把登记找回来。
    const adopted = await findExistingHost(tab.windowId, tab.id);
    const st = settingsOrDefault(await readSettings());
    state.hostTabId = (adopted || tab).id;
    upsertTab(state, bvid);
    // 找回的宿主已经在放视频时，跟正常收编一样尊重“保持第一个打开的视频”设置
    const shouldSwitch = !adopted || !hostIsVideoPage(adopted) || st.absorbSwitch !== 'first';
    if (shouldSwitch) state.active = bvid;
    await writeState(state);
    if (adopted) {
      markHandled(tab.id);
      try { await chrome.tabs.remove(tab.id); } catch (e) {}
      if (shouldSwitch) await switchHostTo(bvid, false);
    }
    return;
  }
  // ARM_NATIVE_TAB 是异步消息：Service Worker 刚被唤醒、或页面在 click 里立刻 window.open 时，
  // tabs.onCreated 可能先于 ARM 到达。这里等一小会儿再决定是否收编，给 ARM 留出时间。
  await sleep(180);
  if (consumeNativeArm(bvid) || nativeTabIds.has(tab.id)) {
    nativeTabIds.add(tab.id);
    return;
  }
  markHandled(tab.id);
  const info = await fetchVideoInfo(bvid);
  upsertTab(state, bvid, info);
  const st = settingsOrDefault(await readSettings());
  // 宿主还停在空白工作台时没有“当前视频”可保持：无论 absorbSwitch 选什么，都必须让它切到这个视频。
  const shouldSwitch = !hostIsVideoPage(host) || st.absorbSwitch !== 'first';
  if (shouldSwitch) state.active = bvid;
  await writeState(state);
  try { await chrome.tabs.remove(tab.id); } catch (e) {}
  if (shouldSwitch) await switchHostTo(bvid, tab.active === true);
}));

// 宿主标签页关闭：清空宿主标记（虚拟标签列表是否清空取决于“自动恢复”设置）
chrome.tabs.onRemoved.addListener((tabId) => serial(async () => {
  nativeTabIds.delete(tabId);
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
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const url = String(changeInfo.url || '');
  if (!url) return;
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
  const url = state.active ? `https://www.bilibili.com/video/${state.active}/` : chrome.runtime.getURL('blank.html');
  const tab = await chrome.tabs.create({ url, active: true });
  if (!state.active) {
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
      if (host) { try { await chrome.tabs.remove(host.id); } catch (e) {} }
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
      const item = closed.splice(idx, 1)[0];
      if (!state.tabs.some((t) => t.bvid === item.bvid)) {
        const at = Math.min(Number.isFinite(item.index) ? item.index : state.tabs.length, state.tabs.length);
        state.tabs.splice(at, 0, { bvid: item.bvid, title: item.title || item.bvid, cover: item.cover || '' });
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
    pendingDragOut = { bvid: msg.bvid, tabId: null, until: Date.now() + 10000 };
    armNativeTab(msg.bvid);
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'DRAG_OUT_END' && typeof msg.bvid === 'string') {
    // 不放进 serial：要一边等 onCreated 写 tabId，一边让事件队列继续跑
    (async () => {
      const pending = pendingDragOut;
      if (!pending || pending.bvid !== msg.bvid) return sendResponse({ ok: false });
      const end = Date.now() + 2500;
      while (!pending.tabId && Date.now() < end) await sleep(100);
      pendingDragOut = null;
      sendResponse({ ok: !!pending.tabId, tabId: pending.tabId || null });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'ADD_TAB' && typeof msg.bvid === 'string') {
    serial(async () => {
      const state = await readState();
      const info = await fetchVideoInfo(msg.bvid);
      upsertTab(state, msg.bvid, info);
      if (msg.switchTo) state.active = msg.bvid;
      await writeState(state);
      sendResponse({ ok: true });
      if (msg.switchTo) await switchHostTo(msg.bvid);
    });
    return true;
  }
  if (msg.type === 'CLAIM_HOST' && sender.tab && sender.tab.id) {
    serial(async () => {
      const tabId = sender.tab.id;
      // 属于“Ctrl+点击原生打开”的标签页：不归并、也不显示工作台
      if (nativeTabIds.has(tabId)) {
        nativeTabIds.delete(tabId);
        sendResponse({ isHost: false, keep: true });
        return;
      }
      if (handledAbsorb.has(tabId)) {
        sendResponse({ isHost: false, keep: true });
        return;
      }
      const state = await readState();
      const bvid = bvidFromUrl(sender.tab.url || '');
      // 有些页面（典型是 B站动态卡片）的 Ctrl+点击会先用 window.open 开一个空白标签页再导航，
      // tabs.onCreated 那一刻拿不到视频 URL、收编不了；ARM 标记会一直留到这里，按原生标签保留。
      if (consumeNativeArm(bvid)) {
        nativeTabIds.add(tabId);
        sendResponse({ isHost: false, keep: true });
        return;
      }
      let selfTab = null;
      try { selfTab = await chrome.tabs.get(tabId); } catch (e) {}
      const isActive = !!(selfTab && selfTab.active);

      if (state.hostTabId === tabId) {
        sendResponse({ isHost: true, state });
        return;
      }
      let other = await getHostTab(state);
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
      // 真的没有宿主：当前标签接管，视频写进虚拟标签列表
      if (!other) {
        state.hostTabId = tabId;
        if (bvid) {
          const info = await fetchVideoInfo(bvid);
          upsertTab(state, bvid, info);
          state.active = bvid;
        }
        await writeState(state);
        sendResponse({ isHost: true, state });
        await absorbExistingTabs();
        return;
      }
      // 当前标签是激活标签：优先让它当宿主，旧宿主让位（不关闭标签页）
      if (isActive) {
        state.hostTabId = tabId;
        if (bvid) {
          const info = await fetchVideoInfo(bvid);
          upsertTab(state, bvid, info);
          state.active = bvid;
        }
        await writeState(state);
        sendResponse({ isHost: true, state });
        // 旧宿主让位：B 站视频页只卸任（保留标签页和播放进度），空白工作台是扩展自己的页面，关掉即可。
        if (isBlankHost(other)) {
          try { await chrome.tabs.remove(other.id); } catch (e) {}
        } else {
          try { await chrome.tabs.sendMessage(other.id, { type: 'STEP_DOWN' }); } catch (e) {}
        }
        return;
      }
      // 非激活的重复 Bilibili 页面：并入工作台后关闭
      if (!bvid) { sendResponse({ isHost: false, state }); return; }
      const info = await fetchVideoInfo(bvid);
      upsertTab(state, bvid, info);
      await writeState(state);
      sendResponse({ isHost: false, state });
      try { await chrome.tabs.remove(tabId); } catch (e) {}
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
        for (const item of closed.splice(0)) {
          if (!state.tabs.some((t) => t.bvid === item.bvid)) state.tabs.push({ bvid: item.bvid, title: item.title || item.bvid, cover: item.cover || '', up: item.up || '', upMid: item.upMid || 0 });
        }
        const last = state.tabs[state.tabs.length - 1];
        state.active = last ? last.bvid : null;
        await writeState(state);
        return sendResponse({ ok: true, state, bvid: state.active });
      }
      const item = closed.pop();
      const tab = { bvid: item.bvid, title: item.title || item.bvid, cover: item.cover || '', up: item.up || '', upMid: item.upMid || 0 };
      if (!state.tabs.some((t) => t.bvid === tab.bvid)) {
        const at = Math.min(Number.isFinite(item.index) ? item.index : state.tabs.length, state.tabs.length);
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
      if (msg.ctrlHeld) {
        if (!state.tabs.some((t) => t.bvid === bvid)) state.tabs.push({ bvid, title: bvid, cover: '' });
        const info = await fetchVideoInfo(bvid);
        upsertTab(state, bvid, info);
      } else {
        // 宿主页内跳转到一个已经在虚拟标签里的视频时，不能再加一条：
        // 把旧记录从原位置移走，用它的标题/封面替换当前激活标签，避免同一个视频出现两个。
        const existing = state.tabs.find((t) => t.bvid === bvid);
        const oldActive = state.active;
        if (bvid !== oldActive) {
          state.tabs = state.tabs.filter((t) => t.bvid !== bvid);
          const entry = existing ? { ...existing } : { bvid, title: bvid, cover: '' };
          const idx = state.tabs.findIndex((t) => t.bvid === oldActive);
          if (idx >= 0) state.tabs[idx] = entry;
          else state.tabs.push(entry);
        }
      }
      state.active = bvid;
      await writeState(state);
      sendResponse({ ok: true, state });
    });
    return true;
  }
  // 抽屉里要显示“标题 - UP主”和封面：旧标签可能只存了 BV 号，打开抽屉时补一次
  if (msg.type === 'ENSURE_INFO' && Array.isArray(msg.bvids)) {
    serial(async () => {
      const state = await readState();
      const queue = msg.bvids
        .filter((b) => typeof b === 'string' && state.tabs.some((t) => t.bvid === b))
        .slice(0, 200);
      // 并发 4：一次几十个请求，串行太慢，全并发又容易触发 B站 风控
      const workers = [];
      for (let i = 0; i < Math.min(4, queue.length); i++) {
        workers.push((async () => {
          while (queue.length) {
            const bvid = queue.shift();
            const info = await fetchVideoInfo(bvid);
            if (info) upsertTab(state, bvid, info);
          }
        })());
      }
      await Promise.all(workers);
      await writeState(state);
      sendResponse({ ok: true, state });
    });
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
  if (msg.type === 'REGISTER_VIDEO' && sender.tab && sender.tab.id) {
    serial(async () => {
      const state = await readState();
      if (state.hostTabId !== sender.tab.id) return sendResponse({ ok: false });
      const info = await fetchVideoInfo(msg.bvid);
      upsertTab(state, msg.bvid, info);
      state.active = msg.bvid;
      await writeState(state);
      sendResponse({ ok: true });
    });
    return true;
  }
  return false;
});
