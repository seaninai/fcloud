// issue #32 / PR #35 审查意见：打包命令不能吞掉 tar 的真实失败。
// 这里直接把这几个 shell 命令在本机跑（GNU find / GNU tar），
// 覆盖三种工作区形态：空、只有 dotfile、正常；另外验证 tar 真失败时返回非 0。
import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sourceArchiveCommand, sourceArchiveExcludes } from './s3.js';

const run = promisify(execFile);
/** Windows 上进程启动 + mkdtemp 会拖到几秒，给足余量。 */
const T = 60_000;

interface RunResult {
  code: number;
  stderr: string;
}

/** 在指定 cwd 跑 shell 命令，返回退出码（不抛）。 */
async function shell(cwd: string, cmd: string): Promise<RunResult> {
  try {
    const { stderr } = await run('sh', ['-c', cmd], { cwd, maxBuffer: 10 * 1024 * 1024 });
    return { code: 0, stderr };
  } catch (e) {
    const err = e as { code?: number; stderr?: string };
    return { code: err.code ?? -1, stderr: err.stderr ?? '' };
  }
}

/**
 * 造一个临时工作区，跑真实的打包命令。
 * 归档写相对路径：Windows 的 tar 会把 `C:/...` 当远程主机名（`Cannot connect to C:`）；
 * 沙箱里也本来就是 `/tmp/...` 这种绝对路径、但 cwd 是 /workspace，用相对路径更贴近真实调用。
 */
async function packWorktree(setup: (dir: string) => Promise<void>): Promise<{ code: number; dir: string; stderr: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'fcloud-pack-'));
  await setup(dir);
  // 归档写到工作区**之外**（沙箱里是 /tmp/xxx.tgz，不在被打包目录内）：
  // 写在工作区里的话 tar 会把自己也遍历到，空目录也会剩一个归档条目。
  // 用**相对**路径：Windows 的 tar 会把 `C:/...` 当成远程主机名（`Cannot connect to C:`）。
  const res = await shell(dir, sourceArchiveCommand('../out.tar.gz', sourceArchiveExcludes()));
  return { code: res.code, dir, stderr: res.stderr };
}

/** 列出归档里的条目（cd 到工作区、用相对路径，同样避开 Windows tar 的盘符问题）。 */
async function listArchive(dir: string): Promise<string[]> {
  const { stdout } = await run('tar', ['tzf', '../out.tar.gz'], { cwd: dir, maxBuffer: 10 * 1024 * 1024 });
  return stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '');
}

