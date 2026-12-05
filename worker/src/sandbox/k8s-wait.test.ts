// 「是不是正在拉镜像」的判定单测（issue #66）——纯函数，不碰集群。
import { describe, expect, it } from 'vitest';
import { decideSandboxStartup, isPullingImage } from './k8s-wait.js';
import type { K8sEvent, PodLike } from './k8s-api.js';

const pending: PodLike = {
  status: { phase: 'Pending', containerStatuses: [{ ready: false, state: { waiting: { reason: 'ContainerCreating' } } }] },
};
const running: PodLike = { status: { phase: 'Running', containerStatuses: [{ ready: true }] } };

describe('isPullingImage', () => {
  it('只有 Pulling、还没有 Pulled → 正在拉镜像', () => {
    expect(isPullingImage([{ reason: 'Pulling', message: 'Pulling image "ghcr.io/x:y"' }])).toBe(true);
    expect(isPullingImage([{ reason: 'Pulled' }])).toBe(false);
  });

  it('先 Pulled 后又 Pulling（换容器 / 重试拉取）→ 仍算正在拉', () => {
    expect(isPullingImage([{ reason: 'Pulled' }, { reason: 'Pulling' }])).toBe(true);
  });

  it('拉取失败（ErrImagePull / ImagePullBackOff / Failed to pull）→ 不算「正在拉」', () => {
    expect(
      isPullingImage([
        { reason: 'Pulling' },
        { reason: 'Failed', message: 'Failed to pull image "i": pull access denied' },
        { reason: 'ErrImagePull' },
      ]),
    ).toBe(false);
  });

  it('没有事件 / 空事件 → 不算正在拉（走普通 120s 等待）', () => {
    expect(isPullingImage([])).toBe(false);
  });
});

describe('decideSandboxStartup：判定顺序', () => {
  it('Running + ready → ready（先于任何事件判断）', () => {
    expect(decideSandboxStartup(running, [{ reason: 'Pulling' }])).toEqual({ kind: 'ready' });
  });

  it('ContainerCreating + Pulling 事件 → pulling（允许延长等待）', () => {
    const d = decideSandboxStartup(pending, [{ reason: 'Pulling', message: 'Pulling image "i"' }]);
    expect(d.kind).toBe('pulling');
    expect(d.kind === 'pulling' && d.detail).toContain('正在拉取镜像');
  });

  it('ImagePullBackOff → failed（立即失败，不延长）', () => {
    const pod: PodLike = {
      status: { phase: 'Pending', containerStatuses: [{ ready: false, state: { waiting: { reason: 'ImagePullBackOff', message: 'back-off 5m0s' } } }] },
    };
    expect(decideSandboxStartup(pod, [{ reason: 'Pulling' }]).kind).toBe('failed');
  });

  it('PodScheduled=False → unschedulable（由驱动转成容量不足）', () => {
    const pod: PodLike = {
      status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', message: 'Insufficient cpu' }] },
    };
    const d = decideSandboxStartup(pod, []);
    expect(d.kind).toBe('unschedulable');
    expect(d.kind === 'unschedulable' && d.detail).toContain('Insufficient cpu');
  });

  it('ContainerCreating 但没在拉镜像 → waiting（普通 120s 超时）', () => {
    const d = decideSandboxStartup(pending, []);
    expect(d.kind).toBe('waiting');
    expect(d.kind === 'waiting' && d.detail).toBe('Pending/ContainerCreating');
  });

  it('Pod 已结束（Failed）→ failed', () => {
    expect(decideSandboxStartup({ status: { phase: 'Failed' } }, []).kind).toBe('failed');
  });

  it('env 里的开销参数不影响判定（事件结构里的字段可缺省）', () => {
    const events: K8sEvent[] = [{ reason: 'Pulling' }, { type: 'Normal' }];
    expect(decideSandboxStartup(pending, events).kind).toBe('pulling');
  });
});
