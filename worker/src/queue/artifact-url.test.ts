// 视频 / Office 产物的公开 URL 必须指向文件本身：目录 URL 在 nginx 上是 404，
// 线上视频任务曾经验收通过、页面却放不出来。
import { describe, expect, it } from 'vitest';
import { fileUrl, findPptxFile, findVideoFile, requiredArtifactFor } from './lifecycle.js';

describe('findVideoFile', () => {
  it('优先 video.mp4，否则取第一个 mp4，没有就是 undefined', () => {
    expect(findVideoFile(['index.html', 'a.mp4', 'video.mp4'])).toBe('video.mp4');
    expect(findVideoFile(['out.MP4', 'b.mp4'])).toBe('out.MP4');
    expect(findVideoFile(['index.html'])).toBeUndefined();
  });
});

describe('findPptxFile / requiredArtifactFor(slides)', () => {
  it('slides 只认 .pptx，不再要求 index.html', () => {
    expect(findPptxFile(['deck.json', '季度复盘.pptx', '季度复盘.pdf'])).toBe('季度复盘.pptx');
    expect(findPptxFile(['index.html'])).toBeUndefined();
    const required = requiredArtifactFor('slides');
    expect(required.label).toContain('.pptx');
    expect(required.test(['index.html'])).toBe(false);
    expect(required.test(['季度复盘.pptx'])).toBe(true);
  });
});

describe('fileUrl', () => {
  it('逐段编码文件名、保留子目录斜杠', () => {
    expect(fileUrl('https://f.example/p', 't1', 'video.mp4')).toBe('https://f.example/p/t1/video.mp4');
    expect(fileUrl('https://f.example/p', 't1', '成片/风铃 宣传.mp4'))
      .toBe('https://f.example/p/t1/%E6%88%90%E7%89%87/%E9%A3%8E%E9%93%83%20%E5%AE%A3%E4%BC%A0.mp4');
  });
});
