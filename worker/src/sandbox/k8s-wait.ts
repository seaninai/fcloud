// 沙箱 Pod 启动状态的判定（issue #66）——纯函数，便于单测。
//
// 背景：线上换沙箱镜像后节点要冷拉约 2.4GB，Pod 一直 ContainerCreating（kubelet 事件是
// `Pulling image`），旧实现固定 120s 就判超时，任务连续 3 次 retry 后 failed。
// 这里把「Pod 事件里到底在干什么」判出来，驱动再按结果决定要不要延长等待。
import type { K8sEvent, PodLike } from './k8s-api.js';

/** 启动失败（拉不下来 / 配置错）——立即失败，不延长等待。 */
const FATAL_WAITING = /ErrImagePull|ImagePullBackOff|InvalidImageName|CreateContainerConfigError/;

/** 拉镜像失败的迹象（事件 reason 或 message 里出现）。 */
const PULL_FAILED = /ErrImagePull|ImagePullBackOff|[Ff]ailed to pull|failed to pull image/;

/** 这个 Pod 现在是不是「正在拉镜像」：有 Pulling、还没有 Pulled、也没有拉取失败。 */
export function isPullingImage(events: K8sEvent[]): boolean {
  let started = false;
  let pulled = false;
  let failed = false;
  for (const e of events) {
    const reason = e.reason ?? '';
    const text = `${reason} ${e.message ?? ''}`;
    if (/^Pulling$/i.test(reason) || /Pulling image/i.test(text)) {
      // 按事件顺序覆盖：先 Pulled 后来又 Pulling（换容器 / 重拉）时，最后一次才是当前状态
      started = true;
      pulled = false;
    }
    if (/^Pulled$/i.test(reason) || /Successfully pulled image/i.test(text)) pulled = true;
    if (PULL_FAILED.test(text)) failed = true;
  }
  return started && !pulled && !failed;
}

export type SandboxStartupDecision =
  | { kind: 'ready' }
  | { kind: 'failed'; detail: string }
  | { kind: 'pulling'; detail: string }
  | { kind: 'unschedulable'; detail: string }
  | { kind: 'waiting'; detail: string };

/**
 * 一次轮询的结论。顺序很重要：
 *   1. 就绪 → 返回
 *   2. 拉镜像失败 / Pod 结束 → 立即失败（issue #66 第 3 条：别改坏这段）
 *   3. 调度不上 → 容量不足（由驱动转成 SandboxCapacityError）
 *   4. 正在拉镜像 → 允许延长等待
 *   5. 其它（Pending / ContainerCreating 但没在拉镜像）→ 普通等待
 */
export function decideSandboxStartup(pod: PodLike, events: K8sEvent[]): SandboxStartupDecision {
  const phase = pod?.status?.phase ?? 'Unknown';
  const cs = pod?.status?.containerStatuses?.[0];
  if (phase === 'Running' && cs?.ready) return { kind: 'ready' };

  const waiting = cs?.state?.waiting;
  if (waiting?.reason && FATAL_WAITING.test(waiting.reason)) {
    return { kind: 'failed', detail: `${waiting.reason} ${waiting.message ?? ''}`.trim() };
  }
  if (phase === 'Failed' || phase === 'Succeeded') return { kind: 'failed', detail: `沙箱 Pod 意外结束：${phase}` };

  const unsched = pod?.status?.conditions?.find((c) => c.type === 'PodScheduled' && c.status === 'False');
  if (unsched) return { kind: 'unschedulable', detail: `Unschedulable: ${unsched.message ?? ''}` };

  if (isPullingImage(events)) {
    const last = events.at(-1);
    return { kind: 'pulling', detail: `正在拉取镜像（${last?.reason ?? 'Pulling'}）` };
  }

  return { kind: 'waiting', detail: `${phase}${waiting?.reason ? `/${waiting.reason}` : ''}` };
}
