// 装饰性图标图（2026-11-28 会话 91）
//
// 事实：站点常把图标做成 `<img src="icon.svg">` 且**不写 alt**。Chrome 会把它当
// 「图形」暴露出来 —— 只要父控件已经有名字，这个图形就是纯噪音（读屏多念一次「图形」）。
//
// 口径（零 AI、零猜测）：
//   - 只处理 `<img>`（`<svg>` 在已命名控件里本来就不会被单独念，不动）；
//   - 尺寸 ≤ 32px；
//   - 父控件（a/button/role=button/link/summary）**已经有名字**（可见文本或 aria-label/labelledby/title）；
//   - 图片本身没有 alt（有 alt="" 视作作者已声明装饰，跳过；有真 alt 不动）；
//   - 不碰图片管线的判定：`alt=""` 在管线里就是「作者声明装饰」，不会再被描述。
window.WS_RULES = window.WS_RULES || {};

WS_RULES.decorativeIcons = async (ctx, roots) => {
  const CONTROL = 'a[href], button, [role="button"], [role="link"], summary, [onclick]';
  const rootList = Array.isArray(roots) && roots.length ? roots : [document.body];
  const imgs = [];
  for (const r of rootList) {
    if (!r) continue;
    try {
      if (r.matches?.('img')) imgs.push(r);
      imgs.push(...r.querySelectorAll('img'));
    } catch {
      // 断开子树跳过
    }
  }

  const controlName = (el) => {
    if ((el.getAttribute('aria-label') || '').trim()) return true;
    if ((el.getAttribute('aria-labelledby') || '').trim()) return true;
    if ((el.getAttribute('title') || '').trim()) return true;
    let txt = '';
    try { txt = el.innerText || ''; } catch { txt = el.textContent || ''; }
    return !!txt.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
  };

  for (const img of imgs) {
    if (!img.isConnected) continue;
    if (img.hasAttribute('alt')) continue; // 有 alt（含空串）都不动
    // 图标词典认得这张图（class/src 里有 cart、search 这类词）⇒ 它自己就是名字来源，
    // 不能被标成装饰（否则按钮只剩空名字；verify-fixture 用例 20 钉住了这一点）。
    try {
      if (window.WS_ICON_DICTIONARY?.lookup?.(img)) continue;
    } catch { /* 词典不可用就按普通图处理 */ }
    const box = img.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    if (box.width > 32 || box.height > 32) continue;
    let host = null;
    try { host = img.closest(CONTROL); } catch { host = null; }
    if (!host || !controlName(host)) continue;
    ctx.setAttr(img, 'alt', '');
  }
};
