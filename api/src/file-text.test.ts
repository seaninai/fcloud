// 附件转文字（3.7.0）的单测：Office 文件用测试里现拼的 zip，不依赖外部样例文件。
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { canExtractText, decodeText, extractFileText, readZipEntries } from './file-text.js';

/** 拼一个最小 zip（deflate 或 store）。CRC 写 0：读取器不校验 CRC。 */
export function makeZip(files: Record<string, string>, opts: { deflate?: boolean; utf8Names?: boolean } = {}): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(text, 'utf8');
    const data = opts.deflate === false ? raw : deflateRawSync(raw);
    const method = opts.deflate === false ? 0 : 8;
    const flags = opts.utf8Names === false ? 0 : 0x800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, eocd]));
}

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

const MIN_PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 44>>stream
BT /F1 18 Tf 20 100 Td (Hello PDF world) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF`;

describe('extractFileText', () => {
  it('docx：按段落取文字，解码实体，保留制表符', async () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>季度报告</w:t></w:r></w:p>'
      + '<w:p><w:r><w:t xml:space="preserve">收入 </w:t></w:r><w:r><w:tab/><w:t>A &amp; B</w:t></w:r></w:p><w:p></w:p></w:body></w:document>';
    const out = await extractFileText(makeZip({ 'word/document.xml': xml }), DOCX, 'r.docx', 1000);
    expect(out).toEqual({ ok: true, kind: 'docx', text: '季度报告\n收入 \tA & B', truncated: false });
  });

  it('xlsx：共享字符串 + 数字 + 内联字符串，按列号补空位', async () => {
    const zip = makeZip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="销售" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si><t>城市</t></si><si><r><t>都</t></r><r><t>柏林</t></r></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData>'
        + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>备注</t></is></c></row>'
        + '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>42.5</v></c></row>'
        + '</sheetData></worksheet>',
    });
    const out = await extractFileText(zip, XLSX, 'a.xlsx', 1000);
    expect(out.ok && out.text).toBe('--- 工作表：销售 ---\n城市\t\t备注\n都柏林\t42.5');
  });

  it('pptx：按页号排序（slide10 在 slide2 之后）', async () => {
    const slide = (t: string) => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
    const zip = makeZip({ 'ppt/slides/slide10.xml': slide('十'), 'ppt/slides/slide2.xml': slide('二'), 'ppt/slides/slide1.xml': slide('一') });
    const out = await extractFileText(zip, PPTX, 'd.pptx', 1000);
    expect(out.ok && out.text).toBe('--- 第 1 页 ---\n一\n\n--- 第 2 页 ---\n二\n\n--- 第 3 页 ---\n十');
  });

  it('zip：只列文件名；坏 zip 返回 null', async () => {
    const out = await extractFileText(makeZip({ 'src/a.ts': 'x', 'README.md': 'yy' }, { deflate: false }), 'application/zip', 'p.zip', 1000);
    expect(out.ok && out.text).toContain('src/a.ts（1 字节）');
    // Windows 自带压缩的文件名是 GBK：decodeText 能还原
    expect(decodeText(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]))).toBe('中文');
    expect(readZipEntries(Buffer.from([1, 2, 3]))).toBeNull();
  });

  it('文本：UTF-8 带 BOM、GB18030 都能解；超长截断并标记', async () => {
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toBe('a');
    const out = await extractFileText(new TextEncoder().encode('一二三四五六'), 'text/plain', 'n.txt', 4);
    expect(out).toEqual({ ok: true, kind: 'text', text: '一二三四', truncated: true });
  });

  it('PDF：读出文字层', async () => {
    const out = await extractFileText(new TextEncoder().encode(MIN_PDF), 'application/pdf', 'x.pdf', 1000);
    expect(out.ok && out.text).toContain('Hello PDF world');
  });

  it('坏文件 / 不支持的格式 / 空文本都不抛错', async () => {
    expect(await extractFileText(new Uint8Array([1, 2, 3]), DOCX, 'bad.docx', 100)).toEqual({ ok: false, reason: 'unreadable' });
    expect(await extractFileText(new Uint8Array([1, 2, 3]), 'application/pdf', 'bad.pdf', 100)).toEqual({ ok: false, reason: 'unreadable' });
    expect(await extractFileText(new Uint8Array([1]), 'application/msword', 'old.doc', 100)).toEqual({ ok: false, reason: 'unsupported' });
    expect(await extractFileText(new TextEncoder().encode('  \n '), 'text/plain', 'e.txt', 100)).toEqual({ ok: false, reason: 'empty' });
  });

  it('canExtractText：按类型或扩展名判断', () => {
    expect(canExtractText('application/octet-stream', 'a.DOCX')).toBe(true);
    expect(canExtractText('application/msword', 'a.doc')).toBe(false);
    expect(canExtractText('video/mp4', 'a.mp4')).toBe(false);
  });
});
