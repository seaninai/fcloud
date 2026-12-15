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

  it('Helm chart 默认的沙箱镜像也是同一个（3.14.0 起线上用 chart 部署）', () => {
    const values = readFileSync(fileURLToPath(new URL('../../../charts/fcloud/values.yaml', import.meta.url)), 'utf8');
    const sandboxBlock = values.slice(values.indexOf('\nsandbox:'));
    const chartImage = /^\s+image:\s*(\S+)/m.exec(sandboxBlock)?.[1];
    const configured = /^\s*SANDBOX_IMAGE:\s*(\S+)/m.exec(k8s('20-app-config.yaml'))?.[1];
    expect(chartImage).toBe(configured);
  });

  it('Chart 版本跟应用版本一致', () => {
    const chart = readFileSync(fileURLToPath(new URL('../../../charts/fcloud/Chart.yaml', import.meta.url)), 'utf8');
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8')) as { version: string };
    expect(/^version:\s*(\S+)/m.exec(chart)?.[1]).toBe(pkg.version);
    expect(/^appVersion:\s*"?([^"\s]+)/m.exec(chart)?.[1]).toBe(pkg.version);
  });
});
