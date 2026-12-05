import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSandboxDriverFromEnv } from './index.js';
import { DockerSandboxDriver } from './docker.js';
import { K8sSandboxDriver } from './k8s.js';

describe('createSandboxDriverFromEnv', () => {
  it('SANDBOX_DRIVER=k8s → K8sSandboxDriver', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fcloud-sandbox-'));
    const tokenFile = join(dir, 'token');
    writeFileSync(tokenFile, 'test-token\n', 'utf8');
    const driver = createSandboxDriverFromEnv({
      SANDBOX_DRIVER: 'k8s',
      SANDBOX_IMAGE: 'ghcr.io/example/sandbox:test',
      SANDBOX_NAMESPACE: 'fcloud-sandbox',
      SANDBOX_K8S_SERVER: 'https://127.0.0.1:6443',
      SANDBOX_K8S_TOKEN_FILE: tokenFile,
    });
    expect(driver).toBeInstanceOf(K8sSandboxDriver);
  });

  it('SANDBOX_DRIVER=docker → DockerSandboxDriver', () => {
    expect(createSandboxDriverFromEnv({ SANDBOX_DRIVER: 'docker' })).toBeInstanceOf(DockerSandboxDriver);
  });

  it('未设置 SANDBOX_DRIVER 时默认 docker', () => {
    expect(createSandboxDriverFromEnv({})).toBeInstanceOf(DockerSandboxDriver);
  });

  it('非法取值直接抛错，不静默回退', () => {
    expect(() => createSandboxDriverFromEnv({ SANDBOX_DRIVER: 'podman' })).toThrow(/未知的 SANDBOX_DRIVER=podman/);
  });

  it('k8s 缺少 SANDBOX_IMAGE 时抛错', () => {
    expect(() => createSandboxDriverFromEnv({ SANDBOX_DRIVER: 'k8s' })).toThrow(/SANDBOX_IMAGE/);
  });
});
