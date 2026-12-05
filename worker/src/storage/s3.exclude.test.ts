// issue #81：工程笔记 `.fcloud/` 不能出现在对外发布的产物里。
//
// 为什么这条要单测：笔记里写的是「为什么这么设计、试过什么、还差什么」——内部信息。
// 它只该跟着源码进私有 src 桶，一旦漏进 sites（对外发布的产物桶），
// 任何人访问 <FILES_BASE_URL>/<taskId>/.fcloud/NOTES.md 就能看到。
import { describe, expect, it } from 'vitest';
import { ARTIFACT_EXCLUDED_PREFIXES, filterArtifactFiles, isExcludedArtifact } from './s3.js';

describe('产物上传排除 .fcloud/（#81）', () => {
  it('顶层与任意深度的 .fcloud 都被识别为不发布', () => {
    expect(isExcludedArtifact('.fcloud/NOTES.md')).toBe(true);
    expect(isExcludedArtifact('.fcloud')).toBe(true);
    expect(isExcludedArtifact('./.fcloud/NOTES.md')).toBe(true);
    expect(isExcludedArtifact('assets/.fcloud/NOTES.md')).toBe(false); // 只排除工作区根下的
    expect(isExcludedArtifact('.fcloudx/NOTES.md')).toBe(false); // 不能误伤前缀相同的目录
  });

  it('反斜杠路径也认（Windows 风格输入不该绕过过滤）', () => {
    expect(isExcludedArtifact('.fcloud\\NOTES.md')).toBe(true);
  });

  it('过滤清单时只去掉 .fcloud 里的文件，其它产物一个不少', () => {
    const files = [
      'index.html',
      'assets/app.js',
      '.fcloud/NOTES.md',
      '.fcloud/',
      'preview.png',
    ];
    expect(filterArtifactFiles(files)).toEqual(['index.html', 'assets/app.js', 'preview.png']);
  });

  it('普通产物不受影响（一个都不能被误杀）', () => {
    for (const name of ['index.html', 'style.css', 'main.js', 'video.mp4', '周报.docx', '预算表.xlsx', 'a/.hidden/config.json']) {
      expect(isExcludedArtifact(name)).toBe(false);
    }
  });

  it('排除项只有 .fcloud/，不夹带别的目录（避免以后悄悄扩大过滤范围）', () => {
    expect([...ARTIFACT_EXCLUDED_PREFIXES]).toEqual(['.fcloud/']);
  });
});
