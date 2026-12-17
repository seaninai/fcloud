// 助手回复的 Markdown 渲染（#36）。
//
// 安全模型：先把整段文本做 HTML 转义，再在转义后的文本上识别 Markdown 语法生成标签。
// 生成的标签只有固定的几种（p / h3-h5 / ul / ol / li / pre / code / strong / em / a / br / hr / table / thead / tbody / tr / th / td），
// 属性只有 a 的 href（仅 http/https，已转义）和固定的 target/rel，所以不会出现任何用户可控的标签或属性。
// 不引第三方库：需要的语法很少，自己写更容易证明安全。
//
// 3.23 数学公式：\( \) / $ $ 行内，\[ \] / $$ $$ 独立成行。转义之前先把公式抠成占位符
// （代码块和行内代码里的不动），最后交给 KaTeX 渲染。KaTeX 用 trust:false，
// \href / \htmlClass 之类能产生链接或任意属性的命令都不可用，输出只有它自己的固定标签，对不可信输入是安全的。
// KaTeX 按需加载（约 270KB）：没有公式的回复不加载；加载完成之前公式显示原文。

type Katex = typeof import('katex').default;
let katex: Katex | null = null;
let katexLoading: Promise<void> | null = null;

/** 粗判一段文字里有没有公式（决定要不要加载 KaTeX）。 */
export const hasMath = (text: string): boolean => /\\[([]|\$\$|\$[^\s$\d]/.test(text);
export const mathLoaded = (): boolean => katex !== null;
export function loadMath(): Promise<void> {
  katexLoading ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([mod]) => {
    katex = mod.default;
  });
  return katexLoading;
}

/**
 * 依次匹配：代码块 / 行内代码（原样保留）、\[..\]、$$..$$、\(..\)、$..$。
 * 单 $ 用 pandoc 的规则，避免把「$5 和 $10」当公式：开头 $ 后不是空白，结尾 $ 前不是空白，结尾 $ 后不是数字。
 */
const MATH = /```[\s\S]*?```|`[^`\n]*`|\\\[([\s\S]+?)\\\]|\$\$([\s\S]+?)\$\$|\\\((.+?)\\\)|\$(?=[^\s$])((?:[^$\n\\]|\\.)+?)(?<=[^\s\\])\$(?!\d)/g;
const TOKEN = /\u0001(\d+)\u0001/g;

function renderMath(tex: string, display: boolean, original: string): string {
  if (!katex) return `<span class="md-math-src">${escapeHtml(original)}</span>`;
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: false, trust: false, strict: 'ignore', maxSize: 20, maxExpand: 500, output: 'html' });
  } catch {
    return `<span class="md-math-src">${escapeHtml(original)}</span>`;
  }
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ESC[c]!);

/** 行内语法。输入必须已经转义过。 */
function inline(escaped: string): string {
  // 先把行内代码抠出来，避免里面的 * _ [ 被当成语法
  const codes: string[] = [];
  let s = escaped.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    codes.push(`<code>${code}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  // 链接 [text](https://...)
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, text: string, url: string) =>
    `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`);
  // 裸链接（不在已生成的 href 里）
  s = s.replace(/(^|[\s(（])(https?:\/\/[^\s<)）]+)/g, (_m, pre: string, url: string) =>
    `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  return s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codes[Number(i)]!);
}

const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
/** 表格行拆成单元格：去掉首尾的 |，按 | 切开（已转义文本里不会有生成的标签）。 */
function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

/** 把 Markdown 文本渲染成安全的 HTML 字符串。 */
export function renderMarkdown(source: string): string {
  const maths: { tex: string; display: boolean; original: string }[] = [];
  const text = source.replace(/\r\n?/g, '\n').replace(/\u0001/g, '').replace(MATH, (m, block?: string, dollars?: string, paren?: string, single?: string) => {
    const tex = block ?? dollars ?? paren ?? single;
    if (tex === undefined || tex.trim() === '') return m;
    maths.push({ tex: tex.trim(), display: block !== undefined || dollars !== undefined, original: m });
    return `\u0001${maths.length - 1}\u0001`;
  });
  const html = renderBlocks(text);
  return maths.length === 0 ? html : html.replace(TOKEN, (_m, i: string) => {
    const math = maths[Number(i)]!;
    return renderMath(math.tex, math.display, math.original);
  });
}

function renderBlocks(source: string): string {
  const lines = escapeHtml(source).split('\n');
  const out: string[] = [];
  let para: string[] = [];
  let list: { tag: 'ul' | 'ol'; items: string[] } | null = null;

  const flushPara = (): void => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = (): void => {
    if (list) out.push(`<${list.tag}>${list.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*```/.test(line);
    if (fence) {
      flushPara(); flushList();
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) body.push(lines[i++]!);
      out.push(`<pre><code>${body.join('\n')}</code></pre>`);
      continue;
    }
    if (/^\s*$/.test(line)) { flushPara(); flushList(); continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara(); flushList();
      const level = Math.min(5, Math.max(3, heading[1]!.length + 2));
      out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
      continue;
    }
    // GFM 表格：表头行 + 分隔行（| --- | --- |），之后连续的含 | 的行是表体
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!)) {
      flushPara(); flushList();
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes('|') && !/^\s*$/.test(lines[i]!)) rows.push(cells(lines[i++]!));
      i--;
      const th = head.map((cell) => `<th>${inline(cell)}</th>`).join('');
      const body = rows.map((row) => `<tr>${head.map((_h, c) => `<td>${inline(row[c] ?? '')}</td>`).join('')}</tr>`).join('');
      out.push(`<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`);
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) { flushPara(); flushList(); out.push('<hr>'); continue; }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      flushPara();
      const tag = bullet ? 'ul' : 'ol';
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push((bullet ?? ordered)![1]!);
      continue;
    }
    // 列表项的续行（缩进）
    if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara(); flushList();
  return out.join('');
}
