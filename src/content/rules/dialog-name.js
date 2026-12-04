// 对话框命名（2026-11-28 会话 91）
//
// 事实：`role="dialog"` 但**没有名字**的弹窗非常普遍（自研 Modal 组件只写 role）。
// 读屏进入时只念「对话框」，用户不知道这是登录框、设置、还是删除确认。
// 站点通常已经把标题渲染在弹窗里（h1–h6 或 role=heading），只是没接到 aria-labelledby。
//
// 口径：只在弹窗**完全没有名字**时，取它内部第一个标题的文字当 aria-label（≤60 字）；
// 找不到标题就不动（不拿按钮文字、正文首句去猜）。
window.WS_RULES = window.WS_RULES || {};

WS_RULES.dialogName = async (ctx, roots) => {
  const SEL = '[role="dialog"], [role="alertdialog"], dialog[open]';
  const rootList = Array.isArray(roots) && roots.length ? roots : [document.body];
  const list = [];
  for (const r of rootList) {
    if (!r) continue;
    try {
      if (r.matches?.(SEL)) list.push(r);
      list.push(...r.querySelectorAll(SEL));
    } catch {
      // 断开子树跳过
    }
  }

  for (const el of list) {
    if (!el.isConnected) continue;
    if ((el.getAttribute('aria-label') || '').trim()) continue;
    if ((el.getAttribute('aria-labelledby') || '').trim()) continue;
    // 原生 <dialog> 有 open 属性才算显示；无 open 的不打扰
    if (el.tagName === 'DIALOG' && !el.hasAttribute('open')) continue;
    let cs = null;
    try { cs = getComputedStyle(el); } catch { cs = null; }
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) continue;
    if (!el.getClientRects().length) continue;

    let title = '';
    const h = el.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]');
    if (h) title = (h.textContent || '').replace(/\s+/g, ' ').trim();
    if (!title) {
      // 有些弹窗用 aria-label 之外的 data-* 写了标题（Element UI / AntD 都这么干）
      const head = el.querySelector('[class*="header"] [class*="title"], [class*="modal-title"], [class*="dialog-title"]');
      if (head) title = (head.textContent || '').replace(/\s+/g, ' ').trim();
    }
    if (!title || title.length > 60) continue;
    if (!/[\p{L}\p{N}]/u.test(title)) continue;
    ctx.setAttr(el, 'aria-label', title);
  }
};
