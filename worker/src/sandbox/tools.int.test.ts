// 工具层对着真 Docker 沙箱跑一遍：确认每个工具在真实容器里的行为（含 grep 的 rg→grep 回退）。
import { describe, expect, it } from 'vitest';
import { DockerSandboxDriver } from './docker.js';
import { editFileTool, execTool, grepTool, listDirTool, readFileTool, writeFileTool } from '../tools/index.js';

const IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'node:22-bookworm';
const runnable = process.env.SANDBOX_INT_TEST === '1';

describe.runIf(runnable)('工具在真 Docker 沙箱里', () => {
  const driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-tools' });

  it('write/read/edit/list_dir/grep/exec 都能用，grep 在没有 rg 时回退到 grep -rn', async () => {
    const sandbox = await driver.create({ taskId: 'tools-1', profile: 'build' });
    try {
      // 写文件（父目录自动创建）
      const w = await writeFileTool.run({ path: 'dist/index.html', content: '<link href="./a.css">\nABC\nabc\n' }, { sandbox });
      expect(w.ok).toBe(true);

      // 读文件
      const r = await readFileTool.run({ path: '/workspace/dist/index.html' }, { sandbox });
      const readData = JSON.parse(r.content);
      expect(readData.content).toContain('ABC');
      expect(readData.offset).toBe(0);

      // 编辑（唯一匹配）
      const e = await editFileTool.run({ path: 'dist/index.html', old_string: 'ABC', new_string: 'XYZ' }, { sandbox });
      expect(e.ok).toBe(true);
      expect(JSON.parse((await readFileTool.run({ path: 'dist/index.html' }, { sandbox })).content).content).toContain('XYZ');

      // 列目录
      const l = await listDirTool.run({ path: 'dist' }, { sandbox });
      expect(l.ok).toBe(true);
      expect(JSON.parse(l.content).entries.join('\n')).toContain('index.html');

      // grep（node:22-bookworm 里没有 rg，必须回退到 grep -rn）
      const g = await grepTool.run({ pattern: 'XYZ', path: 'dist' }, { sandbox });
      expect(g.ok).toBe(true);
      const gd = JSON.parse(g.content);
      expect(gd.results.length).toBeGreaterThan(0);
      expect(gd.results[0]).toMatchObject({ line: 2, text: 'XYZ' });

      // exec
      const x = await execTool.run({ cmd: 'node -v' }, { sandbox });
      expect(x.ok).toBe(true);
      expect(JSON.parse(x.content).stdout.trim()).toMatch(/^v22\./);

      // 越界：真容器里也拒绝（不触达沙箱）
      const bad = await readFileTool.run({ path: '/etc/passwd' }, { sandbox });
      expect(bad.ok).toBe(false);
    } finally {
      await sandbox.destroy();
    }
    expect(await driver.countContainers()).toBe(0);
  }, 180_000);
});
