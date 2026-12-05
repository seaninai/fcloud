// e2e 测试栈的启动与停止（issue #41）。
//
// 一套 e2e 需要五样东西同时在线：
//   1. 依赖服务（MySQL / Redis / RabbitMQ / S3 / files nginx）——独立 compose project
//   2. 真 api（tsx 直跑，不打包）
//   3. 真 worker（LLM_PROVIDER=fake，只在 NODE_ENV=test）
//   4. vite dev server（前端，/api 反代到 e2e 的 api）
//   5. 一个没用过的邀请码（注册用例要用）
//
// 为什么要「等真的就绪」而不是 sleep：
//   worker 没有 HTTP 端口，唯一的就绪信号是「它在 RabbitMQ 上有了消费者」。
//   这里直接查 rabbitmqctl 的 consumer 数——比盯日志字符串可靠。
//
// 外部命令约定：二进制与参数全部是字面量、shell=false；只有容器名会作为变量传入，
// 且必须先过 fcloud-e2e-sandbox-* 白名单正则。没有「拼字符串再执行」的入口。
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_URL,
  E2E,
  FAKE_LLM_DELAY_MS,
  FILES_BASE_URL,
  MYSQL_DATABASE,
  SANDBOX_CONTEXT,
  SANDBOX_IMAGE,
  SANDBOX_IMAGE_CANDIDATES,
  SANDBOX_NAME_PREFIX,
  STACK_TIMEOUT_MS,
  WEB_URL,
} from './env.js';

const here = dirname(fileURLToPath(import.meta.url));
const runtimeDir = resolve(here, '.runtime');
const runtimeFile = resolve(runtimeDir, 'stack.json');

/** Playwright 的 cwd 是 web/，compose 与 env 文件用相对路径常量即可（见 playwright.config.ts）。 */
const COMPOSE_FILE = 'e2e/docker-compose.e2e.yml';
const COMPOSE_ENV_FILE = 'e2e/.runtime/compose.env';

/** 邀请码：e2e 里直接填。max_uses 很大，连续跑多次不会被用完。 */
export const E2E_INVITE_CODE = 'E2E-INVITE-CODE';

/**
 * e2e 账号密码：每次运行随机生成，只在这一次的临时库里有效（compose down -v 重建）。
 * 不写死、不从外部读，避免在仓库里留下任何看起来像凭据的值。
 */
export const E2E_ACCOUNT_PASSWORD = `Pw-${randomUUID()}`;

/**
 * e2e 的管理员账号（「重活统计」页的 e2e 用）。
 *
 * 密码是**固定测试值**：它必须被两个独立进程读到同一个值 —— seed.ts（子进程，写库）
 * 与 Playwright worker（登录）。用 randomUUID() 时两边各生成一个不同的值，登录必然 401
 * （第一次实现就是这么挂的）。写法与 E2E_INVITE_CODE 同口径：只在这次运行临时建起来的
 * e2e 库里（compose down -v 会连库一起删），不是任何环境的凭据。
 */
export const E2E_ADMIN_EMAIL = 'e2e-admin@example.invalid';
export const E2E_ADMIN_PASSWORD = 'E2E-ADMIN-PASSWORD';

/** api 的 origin（spec 里直接用 request.get 断言 401 时用）。 */
export function getApiOrigin(): string {
  return API_URL;
}

/** 沙箱容器名白名单：只删除匹配它的容器（见 stopStack）。 */
const SANDBOX_NAME = /^fcloud-e2e-sandbox-[A-Za-z0-9_.-]+$/;

/** compose 里的本地凭据（随机生成，写进 .runtime/compose.env，不提交）。 */
interface LocalCredentials {
  mysqlPassword: string;
  rabbitPassword: string;
  s3AccessKey: string;
  s3SecretKey: string;
}

export interface StackState {
  pids: number[];
  startedAt: string;
}

const log = (message: string): void => console.log(`[e2e] ${message}`);

