// 验收「worker 执行中被 kill → 重启后任务被重新执行」（issue #5 第三条验收）。
//
// 做法：脚本自己 spawn 一个 worker（只记录它自己的 PID，绝不按进程名批量杀），
// 等任务进入 running 后硬杀这个 PID 的**整棵进程树**，确认消息回到队列 ready（未 ack），
// 再重新起一个 worker，确认任务最终 done。
//
// 关键点（上一版踩过的坑）：
// - spawn 用了 shell:true，w1.pid 是 cmd.exe 的 PID，只杀它会留下 npx/node 子进程（unack 一直是 2）；
//   所以用 `taskkill /PID <pid> /T /F`，/T 会递归杀整棵树。
// - worker 死掉后 RabbitMQ 要等心跳超时才把 unacked 退回 ready，4 秒远远不够：
//   轮询最多 30 秒，并把 ready / unacknowledged 一起打出来。
// - 每次 kill 前后都打印 RabbitMQ 的 connections / consumers 数，用于确认「确实断开了」。
//
//   node worker/scripts/kill-check.mjs
import { spawn, execSync } from 'node:child_process';
import { seedTask, publishTask, waitForTerminal } from './e2e-queue.mjs';
import mysql from 'mysql2/promise';
import amqplib from 'amqplib';

const MYSQL_URL = 'mysql://fcloud:fcloud@127.0.0.1:3306/fcloud';
const AMQP_URL = 'amqp://fcloud:fcloud@127.0.0.1:5672';

/**
 * RabbitMQ 队列状态（ready / unacked）与连接数。
 * checkQueue 只能拿到 ready，unacked 要靠 management API（dev compose 开了 15672）；
 * 拿不到就返回 null，日志里注明「统计不可用」，不假装有数。
 */
const brokerStats = async () => {
  try {
    const auth = Buffer.from('fcloud:fcloud').toString('base64');
    const [connRes, chanRes, qRes] = await Promise.all([
      fetch('http://127.0.0.1:15672/api/connections', { headers: { authorization: `Basic ${auth}` } }),
      fetch('http://127.0.0.1:15672/api/channels', { headers: { authorization: `Basic ${auth}` } }),
      fetch('http://127.0.0.1:15672/api/queues/%2F/fcloud.tasks', { headers: { authorization: `Basic ${auth}` } }),
    ]);
    if (!connRes.ok || !chanRes.ok) return null;
    const conns = await connRes.json();
    const chans = await chanRes.json();
    const queue = qRes.ok ? await qRes.json() : null;
    return {
      connections: conns.length,
      channels: chans.length,
      consumers: chans.reduce((n, ch) => n + (ch.consumers ?? 0), 0),
      ready: queue?.messages_ready ?? null,
      unacked: queue?.messages_unacknowledged ?? null,
    };
  } catch {
    return null;
  }
};

/** 队列 ready（兜底：management API 不可用时用 amqp 的 checkQueue）。 */
const readyCount = async () => {
  const c = await amqplib.connect(AMQP_URL);
  const ch = await c.createChannel();
  const r = await ch.checkQueue('fcloud.tasks');
  await ch.close();
  await c.close();
  return r.messageCount;
};

const printStats = async (label) => {
  const b = await brokerStats();
  const ready = b?.ready ?? (await readyCount());
  console.log(
    `   [${label}] fcloud.tasks ready=${ready}` +
      (b && b.unacked !== null ? ` unacked=${b.unacked}` : ' unacked=n/a') +
      (b
        ? ` | RabbitMQ connections=${b.connections} channels=${b.channels} consumers=${b.consumers}`
        : ' | RabbitMQ 统计不可用（15672 未开）'),
  );
};

const startWorker = () => {
  const child = spawn('npx', ['tsx', 'src/main.ts'], {
    cwd: new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: true,
    env: { ...process.env },
  });
  child.stdout.on('data', (d) => process.stdout.write(`  [worker] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`  [worker!] ${d}`));
  return child;
};

/**
 * 杀整棵进程树。/T 递归子进程，/F 强制。
 * 只针对自己 spawn 出来的 PID，不按进程名批量杀。
 */
const killTree = (pid) => {
  try {
    execSync(`taskkill /PID ${Number(pid)} /T /F`, { stdio: 'ignore' });
  } catch {
    /* 进程已经退出时会返回非零，忽略 */
  }
};

/** 轮询等 ready > 0（RabbitMQ 心跳超时才释放 unacked，最多等 maxMs）。 */
const waitForReady = async (maxMs = 30_000) => {
  const started = Date.now();
  let last = 0;
  while (Date.now() - started < maxMs) {
    const b = await brokerStats();
    last = b?.ready ?? (await readyCount());
    if (last > 0) return { ready: last, waitedMs: Date.now() - started };
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ready: last, waitedMs: Date.now() - started };
};

const main = async () => {
  const seeded = await seedTask({ prompt: 'kill 重投测试' });

  console.log('1) 起第一个 worker');
  await printStats('kill 前');
  const w1 = startWorker();
  await new Promise((r) => setTimeout(r, 6000));
  await printStats('worker 已起');
  await publishTask({ taskId: seeded.taskId });
  console.log(`   已投递 ${seeded.taskId}`);

  // 等它进入 running
  const conn = await mysql.createConnection(MYSQL_URL);
  let status = 'queued';
  for (let i = 0; i < 60; i++) {
    const [rows] = await conn.query('SELECT status FROM tasks WHERE id = ?', [seeded.taskId]);
    status = rows[0]?.status;
    if (status === 'running') break;
    await new Promise((r) => setTimeout(r, 500));
  }
  await conn.end();
  await printStats('任务 running');
  console.log(`   任务状态：${status}（期望 running）`);

  console.log(`2) 硬杀第一个 worker 的整棵进程树（PID ${w1.pid}）`);
  killTree(w1.pid);
  // broker 要等心跳超时才把死连接的 unacked 退回 ready（心跳 30s → 最坏约 60~90s）。
  const released = await waitForReady(120_000);
  await printStats(`杀后 ${Math.round(released.waitedMs / 1000)}s`);
  console.log(`3) fcloud.tasks 回到 ready：${released.ready}（>0 = 消息没被 ack，已回到队列）`);

  console.log('4) 起第二个 worker，等它重新执行');
  const w2 = startWorker();
  const row = await waitForTerminal(seeded.taskId, 300_000);
  console.log(`   终态：${row.status}`);
  await printStats('第二个 worker 处理完');
  killTree(w2.pid);

  const ok = status === 'running' && released.ready > 0 && row.status === 'done';
  console.log(ok ? 'PASS：kill 后任务被重新执行到 done' : 'FAIL');
  process.exitCode = ok ? 0 : 1;
};

main().catch((e) => {
  console.error(`kill-check 失败：${e.message}`);
  process.exitCode = 1;
});
