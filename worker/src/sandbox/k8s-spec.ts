// k8s 沙箱 Pod 规格（纯函数，便于单元测试）。
// 要通过 fcloud-sandbox 命名空间的 PSA restricted，并落在 ResourceQuota / LimitRange 之内。
import type { SandboxProfile } from '@fcloud/shared';
import { SANDBOX_WORKDIR } from '@fcloud/shared';

export const SANDBOX_LABEL = 'fcloud.sandbox';
export const SANDBOX_UID = 10001;

// 沙箱资源上限见 CONTRACTS §9。
//
// office 从 1Gi 降到 512Mi（2026-12-06，依据线上 task_ops 的分位数）：
//   docx max 385.6 / slides max 268 / xlsx max 244.6 MiB，合并 P99 = 386 MiB。
//   1Gi 时只用到 38%；改 512Mi 后 P99 用到 75%，而配额能同时开的沙箱数从 3 个（3072/1024）
//   提到 6 个（3072/512），与 build 一致 —— 配额和 LimitRange 都不用动。
/** 沙箱内存 request（调度与配额 requests.memory 按它算）。改它时一起看 k8s/01-sandbox-quota.yaml。 */
export const SANDBOX_MEMORY_REQUEST = '64Mi';

/**
 * 沙箱 CPU request（3.3.1：100m → 50m；3.5.1：50m → 25m）。
 *
 * 节点只有 2 核 = 2000m 可分配；常驻服务（fcloud + 监控 + k3s 组件）已经 request 了约 1281m，
 * 每个沙箱 100m 时最多只能再调度 7 个 —— 3.3.0 的 8 / 10 并发压测里并发正好卡在 7。
 * 50m × 10 = 500m → 合计约 1781m，10 个都排得下。沙箱等模型回复时几乎不占 CPU，
 * 重活由令牌限流；CPU 紧张时 request 低的沙箱分到的份额也低，常驻服务（api / mysql）优先。
 * 3.5.1：沙箱上限提到 14 个，14 × 50m 会把节点记满到约 1981m，发版时 api 滚动更新的新 Pod
 * （200m）排不上；25m × 14 = 350m → 合计约 1631m，留出滚动更新的余量。压测里 25m 跑 20 个也正常。
 */
export const SANDBOX_CPU_REQUEST = '25m';

export const PROFILE_RESOURCES: Record<SandboxProfile, { cpu: string; memory: string; ephemeral: string }> = {
  build: { cpu: '500m', memory: '512Mi', ephemeral: '2Gi' },
  office: { cpu: '500m', memory: '512Mi', ephemeral: '4Gi' },
  render: { cpu: '1500m', memory: '1536Mi', ephemeral: '4Gi' },
};

export interface SandboxPodOptions {
  name: string;
  taskId: string;
  profile: SandboxProfile;
  image: string;
  /** 兜底：Pod 最长存活秒数，worker 崩溃没删时由 kubelet 终止、由 reaper 删除 */
  maxLifetimeSeconds: number;
  /** 私有镜像的拉取凭据 Secret 名（同命名空间） */
  imagePullSecret?: string;
  /**
   * 覆盖 profile 的 memory limit（Kubernetes quantity，如 `2Gi`）。
   * 只给压测 / 容量实验用：线上默认仍按 PROFILE_RESOURCES（render = 1536Mi）。
   * LimitRange 的 max 要同时放开，否则 Pod 会被 API 拒绝。
   */
  memoryLimit?: string;
  /** 任务类型（site / video …），贴成标签 fcloud.type 供监控分组；不参与调度。 */
  taskType?: string;
  /**
   * 覆盖 CPU / 内存 request（Kubernetes quantity，如 `25m` / `64Mi`）。
   * 容量实验用（SANDBOX_CPU_REQUEST / SANDBOX_MEMORY_REQUEST）；不设 = 用默认常量。
   */
  cpuRequest?: string;
  memoryRequest?: string;
}

