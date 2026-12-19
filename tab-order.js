// 后台和工作台共用同一套分组规则。只有后台改变顺序，页面只过滤、折叠和显示。
function groupedMode(mode) {
  return mode === 'follow' || mode === 'up';
}

function tabGroups(state, defaults = false) {
  const mode = state.sortMode;
  const tags = new Map([[-10, { name: '特别关注', order: -1 }]]);
  for (const t of state.followIndex?.tags || []) {
    if (t.tagid !== -10) tags.set(t.tagid, { name: t.name || '分组 ' + t.tagid, order: tags.size });
  }
  const map = new Map();
  for (const t of state.tabs) {
    let key, name, order;
    if (mode === 'follow') {
      // 先按 B 站原始优先级选唯一归属。调整本地组序不能把 UP 移到另一个组。
      order = Infinity;
      for (const id of state.followIndex?.map[t.upMid] || []) {
        const tag = tags.get(id);
        if (!tag || tag.order >= order) continue;
        key = 'tag:' + id;
        name = tag.name;
        order = tag.order;
      }
      if (!key) { key = 'tag:none'; name = '未分组'; }
    } else {
      key = 'up:' + (t.upMid || 0);
      name = t.up || '未知 UP 主';
    }
    if (!map.has(key)) map.set(key, { key, name, order, tabs: [] });
    map.get(key).tabs.push(t);
  }
  const groups = [...map.values()];
  const rank = new Map((defaults ? [] : state.groupOrder?.[mode] || []).map((key, i) => [key, i]));
  return groups.sort((a, b) => {
    const custom = (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity);
    return custom || (mode === 'follow' ? a.order - b.order : a.name.localeCompare(b.name, 'zh-Hans-CN'));
  });
}

function initTabOrder(s) {
  s.sortMode ||= 'none';
  s.groupOrder ||= {};
  s.itemOrder ||= {};
  // 旧标签没有时间戳，按原有次序补齐。同一毫秒收进多个视频时保持先后关系。
  let stamp = s.lastOpenedAt || 0;
  for (const t of s.tabs) {
    if (!t.openedAt) t.openedAt = ++stamp;
    stamp = Math.max(stamp, t.openedAt);
  }
  s.lastOpenedAt = stamp;
}

function changeSort(s, mode) {
  if (s.sortMode === 'none' && mode !== 'none') {
    s.orderCache = s.tabs.map(t => t.bvid);
  } else if (mode === 'none' && s.orderCache?.length) {
    const rank = new Map(s.orderCache.map((id, i) => [id, i]));
    s.tabs.sort((a, b) => (rank.get(a.bvid) ?? Infinity) - (rank.get(b.bvid) ?? Infinity) || a.openedAt - b.openedAt);
    delete s.orderCache;
  }
  s.sortMode = mode;
}

function updateTabOrder(s) {
  const ids = new Set(s.tabs.map(t => t.bvid));
  if (s.orderCache) {
    s.orderCache = s.orderCache.filter(id => ids.has(id));
    if (!s.orderCache.length) delete s.orderCache;
  }
  for (const key of Object.keys(s.itemOrder)) {
    s.itemOrder[key] = s.itemOrder[key].filter(id => ids.has(id));
    if (!s.itemOrder[key].length) delete s.itemOrder[key];
  }
  if (!s.hostTabId || !s.tabs.length) changeSort(s, 'none');
  for (const t of s.tabs) {
    if (!t.openedAt) t.openedAt = s.lastOpenedAt = Math.max(Date.now(), s.lastOpenedAt + 1);
  }
  if (s.sortMode === 'time') s.tabs.sort((a, b) => a.openedAt - b.openedAt);
  if (groupedMode(s.sortMode)) {
    const groups = tabGroups(s);
    const order = s.groupOrder[s.sortMode];
    const ready = order && groupDataReady(s);
    for (const g of groups) {
      if (ready && !order.includes(g.key)) order.push(g.key);
      const rank = new Map((s.itemOrder[g.key] || []).map((id, i) => [id, i]));
      g.tabs.sort((a, b) => (rank.get(a.bvid) ?? Infinity) - (rank.get(b.bvid) ?? Infinity) || a.openedAt - b.openedAt);
    }
    s.tabs = groups.flatMap(g => g.tabs);
  }
  s.tabs.forEach((t, i) => { t.tabOrder = i; });
}

function groupDataReady(s) {
  return s.tabs.every(t => t.upMid && (s.sortMode !== 'follow' || s.followIndex?.map[t.upMid]));
}

// 按身份和相邻目标落位，不用拖动开始时的旧列表覆盖并发开关的标签。
function moveInList(list, { source, target, after }) {
  const from = list.indexOf(source);
  let to = list.indexOf(target);
  if (from < 0 || to < 0 || from === to) return false;
  if (from < to) to--;
  if (after) to++;
  if (from === to) return false;
  list.splice(from, 1);
  list.splice(to, 0, source);
  return true;
}

function applySortAction(s, msg) {
  if (msg.action === 'mode') {
    if (!['time', 'follow', 'up'].includes(msg.mode)) return false;
    changeSort(s, s.sortMode === msg.mode ? 'none' : msg.mode);
    return true;
  }
  if (s.sortMode !== msg.mode) return false;
  if (msg.action === 'reset' && groupedMode(msg.mode)) {
    delete s.groupOrder[msg.mode];
    return true;
  }
  if (groupedMode(msg.mode)) {
    if (!groupDataReady(s)) return false;
    const groups = tabGroups(s);
    if (msg.action === 'group') {
      const keys = groups.map(g => g.key);
      const visible = new Set(keys);
      if (!moveInList(keys, msg)) return false;
      // 暂时没有视频的组保留原位。只在完整可见时判断是否拖回默认顺序。
      const previous = s.groupOrder[msg.mode] || [];
      const defaults = tabGroups(s, true);
      if (previous.every(k => visible.has(k)) && keys.every((k, i) => k === defaults[i].key)) {
        delete s.groupOrder[msg.mode];
      } else {
        let i = 0;
        const order = previous.map(k => visible.has(k) ? keys[i++] : k);
        s.groupOrder[msg.mode] = order.concat(keys.slice(i));
      }
    } else {
      const group = groups.find(g => g.key === msg.group);
      if (!group || msg.action !== 'tab') return false;
      const ids = group.tabs.map(t => t.bvid);
      if (!moveInList(ids, msg)) return false;
      s.itemOrder[group.key] = ids;
    }
  } else {
    const tabs = new Map(s.tabs.map(t => [t.bvid, t]));
    const ids = [...tabs.keys()];
    if (msg.action !== 'tab' || !moveInList(ids, msg)) return false;
    s.tabs = ids.map(id => tabs.get(id));
    s.sortMode = 'none';
  }
  delete s.orderCache;
  return true;
}
