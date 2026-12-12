// 后台、工作台和空白页共用。无 p 的链接归并到已有标签时保留原集数。
function partFromUrl(url) {
  const query = String(url).split('#')[0].split('?')[1];
  const raw = new URLSearchParams(query).get('p');
  const p = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(p) && p > 0 ? p : undefined;
}

function videoUrl(bvid, p) {
  return `https://www.bilibili.com/video/${bvid}/` + (p > 1 ? `?p=${p}` : '');
}

function videoTitle(tab) {
  const title = tab.title || tab.bvid;
  const p = tab.p || 1;
  if (tab.partCount > 1) return `P${p}/${tab.partCount} · ${title}`;
  return p > 1 ? `P${p} · ${title}` : title;
}
