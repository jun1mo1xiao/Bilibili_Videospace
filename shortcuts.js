// 视频页与空白工作台使用相同的可自定义快捷键。
function matchCombo(combo, e) {
  if (!combo || !e) return false;
  const parts = String(combo).toLowerCase().split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return false;
  const key = parts[parts.length - 1];
  const needCtrl = parts.includes('ctrl');
  const needAlt = parts.includes('alt');
  const needShift = parts.includes('shift');
  const needMeta = parts.includes('meta') || parts.includes('cmd');
  if (!!e.ctrlKey !== needCtrl) return false;
  if (!!e.altKey !== needAlt) return false;
  if (!!e.shiftKey !== needShift) return false;
  if (!!e.metaKey !== needMeta) return false;
  const k = String(e.key || '').toLowerCase();
  return k === key;
}
