#!/usr/bin/env node
// agent 评测的执行脚本：把固定题库在某个 fcloud 环境上跑一遍，输出结果文件。
//
//   node scripts/eval/run.mjs --base <URL> --cases <ids 或 all> --repeat 3 --out results/<名字>.json
//
// 流程（和网页前端走同一套公开 API，不碰数据库）：
//   建会话 → 发消息（带附件）→ 等这一轮结束（对话回合的 SSE / 任务的 SSE）→
//   有 followUp 就再发一条（followUpAttachments 可带图）→ 判 pass/fail → （可选）失败后自动回复一次「继续」→
//   记录指标 → 把结果**增量写盘**（中途 Ctrl+C 也不会丢已完成的题）→ 默认删掉本次建的会话。
//
// 关键约定：
//   - 登录：环境变量 EVAL_COOKIE。脚本不处理账号密码，也**不把 cookie 打进任何日志**。
//   - 并发：默认 2（线上每个用户的 max_running 就是 2，再多会拿到 429 TOO_MANY_RUNNING）。
//   - 提交频率：客户端令牌桶按 6 次/分钟节流（api 的 submits_per_minute 默认值），
//     否则 12 题 × repeat 3 会大面积 429。
//   - --resume：跳过结果文件里已经有 completed 记录的 `id#repeat`。
//
// 退出码：0 = 全部通过；1 = 有题执行出错或存在 fail；2 = 参数/环境错误。
import { readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, createThrottle, redactCookie, ApiError } from './lib/client.mjs';
import { judge, shouldAutoContinue, observedDeliverable, deliverableTypeOf } from './lib/verdict.mjs';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
export const CASES_PATH = join(SCRIPT_DIR, 'cases.json');
export const FIXTURES_DIR = join(SCRIPT_DIR, 'fixtures');
export const AUTO_CONTINUE_TEXT = '继续';
export const DEFAULT_CONCURRENCY = 2;
/** 单条消息（回合 + 可能的任务）等待上限：默认 25 分钟（视频渲染最久，其余远小于此）。 */
export const DEFAULT_TASK_TIMEOUT_MS = 25 * 60 * 1000;

// ---------- 参数 ----------

export function parseArgs(argv) {
  const args = {
    base: '',
    cases: 'all',
    repeat: 1,
    out: '',
    concurrency: DEFAULT_CONCURRENCY,
    autoContinue: false,
    keep: false,
    resume: false,
    timeoutMs: DEFAULT_TASK_TIMEOUT_MS,
    label: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} 需要一个值`);
      return value;
    };
    switch (arg) {
      case '--base': args.base = next(); break;
      case '--cases': args.cases = next(); break;
      case '--repeat': args.repeat = Number(next()); break;
      case '--out': args.out = next(); break;
      case '--concurrency': args.concurrency = Number(next()); break;
      case '--timeout': args.timeoutMs = Number(next()) * 1000; break;
      case '--label': args.label = next(); break;
      case '--auto-continue': args.autoContinue = true; break;
      case '--keep': args.keep = true; break;
      case '--resume': args.resume = true; break;
      case '--help': case '-h': args.help = true; break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  if (args.help) return args;
  if (!args.base) throw new Error('必须给 --base（例如 --base http://127.0.0.1:8000）');
  if (!args.out) throw new Error('必须给 --out（例如 --out results/before.json）');
  if (!Number.isInteger(args.repeat) || args.repeat < 1) throw new Error('--repeat 必须是 ≥1 的整数');
  if (!Number.isInteger(args.concurrency) || args.concurrency < 1) throw new Error('--concurrency 必须是 ≥1 的整数');
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) throw new Error('--timeout 必须是正的秒数');
  return args;
}

// ---------- 题库 ----------

/** 读题库并按 `--cases` 过滤（支持 `all` 与逗号分隔的 id 列表）。 */
export async function loadCases(casesArg, path = CASES_PATH) {
  const raw = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${path} 里没有任何题目`);
  for (const item of raw) {
    if (typeof item?.id !== 'string' || typeof item?.prompt !== 'string' || typeof item?.category !== 'string') {
      throw new Error(`${path} 的题目缺 id / prompt / category：${JSON.stringify(item).slice(0, 120)}`);
    }
  }
  const ids = new Set(raw.map((item) => item.id));
  if (ids.size !== raw.length) throw new Error(`${path} 里有重复的 id`);
  if (casesArg === 'all' || casesArg === '*') return raw;
  const wanted = casesArg.split(',').map((id) => id.trim()).filter(Boolean);
  const missing = wanted.filter((id) => !ids.has(id));
  if (missing.length) throw new Error(`题库里没有这些 id：${missing.join('、')}`);
  return raw.filter((item) => wanted.includes(item.id));
}

