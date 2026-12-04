// 图标语义补全（2026-11-28，v0.2.3.3）
//
// 背景：设计系统会把 class/id 全部哈希（chat.deepseek.com 的 `_23e1c55`），
// 图标按钮在 DOM 里**没有任何文字线索**——继续从"周围元素/位置"猜，只会把
// 「复制」说成「发送」。owner 的定案：**人认得出这些按钮，是因为看见了图标**，
// 所以这里也直接看图：把图标本身画成小图交给视觉模型，只问"它代表什么操作"。
// 这是通用的，不依赖任何站点规则；换网站照样有效。
//
// 三条硬约束：
//   1) 只认**可核对的两个来源**：站点自己的 tooltip 文案（零成本、最权威），
//      或视觉模型对图标给出的操作名（跨站按图标指纹缓存，同一个图标只问一次）。
//   2) 拿不到就**保持无名**——绝不写「未命名」「图标按钮」这类占位名（会话 90 教训：
//      107 个「未命名」比无名更糟，还会挡住后来的规则）。
//   3) 只发**图标那几十像素**，不发页面内容；敏感站（ai-privacy 不允许）一律不发。
window.WS_ICON_VISION = (() => {
  const CACHE_KEY = 'ws_icon_labels';
  const CACHE_MAX = 1200;
  const MAX_CALLS_PER_PAGE = 8; // 一页最多问几次视觉模型（重复图标走缓存）
  const CALL_GAP_MS = 350;
  const TOOLTIP_WAIT_MS = 450;
  const CONTROL_SEL = 'button,[role="button"],input[type="image"],input[type="button"],input[type="submit"],a[href]';
  const TOOLTIP_SEL = '[role="tooltip"],[class*="tooltip"],[class*="Tooltip"],[class*="popover"],[class*="Popover"]';

  let ctxRef = null;
  let started = false;
  let stopped = false;
  let calls = 0;
  let cache = new Map(); // key -> { l: label, s: 'vision'|'tooltip', t: ts }
  let cacheLoaded = false;
  let persistTimer = null;
  let drainTimer = null;
  const queue = []; // [{ el, key, source }]
  let queued = new WeakSet();
  let aiReady = false;
  // 诊断环（只放扩展自己的判断结果，不含页面正文）：供 dev 探针读取
  const diag = [];

  function note(step, extra) {
    try {
      diag.push({ step, extra: extra == null ? '' : String(extra).slice(0, 120), at: Date.now() });
      if (diag.length > 24) diag.shift();
      window.__WS_ICON_VISION_DIAG__ = diag;
    } catch { /* ignore */ }
  }

  const ZW_RE = /[\u200B-\u200D\u2060\uFEFF]/g;

  function hasName(el) {
    if ((el.getAttribute('aria-label') || '').trim()) return true;
    if (el.hasAttribute('aria-labelledby')) return true;
    if ((el.getAttribute('title') || '').trim()) return true;
    if (el.tagName === 'INPUT') {
      return !!((el.getAttribute('alt') || '').trim() || (el.getAttribute('value') || '').trim());
    }
    let txt = '';
    try { txt = el.innerText || ''; } catch { txt = el.textContent || ''; }
    if (txt.replace(ZW_RE, '').trim()) return true;
    return !!el.querySelector(
      'img[alt]:not([alt=""]), svg[aria-label]:not([aria-label=""]), ' +
      '[aria-label]:not([aria-label=""]), [title]:not([title=""])'
    );
  }

  function visible(el) {
    if (!el.isConnected) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    let cs = null;
    try { cs = getComputedStyle(el); } catch { /* 断开子树 */ }
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  // ---------- 指纹：同一个图标只问一次，跨站复用 ----------
  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  // 只留"这个图形长什么样"的骨架：丢掉 class/id/style/data-*（各站各哈希），
  // 保留 path/circle/rect/line/polygon 的几何与 viewBox。
  function svgSkeleton(svg) {
    const parts = [];
    const vb = svg.getAttribute('viewBox');
    if (vb) parts.push('vb:' + vb.replace(/\s+/g, ','));
    const KEEP = ['d', 'points', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'width', 'height', 'fill-rule', 'clip-rule', 'transform'];
    let nodes = [];
    try { nodes = [svg, ...svg.querySelectorAll('path,circle,rect,line,polygon,polyline,ellipse,use')]; } catch { nodes = [svg]; }
    for (const n of nodes.slice(0, 40)) {
      const bits = [n.tagName.toLowerCase()];
      for (const k of KEEP) {
        const v = n.getAttribute(k);
        if (v) bits.push(k + '=' + v.replace(/\s+/g, ' ').slice(0, 400));
      }
      if (n.tagName.toLowerCase() === 'use') {
        bits.push('href=' + (n.getAttribute('href') || n.getAttribute('xlink:href') || ''));
      }
      parts.push(bits.join('|'));
    }
    return parts.join(';');
  }

  function iconFingerprint(el) {
    let svg = null;
    try { svg = el.matches('svg') ? el : el.querySelector('svg'); } catch { svg = null; }
    if (svg) {
      // 外部 sprite（<use href="/sprite.svg#x">）在克隆里画不出来 → 交给别的线索
      const extUse = svg.querySelector('use[href^="/"],use[href^="http"],use[xlink\\:href^="/"]');
      const skel = svgSkeleton(svg);
      if (!skel) return null;
      return { kind: extUse ? 'skip' : 'svg', key: 's' + fnv1a(skel), svg };
    }
    let img = null;
    try { img = el.matches('img') ? el : el.querySelector('img'); } catch { img = null; }
    if (img) {
      const src = img.currentSrc || img.getAttribute('src') || '';
      if (!/^https?:/i.test(src)) return null;
      return { kind: 'img', key: 'i' + fnv1a(src), url: src };
    }
    try {
      const bg = getComputedStyle(el).backgroundImage || '';
      const m = /url\(["']?([^"')]+)["']?\)/.exec(bg);
      if (m && /^https?:/i.test(m[1])) return { kind: 'img', key: 'b' + fnv1a(m[1]), url: m[1] };
    } catch { /* ignore */ }
    return null;
  }

  // ---------- 画成小图 ----------
  function colorLuma(rgb) {
    const m = /rgba?\(([^)]+)\)/.exec(rgb || '');
    if (!m) return 0;
    const [r, g, b] = m[1].split(',').map((x) => parseFloat(x));
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }

  async function svgToPng(svg) {
    let cs = null;
    try { cs = getComputedStyle(svg); } catch { cs = null; }
    const color = (cs && cs.color) || 'rgb(0, 0, 0)';
    const clone = svg.cloneNode(true);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    let vb = svg.getAttribute('viewBox');
    if (!vb) {
      const r = svg.getBoundingClientRect();
      vb = `0 0 ${Math.max(1, Math.round(r.width || 24))} ${Math.max(1, Math.round(r.height || 24))}`;
      clone.setAttribute('viewBox', vb);
    }
    const nums = vb.trim().split(/[\s,]+/).map(Number);
    const vbW = nums[2] > 0 ? nums[2] : 24;
    const vbH = nums[3] > 0 ? nums[3] : 24;
    clone.setAttribute('width', '128');
    clone.setAttribute('height', '128');
    // 图标多用 currentColor：把计算出的颜色固定下来，克隆体才有颜色
    clone.setAttribute('style', `color:${color}`);
    const text = new XMLSerializer().serializeToString(clone);

    // ⚠️ Chrome 的 createImageBitmap 解不了 SVG Blob（InvalidStateError，2026-11-28 实测）；
    // 只有 <img> 能解。data: 在部分站点会被 img-src CSP 拦，所以再退一步用 blob: URL。
    let objUrl = null;
    const load = (src) => new Promise((resolve, reject) => {
      const im = new Image();
      im.decoding = 'sync';
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('svg decode failed'));
      im.src = src;
      setTimeout(() => reject(new Error('svg decode timeout')), 3000);
    });
    let img = null;
    try {
      img = await load('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text));
    } catch {
      try {
        objUrl = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
        img = await load(objUrl);
      } catch {
        if (objUrl) { try { URL.revokeObjectURL(objUrl); } catch { /* ignore */ } }
        return null;
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const c = canvas.getContext('2d');
    c.fillStyle = colorLuma(color) > 140 ? '#111111' : '#ffffff';
    c.fillRect(0, 0, 128, 128);
    // 等比放进 108×108（宽 logo 不再被压扁）
    const box = 108;
    const scale = Math.min(box / vbW, box / vbH);
    const w = Math.max(1, vbW * scale);
    const h = Math.max(1, vbH * scale);
    c.drawImage(img, (128 - w) / 2, (128 - h) / 2, w, h);
    if (objUrl) { try { URL.revokeObjectURL(objUrl); } catch { /* ignore */ } }
    try { return canvas.toDataURL('image/png'); } catch { return null; }
  }

  // ---------- 缓存 ----------
  async function loadCache() {
    if (cacheLoaded) return;
    cacheLoaded = true;
    try {
      const got = await chrome.storage.local.get(CACHE_KEY);
      const items = got?.[CACHE_KEY]?.items || {};
      for (const [k, v] of Object.entries(items)) {
        if (v && typeof v.l === 'string' && v.l) cache.set(k, { l: v.l, s: v.s === 'tooltip' ? 'tooltip' : 'vision', t: Number(v.t) || 0 });
      }
    } catch { /* 存储不可用就只在本页内存里用 */ }
  }

  function persistCache() {
    if (persistTimer) return;
    persistTimer = setTimeout(async () => {
      persistTimer = null;
      await flushCache();
    }, 1200);
  }

  // 立即落盘（stop() 里必须调用）：关增强时若只等防抖，刚学到的名字会随计时器一起丢掉
  async function flushCache() {
    try {
      let entries = [...cache.entries()];
      if (entries.length > CACHE_MAX) {
        entries.sort((a, b) => (b[1].t || 0) - (a[1].t || 0));
        entries = entries.slice(0, CACHE_MAX);
        cache = new Map(entries);
      }
      const items = {};
      for (const [k, v] of entries) items[k] = { l: v.l, s: v.s, t: v.t };
      await chrome.storage.local.set({ [CACHE_KEY]: { v: 1, items } });
    } catch { /* 隐私模式/配额满：不影响页面 */ }
  }

  // ---------- 落字 ----------
  function applyName(el, rawLabel, source, opts = {}) {
    const label = String(rawLabel || '').replace(ZW_RE, '').replace(/\s+/g, ' ').trim().slice(0, 20);
    if (!label) return false;
    if (!el.isConnected) return false;
    if (hasName(el)) {
      // 站点自己的 tooltip 永远压过模型推断：允许把 vision 名字升级成 tooltip 名字
      const upgradable = opts.upgrade && el.getAttribute('data-ws-icon-name') === 'vision';
      if (!upgradable) return false;
    }
    try {
      ctxRef.setAttr(el, 'aria-label', label);
      ctxRef.setAttr(el, 'data-ws-icon-name', source); // 走 journal：一键还原时一起撤掉
    } catch { return false; }
    return true;
  }

  function remember(key, label, source) {
    if (!key || !label) return;
    const old = cache.get(key);
    // tooltip 是站点自己的说法，永远压过模型推断
    if (old && old.s === 'tooltip' && source !== 'tooltip' && old.l !== label) return;
    cache.set(key, { l: label, s: source, t: Date.now() });
    note('cache-set', key + ':' + label);
    persistCache();
  }

  // ---------- 队列 ----------
  function enqueue(el) {
    if (stopped || !el || !visible(el) || hasName(el)) return;
    if (queued.has(el)) return;
    const fp = iconFingerprint(el);
    if (!fp || fp.kind === 'skip') return;
    // 隐私线：只把**矢量 UI 图标**交给模型。位图（img / background-image）可能是
    // 头像、照片、截图 —— 那是用户内容，宁可不命名，也不往外发（2026-11-28）。
    // 例外只放行「小尺寸的 .svg 文件」这种明确的图标资源。
    if (fp.kind !== 'svg') {
      const r = el.getBoundingClientRect();
      const small = r.width <= 48 && r.height <= 48;
      if (!(small && /\.svg(?:[?#]|$)/i.test(fp.url || ''))) return;
    }
    const hit = cache.get(fp.key);
    if (hit) {
      note('cache-hit', fp.key + ':' + hit.l);
      if (applyName(el, hit.l, hit.s)) return;
      note('apply-fail', fp.key + ':' + (el.getAttribute('aria-label') || '-'));
    }
    if (!aiReady || calls >= MAX_CALLS_PER_PAGE) return;
    queued.add(el);
    queue.push({ el, key: fp.key, fp });
    if (!drainTimer) drainTimer = setTimeout(drain, 60);
  }

  function ancestorHint(el) {
    const parts = [];
    let n = el.parentElement;
    for (let d = 0; n && d < 3; d++, n = n.parentElement) {
      const cls = typeof n.className === 'string' ? n.className.slice(0, 40) : '';
      // 只带结构词（class/role），**不带 aria-label**：那里可能是用户名、会话标题等
      // 用户内容，发给模型就越界了（2026-11-28 隐私口径）。
      parts.push(cls, n.getAttribute?.('role') || '');
    }
    // 位置线索（只描述"在哪"，不替模型猜用途）：同一区块里有输入框 ⇒ 输入区；
    // 贴着页面顶部 ⇒ 顶部导航。对"向上箭头=发送还是回到顶部"这类歧义很关键。
    try {
      const r = el.getBoundingClientRect();
      if (r.top < 90) parts.push('页面顶部');
      else if (r.bottom > innerHeight - 160) parts.push('页面底部');
      const box = el.closest('form, [role="form"], footer, header') || el.parentElement?.parentElement?.parentElement;
      if (box && box.querySelector?.('textarea, input[type="text"], [contenteditable="true"], [role="textbox"]')) {
        parts.push('输入区');
      }
    } catch { /* ignore */ }
    return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 140);
  }

  async function drain() {
    drainTimer = null;
    while (!stopped && queue.length && calls < MAX_CALLS_PER_PAGE) {
      const job = queue.shift();
      if (!job) break;
      queued.delete(job.el); // 出队即解除去重标记：关→开、元素重渲染后还要能再排
      const el = job.el;
      if (!el.isConnected || !visible(el) || hasName(el)) continue;
      calls++;
      let msg = null;
      try {
        if (job.fp.kind === 'svg') {
          const dataUrl = await svgToPng(job.fp.svg);
          if (!dataUrl) { note('render-empty', job.key); continue; }
          note('render-ok', job.key + ':' + dataUrl.length);
          msg = { type: 'WS_DESCRIBE_IMAGE', kind: 'icon', dataUrl, context: ancestorHint(el) };
        } else {
          msg = { type: 'WS_DESCRIBE_IMAGE', kind: 'icon', url: job.fp.url, context: ancestorHint(el) };
        }
        const res = await chrome.runtime.sendMessage(msg);
        if (res && res.ok && res.description) {
          if (applyName(el, res.description, 'vision')) remember(job.key, res.description, 'vision');
          note('label', res.description);
        } else {
          note('no-label', res && res.error ? res.error : JSON.stringify(res || null));
        }
      } catch (err) {
        note('send-fail', err?.message || err);
        // 上下文失效 / 模型不可用：保持无名，不再重试
      }
      await new Promise((r) => setTimeout(r, CALL_GAP_MS));
    }
  }

  // ---------- 站点自己的 tooltip（零成本、最权威） ----------
  let tipTimer = null;
  let tipSnapshot = null;
  let tipEl = null;
  let tipRaf = null;
  let storageListener = null;

  function tooltipCandidates() {
    const out = [];
    let list = [];
    try { list = document.querySelectorAll(TOOLTIP_SEL); } catch { list = []; }
    for (const n of list) {
      if (!n.getClientRects().length) continue;
      let cs = null;
      try { cs = getComputedStyle(n); } catch { continue; }
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') continue;
      out.push(n);
    }
    return out;
  }

  function cleanTooltipText(s) {
    return String(s || '')
      .replace(ZW_RE, '')
      .replace(/\s+/g, ' ')
      .replace(/\s*(Ctrl|⌘|Cmd|Alt|Shift|Esc|Enter)\s*[+A-Za-z0-9].*$/i, '')
      .trim()
      .slice(0, 24);
  }

  function onOver(ev) {
    if (stopped) return;
    let el = null;
    try { el = ev.target?.closest?.(CONTROL_SEL) || null; } catch { el = null; }
    if (!el || !visible(el)) return;
    // 已经用模型名字标过的控件仍然监听：站点 tooltip 是它自己的说法，出现就升级
    if (hasName(el) && el.getAttribute('data-ws-icon-name') !== 'vision') return;
    startTipWatch(el);
  }

  function onFocusIn(ev) {
    if (stopped) return;
    let el = null;
    try { el = ev.target?.closest?.(CONTROL_SEL) || null; } catch { el = null; }
    if (el) enqueue(el);
  }

  function startTipWatch(el) {
    if (tipTimer) clearTimeout(tipTimer);
    tipEl = el;
    tipSnapshot = new Set(tooltipCandidates());
    tipTimer = setTimeout(checkTip, TOOLTIP_WAIT_MS);
  }

  function checkTip() {
    tipTimer = null;
    const el = tipEl;
    if (!el || !el.isConnected || !visible(el)) return;
    const upgradable = el.getAttribute('data-ws-icon-name') === 'vision';
    if (hasName(el) && !upgradable) return;
    const r = el.getBoundingClientRect();
    for (const n of tooltipCandidates()) {
      if (tipSnapshot && tipSnapshot.has(n)) continue;
      const txt = cleanTooltipText(n.textContent);
      if (!txt || txt.length > 24) continue;
      const tr = n.getBoundingClientRect();
      const far = tr.right < r.left - 200 || tr.left > r.right + 200 || tr.bottom < r.top - 200 || tr.top > r.bottom + 200;
      if (far) continue;
      if (applyName(el, txt, 'tooltip', { upgrade: true })) {
        const fp = iconFingerprint(el);
        if (fp && fp.key) remember(fp.key, txt, 'tooltip');
      }
      return;
    }
  }

  // ---------- 生命周期 ----------
  async function refreshAiReady() {
    try {
      const cfg = (await chrome.storage.local.get('ws_ai_config')).ws_ai_config || {};
      const slots = window.WS_AI_SLOTS;
      const enabled = slots?.enabled ? slots.enabled(cfg) : !!cfg.enabled;
      aiReady = !!enabled && !!(slots?.visionReady ? slots.visionReady(cfg) : (cfg?.default?.visionModel || cfg?.baseUrl));
      try {
        if (window.WS_AI_PRIVACY?.allowed && !window.WS_AI_PRIVACY.allowed()) aiReady = false;
      } catch { aiReady = false; }
    } catch {
      aiReady = false;
    }
  }

  function collect(roots) {
    const list = [];
    const modal = typeof ctxRef?.modalRoot === 'function' ? ctxRef.modalRoot() : null;
    const scan = (r) => {
      if (!r || !r.querySelectorAll) return;
      try {
        if (r.matches?.(CONTROL_SEL)) list.push(r);
        for (const el of r.querySelectorAll(CONTROL_SEL)) {
          if (list.length >= 500) return; // 单次扫描封顶：巨型页面不因命名功能变慢
          list.push(el);
        }
      } catch { /* ignore */ }
    };
    if (roots && roots.length) roots.forEach(scan);
    else scan(document.body);
    return list.filter((el) => {
      if (el.closest?.('[data-ws-ignore-obs]')) return false;
      // 弹窗打开时不动背景控件（与交互语义规则同一口径）
      if (modal && !modal.contains(el)) return false;
      return true;
    });
  }

  async function start(ctx) {
    if (started) { note('start-skip'); return; }
    started = true;
    stopped = false; // 关→开之后必须复活（stop() 会把 stopped 置 true，漏了这行就永久失聪）
    calls = 0; // 每次开启视为新会话预算
    queued = new WeakSet(); // 上次会话遗留的「已排队」标记会让这些元素永久跳过
    queue.length = 0;
    ctxRef = ctx;
    note('start');
    await loadCache();
    await refreshAiReady();
    // 首屏：给「已渲染的可见无名图标控件」补名字（不 hover、不点击，纯读）
    const scanAndQueue = () => {
      if (stopped) return;
      const list = collect(null);
      note('scan', list.length);
      for (const el of list) enqueue(el);
    };
    // 等一拍，让其它规则（interactive / 图片管线）先跑完，避免抢同一批元素
    setTimeout(scanAndQueue, 600);
    // 首屏后补扫两轮：SPA 首帧常把输入区整块重建（DeepSeek 的发送键就换过节点），
    // 只扫一次会漏掉重建后的新元素。轮数封顶，不是常驻轮询。
    for (const delay of [2500, 7000]) setTimeout(scanAndQueue, delay);
    document.addEventListener('pointerover', onOver, { capture: true, passive: true });
    // 有些环境（含 CDP 合成输入、部分指针设备）只发 mouseover 不发 pointerover，
    // 两个都听：startTipWatch 会重置同一个计时器，不会重复探测。
    document.addEventListener('mouseover', onOver, { capture: true, passive: true });
    document.addEventListener('focusin', onFocusIn, { capture: true, passive: true });
    // 用户在设置页开关 AI / 改配置后，不必刷新页面也能生效
    try {
      storageListener = (changes, area) => {
        if (area !== 'local') return;
        if (changes.ws_ai_config || changes.ws_global) refreshAiReady();
      };
      chrome.storage.onChanged.addListener(storageListener);
    } catch { /* 老环境无此 API 就只在启动时判一次 */ }
  }

  function observeNew(roots) {
    if (stopped || !started) return;
    if (tipRaf) clearTimeout(tipRaf);
    tipRaf = setTimeout(() => {
      tipRaf = null;
      for (const el of collect(roots)) enqueue(el);
    }, 300);
  }

  function stop() {
    note('stop');
    stopped = true;
    started = false;
    if (tipTimer) clearTimeout(tipTimer);
    if (drainTimer) clearTimeout(drainTimer);
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    if (tipRaf) clearTimeout(tipRaf);
    tipTimer = drainTimer = tipRaf = null;
    try { flushCache(); } catch { /* 落盘失败不影响还原 */ }
    document.removeEventListener('pointerover', onOver, true);
    document.removeEventListener('mouseover', onOver, true);
    document.removeEventListener('focusin', onFocusIn, true);
    try { if (storageListener) chrome.storage.onChanged.removeListener(storageListener); } catch { /* ignore */ }
    storageListener = null;
    queue.length = 0;
  }

  return {
    start,
    stop,
    observeNew,
    // 诊断用（只读）：本次会话已问过几次模型 / 缓存命中情况
    stats: () => ({ calls, cached: cache.size, queued: queue.length, aiReady }),
  };
})();
