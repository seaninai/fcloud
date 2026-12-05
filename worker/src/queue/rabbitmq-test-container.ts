// 集成测试用的真 RabbitMQ 容器（issue #101 / #109 共用）。
//
// 抽出来是因为两个 int 测试都要「起一个专用 broker、查 consumers、重启、清理」，
// 而且里面有一段 Windows + Docker Desktop 的踩坑记录（见 startBroker 的注释），
// 复制两份迟早会只修一份。
//
// 默认跳过：只有 QUEUE_INT_TEST=1 时由各个 *.int.test.ts 自己调用。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface RabbitContainerOptions {
  /** 容器名（带自己的前缀，例如 fcloud-r101-rabbitmq，避免和 fcloud-dev / 别人起的撞）。 */
  container: string;
  /** 宿主机端口（每个测试用不同端口，能并行跑）。 */
  port: number;
  /** 镜像，默认和线上一致的大版本。 */
  image?: string;
}

export interface QueueStats {
  ready: number;
  unacked: number;
  consumers: number;
}

export function rabbitContainer(opts: RabbitContainerOptions) {
  const container = opts.container;
  const image = opts.image ?? 'rabbitmq:4.1-alpine';
  /**
   * 数据卷名**每次运行都不同**。
   *
   * 为什么不用固定名：Docker Desktop（Windows）上，删掉同名卷后立刻用同名再建，
   * 新卷会继承旧卷的元数据 —— 包括 root 所有的 `.erlang.cookie`，
   * 容器启动就 `eacces` 然后 Exited(1)。手动跑时中间有几秒人操作间隔、不会撞上；
   * 自动化里必须换个从没用过的名字。前缀统一，stop() 按名字删，不会越攒越多。
   */
  const volume = `${container}-data-${process.pid}-${Date.now()}`;
  const url = `amqp://fcloud:fcloud@127.0.0.1:${opts.port}`;

  /** 跑 docker 命令；失败时把 stderr 包进错误，便于定位。 */
  async function docker(args: string[]): Promise<string> {
    try {
      const { stdout } = await run('docker', args, { maxBuffer: 10 * 1024 * 1024 });
      return stdout;
    } catch (e) {
      const err = e as { stderr?: string; message?: string };
      throw new Error(`docker ${args.join(' ')} 失败：${err.stderr ?? err.message ?? ''}`);
    }
  }

  /**
   * 等 broker 真正可用。
   *
   * 不用 `rabbitmqctl list_queues -q`：RabbitMQ 4.1 的 `-q` 会一直等到 60 秒超时（实测），
   * 于是「等就绪」永远失败。改用不带 `-q` 的 list_queues，broker 起来后会立刻返回。
   */
  async function waitReady(timeoutMs = 120_000): Promise<void> {
    const started = Date.now();
    let lastError = '';
    while (Date.now() - started < timeoutMs) {
      try {
        const out = await docker(['exec', container, 'rabbitmqctl', 'list_queues', 'name']);
        if (out.includes('Listing queues') || out.trim() === '') return;
        lastError = `输出不含 Listing：${JSON.stringify(out.slice(0, 120))}`;
      } catch (e) {
        lastError = (e as Error).message.slice(0, 300);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    const status = await docker(['ps', '-a', '--filter', `name=${container}`, '--format', '{{.Status}}']).catch(() => '?');
    throw new Error(`RabbitMQ 在 ${timeoutMs}ms 内没就绪（容器状态：${status.trim() || '无'}；最后错误：${lastError}）`);
  }

  /** 起一个全新容器；已有健康容器就复用（见下面对 Windows 的说明）。 */
  async function start(): Promise<void> {
    // 优先复用已经跑着的容器：Windows 上 `docker rm -v` 后紧接着 `docker run`
    // 会偶发复用「正在删除」的卷，容器读到 root 所有的 .erlang.cookie 后 Exited(1)。
    // 让人先手动起好、或在 Linux CI 上跑，都能稳定工作。
    const existing = await docker(['ps', '--filter', `name=^${container}$`, '--format', '{{.Status}}']).catch(() => '');
    if (existing.trim().startsWith('Up')) {
      await waitReady();
      return;
    }
    await docker(['rm', '-f', '-v', container]).catch(() => undefined);
    await docker(['volume', 'rm', volume]).catch(() => undefined);
    // Windows 上删除是异步落到守护进程的：等容器和卷真的消失（最多 15 秒）
    for (let i = 0; i < 30; i++) {
      const containers = await docker(['ps', '-a', '--filter', `name=^${container}$`, '--format', '{{.Names}}']).catch(() => '');
      const volumes = await docker(['volume', 'ls', '--filter', `name=^${volume}$`, '--format', '{{.Name}}']).catch(() => '');
      if (containers.trim() === '' && volumes.trim() === '') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    await docker([
      'run', '-d', '--name', container,
      '-e', 'RABBITMQ_DEFAULT_USER=fcloud',
      '-e', 'RABBITMQ_DEFAULT_PASS=fcloud',
      '-v', `${volume}:/var/lib/rabbitmq`,
      '-p', `127.0.0.1:${opts.port}:5672`,
      image,
    ]);
    await waitReady();
  }

  /** 删容器与卷（KEEP=1 时保留，便于排查）。 */
  async function stop(): Promise<void> {
    // R101_KEEP_CONTAINER 是 #101 时用的名字，保留兼容
    if (process.env.RABBIT_INT_KEEP === '1' || process.env.R101_KEEP_CONTAINER === '1') {
      console.warn(`[int] 保留容器 ${container}（RABBIT_INT_KEEP=1）`);
      return;
    }
    await docker(['rm', '-f', '-v', container]).catch(() => undefined);
    await docker(['volume', 'rm', volume]).catch(() => undefined);
  }

  /** 两个目标队列的消费者数（真值来自 broker，不是我们的本地状态）。 */
  async function consumerCounts(): Promise<Record<string, number>> {
    const out = await docker(['exec', container, 'rabbitmqctl', 'list_queues', 'name', 'consumers']);
    const counts: Record<string, number> = {};
    for (const line of out.split('\n')) {
      const [name, n] = line.trim().split(/\s+/);
      // 跳过命令行说明行（"Timeout: 60.0 seconds ..." / "Listing queues for vhost / ..."）
      if (!name || name.includes(':') || name.startsWith('Listing')) continue;
      counts[name] = Number(n ?? 0);
    }
    return counts;
  }

  /** ready / unacked / consumers（issue #109：验证「未 ack 的消息回到 ready」）。 */
  async function queueStats(): Promise<Record<string, QueueStats>> {
    const out = await docker([
      'exec', container, 'rabbitmqctl', 'list_queues',
      'name', 'messages_ready', 'messages_unacknowledged', 'consumers',
    ]);
    const stats: Record<string, QueueStats> = {};
    for (const line of out.split('\n')) {
      const [name, ready, unacked, consumers] = line.trim().split(/\s+/);
      if (!name || name.includes(':') || name.startsWith('Listing')) continue;
      stats[name] = { ready: Number(ready ?? 0), unacked: Number(unacked ?? 0), consumers: Number(consumers ?? 0) };
    }
    return stats;
  }

  return { container, url, start, stop, docker, consumerCounts, queueStats, waitReady };
}
