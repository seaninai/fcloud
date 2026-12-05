import { describe, expect, it } from 'vitest';
import { assertK8sName } from './k8s-api.js';
import { K8sSandboxDriver } from './k8s.js';
import { sandboxPodName } from './k8s-spec.js';

describe('assertK8sName', () => {
  it('合法的 DNS-1123 名字直接返回', () => {
    expect(assertK8sName('pod', 'sbx-01jf3k8m2q7v9w0x4y5z6a7b8c')).toBe('sbx-01jf3k8m2q7v9w0x4y5z6a7b8c');
    expect(assertK8sName('namespace', 'fcloud-sandbox')).toBe('fcloud-sandbox');
  });

  // 名字会被拼进 k8s API 的 URL 路径：不校验就能用 ../ 或 ? 改写请求目标。
  it('拒绝路径穿越与查询串注入', () => {
    for (const bad of ['../secrets', 'pods?x=1', 'a/b', 'x#frag', 'ns%2F..', 'UPPER', '', '-lead', 'trail-']) {
      expect(() => assertK8sName('pod', bad)).toThrow(/非法的 k8s pod 名/);
    }
  });

  it('自己生成的名字都通过校验（sandboxPodName 的输出）', () => {
    for (const taskId of ['01JF3K8M2Q7V9W0X4Y5Z6A7B8C', 'runonce-1764000000000', 'a b/c..d']) {
      expect(() => assertK8sName('pod', sandboxPodName(taskId))).not.toThrow();
    }
  });

  it('驱动构造时校验命名空间，非法值启动即失败', () => {
    const api = { request: async () => ({}) } as never;
    expect(() => new K8sSandboxDriver({ api, namespace: '../evil', image: 'img:1' })).toThrow(
      /非法的 k8s namespace 名/,
    );
  });
});
