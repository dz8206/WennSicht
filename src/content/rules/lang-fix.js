// 阶段 3.6：语言标注自动适配（纯规则，零 AI —— BP 4.2 精神）
//
// 问题（2026-09-29 用户实测）：大量真实中文网站 <html> 不标 lang。NVDA 的
// 「自动切换语言」会按 lang 决定用什么合成器嗓音：无 lang 文档在部分配置下
// 被当作默认/英文语音处理，中文内容用错嗓音甚至静音跳过（听感=「标题2级」
// 有头没名字、h/b 定位到元素却听不到内容）。补充 lang 是浏览器生态的
// 标准修复手段，屏幕阅读器据此选择正确语音。
//
// 2026-11-30（owner）：**不要为了这个去关 NVDA 的「自动语言切换」**——
// 那是 NVDA 的全局设置，关了之后用户拿它读别的软件（英文文档、代码、双语站）
// 反而更难用。根因在页面：`<html lang="en">` 标在纯中文页面上时，NVDA 会把
// 标题/按钮的**名字文本**交给英文嗓音，中文被静默跳过。所以这里除了「缺标注就补」，
// 还要**把明显标错的标注改对**——改的是这一页的 DOM（关增强即还原），不是用户的读屏设置。
//
// 做法（保守）：
//   - 完全没有 lang → 按内容补（原有行为）。
//   - 已有 lang 且是**非中文语种**、但可见文本压倒性地是汉字 → 改成 zh-CN。
//     判据故意严（≥100 个汉字样本、汉字占比 ≥50%、拉丁字母 < 汉字的 1/4），
//     宁可漏判也不误伤：把英文页标成中文，代价和原来的问题一样大。
//   - 已有 lang 是中文、内容却几乎没有汉字 → **不动**（混排/教程页常见，误伤代价高）。
//   - 判定使用与原来同一份可见文本样本（跳过 script/style/iframe/aria-hidden/不可见）。
//
// 还原：经 ctx.setAttr 写入 journal（记录原值），关闭增强时由编排器写回原 lang。
// 幂等：同一页只改一次；重复执行时 lang 已经是 zh-CN，不再匹配「非中文语种」。
// SPA 注意：路由切换不改 <html> 属性，本规则无需参与增量扫描，只在
// applyAll / 路由全量重扫时执行（无子树变体， roots 参数仅接受并忽略）。
window.WS_RULES = window.WS_RULES || {};

WS_RULES.langFix = async (ctx) => {
  const root = document.documentElement;
  if (!root) return;

  const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/; // CJK 统一表意文字（含扩展A与兼容）
  const LATIN_RE = /[A-Za-z\u00C0-\u024F]/; // 拉丁字母（含带变音符）
  const SKIP_SEL =
    'script, style, noscript, template, iframe, svg, code, pre, ' +
    '[data-ws-ignore-obs], [aria-hidden="true"]';

  // 采集可见文本样本：上限字符数，足够判定且远低于大页面总文本量
  const LIMIT = 4000;
  const sample = { han: 0, latin: 0, other: 0, total: 0 };
  let enough = false;

  const walk = (el, depth) => {
    if (enough || depth > 30) return;
    for (const node of el.childNodes) {
      if (enough) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.nodeValue || '';
        for (const ch of text) {
          if (!/\S/.test(ch)) continue; // 跳过空白
          sample.total++;
          if (CJK_RE.test(ch)) sample.han++;
          else if (LATIN_RE.test(ch)) sample.latin++;
          else sample.other++;
          if (sample.total >= LIMIT) { enough = true; return; }
        }
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        // 嵌在表单控件里的文本（label/option/placeholder 语义）也算页面语言信号
        if (node.matches?.(SKIP_SEL)) continue;
        let cs = null;
        try { cs = getComputedStyle(node); } catch { /* 断开子树等异常按可见处理 */ }
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) continue;
        walk(node, depth + 1);
      }
    }
  };

  walk(document.body || root, 0);
  if (sample.total < 50) return; // 文本太少不可判定：不动（首页加载中的 SPA 等）

  const hanRatio = sample.han / sample.total;
  const declared = (root.getAttribute('lang') || '').trim();
  const primary = declared.toLowerCase().split(/[-_]/)[0];

  // ① 没有标注：汉字显著占多数才补 zh（拉丁占比高时宁可不动 —— 补错比缺更糟）
  if (!declared) {
    if (hanRatio >= 0.3 && sample.han > sample.latin) {
      ctx.setAttr(root, 'lang', 'zh-CN');
    }
    return;
  }

  // ② 有标注且已是中文语种：不碰（混排、教程、代码站都可能汉字不多）
  if (primary === 'zh') return;

  // ③ 有标注但是别的语种：只有「明显标错」才改。判据从严。
  //    - 汉字样本 ≥100、汉字占比 ≥50%、拉丁字母不到汉字的 1/4
  //    - 不碰声明为 CJK/日韩的页（ja/ko 混排汉字很常见，改错代价大）
  const CJK_DECLARED = new Set(['ja', 'ko']);
  if (CJK_DECLARED.has(primary)) return;
  const stronglyChinese = sample.han >= 100 && hanRatio >= 0.5 && sample.latin * 4 < sample.han;
  if (!stronglyChinese) return;

  ctx.setAttr(root, 'lang', 'zh-CN');
};