/** CPU quantity：如 25m、0.5、1。 */
const CPU_QUANTITY = /^(\d+m|\d+(\.\d+)?)$/;
/** 内存 quantity：如 64Mi、1Gi、128M。 */
const MEMORY_QUANTITY = /^\d+(Ki|Mi|Gi|K|M|G)?$/;

/** 校验并返回 quantity；非法 / 空值返回 undefined（调用方退回默认值，绝不把坏值写进 Pod）。 */
export function validQuantity(value: string | undefined, kind: 'cpu' | 'memory'): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  return (kind === 'cpu' ? CPU_QUANTITY : MEMORY_QUANTITY).test(v) ? v : undefined;
}

/** Pod 名：sbx-<taskId 小写>，满足 DNS-1123，最长 63 */
export function sandboxPodName(taskId: string): string {
  const safe = taskId.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40) || 'task';
  return `sbx-${safe}`;
}

export function buildSandboxPod(o: SandboxPodOptions): Record<string, unknown> {
  const r = PROFILE_RESOURCES[o.profile];
  const memory = o.memoryLimit ?? r.memory;
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: o.name,
      labels: {
        [SANDBOX_LABEL]: '1',
        'fcloud.task': o.taskId.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 63),
        'fcloud.profile': o.profile,
        ...(o.taskType && /^[a-z0-9]{1,20}$/.test(o.taskType) ? { 'fcloud.type': o.taskType } : {}),
      },
    },
    spec: {
      restartPolicy: 'Never',
      activeDeadlineSeconds: o.maxLifetimeSeconds,
      terminationGracePeriodSeconds: 2,
      automountServiceAccountToken: false, // 沙箱拿不到任何 k8s 凭据
      enableServiceLinks: false, // 不注入其他 Service 的环境变量
      ...(o.imagePullSecret ? { imagePullSecrets: [{ name: o.imagePullSecret }] } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: SANDBOX_UID,
        runAsGroup: SANDBOX_UID,
        fsGroup: SANDBOX_UID,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      containers: [
        {
          name: 'sandbox',
          image: o.image,
          imagePullPolicy: 'IfNotPresent',
          command: ['sleep', 'infinity'],
          workingDir: SANDBOX_WORKDIR,
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ['ALL'] },
          },
          resources: {
            // 削峰第 3 步（3.3.0）：内存 request 256Mi → 64Mi。逐秒画像显示沙箱等模型回复时几乎不占内存，
            // 峰值只出现在重活里，而重活已由「重活令牌」按内存限流（docs/OPTIMIZATION-NOTES.md 第 7、8 条）。
            // limit 不变：单个沙箱失控时仍由自己的 limit 兜底。
            requests: {
              cpu: validQuantity(o.cpuRequest, 'cpu') ?? SANDBOX_CPU_REQUEST,
              memory: validQuantity(o.memoryRequest, 'memory') ?? SANDBOX_MEMORY_REQUEST,
              'ephemeral-storage': '256Mi',
            },
            limits: { cpu: r.cpu, memory, 'ephemeral-storage': r.ephemeral },
          },
          volumeMounts: [
            { name: 'workspace', mountPath: SANDBOX_WORKDIR },
            { name: 'tmp', mountPath: '/tmp' },
          ],
        },
      ],
      volumes: [
        { name: 'workspace', emptyDir: { sizeLimit: r.ephemeral } },
        { name: 'tmp', emptyDir: { sizeLimit: '512Mi' } },
      ],
    },
  };
}

/** k8s API 拒绝创建时，判断是不是"配额不够"（应当排队重试而不是失败） */
export function isQuotaRejection(status: number | undefined, message: string): boolean {
  return status === 403 && /exceeded quota|forbidden: exceeded/i.test(message);
}

/** exec 的 V1Status → 退出码 */
export function exitCodeFromStatus(status: {
  status?: string;
  reason?: string;
  details?: { causes?: { reason?: string; message?: string }[] };
} | undefined | null): number {
  if (!status) return -1;
  if (status.status === 'Success') return 0;
  const cause = status.details?.causes?.find((c) => c.reason === 'ExitCode');
  const n = cause?.message != null ? Number(cause.message) : NaN;
  return Number.isInteger(n) ? n : 1;
}
