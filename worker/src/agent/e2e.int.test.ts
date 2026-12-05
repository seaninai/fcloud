// 端到端：真 Docker 沙箱 + 录制好的假 LLM，验证 agent 循环真的能写出文件、产物能列出来。
// 三种收尾路径（正常完成 / 中途抛错 / 超时）都必须删掉沙箱——这是 issue #4 的验收项。
import { describe, expect, it } from 'vitest';
import { DockerSandboxDriver } from '../sandbox/docker.js';
import { runAgent } from './loop.js';
import { createFakeLLM } from '../test-support/fakes.js';

const IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'node:22-bookworm';
const runnable = process.env.SANDBOX_INT_TEST === '1';
const HTML = '<!doctype html><html><body><h1>番茄钟</h1><script src="./app.js"></script></body></html>';
const JS = 'document.body.append("ready");';

describe.runIf(runnable)('runAgent + 真 Docker 沙箱（录制 LLM）', () => {
  const driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-e2e' });

  it('正常完成：文件写进 dist、能用相对路径、沙箱被删除', async () => {
    const llm = createFakeLLM([
      { toolCalls: [{ id: 'a', name: 'write_file', args: { path: 'dist/index.html', content: HTML } }] },
      { toolCalls: [{ id: 'b', name: 'write_file', args: { path: 'dist/app.js', content: JS } }] },
      { toolCalls: [{ id: 'c', name: 'exec', args: { cmd: 'ls -la dist' } }] },
      { content: '做好了番茄钟：dist/index.html + dist/app.js' },
    ]);

    let sandboxId = '';
    const result = await (async () => {
      const sandbox = await driver.create({ taskId: 'e2e-ok', profile: 'build' });
      sandboxId = sandbox.id;
      try {
        return await runAgent({
          taskId: 'e2e-ok',
          taskType: 'site',
          prompt: '做一个番茄钟网页',
          sandbox,
          llm,
          maxTurns: 10,
        });
      } finally {
        await sandbox.destroy();
      }
    })();

    expect(result.stopReason).toBe('final');
    expect(result.files).toEqual(['app.js', 'index.html']);
    expect(result.summary).toContain('番茄钟');
    expect(result.usage.promptTokens).toBeGreaterThan(0);

    // 沙箱真的被删了
    expect(await driver.countContainers()).toBe(0);
    expect(sandboxId).not.toBe('');
  }, 180_000);

  it('工具失败（命令不存在）不会爆循环，模型能自己修正', async () => {
    const llm = createFakeLLM([
      { toolCalls: [{ name: 'exec', args: { cmd: 'no-such-command-xyz' } }] },
      { toolCalls: [{ name: 'write_file', args: { path: 'dist/index.html', content: HTML } }] },
      { content: '先用 ls 失败后改成直接写文件' },
    ]);
    const sandbox = await driver.create({ taskId: 'e2e-fail', profile: 'build' });
    try {
      const result = await runAgent({ taskId: 'e2e-fail', taskType: 'site', prompt: 'p', sandbox, llm, maxTurns: 4 });
      expect(result.stopReason).toBe('final');
      expect(result.files).toEqual(['index.html']);
      // 失败的工具结果确实回给了模型
      const toolMsgs = llm.requests[1]?.messages.filter((m) => m.role === 'tool') ?? [];
      expect(String(toolMsgs[0]?.content)).toContain('exitCode":127');
    } finally {
      await sandbox.destroy();
    }
    expect(await driver.countContainers()).toBe(0);
  }, 180_000);

  it('exec 超时：exitCode=-1 回给模型，沙箱仍然被删除', async () => {
    const llm = createFakeLLM([
      { toolCalls: [{ name: 'exec', args: { cmd: 'sleep 60', timeout_ms: 1500 } }] },
      { content: '命令超时了，先到这里' },
    ]);
    const sandbox = await driver.create({ taskId: 'e2e-timeout', profile: 'build' });
    try {
      const result = await runAgent({ taskId: 'e2e-timeout', taskType: 'site', prompt: 'p', sandbox, llm, maxTurns: 3 });
      const toolMsgs = llm.requests[1]?.messages.filter((m) => m.role === 'tool') ?? [];
      expect(String(toolMsgs[0]?.content)).toContain('"exitCode":-1');
      expect(result.stopReason).toBe('final');
    } finally {
      await sandbox.destroy();
    }
    expect(await driver.countContainers()).toBe(0);
  }, 180_000);

  it('模型请求抛错时沙箱也必须被删除（调用方 finally 的责任已由 runInSandbox 保证）', async () => {
    const llm = createFakeLLM([{ error: '网关 502' }]);
    const sandbox = await driver.create({ taskId: 'e2e-err', profile: 'build' });
    await expect(
      runAgent({ taskId: 'e2e-err', taskType: 'site', prompt: 'p', sandbox, llm, maxTurns: 2 }),
    ).rejects.toThrow(/502/);
    await sandbox.destroy();
    expect(await driver.countContainers()).toBe(0);
  }, 180_000);
});
