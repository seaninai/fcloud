// 镜像构建时的自检：inspect / outline / edit / compare 在两个通用模板上都要跑通（不需要 soffice）。
// 任何一步失败就让 docker build 失败，避免带着坏工具上线。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const tool = join(here, 'template.mjs');
const fx = (n) => join(here, 'fixtures', n);
const run = (...args) => execFileSync(process.execPath, [tool, ...args], { encoding: 'utf8' });
const tmp = mkdtempSync(join(tmpdir(), 'fc-office-selftest-'));
const must = (cond, msg) => { if (!cond) { console.error(`自检失败：${msg}`); process.exit(1); } };

// docx
const info = run('inspect', fx('report-template.docx'));
must(info.includes('A4') && info.includes('页边距') && info.includes('表格 2行'), 'docx inspect 缺页面 / 表格信息');
writeFileSync(join(tmp, 'd.json'), JSON.stringify([
  { op: 'setCell', at: 1, row: 0, col: 1, text: 'Java' },
  { op: 'setCell', at: 1, row: 0, col: 3, text: '张三' },
  { op: 'setCell', at: 1, row: 1, col: 1, text: '继承' },
  { op: 'setCell', at: 1, row: 1, col: 3, text: '2026-12-16' },
  { op: 'setText', at: 3, text: '掌握继承与多态', bold: true },
  { op: 'insertAfter', at: 3, like: 3, paragraphs: ['第二段', { text: 'int a = 1;', font: 'Consolas', firstLineChars: 2, lineSpacing: 1.5 }] },
]));
run('edit', fx('report-template.docx'), join(tmp, 'd.json'), join(tmp, 'out.docx'));
const outline = run('outline', join(tmp, 'out.docx'));
must(outline.includes('Java') && outline.includes('掌握继承与多态') && outline.includes('第二段'), 'docx edit 内容没写进去');
// like 拿的是模板原始段落：前面 setText 加的粗不能带到新段落上
must(!/加粗[^\n]*第二段/.test(outline), 'insertAfter 的新段落不应继承 setText 加的粗体');
must(/Consolas[^\n]*int a = 1;/.test(outline), '段落级 font 没生效');
const issues = JSON.parse(run('compare', fx('report-template.docx'), join(tmp, 'out.docx'))).issues;
must(issues.every((i) => i.level !== 'blocking'), `docx 原地修改后不应有阻断差异：${JSON.stringify(issues)}`);
// 表格一格没填 → blocking
writeFileSync(join(tmp, 'e.json'), JSON.stringify([{ op: 'setText', at: 3, text: '只写正文' }]));
run('edit', fx('report-template.docx'), join(tmp, 'e.json'), join(tmp, 'empty.docx'));
must(JSON.parse(run('compare', fx('report-template.docx'), join(tmp, 'empty.docx'))).issues.some((i) => i.level === 'blocking' && i.msg.includes('一个都没填')), '表格没填应判阻断');

// 3.24：没有 like 的新表格占满正文宽；插图（png）进包、有关系、有内容类型
// 1×1 白色 PNG
writeFileSync(join(tmp, 'dot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64'));
writeFileSync(join(tmp, 't.json'), JSON.stringify([
  { op: 'insertAfter', at: 5, table: { caption: '表 1 结果', header: ['方法', '误差'], rows: [['高斯消去', '1e-15']] } },
  { op: 'insertAfter', at: 6, image: { path: join(tmp, 'dot.png'), widthCm: 40, caption: '图 1 示意' } },
]));
run('edit', fx('report-template.docx'), join(tmp, 't.json'), join(tmp, 'tbl.docx'));
const tblOutline = run('outline', join(tmp, 'tbl.docx'));
must(tblOutline.includes('表格 2行×2列') && tblOutline.includes('表 1 结果') && tblOutline.includes('图 1 示意'), `新表格 / 插图没写进去：${tblOutline}`);
{
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(readFileSync(join(tmp, 'tbl.docx')));
  const xml = await zip.file('word/document.xml').async('string');
  const widths = [...xml.matchAll(/<w:tblW w:w="(\d+)"/g)].map((m) => Number(m[1]));
  must(widths.at(-1) >= 8000, `新表格应占满正文宽（A4 约 9000 dxa），实际 ${widths.at(-1)}`);
  const cx = Number((xml.match(/<wp:extent cx="(\d+)"/) ?? [])[1]);
  must(cx > 0 && cx <= 16 * 360000, `插图宽度应被限制在正文宽以内，实际 ${cx} EMU`);
  must(Object.keys(zip.files).some((n) => /^word\/media\/fcimg.*\.png$/.test(n)), '插图没放进 word/media');
  must((await zip.file('word/_rels/document.xml.rels').async('string')).includes('relationships/image'), '插图缺图片关系');
  must(/Extension="png"/i.test(await zip.file('[Content_Types].xml').async('string')), '缺 png 内容类型');
}

// pptx
writeFileSync(join(tmp, 'p.json'), JSON.stringify([
  { op: 'duplicate', slide: 2 },
  { op: 'setText', slide: 3, shape: 'Title 1', paragraphs: ['新的一页'] },
  { op: 'delete', slide: 4 },
]));
run('edit', fx('deck-template.pptx'), join(tmp, 'p.json'), join(tmp, 'out.pptx'));
const po = run('outline', join(tmp, 'out.pptx'));
must(po.includes('第 3 页') && po.includes('新的一页') && !po.includes('第 4 页'), 'pptx duplicate / setText / delete 结果不对');
must(JSON.parse(run('compare', fx('deck-template.pptx'), join(tmp, 'out.pptx'))).issues.length === 0, 'pptx 原地修改后不应有格式差异');
// --render：镜像里有 soffice / pdftoppm 时，渲染也要能出页面图
if (process.argv.includes('--render')) {
  const r = JSON.parse(run('render', fx('report-template.docx'), join(tmp, 'pages'), '1'));
  must(r.pages.length === 1 && r.pages[0].endsWith('page-1.png'), 'render 没出页面图');
}
console.log('office template 自检通过');