function token(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

/** 跑一条 docker compose 子命令（文件路径与 project 名都是字面量）。 */
function compose(args: readonly string[], what: string): string {
  const result = spawnSync(
    'docker',
    ['compose', '-p', 'fcloud-e2e', '--env-file', COMPOSE_ENV_FILE, '-f', COMPOSE_FILE, ...args],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, shell: false },
  );
  if (result.error) throw new Error(`${what} 无法执行：${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${what} 失败（exit ${result.status}）：\n${result.stderr || result.stdout}`);
  }
  return result.stdout ?? '';
}

const composeDown = (): string => compose(['down', '-v', '--remove-orphans'], 'docker compose down');
const composeUp = (): string => compose(['up', '-d', '--wait'], 'docker compose up');
const composePs = (): string =>
  compose(['ps', '-a', '--format', '{{.Service}}\t{{.State}}\t{{.ExitCode}}'], 'docker compose ps');
const composeQueueConsumers = (): string =>
  compose(['exec', '-T', 'rabbitmq', 'rabbitmqctl', 'list_queues', 'name', 'consumers'], 'rabbitmqctl list_queues');

/** 端口是否被占用（EADDRINUSE 检查，不用 sleep 猜）。 */
export function portInUse(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.once('error', () => resolvePort(true));
    server.once('listening', () => server.close(() => resolvePort(false)));
    server.listen(port, '127.0.0.1');
  });
}

async function assertPortFree(port: number, what: string): Promise<void> {
  if (await portInUse(port)) {
    throw new Error(`端口 ${port}（${what}）已被占用。e2e 用独立端口，冲突说明有残留进程；先停掉它再跑。`);
  }
}

/** 轮询直到 fn 返回 true（有上限，不会永远挂住）。 */
export async function waitFor(what: string, fn: () => Promise<boolean>, timeoutMs = STACK_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  const detail = lastError instanceof Error ? `最后一次错误：${lastError.message}` : '';
  throw new Error(`等待 ${what} 超时（${timeoutMs}ms）。${detail}`);
}

