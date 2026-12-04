// 快捷键文案解析器（会话 74 首建；会话 107 · owner 2026-12-02 全面升级）。
//
// owner 规则：所有提到快捷键的文案一律动态生成，**绝不允许写死默认组合键**
//（用户在 chrome://extensions/shortcuts 改过键、或根本没绑定，死键位就是假话）。三态：
//   ① 已自定义           → 「【功能名】快捷键（自定义X）」——说用户实际绑的那个键
//   ② 未设置（出厂默认生效）→ 「【功能名】快捷键（默认X）」——「默认」二字必须带上
//   ③ 无默认键且未绑定     → 「【功能名】快捷键（待绑定）」——page-qa / image-longdesc / layout-map
// 键位两种格式（owner 2026-12-02 晚补充，仅书写习惯差异，朗读无区别）：
//   播报（TTS，speak/gesture）：小写、空格分隔——Ctrl+Shift+Z → 「ctrl shift z」
//   界面显示（display，设置页/引导页等可见文本）：Chrome 原生写法——Ctrl+Shift+Z
// 另：UI 文本里 NVDA 一律大写。
//
// 本文件在两种环境都能加载：content 脚本（WS_CONTENT_FILES 第一位）与扩展页
//（设置页 / 引导页以 <script> 引入）。取值顺序：
//   ① 问 SW（chrome.runtime.sendMessage → WS_GET_SHORTCUTS，回实时绑定 + 三态明细）
//   ② 扩展页直接 chrome.commands.getAll（SW 不可用时的页面侧兜底）
//   ③ storage 缓存（SW 每次被问都会刷新 ws_shortcut_map）
//   ④ 全部失败：按「出厂默认生效 / 无默认待绑定」口径说（有话可说，且不写死任何键）。
// manifest 出厂默认键经 chrome.runtime.getManifest() 读取（content 脚本可用）。
(function () {
  // 功能名（owner 2026-12-02 举例口径；与设置页 KEY_LABELS 同源语义）
  const NAMES = {
    'toggle-wennsicht': '开启无障碍增强',
    'pause-image-description': '暂停图片描述',
    'send-feedback': '一键反馈',
    'page-summary': '页面结构摘要',
    'page-qa': '页面问答',
    'image-longdesc': '图片长描述',
    'layout-map': '布局地图',
    '_execute_action': '打开扩展设置',
  };

  // manifest 出厂默认键。⚠️ getManifest().commands 是**对象映射**（键 = 命令名），
  // 不是数组——按数组遍历会抛 TypeError 被吞掉，DEFAULTS 全空 ⇒ 三态全误判「自定义」
  //（2026-12-02 回归 sensitive-gate 5 红的根因）。
  const DEFAULTS = {};
  try {
    const cmds = chrome.runtime.getManifest().commands || {};
    for (const name of Object.keys(cmds)) {
      const c = cmds[name];
      DEFAULTS[name] = (c && c.suggested_key && c.suggested_key.default) || '';
    }
  } catch { /* getManifest 不可用（理论不可达）：DEFAULTS 空 ⇒ 一律按自定义/待绑定说 */ }

  // 当前实际绑定：name → 键串（''=未绑定）。由 refresh() / storage 监听填充。
  const CUR = {};
  // 三态权威值：SW 的 detail 回包 / ws_shortcut_map 缓存自带 state（服务端用 manifest
  // 出厂默认判定）。**必须用它**——内容脚本里 chrome.runtime.getManifest() 拿不到
  // commands 段（2026-12-02 回归实测：本地推算把默认态误判成自定义），本地只兜底。
  const ST = {};
  // 是否拿到过真实绑定数据（SW 回包 / 缓存 / ingest）。区分「数据说未绑定」与「完全无数据」。
  let HAS_DATA = false;

  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  // 朗读格式：小写 + 空格分隔（「Ctrl+Shift+Z」→「ctrl shift z」）
  const speakKeyFmt = (k) => clean(k).split('+').map((s) => s.trim().toLowerCase()).filter(Boolean).join(' ');

  function stateOf(name) {
    if (ST[name]) return ST[name];
    const cur = clean(CUR[name]);
    const def = clean(DEFAULTS[name]);
    if (HAS_DATA) {
      // 有权威数据：cur 空 = 用户真的卸绑了 ⇒ 待绑定（不能假定默认生效）
      if (!cur) return 'unbound';
      if (def && cur === def) return 'default';
      return 'custom';
    }
    // 完全无数据（SW 未就绪 + 缓存空 + 页面侧拿不到）：多数用户不改键 ⇒
    // 有出厂默认按「默认生效」说，无出厂默认说「待绑定」；refresh 到达后会纠正。
    return def ? 'default' : 'unbound';
  }

  // 「【功能名】快捷键（…）」——所有提键文案的统一入口（owner 2026-12-02 举例格式）：
  //   开启无障碍增强快捷键（默认ctrl shift z）／ 页面问答快捷键（待绑定）
  function speak(name) {
    const label = NAMES[name] || name;
    const st = stateOf(name);
    if (st === 'unbound') return `${label}快捷键（待绑定）`;
    const cur = clean(CUR[name]);
    if (st === 'custom') return `${label}快捷键（自定义${speakKeyFmt(cur)}）`;
    return `${label}快捷键（默认${speakKeyFmt(cur || DEFAULTS[name])}）`;
  }

  // 「连按两次…」手势名。owner 2026-10-31：组合键与次数分词说清，绝不念成「z z」。
  function gesture(name, times = 2) {
    return `连按${times === 2 ? '两次' : `${times}次`}${speak(name)}`;
  }

  // 界面显示版（owner 2026-12-02 晚二次调整）：**有键**（出厂默认未卸绑，或自定义）只显示
  // 键本身（Ctrl+Shift+Z）——设置页句式与 keys 列表的上下文已说明是哪个功能的键，
  // 固定短语「【功能名】快捷键（…）」是冗余；**未绑定**才说完整短语「【功能名】快捷键（待绑定）」
  // ——此时功能名承载信息。TTS 播报（speak/gesture）不变，仍带三态短语（owner：主要针对设置页）。
  function display(name) {
    const label = NAMES[name] || name;
    const st = stateOf(name);
    if (st === 'unbound') return `${label}快捷键（待绑定）`;
    return clean(CUR[name]) || clean(DEFAULTS[name]) || `${label}快捷键（待绑定）`;
  }

  // 兼容两种形状：v2 明细 {name:{cur,def,state}} 与旧扁平 {name:'Ctrl+Shift+Z'}
  function applyDetail(detail) {
    if (!detail || typeof detail !== 'object') return;
    for (const [name, d] of Object.entries(detail)) {
      CUR[name] = typeof d === 'string' ? clean(d) : clean(d && d.cur);
      if (d && typeof d === 'object' && d.state) ST[name] = d.state;
    }
    HAS_DATA = true;
  }

  // 页面直读 chrome.commands.getAll() 后把结果喂进来（扩展页无需绕 SW 也能用同一解析）。
  // 页面侧 getManifest 可用 ⇒ 清掉 SW 带来的 state，交本地推算（否则套件桩喂入的自定义态会被旧 state 覆盖）。
  function ingest(list) {
    if (Array.isArray(list)) {
      for (const c of list || []) if (c && c.name) { CUR[c.name] = clean(c.shortcut); delete ST[c.name]; }
      HAS_DATA = true;
    } else {
      applyDetail(list);
    }
  }

  async function refresh() {
    // ① SW（content 与扩展页都可用；回实时绑定，顺带刷新缓存）
    try {
      const r = await chrome.runtime.sendMessage({ type: 'WS_GET_SHORTCUTS' });
      if (r && r.ok && r.detail) { applyDetail(r.detail); return; }
      if (r && r.ok && r.shortcuts) { applyDetail(r.shortcuts); return; } // 旧形状兼容
    } catch { /* SW 未就绪：继续 */ }
    // ② 扩展页直连 chrome.commands（content 脚本没有该 API，会抛）
    try {
      if (chrome.commands && chrome.commands.getAll) {
        const list = await chrome.commands.getAll();
        applyDetail(Object.fromEntries((list || []).map((c) => [c.name, clean(c.shortcut)])));
        return;
      }
    } catch { /* 继续 */ }
    // ③ storage 缓存
    try {
      const o = await chrome.storage.local.get('ws_shortcut_map');
      if (o && o.ws_shortcut_map) { applyDetail(o.ws_shortcut_map); return; }
    } catch { /* 忽略 */ }
    // ④ 全部失败：CUR 保持空 ⇒ speak() 按「默认生效 / 待绑定」口径说（不写死任何键）
  }

  // 用户改了键不用刷新页面：SW 刷新缓存时写 storage，这里跟着更新
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.ws_shortcut_map) return;
      applyDetail(changes.ws_shortcut_map.newValue);
    });
  } catch { /* 忽略 */ }

  globalThis.WS_SHORTCUT = {
    // 新 API（会话 107）
    speak,                       // 「【功能名】快捷键（默认X／自定义X／待绑定）」——TTS 小写格式
    gesture,                     // 「连按两次【功能名】快捷键（…）」——TTS 小写格式
    display,                     // 同三态，键位用 Chrome 原生写法（Ctrl+Shift+Z）——界面显示用
    state: stateOf,              // 'default' | 'custom' | 'unbound'
    key: (name) => clean(CUR[name]) || clean(DEFAULTS[name]) || '', // 显示键；待绑定为 ''
    ingest,                      // 页面把 getAll 结果喂进来（同步，套件可桩）
    // 旧 API（会话 74；语义升级：卸绑且无默认时返回 ''，不再回退死键）
    toggle: (name) => clean(CUR[name || 'toggle-wennsicht']) || clean(DEFAULTS[name || 'toggle-wennsicht']) || '',
    forceText: () => gesture('toggle-wennsicht', 2),
    refresh,
  };

  refresh();
})();
