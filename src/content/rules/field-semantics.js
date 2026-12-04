// 输入框语义补全（2026-11-28）
//
// 事实：主流 AI 聊天页的输入区普遍没有可访问名称——
//   DeepSeek `textarea[placeholder]`（占位符不是 accname，无障碍名仍为空）
//   Kimi     `div[contenteditable][role=textbox].chat-input-editor`（连占位符都没有）
// 读屏用户按 F/Tab 落到输入框只听到「编辑 多行」，不知道这是"发消息的地方"。
//
// 口径（只写**可核对的本地证据**，不猜用途）：
//   - 已有 aria-label / aria-labelledby / title / placeholder / label[for] / 包在 label 里 ⇒ 不动；
//   - 只有 class / id / data-testid 里出现明确的**控件类型词**时才命名：
//       search/query/keyword → 「搜索框」；chat-input/composer/prompt/message 等 → 「消息输入框」。
//   - 其它一律不写：宁可保持现状，也不给「输入框」这种等于没说的名字。
window.WS_RULES = window.WS_RULES || {};

WS_RULES.fieldSemantics = async (ctx, roots) => {
  const SEL = [
    'textarea',
    'input[type="text"]',
    'input[type="search"]',
    'input:not([type])',
    '[contenteditable="true"]',
    '[role="textbox"]',
  ].join(',');
  const rootList = Array.isArray(roots) && roots.length ? roots : [document.body];
  const cands = [];
  for (const r of rootList) {
    if (!r) continue;
    try {
      if (r.matches?.(SEL)) cands.push(r);
      cands.push(...r.querySelectorAll(SEL));
    } catch {
      // 断开子树跳过
    }
  }

  const NAME_MAP = [
    [/search|query|keyword|searchbox|search-?input/i, '搜索框'],
    [/(chat|message|prompt|ask|compose)[-_ ]?(input|box|editor|field|area)|composer|chatinput|chat-input/i, '消息输入框'],
    [/chat.*(input|editor|textarea)|(input|editor|textarea).*chat/i, '消息输入框'],
  ];

  // 富文本聊天框常用 data-placeholder / data-emptytext 存占位提示（Quill、Lexical、
  // 自研编辑器都有）。这些属性屏幕阅读器读不到——把它们变成可访问名字，等于把
  // 站点自己写好的提示交给读屏。
  const DATA_PH = ['data-placeholder', 'data-emptytext', 'data-empty-text', 'data-hint'];

  for (const el of cands) {
    if (!el.isConnected) continue;
    // 作者已给出名字（含 placeholder 这种读屏会另念的提示）⇒ 一律不动
    if ((el.getAttribute('aria-label') || '').trim()) continue;
    if ((el.getAttribute('aria-labelledby') || '').trim()) continue;
    if ((el.getAttribute('title') || '').trim()) continue;
    if ((el.getAttribute('placeholder') || '').trim()) continue;
    if (el.closest('label')) continue;
    if (el.id) {
      try {
        if (document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) continue;
      } catch { /* id 非法就当没有标签 */ }
    }
    let cs = null;
    try { cs = getComputedStyle(el); } catch { cs = null; }
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;

    // ① 站点自己写的占位提示（读屏读不到的那种）
    let hinted = '';
    for (const a of DATA_PH) {
      const v = (el.getAttribute(a) || '').replace(/\s+/g, ' ').trim();
      if (v) { hinted = v; break; }
    }
    if (hinted) {
      hinted = hinted.replace(/[.…。\s]+$/, '').slice(0, 24);
      if (hinted) { ctx.setAttr(el, 'aria-label', hinted); continue; }
    }

    // ② class / id / data-* 里的控件类型词
    const hay = [
      el.id,
      typeof el.className === 'string' ? el.className : '',
      el.getAttribute('data-testid') || '',
      el.getAttribute('data-test') || '',
      el.getAttribute('name') || '',
    ].join(' ');
    if (!hay.trim()) continue;
    for (const [re, label] of NAME_MAP) {
      if (re.test(hay)) {
        ctx.setAttr(el, 'aria-label', label);
        break;
      }
    }
  }
};
