// e2e 环境的地址与端口常量（issue #41）。
//
// 全部是 127.0.0.1 上的测试端口，与 docker-compose.dev.yml（3306 / 6379 / 5672 / 9000 / 8088）
// 和任何线上地址都不重叠：跑 e2e 时可以和开发栈同时开，不会互相踩。
// 代码里不准出现真实域名 / IP，只有这里这一份本地占位值。
export const E2E = {
  /** Playwright 的 baseURL（vite dev server）。 */
  webPort: 15173,
  /** 真 api。 */
  apiPort: 18000,
  /** 测试专用 MySQL（compose project fcloud-e2e）。 */
  mysqlPort: 13306,
  redisPort: 16379,
  amqpPort: 15673,
  /** 模拟线上 fcloud-files 的 nginx。 */
  filesPort: 18088,
  s3Port: 19000,
} as const;

export const WEB_URL = `http://127.0.0.1:${E2E.webPort}`;
export const API_URL = `http://127.0.0.1:${E2E.apiPort}`;
export const FILES_BASE_URL = `http://127.0.0.1:${E2E.filesPort}/p`;

/** compose project 名：独立 project/卷，不与 fcloud-dev 共享数据。 */
export const COMPOSE_PROJECT = 'fcloud-e2e';

/** 沙箱容器名前缀：结束后按这个前缀定向清理，不碰其他 agent 的 fcloud-sandbox-*。 */
export const SANDBOX_NAME_PREFIX = 'fcloud-e2e-sandbox';

/** 数据库名：与开发库分开，避免误建表 / 误读数据。 */
export const MYSQL_DATABASE = 'fcloud_e2e';

/** 服务启动超时：首次拉镜像 / 装依赖会慢一些。 */
export const STACK_TIMEOUT_MS = 180_000;

/**
 * 假模型每轮延迟（毫秒）。
 * 不能是 0：e2e 要断言「用户消息立即出现时任务还没结束」「步骤行出现」「运行中能点停止」，
 * 任务必须慢到肉眼和断言都看得见。800ms × 约 3 轮 ≈ 2.4s，整条用例仍在几秒内。
 */
export const FAKE_LLM_DELAY_MS = 800;

/**
 * 沙箱镜像：**必须能跑 chromium**（仓库 sandbox/Dockerfile 构建出的那种）。
 *
 * 为什么不能用 node:22-bookworm-slim：worker 的 verifying 阶段（#40）会在沙箱里
 * 起 chromium 做真实浏览器验收（脚本读 CHROME_PATH=/usr/bin/chromium）。
 * slim 没有 chromium，验收会失败，成果卡就变成「自动验收 · 验收脚本执行失败」——
 * 那测的就不是线上真实路径了。
 *
 * 取值顺序（见 stack.ts 的 ensureSandboxImage）：
 *   1. E2E_SANDBOX_IMAGE 环境变量（指定已有的沙箱镜像）
 *   2. 本地已有 fcloud-sandbox:local / fcloud-sandbox-e2e:latest
 *   3. 用 sandbox/Dockerfile 现构建 fcloud-sandbox-e2e:latest（CI 走这条）
 */
export const SANDBOX_IMAGE = 'fcloud-sandbox-e2e:latest';

/** 本地现成镜像的候选名（按顺序复用，省掉 20+ 分钟的 apt 下载）。 */
export const SANDBOX_IMAGE_CANDIDATES = ['fcloud-sandbox-e2e:latest', 'fcloud-sandbox:local'] as const;

/** 构建沙箱镜像用的 context（相对仓库根）。 */
export const SANDBOX_CONTEXT = 'sandbox';
