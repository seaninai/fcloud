// 3.23 数学公式：模型常用 \( \) / \[ \] / $ $ / $$ $$ 写 LaTeX，以前原样显示成源码。
import { beforeAll, describe, expect, it } from 'vitest';
import { hasMath, loadMath, renderMarkdown } from './markdown.js';

// 截图里的真实回复（节选）
const REPLY = [
  '设 \\(l_j(x)=\\prod_{i\\ne j}\\dfrac{x-x_i}{x_j-x_i}\\)，则 \\(l_j(x_i)=\\delta_{ij}\\)。',
  '',
  '**(1) 证明 \\(\\displaystyle\\sum_{j=0}^n l_j(x)\\equiv1\\)**',
  '',
  '\\[',
  'Q(x_i)=\\sum_{j=0}^n l_j(x_i)-1=1-1=0.',
  '\\]',
].join('\n');

describe('数学公式（加载 KaTeX 之前）', () => {
  it('能认出有公式；没公式的不加载', () => {
    expect(hasMath(REPLY)).toBe(true);
    expect(hasMath('价格 $5 和 $10，普通文字')).toBe(false);
    expect(hasMath('$$x^2$$')).toBe(true);
  });
});

describe('数学公式（KaTeX 渲染）', () => {
  beforeAll(async () => { await loadMath(); });

  it('行内 \\( \\) 和独立 \\[ \\] 都渲染成 KaTeX，不再留下源码', () => {
    const html = renderMarkdown(REPLY);
    expect(html).not.toContain('\\(');
    expect(html).not.toContain('\\[');
    expect(html).not.toContain('\\prod');
    expect((html.match(/class="katex"/g) ?? []).length).toBe(4);
    expect(html).toContain('katex-display');
    // 加粗里的公式也渲染，加粗本身保留
    expect(html).toMatch(/<strong>\(1\) 证明 <span class="katex">/);
  });

  it('$..$ 和 $$..$$；金额不会被当成公式', () => {
    expect(renderMarkdown('能量 $E=mc^2$ 守恒')).toContain('class="katex"');
    expect(renderMarkdown('$$\\int_0^1 x\\,dx$$')).toContain('katex-display');
    const money = renderMarkdown('苹果 $5，香蕉 $10');
    expect(money).not.toContain('katex');
    expect(money).toContain('$5');
  });

  it('代码块和行内代码里的 $ 和 \\( 原样保留', () => {
    const html = renderMarkdown('`echo $HOME $PATH`\n\n```\nprintf("\\(x\\)")\n```');
    expect(html).not.toContain('katex');
    expect(html).toContain('<code>echo $HOME $PATH</code>');
    expect(html).toContain('\\(x\\)');
  });

  it('安全：公式里的 HTML 被转义，\\href 等命令不生成链接，公式外照常转义', () => {
    const html = renderMarkdown('\\(<img src=x onerror=alert(1)>\\) 和 \\(\\href{javascript:alert(1)}{x}\\) 以及 <b>x</b>');
    expect(html).not.toMatch(/<img|<a |javascript:|<b>/i);
    expect(html).toContain('&lt;b&gt;');
  });

  it('不完整的公式（还在流式输出）原样显示，不报错', () => {
    expect(renderMarkdown('\\[\nQ(x)=')).toContain('\\[');
  });

  it('表格单元格里公式中的 | 不会把表格切坏', () => {
    const html = renderMarkdown('| 量 | 值 |\n| --- | --- |\n| 范数 | $\\|x\\|$ |');
    expect((html.match(/<td>/g) ?? []).length).toBe(2);
    expect(html).toContain('class="katex"');
  });
});