/** HTTP 探活。非 2xx 视为未就绪。 */
async function probe(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * 等 RabbitMQ 上出现消费者（worker 真的开始领任务了）。
 * 队列由 worker 启动时声明，所以 consumers 从 0 变正数是它的就绪信号。
 */
function workerConsuming(): Promise<boolean> {
  try {
    const output = composeQueueConsumers();
    const ready = output
      .split('\n')
      .some((line) => /^fcloud\.(tasks|render)\b/.test(line) && Number(line.split(/\s+/).at(-1)) > 0);
    return Promise.resolve(ready);
  } catch {
    // 队列还没声明（worker 未启动完）时 rabbitmqctl 会报错，当作未就绪。
    return Promise.resolve(false);
  }
}

/**
 * 准备每次运行都要重建的东西：
 *   - 随机凭据（写 .runtime/compose.env，compose 与 api/worker 共用）
 *
 * 建表与邀请码播种不在这里做：migrations 放在 initdb 的子目录里 MySQL 不会执行，
 * 所以由 startStack 在容器就绪后跑 api/src/migrate.ts（幂等）+ 一条播种语句。
 */
function prepareRuntime(credentials: LocalCredentials): void {
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(
    resolve(runtimeDir, 'compose.env'),
    [
      `E2E_MYSQL_PASSWORD=${credentials.mysqlPassword}`,
      `E2E_RABBIT_PASSWORD=${credentials.rabbitPassword}`,
      `E2E_S3_ACCESS_KEY=${credentials.s3AccessKey}`,
      `E2E_S3_SECRET_KEY=${credentials.s3SecretKey}`,
      '',
    ].join('\n'),
  );
}

function newCredentials(): LocalCredentials {
  return {
    mysqlPassword: token(12),
    rabbitPassword: token(12),
    s3AccessKey: `e2e${token(6)}`,
    s3SecretKey: token(16),
  };
}

/** api / worker / vite 共用的一份环境（数据库、队列、S3 全部指向 e2e 的容器）。 */
function stackEnv(credentials: LocalCredentials, image: string): NodeJS.ProcessEnv {
  return {
    // 关键：测试环境标记。worker 的 fake provider 只在 NODE_ENV=test 生效。
    NODE_ENV: 'test',
    LLM_PROVIDER: 'fake',
    FAKE_LLM_DELAY_MS: FAKE_LLM_DELAY_MS.toString(),
    // 假模型不访问网络，给空值即可；checkLlmConfig 认 fake 就不报缺配置。
    LLM_BASE_URL: '',
    LLM_API_KEY: '',
    LLM_MODEL: 'fake-scripted',
    MYSQL_URL: `mysql://fcloud:${credentials.mysqlPassword}@127.0.0.1:${E2E.mysqlPort}/${MYSQL_DATABASE}?allowPublicKeyRetrieval=true`,
    REDIS_URL: `redis://127.0.0.1:${E2E.redisPort}/0`,
    AMQP_URL: `amqp://fcloud:${credentials.rabbitPassword}@127.0.0.1:${E2E.amqpPort}`,
    S3_ENDPOINT: `http://127.0.0.1:${E2E.s3Port}`,
    S3_PUBLIC_ENDPOINT: `http://127.0.0.1:${E2E.s3Port}`,
    S3_ACCESS_KEY: credentials.s3AccessKey,
    S3_SECRET_KEY: credentials.s3SecretKey,
    S3_REGION: 'us-east-1',
    FILES_BASE_URL,
    // 生产用 k8s 驱动；e2e 用本机 docker（CI 的 runner 也有 docker）。
    SANDBOX_DRIVER: 'docker',
    SANDBOX_IMAGE: image,
    // 独立前缀：结束后按前缀定向清理，不碰其他 agent 的沙箱容器。
    SANDBOX_NAME_PREFIX,
    // 两个 project 各 1 个任务，给足余量；容量不足会走 30s 重试，拖慢测试。
    SANDBOX_MAX_CONTAINERS: '8',
    WORKER_PREFETCH: '4',
    DAILY_TOKEN_BUDGET: '2000000',
    COOKIE_SECURE: 'false',
    TRUST_PROXY: '',
    PORT: E2E.apiPort.toString(),
    VITE_PORT: E2E.webPort.toString(),
  };
}

/**
 * 启动 api：tsx 直跑源码（与 `npm run -w api dev` 同一条路径）。
 * 端口从环境变量 PORT 读；命令行参数全是字面量。
 */
function spawnApi(env: NodeJS.ProcessEnv): ChildProcess {
  return spawn('node', ['--import', 'tsx', 'api/src/index.ts'], {
    cwd: resolve(here, '../..'),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
}

/** 启动 worker（假模型）。它不监听端口。 */
function spawnWorker(env: NodeJS.ProcessEnv): ChildProcess {
  return spawn('node', ['--import', 'tsx', 'worker/src/main.ts'], {
    cwd: resolve(here, '../..'),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
}

/**
 * 启动 vite（前端 dev server）。
 * cwd 必须是 web/：vite 只读「当前目录」的 vite.config.ts，在仓库根启动会拿默认 5173。
 * 端口由 vite.config.ts 读 VITE_PORT。
 * 显式绑 127.0.0.1：默认 localhost 在 CI（Node 22 / Ubuntu）上可能只解析到 ::1，探活用 127.0.0.1 会一直连不上。
 */
function spawnWeb(env: NodeJS.ProcessEnv): ChildProcess {
  return spawn('node', ['../node_modules/vite/bin/vite.js', '--strictPort', '--host', '127.0.0.1'], {
    cwd: resolve(here, '..'),
    env: { ...process.env, ...env, VITE_API_TARGET: API_URL },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
}

/** 把子进程输出带前缀转发到测试日志（排查失败原因时很有用）。 */
function forwardOutput(name: string, child: ChildProcess): void {
  const forward = (stream: NodeJS.ReadableStream | null, sink: (line: string) => void): void => {
    stream?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim()) sink(`[e2e:${name}] ${line.trim()}`);
      }
    });
  };
  forward(child.stdout, console.log);
  forward(child.stderr, console.error);
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) console.error(`[e2e:${name}] 进程退出，code=${code}`);
  });
}