describe('源码打包命令（PR #35 审查意见）', () => {
  it('命令里不含 2>/dev/null 和 || true（否则 tar 的真实失败会被吞掉）', () => {
    const cmd = sourceArchiveCommand('/tmp/x.tgz', sourceArchiveExcludes());
    expect(cmd).not.toContain('2>/dev/null');
    expect(cmd).not.toContain('|| true');
    expect(cmd).toContain("find . -mindepth 1 -maxdepth 1 -printf '%P\\0' | tar");
    expect(cmd).toContain('--null -T -');
    expect(cmd).toContain('-mindepth 1');
    expect(cmd).not.toMatch(/tar czf .* \.\s*$/);
  });

  it('exclude 不带 ./ 前缀（带了就对 -T 列出的路径不生效）', () => {
    const excludes = sourceArchiveExcludes();
    expect(excludes).toContain('--exclude=node_modules');
    expect(excludes).not.toContain('./node_modules');
    expect(excludes).not.toContain('--exclude=dist');
    expect(excludes).toContain('--exclude=*.mp4');
    expect(excludes).toContain('--exclude=.git');
    expect(excludes).toContain('--exclude=.cache');
  });

  it('2026-12：exec 日志目录 .fcloud/logs 排除出源码归档（工程笔记仍进归档）', () => {
    const excludes = sourceArchiveExcludes();
    // grep_log 要读的完整日志可能几十 MB：重试时重跑命令就能再生成，不该跟着归档走
    expect(excludes).toContain('--exclude=.fcloud/logs');
    // 只排除 logs 子目录：不误伤 .fcloud 下的工程笔记（下一轮还要读）
    expect(excludes).not.toContain('--exclude=.fcloud ');
    // 原有的上传附件排除项保持不变（3.7.0）
    expect(excludes).toContain('--exclude=.fcloud/uploads');
    // 也不排除整个 dist（网页 / 演示类任务直接在 dist 里写文件）
    expect(excludes).not.toContain('--exclude=dist');
  });

  it('空工作区：exit 0，归档里没有条目（不是靠 || true 才通过）', { timeout: T }, async () => {
    const { code, dir, stderr } = await packWorktree(async () => {
      /* 什么都不放 */
    });
    expect(code, `stderr=${stderr}`).toBe(0);
    expect(await listArchive(dir)).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });

  it('只有 dotfile：exit 0，且 .gitignore / .env.local 都进了归档', { timeout: T }, async () => {
    const { code, dir, stderr } = await packWorktree(async (d) => {
      await writeFile(join(d, '.gitignore'), 'node_modules\n');
      await writeFile(join(d, '.env.local'), 'A=1\n');
    });
    expect(code, `stderr=${stderr}`).toBe(0);
    const entries = await listArchive(dir);
    expect(entries).toContain('.gitignore');
    expect(entries).toContain('.env.local');
    await rm(dir, { recursive: true, force: true });
  });

  it('正常目录：exit 0，文件都在，且 node_modules / dist / .git 被排除', { timeout: T }, async () => {
    const { code, dir, stderr } = await packWorktree(async (d) => {
      await mkdir(join(d, 'src'), { recursive: true });
      await writeFile(join(d, 'index.html'), '<h1>x</h1>');
      await writeFile(join(d, 'src', 'app.js'), 'export const a = 1;');
      await mkdir(join(d, 'node_modules'), { recursive: true });
      await writeFile(join(d, 'node_modules', 'dep.js'), 'x');
      await mkdir(join(d, 'dist'), { recursive: true });
      await writeFile(join(d, 'dist', 'bundle.js'), 'x');
      await writeFile(join(d, 'dist', 'video.mp4'), 'x');
      await mkdir(join(d, '.git'), { recursive: true });
      await writeFile(join(d, '.git', 'HEAD'), 'ref: x');
    });
    expect(code, `stderr=${stderr}`).toBe(0);
    const entries = await listArchive(dir);
    expect(entries).toContain('index.html');
    expect(entries).toContain('src/');
    expect(entries).toContain('src/app.js');
    // 排除项真的生效（实测发现：带 ./ 前缀时一条都匹配不上，node_modules 会混进归档）
    expect(entries.filter((e) => e.startsWith('node_modules'))).toEqual([]);
    // dist 要保留（下一轮在它上面改），渲染出的大视频不要
    expect(entries).toContain('dist/bundle.js');
    expect(entries.filter((e) => e.endsWith('.mp4'))).toEqual([]);
    expect(entries.filter((e) => e.startsWith('.git/'))).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });

  it('tar 真失败时返回非 0（不能被吞）：归档路径不可写', { timeout: T }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fcloud-pack-'));
    // 归档写到不存在的子目录 → tar 打不开输出文件 → 非 0，且 stderr 有内容
    const res = await shell(dir, sourceArchiveCommand('no-such-dir/out.tgz', sourceArchiveExcludes()));
    expect(res.code).not.toBe(0);
    expect(res.stderr).not.toBe('');
    await rm(dir, { recursive: true, force: true });
  });

  it('不是自己拥有的目录也照打不误（只列第一层、不含 `.` 自身）', { timeout: T }, async () => {
    // 这条对应 issue #32 的根因：归档里不能有 `.` 这一条（否则非 root 解压时会去还原目录元数据）
    const { code, dir, stderr } = await packWorktree(async (d) => {
      await writeFile(join(d, 'a.txt'), 'a');
    });
    expect(code, `stderr=${stderr}`).toBe(0);
    const entries = await listArchive(dir);
    expect(entries).toContain('a.txt');
    expect(entries).not.toContain('.');
    expect(entries).not.toContain('./');
    await rm(dir, { recursive: true, force: true });
  });
});
