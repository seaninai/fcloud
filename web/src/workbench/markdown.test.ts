import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown.js';

describe('renderMarkdown', () => {
  it('渲染常用语法', () => {
    const html = renderMarkdown('**自检结果**：`node --check` 通过\n\n- 一\n- 二\n\n1. 甲\n2. 乙\n\n## 标题');
    expect(html).toContain('<strong>自检结果</strong>');
    expect(html).toContain('<code>node --check</code>');
    expect(html).toContain('<ul><li>一</li><li>二</li></ul>');
    expect(html).toContain('<ol><li>甲</li><li>乙</li></ol>');
    expect(html).toContain('<h4>标题</h4>');
  });

  it('代码块原样保留且不解析里面的语法', () => {
    const html = renderMarkdown('```js\nconst a = **b**;\n```');
    expect(html).toBe('<pre><code>const a = **b**;</code></pre>');
  });

  it('转义 HTML，不产生任何用户可控的标签或属性', () => {
    const html = renderMarkdown('<img src=x onerror=alert(1)> [x](javascript:alert(1)) <script>1</script> " onclick="');
    expect(html).not.toMatch(/<img|<script|href="javascript/);
    expect(html).toContain('&lt;img');
    expect(html).toContain('&quot; onclick=&quot;');
  });

  it('只把 http/https 变成链接', () => {
    const html = renderMarkdown('看 [站点](https://a.test/p/1/) 和 https://b.test/x');
    expect(html).toContain('<a href="https://a.test/p/1/" target="_blank" rel="noopener noreferrer">站点</a>');
    expect(html).toContain('<a href="https://b.test/x"');
  });

  it('GFM 表格渲染成 table，单元格里的行内语法照常、HTML 仍被转义', () => {
    const html = renderMarkdown('| 维度 | REST |\n|---|:---:|\n| 缓存 | **天然** |\n| 风险 | <b>x</b> |\n\n后文');
    expect(html).toBe(
      '<table><thead><tr><th>维度</th><th>REST</th></tr></thead><tbody>'
      + '<tr><td>缓存</td><td><strong>天然</strong></td></tr>'
      + '<tr><td>风险</td><td>&lt;b&gt;x&lt;/b&gt;</td></tr></tbody></table><p>后文</p>',
    );
  });

  it('只有竖线、没有分隔行的不是表格', () => {
    expect(renderMarkdown('a | b')).toBe('<p>a | b</p>');
  });

  it('行内代码里的星号不被当成粗体', () => {
    expect(renderMarkdown('`a**b**c`')).toBe('<p><code>a**b**c</code></p>');
  });
});