/**
 * 一次性脚本（建表 / 播种）：跑完就退出，失败直接抛错。
 * 脚本路径与参数全是字面量，二进制固定 node。
 */
function runNodeScript(scriptArgs: readonly string[], env: NodeJS.ProcessEnv): void {
  const result = spawnSync('node', [...scriptArgs], {
    cwd: resolve(here, '../..'),
    env: { ...process.env, ...env },
    encoding: 'utf8',
    shell: false,
  });
  if (result.error) throw new Error(`执行 ${scriptArgs.join(' ')} 失败：${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${scriptArgs.join(' ')} 失败（exit ${result.status}）：\n${result.stderr || result.stdout}`);
  }
  for (const line of (result.stdout ?? '').split('\n')) {
    if (line.trim()) console.log(`[e2e:script] ${line.trim()}`);
  }
}

/** 杀掉整棵进程树（tsx 会派生 node 子进程，必须按树杀）。 */
function killTree(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      const id = String(pid);
      if (!/^\d+$/.test(id)) return;
      execFileSync('taskkill', ['/PID', id, '/T', '/F'], { stdio: 'ignore' });
    } else {
      // detached=true 时子进程是进程组组长，负号杀整组。
      process.kill(-pid, 'SIGTERM');
    }
  } catch {
    // 已经退出就算了。
  }
}

