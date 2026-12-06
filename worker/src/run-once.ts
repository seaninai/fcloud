// 本地一次性跑通：不经过队列，直接 建沙箱 → 跑 agent → 打印 dist 文件列表 → 销毁沙箱。
// 用法：npm run -w worker run-once -- "做一个番茄钟网页"
//
// 配置从环境变量读（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL / SANDBOX_IMAGE ...），
// 也可以放在仓库根的 .env 里（.env 已在 .gitignore，不会进库）。
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isOfficeTaskType, type TaskType } from '@fcloud/shared';
import { loadDotEnv } from './env.js';
import { loadConfig } from './config.js';
import { runAgent } from './agent/loop.js';
import { createOpenAICompatClient } from './llm/openai.js';
import { DockerSandboxDriver } from './sandbox/docker.js';
import type { ProgressEvent } from '@fcloud/shared';

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) loadDotEnv(envFile);

/**
 * 解析 `--type <任务类型>`，其余参数拼成 prompt。
 *
 * 之前这里把 taskType 固定成 `'site'`，于是跑 docx 题目时用的是**站点提示词** ——
 * 模型会去写网页、用 chromium 探测布局，测出来的 token 与轮数完全不是 Word 任务的形态
 * （issue #135 的第一次基线就是这么白跑的）。
 */
const TASK_TYPES: TaskType[] = ['site', 'slides', 'docx', 'xlsx', 'video', 'review'];

function parseArgs(argv: string[]): { type: TaskType; prompt: string } {
  let type: TaskType = 'site';
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--type') {
      const value = argv[i + 1] as TaskType | undefined;
      if (!value || !TASK_TYPES.includes(value)) {
        console.error(`--type 只能是 ${TASK_TYPES.join(' / ')}（收到：${value ?? '(空)'}）`);
        process.exit(2);
      }
      type = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--type=')) {
      const value = arg.slice('--type='.length) as TaskType;
      if (!TASK_TYPES.includes(value)) {
        console.error(`--type 只能是 ${TASK_TYPES.join(' / ')}（收到：${value}）`);
        process.exit(2);
      }
      type = value;
      continue;
    }
    rest.push(arg);
  }
  return { type, prompt: rest.join(' ').trim() };
}

const { type: taskType, prompt } = parseArgs(process.argv.slice(2));
if (prompt === '') {
  console.error('用法：npm run -w worker run-once -- [--type site|slides|docx|xlsx|video|review] "做一个番茄钟网页"');
  process.exit(2);
}

let cfg: ReturnType<typeof loadConfig>;
try {
  cfg = loadConfig();
} catch (e) {
  console.error(`配置错误：${(e as Error).message}`);
  console.error('把 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL 写进仓库根的 .env（.gitignore 已忽略），或导出为环境变量。');
  process.exit(2);
}
const startedAt = Date.now();
const taskId = `runonce-${startedAt}`;

const driver = new DockerSandboxDriver({
  image: cfg.sandbox.image,
  user: cfg.sandbox.user,
  maxContainers: cfg.sandbox.maxContainers,
});
const llm = createOpenAICompatClient({
  baseUrl: cfg.llm.baseUrl,
  apiKey: cfg.llm.apiKey,
  model: cfg.llm.model,
  maxOutputTokens: cfg.llm.maxOutputTokens,
});

let sandboxId = '';
const printEvent = (event: ProgressEvent): void => {
  if (event.kind === 'tool') {
    const d = event.data as { name: string; summary: string; ok: boolean; durationMs: number };
    console.log(`[${event.seq}] ${d.ok ? '✓' : '✗'} ${d.name} (${d.durationMs}ms) ${d.summary}`);
  } else if (event.kind === 'step') {
    console.log(`[${event.seq}] · ${(event.data as { title: string }).title}`);
  } else if (event.kind === 'log') {
    console.log(`[${event.seq}]   ${(event.data as { text: string }).text}`);
  }
};

const main = async (): Promise<void> => {
  console.log(`任务 ${taskId}：${prompt}`);
  console.log(`模型 ${cfg.llm.model}  沙箱镜像 ${cfg.sandbox.image}  类型 ${taskType}`);
  // docx / xlsx / slides 要用 office 规格（512Mi；slides 要跑 LibreOffice Impress），site / review 用 build（512Mi）
  const profile = isOfficeTaskType(taskType) || taskType === 'slides' ? 'office' : 'build';
  const sandbox = await driver.create({ taskId, profile });
  sandboxId = sandbox.id;
  console.log(`沙箱已创建：${sandbox.id}`);
  try {
    const result = await runAgent({
      taskId,
      taskType,
      prompt,
      sandbox,
      llm,
      maxTurns: cfg.agent.maxTurns,
      maxTokens: cfg.agent.maxTokens,
      contextWindow: cfg.context.contextWindow,
      maxOutputTokens: cfg.llm.maxOutputTokens,
      onEvent: printEvent,
    });
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log('\n--- 结果 ---');
    console.log(`停止原因：${result.stopReason}  轮数：${result.turns}`);
    console.log(`token：prompt ${result.usage.promptTokens} / completion ${result.usage.completionTokens} / cached ${result.usage.cachedTokens ?? 0}`);
    console.log(`耗时：${elapsed}s`);
    console.log(`产物目录 ${result.artifactDir}：${result.files.length} 个文件`);
    for (const f of result.files) console.log(`  ${f}`);
    console.log('\n--- 最终总结 ---');
    console.log(result.summary);
    if (result.files.length === 0) process.exitCode = 1;
  } finally {
    await sandbox.destroy();
    console.log(`\n沙箱已销毁：${sandboxId}`);
  }
};

main().catch((e: unknown) => {
  console.error(`run-once 失败：${(e as Error).message}`);
  process.exitCode = 1;
});
