// 预拉 DaemonSet（k8s/24-sandbox-prepull.yaml）的镜像必须和 SANDBOX_IMAGE 一致，
// 否则节点上预拉的是旧镜像，换镜像后第一批任务照样冷拉超时。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const k8s = (name: string): string => readFileSync(fileURLToPath(new URL(`../../../k8s/${name}`, import.meta.url)), 'utf8');

describe('沙箱镜像预拉清单', () => {
  it('镜像与 fcloud-config 的 SANDBOX_IMAGE 一致，且钉死 commit', () => {
    const configured = /^\s*SANDBOX_IMAGE:\s*(\S+)/m.exec(k8s('20-app-config.yaml'))?.[1];
    const prepulled = /^\s*image:\s*(\S+)/m.exec(k8s('24-sandbox-prepull.yaml'))?.[1];
    expect(configured).toMatch(/:[0-9a-f]{40}$/);
    expect(prepulled).toBe(configured);
  });
});