/** 读题库里的附件（相对 scripts/eval/fixtures/）。返回 { name, body, contentType, size }。 */
export async function loadFixture(name) {
  const path = join(FIXTURES_DIR, name);
  const body = await readFile(path);
  const info = await stat(path);
  return { name, body, size: info.size, contentType: contentTypeOf(name) };
}

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.pdf': 'application/pdf',
};

export function contentTypeOf(name) {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  return MIME[name.slice(dot).toLowerCase()] ?? 'application/octet-stream';
}

// ---------- 结果文件 ----------

/**
 * 结果文件形状（compare.mjs 只认这里）：
 *
 * {
 *   version: 1,
 *   label, base, startedAt, finishedAt, repeat, concurrency, autoContinue,
 *   cases: [{ id, category, prompt, expect }],
 *   runs: [{
 *     key: "<id>#<repeat>", caseId, category, repeat, status: 'completed'|'failed',
 *     build, taskStatus, deliverableType, url, screenshots, reply,
 *     durationMs, turns, toolCalls, tokensIn, tokensOut, autoContinue: {used, times},
 *     pass, reasons, conversationId, taskIds
 *   }],
 *   summary: { completed, failed, pass, fail, runs }
 * }
 */
export function emptyResult(args, cases) {
  return {
    version: 1,
    label: args.label || '',
    base: args.base,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    repeat: args.repeat,
    concurrency: args.concurrency,
    autoContinue: args.autoContinue,
    cases: cases.map((item) => ({
      id: item.id, category: item.category, prompt: item.prompt, expect: item.expect ?? {},
    })),
    runs: [],
    summary: { completed: 0, failed: 0, pass: 0, fail: 0, runs: 0 },
  };
}

/** 重算 summary（纯函数，便于测试）。 */
export function summarize(runs) {
  const completed = runs.filter((run) => run.status === 'completed');
  return {
    completed: completed.length,
    failed: runs.filter((run) => run.status === 'failed').length,
    pass: completed.filter((run) => run.pass).length,
    fail: completed.filter((run) => !run.pass).length,
    runs: runs.length,
  };
}

/** --resume 用：已经完成的 `id#repeat` 集合。 */
export function completedKeys(result) {
  return new Set((result?.runs ?? []).filter((run) => run.status === 'completed').map((run) => run.key));
}

