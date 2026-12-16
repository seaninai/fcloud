// 3.15.6：PPT 任务的整份 PDF 预览。
//
// agent 交付的 <deck>.pdf 由 uploadDir 带 `Content-Disposition: attachment` 上传（它是下载按钮），
// 预览面板里 iframe 内嵌它会直接触发下载（3.15.1 因此去掉了 slides 的 PDF 预览）。
// 这里另存一份不带下载响应头的副本到 <taskId>/__checks/slides.pdf，只给预览面板用：
//   - 写在 pptx 那条 files 记录的 pdf 字段上（和 docx / xlsx 一样：「这个文件的整份 PDF 预览」）；
//   - pdf 那条记录不动，下载按钮仍指向原来的 attachment 地址，点了照样是下载。
// 任何一步失败都只记 warn：没有翻页预览，前端回退到首页图，任务照常成功。
import type { TaskResultFile } from '@fcloud/shared';
import type { Db } from '../db/mysql.js';
import type { ObjectStore } from '../storage/s3.js';

export const SLIDES_PREVIEW_PDF = 'slides.pdf';

export async function attachSlidesPreviewPdf(opts: {
  store: Pick<ObjectStore, 'get' | 'put'>;
  db: Pick<Db, 'insertArtifact'>;
  filesBaseUrl: string;
  taskId: string;
  /** task_result.files（会原地给 pptx 那条加 pdf）。 */
  files: TaskResultFile[];
  pptxFile: string | undefined;
  pdfFile: string | undefined;
  logger: { warn(msg: string): void };
}): Promise<string | undefined> {
  const { store, db, filesBaseUrl, taskId, files, pptxFile, pdfFile, logger } = opts;
  const entry = pptxFile ? files.find((f) => f.kind === 'pptx' && f.name === pptxFile) : undefined;
  // 没有交付 pdf（或没上传成功）就没有预览，前端继续显示首页图
  if (!entry || !pdfFile || !files.some((f) => f.kind === 'pdf' && f.name === pdfFile)) return undefined;
  try {
    const body = await store.get({ bucket: 'sites', objectKey: `${taskId}/${pdfFile}` });
    if (!body || body.byteLength === 0) {
      logger.warn(`任务 ${taskId} PPT 预览 PDF 跳过：读不到 ${pdfFile}`);
      return undefined;
    }
    const objectKey = `${taskId}/__checks/${SLIDES_PREVIEW_PDF}`;
    // 不传 contentDisposition：浏览器内嵌显示，而不是下载
    await store.put({ bucket: 'sites', objectKey, body, contentType: 'application/pdf' });
    await db.insertArtifact({ taskId, kind: 'screenshot', bucket: 'sites', objectKey, size: body.byteLength, contentType: 'application/pdf' });
    entry.pdf = `${filesBaseUrl}/${objectKey}`;
    return entry.pdf;
  } catch (e) {
    logger.warn(`任务 ${taskId} PPT 预览 PDF 上传失败：${(e as Error).message}`);
    return undefined;
  }
}
