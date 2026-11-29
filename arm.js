// 非视频页（B站动态 / 首页 / 搜索 / 空间等）上的轻量监听：
// Ctrl/Cmd+点击视频链接时，提前告诉后台“这个 BV 号的新标签页是浏览器原生打开的，不要收编”。
//
// 为什么需要单独一个文件：
// content.js 只在 /video/* 页注入（它要画工作台标签栏，不能跑在别的页面上）；
// 但用户在动态页/首页 Ctrl+点击视频时，同样希望得到“浏览器原生新标签页”。
// 这里只做一件事：mousedown 时发一条 ARM_NATIVE_TAB 消息，不拦截点击、不改页面。
(() => {
  const SETTINGS_KEY = 'biliWsSettings';
  let modifier = 'ctrl';

  function matches(e) {
    if (modifier === 'ctrl') return !!(e.ctrlKey || e.metaKey);
    if (modifier === 'alt') return !!e.altKey;
    if (modifier === 'shift') return !!e.shiftKey;
    return false;
  }

  function bvidOf(href) {
    const m = String(href || '').match(/\/video\/(BV[0-9A-Za-z]+)/);
    return m ? m[1] : null;
  }

  chrome.storage.sync.get(SETTINGS_KEY).then((got) => {
    const s = got && got[SETTINGS_KEY];
    if (s && typeof s.nativeTabModifier === 'string' && s.nativeTabModifier) modifier = s.nativeTabModifier;
  }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !changes[SETTINGS_KEY]) return;
    const s = changes[SETTINGS_KEY].newValue || {};
    if (typeof s.nativeTabModifier === 'string' && s.nativeTabModifier) modifier = s.nativeTabModifier;
  });

  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !matches(e)) return;
    const a = e.target && e.target.closest && e.target.closest('a[href*="/video/BV"]');
    if (!a) return;
    const bvid = bvidOf(a.href);
    if (!bvid) return;
    try {
      chrome.runtime.sendMessage({ type: 'ARM_NATIVE_TAB', bvid }).catch(() => {});
    } catch (err) { /* 扩展被重新加载后旧内容脚本的 context 失效，忽略 */ }
  }, true);
})();
