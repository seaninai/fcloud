// issue #32 / PR #35 复审：解压归档的共用逻辑必须两个驱动都用同一套。
// 线上跑的是 k8s 驱动，之前它只有裸 `tar xzf - -C dir`，用户已经踩到
// `tar: .: Cannot utime / Cannot change mode` exit 2（同会话第二轮）。
import { describe, expect, it, vi } from 'vitest';
import {
  TAR_EXTRACT_FLAGS,
  assertArchiveExtracted,
  onlyMetadataWarnings,
  tarExtractCommand,
} from './archive.js';

const utimeStderr = `tar: .: Cannot utime: Operation not permitted
tar: .: Cannot change mode to rwxr-xr-x: Operation not permitted
tar: Exiting with failure status due to previous errors`;

describe('tarExtractCommand（解压命令）', () => {
  it('带 -m --no-same-owner --no-same-permissions 三个参数', () => {
    const cmd = tarExtractCommand("'dir'");
    expect(cmd).toContain('tar xzf - -C');
    for (const flag of TAR_EXTRACT_FLAGS.split(' ')) {
      expect(cmd, `缺少 ${flag}`).toContain(flag);
    }
  });

  it('参数常量就是这三个（防止以后被人悄悄删掉某个）', () => {
    expect(TAR_EXTRACT_FLAGS).toBe('-m --no-same-owner --no-same-permissions');
  });

  it('docker 与 k8s 两个驱动的 putArchive 都用它（源码层面）', async () => {
    const { readFile } = await import('node:fs/promises');
    for (const f of ['docker.ts', 'k8s.ts']) {
      const src = await readFile(new URL(f, import.meta.url), 'utf8');
      expect(src, `${f} 应使用 tarExtractCommand`).toContain('tarExtractCommand');
      expect(src, `${f} 应使用 assertArchiveExtracted`).toContain('assertArchiveExtracted');
    }
  });
});

describe('onlyMetadataWarnings', () => {
  it('只有 utime / chmod 告警 → true（旧归档带 `.` 就是这种）', () => {
    expect(onlyMetadataWarnings(utimeStderr)).toBe(true);
  });

  it('还有真正的读写失败 → false（不能当成成功）', () => {
    expect(onlyMetadataWarnings(`${utimeStderr}\ntar: ./src: Cannot open: No such file or directory`)).toBe(false);
    expect(onlyMetadataWarnings('tar: ./src: Cannot mkdir: Permission denied')).toBe(false);
    expect(onlyMetadataWarnings('tar: Cannot write: No space left on device')).toBe(false);
  });

  it('别的不相干错误 → false', () => {
    expect(onlyMetadataWarnings('tar: Invalid gzip header')).toBe(false);
    expect(onlyMetadataWarnings('')).toBe(false);
  });
});

describe('assertArchiveExtracted', () => {
  it('exit 0：不抛、不 warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => assertArchiveExtracted({ dir: '/workspace', exitCode: 0, stderr: '' })).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('只有元数据告警：不抛，但必须打 warn（带 stderr 片段）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() =>
      assertArchiveExtracted({ dir: '/workspace', exitCode: 2, stderr: utimeStderr }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = String(warn.mock.calls[0]?.[0] ?? '');
    expect(msg).toContain('[worker]');
    expect(msg).toContain('/workspace');
    expect(msg).toContain('Cannot utime'); // 带 stderr 前 200 字
    warn.mockRestore();
  });

  it('真失败：抛出，错误里带目录与 stderr', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() =>
      assertArchiveExtracted({ dir: '/workspace', exitCode: 2, stderr: 'tar: ./src: Cannot mkdir: Permission denied' }),
    ).toThrow(/解压归档到沙箱失败（\/workspace）/);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