async function readResultIfExists(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

let writeQueue = Promise.resolve();
let tmpSeq = 0;

async function writeResult(path, result) {
  const runWrite = async () => {
    const abs = resolve(path);
    await mkdir(dirname(abs), { recursive: true });
    result.summary = summarize(result.runs);
    result.finishedAt = new Date().toISOString();
    const tmp = `${abs}.${process.pid}.${++tmpSeq}.tmp`;
    await writeFile(tmp, `${JSON.stringify(result, null, 2)}\n`);
    await rename(tmp, abs);
  };
  const next = writeQueue.then(runWrite, runWrite);
  writeQueue = next.catch(() => {});
  return next;
}

// ---------- 单次运行 ----------

/**
 * 把题库里的附件名逐个上传，拿到 uploadId（保持题库里的顺序）。
 *
 * 第一条消息和 followUp 都走它：一次评测里每种附件都得重新传一次 ——
 * uploadId 绑用户，发消息时随 uploadIds 一起提交。
 */
async function uploadAttachments(client, names) {
  const uploadIds = [];
  for (const name of names ?? []) {
    const file = await loadFixture(name);
    uploadIds.push(await client.upload(file));
  }
  return uploadIds;
}

/**
 * 跑一道题的一次 repeat。返回 run 记录（不写盘）。
 *
 * 这里**不吞异常**之外的东西：任何网络 / 超时问题都变成 `status: 'failed'` 的记录，
 * 让整轮评测继续 —— 一道题炸了不该让剩下 11 题全停。
 */
export async function runOnce(opts) {
  const {
    client, item, repeat, conversation, throttle, timeoutMs, autoContinue, log,
  } = opts;
  const started = Date.now();
  const run = {
    key: `${item.id}#${repeat}`,
    caseId: item.id,
    category: item.category,
    repeat,
    status: 'completed',
    build: false,
    firstBuild: false,
    taskStatus: null,
    deliverableType: null,
    url: null,
    screenshots: [],
    reply: '',
    summary: '',
    durationMs: null,
    turns: null,
    toolCalls: null,
    tokensIn: null,
    tokensOut: null,
    autoContinue: { used: false, times: 0 },
    pass: false,
    reasons: [],
    conversationId: null,
    taskIds: [],
  };

  try {
    // 1. 附件：逐条路径换成 uploadId（每道题每次都要重新传：uploadId 绑用户与一条消息）
    const uploadIds = await uploadAttachments(client, item.attachments);

    // 2. 这道题用独立的会话：题与题之间的上下文（尤其是记忆 / 历史）会互相污染
    const conv = conversation ?? await client.createConversation(`eval ${item.id} #${repeat}`);
    run.conversationId = conv.id;

    // 3. 第一条消息 → 等这一轮结束
    await throttle.acquire();
    const first = await client.sendMessage(conv.id, { text: item.prompt, uploadIds });
    const firstOutcome = await waitForTurnOrTask({ client, conversationId: conv.id, payload: first, timeoutMs });
    run.firstBuild = firstOutcome.build;
    adopt(run, firstOutcome);

    // followUp 的判定：第一条消息如果建了任务，就等任务结束再说第二句；
    // 这里 waitForTurnOrTask 已经等完了，可以直接发。
    // followUpAttachments（2026-12）：追问也能带图 —— 多轮连续传图（第 1 轮发要求图、
    // 第 2 轮发模板图）必须让模型同时看到两张，靠这个字段跑评测。
    if (item.followUp) {
      const followUpUploadIds = await uploadAttachments(client, item.followUpAttachments);
      await throttle.acquire();
      const second = await client.sendMessage(conv.id, {
        text: item.followUp,
        ...(followUpUploadIds.length ? { uploadIds: followUpUploadIds } : {}),
      });
      const secondOutcome = await waitForTurnOrTask({ client, conversationId: conv.id, payload: second, timeoutMs });
      adopt(run, secondOutcome, { append: true });
    }

    // 4. 自动「继续」：只在失败 / 没建任务时补一句，且单独记次数
    if (shouldAutoContinue(run, item.expect, autoContinue)) {
      run.autoContinue.used = true;
      await throttle.acquire();
      try {
        const retry = await client.sendMessage(conv.id, { text: AUTO_CONTINUE_TEXT });
        const outcome = await waitForTurnOrTask({ client, conversationId: conv.id, payload: retry, timeoutMs });
        run.autoContinue.times += 1;
        adopt(run, outcome, { append: true });
      } catch (error) {
        // 「继续」失败（比如又撞上 429）不该把整道题判成执行失败：记下来，按当前观测判。
        log?.warn?.(`${run.key} 自动继续失败：${error?.message ?? error}`);
        run.autoContinue.times += 1;
      }
    }

    // 5. 补齐指标：token / 耗时优先用 metrics，缺了回落到任务对象
    if (run.taskIds.length) {
      const lastTaskId = run.taskIds[run.taskIds.length - 1];
      const [task, metrics] = await Promise.all([
        client.task(lastTaskId).catch(() => null),
        client.taskMetrics(lastTaskId).catch(() => null),
      ]);
      if (task) {
        run.taskStatus = task.status;
        run.url = task.url ?? run.url;
        run.deliverableType = run.url ? deliverableTypeOf(run.url) : run.deliverableType;
      }
      if (metrics) {
        run.turns = metrics.turns;
        run.toolCalls = metrics.toolCalls;
        run.tokensIn = metrics.tokensIn;
        run.tokensOut = metrics.tokensOut;
        run.screenshots = metrics.verify?.screenshots ?? run.screenshots;
        run.durationMs = metrics.durationMs ?? run.durationMs;
        run.checks = metrics.verify?.checks ?? [];
        if (typeof metrics.verify?.summary === 'string' && metrics.verify.summary) {
          run.summary = metrics.verify.summary;
        }
      } else if (task) {
        run.tokensIn = task.tokensIn;
        run.tokensOut = task.tokensOut;
        run.durationMs = durationBetween(task.startedAt, task.finishedAt);
      }
    }
  } catch (error) {
    run.status = 'failed';
    run.error = error instanceof ApiError ? `${error.status ? `[${error.status}] ` : ''}${error.message}` : String(error?.message ?? error);
    log?.warn?.(`${run.key} 执行出错：${run.error}`);
  }

  if (run.status === 'completed') {
    const verdict = judge(run, item.expect);
    run.pass = verdict.pass;
    run.reasons = verdict.reasons;
    // 成品类型用与判定同一个口径：没建任务就是 none，建了但推不出来就是 unknown。
    run.deliverableType = observedDeliverable(run);
  }
  if (run.durationMs === null) run.durationMs = Date.now() - started;
  return run;
}

/**
 * 把一个 202 响应等成「这一轮结束」的事实。
 *
 * 两条路径：
 *   - 带 `turn`：对话回合。订阅 `/api/turns/:id/events` 到 done；
 *     done 里 `taskId` 非 null → 模型调了 build，已建任务，再订阅任务到终态。
 *   - 带 `task`：直接建任务（题库里的题都不传 taskType，所以这条只是兜底 / 兼容）。
 */
export async function waitForTurnOrTask({ client, conversationId, payload, timeoutMs }) {
  const outcome = { build: false, taskId: null, reply: '', taskStatus: null, url: null, screenshots: [] };
  let taskId = payload?.task?.id ?? null;
  let turnDone = null;

  if (payload?.turn?.id) {
    const events = await client.waitTurn(payload.turn.id, conversationId, timeoutMs);
    turnDone = events.filter((event) => event?.kind === 'done').at(-1)?.data ?? null;
    outcome.reply = events
      .filter((event) => event?.kind === 'text')
      .map((event) => event?.data?.delta ?? '')
      .join('');
    if (typeof turnDone?.taskId === 'string' && turnDone.taskId !== '') {
      taskId = turnDone.taskId;
      outcome.build = true;
    }
    if (turnDone?.status === 'failed') {
      // 对话回合本身失败（模型配置缺失 / 输出为空）：当作「没建任务 + 有错误」，交给 judge 判。
      outcome.turnError = turnDone.error ?? '对话回合失败';
    }
  }

  if (taskId) {
    outcome.taskId = taskId;
    // 任务可能已经结束（回合 done 时任务可能早就 done 了）：先读一次状态，再决定要不要订阅。
    const task = await client.task(taskId).catch(() => null);
    if (task && isTerminal(task.status)) {
      outcome.taskStatus = task.status;
      outcome.url = task.url;
    } else {
      await client.waitTask(taskId, timeoutMs).catch(() => undefined);
      const finished = await client.task(taskId).catch(() => null);
      if (finished) {
        outcome.taskStatus = finished.status;
        outcome.url = finished.url;
      }
    }
  }

  if (payload?.task && !outcome.taskStatus) {
    const finished = await client.task(payload.task.id).catch(() => null);
    if (finished) {
      outcome.taskStatus = finished.status;
      outcome.url = finished.url;
    }
  }

  return outcome;
}

/** 终态集合（与 CONTRACTS §2 一致）。 */
export function isTerminal(status) {
  return status === 'done' || status === 'failed' || status === 'canceled';
}

function durationBetween(startedAt, finishedAt) {
  if (!startedAt || !finishedAt) return null;
  const a = Date.parse(startedAt);
  const b = Date.parse(finishedAt);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.max(0, b - a);
}

/** 把一次轮次的结果合并进 run（append=true 时保留第一条的回复、取最后一条的终态）。 */
function adopt(run, outcome, { append = false } = {}) {
  if (!append) {
    run.reply = outcome.reply || run.reply;
    run.url = outcome.url ?? run.url;
    run.deliverableType = outcome.url ? deliverableTypeOf(outcome.url) : run.deliverableType;
  } else {
    // 追问 / 继续之后：以最新一次为准，但回复文字累加（对比时看全文更有用）
    run.reply = [run.reply, outcome.reply].filter(Boolean).join('\n---\n');
    if (outcome.url) {
      run.url = outcome.url;
      run.deliverableType = deliverableTypeOf(outcome.url);
    }
  }
  if (outcome.build) run.build = true;
  if (outcome.taskId) {
    run.taskIds.push(outcome.taskId);
    run.build = true;
  }
  if (outcome.taskStatus) run.taskStatus = outcome.taskStatus;
  if (outcome.turnError && !run.error) run.error = outcome.turnError;
}

// ---------- 并发池 ----------

/**
 * 以最多 `limit` 个并发跑 `worker(item)`。
 * 自己写而不是引库：这里只有十几项、还要保证「按顺序追加到结果里」。
 */
export async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

// ---------- 主流程 ----------

/**
 * 跑一轮评测。返回 { result, exitCode }。
 *
 * 单独导出是为了测试：假服务器把 client 换掉就行，不必经过 CLI。
 */
export async function runEval(args, deps = {}) {
  const {
    log = consoleLogger(),
    client = null,
    loadCasesFn = loadCases,
    runOnceFn = runOnce,
    casesPath = CASES_PATH,
  } = deps;

  const cases = await loadCasesFn(args.cases, casesPath);
  const existing = args.resume ? await readResultIfExists(args.out) : null;
  const result = existing ?? emptyResult(args, cases);
  const done = args.resume ? completedKeys(existing) : new Set();

  const api = client ?? createClient({ base: args.base, cookie: process.env.EVAL_COOKIE ?? '', streamTimeoutMs: args.timeoutMs, log });
  const pool = createThrottle({ perMinute: 6 });

  const plan = [];
  for (const item of cases) {
    for (let repeat = 1; repeat <= args.repeat; repeat++) {
      const key = `${item.id}#${repeat}`;
      if (done.has(key)) continue;
      plan.push({ item, repeat, key });
    }
  }

  log.info(`题库 ${cases.length} 题 × repeat ${args.repeat}，待跑 ${plan.length} 个（并发 ${args.concurrency}）`);
  log.info(`目标环境 ${args.base}；cookie ${redactCookie(process.env.EVAL_COOKIE ?? '')}`);

  const conversations = [];
  try {
    await runPool(plan, args.concurrency, async ({ item, repeat }) => {
      const run = await runOnceFn({
        client: api, item, repeat, throttle: pool, timeoutMs: args.timeoutMs,
        autoContinue: args.autoContinue, log,
      });
      if (run.conversationId) conversations.push(run.conversationId);
      result.runs.push(run);
      // 增量写盘：中途 Ctrl+C 之后 --resume 还能接着用
      await writeResult(args.out, result);
      const mark = run.status === 'failed' ? '✗' : run.pass ? '✓' : '·';
      log.info(`${mark} ${run.key}（${Math.round((run.durationMs ?? 0) / 1000)}s${run.reasons.length ? `，${run.reasons.join('；')}` : ''}）`);
      return run;
    });
  } finally {
    // 清理：默认删掉本次创建的测试会话（--keep 保留）。
    // 会话已经因为出错消失时 delete 会 404，这里只 warn，不影响最终结果。
    if (!args.keep) {
      for (const id of conversations) {
        try {
          await api.deleteConversation(id);
        } catch (error) {
          log.warn(`清理会话 ${id} 失败（不影响结果）：${error?.message ?? error}`);
        }
      }
    }
    await writeResult(args.out, result);
  }

  const summary = result.summary;
  log.info(`完成：${summary.pass} 通过 / ${summary.fail} 失败 / ${summary.failed} 执行出错，结果写入 ${args.out}`);
  return {
    result,
    exitCode: summary.failed > 0 || summary.fail > 0 ? 1 : 0,
  };
}

function consoleLogger() {
  const stamp = () => new Date().toISOString().slice(11, 19);
  return {
    info: (message) => console.log(`[${stamp()}] ${message}`),
    warn: (message) => console.warn(`[${stamp()}] ${message}`),
  };
}

export const USAGE = `用法：
  node scripts/eval/run.mjs --base <URL> --out results/<名字>.json [选项]

必填：
  --base <URL>         fcloud 环境地址，例如 http://127.0.0.1:8000
  --out <path>         结果文件（JSON）。目录不存在会自动建

选项：
  --cases <ids|all>    只跑这些题（逗号分隔的 id，默认 all）
  --repeat <n>         每道题跑几次（默认 1；对比用建议 3）
  --concurrency <n>    同时最多几个任务（默认 2，与线上每用户上限一致）
  --auto-continue      失败 / 没建任务时自动回复一次「继续」，次数单独记录
  --keep               保留本次创建的测试会话（默认跑完删除）
  --resume             跳过结果文件里已完成的题（中断后继续用）
  --timeout <秒>       单条消息等待上限（默认 1500 秒）
  --label <文字>       写进结果文件的标签，例如 before / after

登录：环境变量 EVAL_COOKIE（浏览器登录后复制的 fc_sess，见 docs/EVAL.md）。
`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  (async () => {
    let args;
    try {
      args = parseArgs(process.argv.slice(2));
    } catch (error) {
      console.error(`参数错误：${error.message}\n\n${USAGE}`);
      process.exit(2);
    }
    if (args.help) {
      console.log(USAGE);
      return;
    }
    if (!process.env.EVAL_COOKIE?.trim()) {
      console.error('缺少 EVAL_COOKIE：先在浏览器登录 fcloud，从开发者工具里复制 fc_sess（见 docs/EVAL.md）。');
      process.exit(2);
    }
    try {
      const { exitCode } = await runEval(args);
      process.exitCode = exitCode;
    } catch (error) {
      console.error(error?.message ?? error);
      process.exitCode = 2;
    }
  })();
}
