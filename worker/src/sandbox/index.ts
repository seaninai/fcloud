// 沙箱驱动选择。docker（本地开发）与 k8s（线上）两个驱动平级，调用方只依赖 SandboxDriver 接口。
// 接口定义见 docs/CONTRACTS.md §9。
import type { SandboxDriver } from '@fcloud/shared';
import { DockerSandboxDriver } from './docker.js';
import { createK8sSandboxDriverFromEnv } from './k8s.js';

/**
 * worker 对沙箱驱动的完整需求 = 接口本身 + 清理遗留沙箱。
 * `reapStale` 不在 CONTRACTS §9 的 SandboxDriver 里（agent 逻辑用不到），
 * 但 worker 主进程需要它：崩溃 / 被 kill 时沙箱容器或 Pod 会留下来。
 * 两个驱动都实现了，定义在这里，`main.ts` 只依赖这个接口、不依赖具体类。
 */
export interface WorkerSandboxDriver extends SandboxDriver {
  reapStale(maxAgeMs?: number): Promise<string[]>;
}

/**
 * 按 SANDBOX_DRIVER 创建驱动：
 * - `k8s` → 集群内通过 API 建沙箱 Pod（线上）
 * - `docker`（默认）→ 本机 docker run 容器（本地开发）
 * - 其他值 → 直接抛错，不静默回退
 *
 * 优先用调用方传进来的**已解析配置**（main.ts 传 cfg.sandbox）：config.ts 里
 * `num()` 会把非法值退回默认、把空字符串换成默认镜像，而这层如果自己再解析一遍
 * 就会绕过那套兜底——比如 SANDBOX_MAX_CONTAINERS=abc 会让 `Number()` 得到 NaN，
 * 之后 `options.maxContainers ?? 4` 保留 NaN，容量上限 `alive >= NaN` 永远为假，
 * 并发限制被静默关掉。
 */
export function createSandboxDriverFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  parsed?: { driver: string; image: string; user: string; maxContainers: number; namePrefix?: string },
): WorkerSandboxDriver {
  const driver = parsed?.driver ?? env.SANDBOX_DRIVER ?? 'docker';
  const maxContainers = parsed?.maxContainers ?? parsedNumber(env.SANDBOX_MAX_CONTAINERS);
  switch (driver) {
    case 'k8s':
      return createK8sSandboxDriverFromEnv(env);
    case 'docker':
      return new DockerSandboxDriver({
        image: parsed?.image ?? (env.SANDBOX_IMAGE || undefined),
        user: parsed?.user ?? (env.SANDBOX_USER || undefined),
        maxContainers,
        // 名字前缀只对 docker 驱动有意义：e2e 用独立前缀，结束后按前缀定向清理，
        // 不会碰其他 agent 的 fcloud-sandbox-* 容器（k8s 的 Pod 名由驱动自己生成）。
        namePrefix: parsed?.namePrefix ?? (env.SANDBOX_NAME_PREFIX || undefined),
      });
    default:
      throw new Error(`未知的 SANDBOX_DRIVER=${driver}（可选：docker | k8s）`);
  }
}

/** 没传已解析配置时的兜底：非法值返回 undefined（让驱动用默认），不产生 NaN。 */
function parsedNumber(value: string | undefined): number | undefined {
  if (!value || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export { DockerSandboxDriver, DockerSandbox } from './docker.js';
export { K8sSandboxDriver, K8sSandbox } from './k8s.js';
