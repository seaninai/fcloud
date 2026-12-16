// 3.15.6：PPT 整份 PDF 预览——另存不带下载头的副本，挂在 pptx 记录上；下载地址不变。
import { describe, expect, it } from 'vitest';
import type { TaskResultFile } from '@fcloud/shared';
import { attachSlidesPreviewPdf } from './slides-preview.js';

const BASE = 'https://files.example.test/p';
const TASK = 'task-slides-1';

function setup(opts: { stored?: Uint8Array | null; putFails?: boolean } = {}) {
  const puts: Array<{ bucket: string; objectKey: string; contentType?: string; contentDisposition?: string; size: number }> = [];
  const artifacts: Array<Record<string, unknown>> = [];
  const warns: string[] = [];
  const gets: string[] = [];
  const store = {
    async get({ objectKey }: { bucket: string; objectKey: string }) {
      gets.push(objectKey);
      return opts.stored === undefined ? new Uint8Array([37, 80, 68, 70]) : opts.stored;
    },
    async put(p: { bucket: string; objectKey: string; body: Uint8Array; contentType?: string; contentDisposition?: string }) {
      if (opts.putFails) throw new Error('s3 down');
      puts.push({ bucket: p.bucket, objectKey: p.objectKey, contentType: p.contentType, contentDisposition: p.contentDisposition, size: p.body.byteLength });
    },
  };
  const db = { async insertArtifact(a: Record<string, unknown>) { artifacts.push(a); } };
  const files: TaskResultFile[] = [
    { kind: 'pdf', name: 'deck.pdf', url: `${BASE}/${TASK}/deck.pdf` },
    { kind: 'pptx', name: 'deck.pptx', url: `${BASE}/${TASK}/deck.pptx` },
  ];
  const run = (over: Partial<{ pptxFile: string | undefined; pdfFile: string | undefined; files: TaskResultFile[] }> = {}) => attachSlidesPreviewPdf({
    store, db: db as never, filesBaseUrl: BASE, taskId: TASK, files: over.files ?? files,
    pptxFile: 'pptxFile' in over ? over.pptxFile : 'deck.pptx',
    pdfFile: 'pdfFile' in over ? over.pdfFile : 'deck.pdf',
    logger: { warn: (m) => warns.push(m) },
  });
  return { puts, artifacts, warns, gets, files, run };
}

describe('attachSlidesPreviewPdf', () => {
  it('另存 __checks/slides.pdf（不带 attachment），pdf 挂在 pptx 记录上，下载地址不变', async () => {
    const { puts, artifacts, gets, files, run } = setup();
    const url = await run();
    expect(url).toBe(`${BASE}/${TASK}/__checks/slides.pdf`);
    expect(gets).toEqual([`${TASK}/deck.pdf`]);
    expect(puts).toEqual([{ bucket: 'sites', objectKey: `${TASK}/__checks/slides.pdf`, contentType: 'application/pdf', contentDisposition: undefined, size: 4 }]);
    expect(artifacts).toEqual([{ taskId: TASK, kind: 'screenshot', bucket: 'sites', objectKey: `${TASK}/__checks/slides.pdf`, size: 4, contentType: 'application/pdf' }]);
    expect(files.find((f) => f.kind === 'pptx')).toEqual({ kind: 'pptx', name: 'deck.pptx', url: `${BASE}/${TASK}/deck.pptx`, pdf: url });
    // 下载用的 pdf 记录不动
    expect(files.find((f) => f.kind === 'pdf')).toEqual({ kind: 'pdf', name: 'deck.pdf', url: `${BASE}/${TASK}/deck.pdf` });
  });

  it('没有交付 pdf：什么都不做', async () => {
    const { puts, gets, files, run } = setup();
    const onlyPptx = files.filter((f) => f.kind === 'pptx');
    expect(await run({ files: onlyPptx })).toBeUndefined();
    expect(gets).toEqual([]);
    expect(puts).toEqual([]);
    expect(onlyPptx[0]!.pdf).toBeUndefined();
  });

  it('读不到对象 / 上传失败：只记 warn，不抛错', async () => {
    const missing = setup({ stored: null });
    expect(await missing.run()).toBeUndefined();
    expect(missing.puts).toEqual([]);
    expect(missing.warns).toHaveLength(1);

    const failing = setup({ putFails: true });
    expect(await failing.run()).toBeUndefined();
    expect(failing.artifacts).toEqual([]);
    expect(failing.files.find((f) => f.kind === 'pptx')!.pdf).toBeUndefined();
    expect(failing.warns[0]).toContain('s3 down');
  });
});