/** 列出本次运行遗留的沙箱容器名（只认 fcloud-e2e-sandbox-*）。 */
function listSandboxContainers(): string[] {
  const result = spawnSync('docker', ['ps', '-a', '--format', '{{.Names}}'], { encoding: 'utf8', shell: false });
  if (result.status !== 0) return [];
  return (result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((name) => SANDBOX_NAME.test(name));
}

/** 删除一个已通过白名单校验的沙箱容器。 */
function removeSandboxContainer(name: string): void {
  // 入参只来自 listSandboxContainers；这里再校验一次，确保永不越界。
  if (!SANDBOX_NAME.test(name)) return;
  execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
}

function readState(): StackState | null {
  try {
    return JSON.parse(readFileSync(runtimeFile, 'utf8')) as StackState;
  } catch {
    return null;
  }
}

function writeState(state: StackState): void {
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(runtimeFile, JSON.stringify(state, null, 2));
}

/**
 * 选定沙箱镜像（必须能跑 chromium）。
 *
 * 为什么不能用 slim：worker 的 verifying 阶段（#40）会在沙箱里起 chromium
 * 做真实浏览器验收。slim 没有 chromium，验收会失败、成果卡变成「验收脚本执行失败」，
 * 测的就不是线上路径了。
 *
 * 选择顺序：
 *   1. E2E_SANDBOX_IMAGE（显式指定）
 *   2. 本地已有镜像（fcloud-sandbox-e2e:latest / fcloud-sandbox:local）——复用，省掉 apt 下载
 *   3. 用 sandbox/Dockerfile 构建 fcloud-sandbox-e2e:latest
 *
 * 为什么默认要「先复用现成镜像」：本地走 deb.debian.org 下 chromium + 中文字体
 * 实测要 20 分钟以上，而且慢网会直接 fetch 失败；开发机上通常已经有构建好的
 * fcloud-sandbox:local（内容就是同一份 Dockerfile）。CI 是干净环境，会走第 3 步。
 */
function ensureSandboxImage(): string {
  const explicit = process.env.E2E_SANDBOX_IMAGE?.trim();
  if (explicit) {
    log(`沙箱镜像（E2E_SANDBOX_IMAGE）：${explicit}`);
    return explicit;
  }

  for (const candidate of SANDBOX_IMAGE_CANDIDATES) {
    const inspect = spawnSync('docker', ['image', 'inspect', candidate], { stdio: 'ignore', shell: false });
    if (inspect.status === 0) {
      log(`沙箱镜像复用本地已有：${candidate}`);
      return candidate;
    }
  }

  log(`构建沙箱镜像 ${SANDBOX_IMAGE}（首次可能 10 分钟以上）…`);
  const build = spawnSync('docker', ['build', '-t', SANDBOX_IMAGE, SANDBOX_CONTEXT], {
    cwd: resolve(here, '../..'),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    shell: false,
  });
  if (build.status !== 0) {
    throw new Error(`构建沙箱镜像失败（exit ${build.status}）：\n${build.stderr || build.stdout}`);
  }
  return SANDBOX_IMAGE;
}

/**
 * 起整套栈。`E2E_REUSE=1` 时跳过启动（调试时手起一套、反复跑 spec）。
 */
export async function startStack(): Promise<void> {
  if (process.env.E2E_REUSE === '1') {
    log('E2E_REUSE=1：复用已启动的栈');
    return;
  }

  for (const [port, what] of [
    [E2E.apiPort, 'api'],
    [E2E.webPort, 'vite'],
    [E2E.mysqlPort, 'mysql'],
    [E2E.redisPort, 'redis'],
    [E2E.amqpPort, 'rabbitmq'],
    [E2E.filesPort, 'files'],
    [E2E.s3Port, 's3'],
  ] as const) {
    await assertPortFree(port, what);
  }

  const sandboxImage = ensureSandboxImage();

  const credentials = newCredentials();
  prepareRuntime(credentials);

  log('启动依赖服务（独立 compose project fcloud-e2e）…');
  // 先清掉上一次残留（卷也删）：每次从空库开始，邀请码 / 会话 / 限流计数都是干净的。
  composeDown();
  // --wait 会等到所有 healthcheck 通过（容器里的 initdb 不做建表，见文件头）。
  composeUp();
  log(`依赖服务：${composePs().split('\n').filter(Boolean).length} 个容器就绪`);

  const env = stackEnv(credentials, sandboxImage);

  log('建表（api/src/migrate.ts，幂等）…');
  runNodeScript(['--import', 'tsx', 'api/src/migrate.ts'], env);
  log('播种邀请码…');
  runNodeScript(['--import', 'tsx', 'web/e2e/seed.ts'], env);

  log('启动 api…');
  const api = spawnApi(env);
  forwardOutput('api', api);
  await waitFor('api /readyz', () => probe(`${API_URL}/readyz`));

  log('启动 worker（假模型）…');
  const worker = spawnWorker(env);
  forwardOutput('worker', worker);
  await waitFor('worker 开始消费', workerConsuming);

  log('启动 vite…');
  const web = spawnWeb(env);
  forwardOutput('web', web);
  await waitFor('vite 页面', () => probe(WEB_URL));

  writeState({ pids: [api.pid ?? 0, worker.pid ?? 0, web.pid ?? 0], startedAt: new Date().toISOString() });
  log('栈已就绪');
}

/**
 * 停掉整套栈：先杀 api / worker / vite，再删沙箱容器与 compose 容器。
 * 清理必须是幂等的——setup 中途失败时 teardown 也要能安全执行。
 */
export async function stopStack(): Promise<void> {
  const state = readState();
  for (const pid of state?.pids ?? []) killTree(pid);
  if (state) {
    try {
      writeFileSync(runtimeFile, '{}');
    } catch {
      // 忽略：临时目录可能已被清掉。
    }
  }

  if (process.env.E2E_REUSE === '1') {
    log('E2E_REUSE=1：保留已启动的栈');
    return;
  }

  // 只删本次前缀的沙箱容器：别的 agent 的 fcloud-sandbox-* 不能碰。
  try {
    for (const name of listSandboxContainers()) removeSandboxContainer(name);
  } catch (error) {
    console.error(`[e2e] 清理沙箱容器失败：${(error as Error).message}`);
  }

  try {
    if (existsSync(resolve(runtimeDir, 'compose.env'))) composeDown();
  } catch (error) {
    console.error(`[e2e] 停止 compose 失败：${(error as Error).message}`);
  }
}

/** 栈是否已经被起过（teardown 里用来决定要不要打日志）。 */
export function hasRuntimeState(): boolean {
  return existsSync(runtimeFile) && Object.keys(readState() ?? {}).length > 0;
}
