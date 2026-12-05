import { readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const WAIT_MS = 1_800_000;
const POLL_MS = 15_000;
const API_TIMEOUT_MS = 10_000;
const KUBE_CREDENTIALS = '/var/run/fcloud/kube-api';
const monotonicMs = () => Math.floor(performance.now());

export function podListPath(continueToken = '') {
  const query = new URLSearchParams({
    labelSelector: 'fcloud.task',
    fieldSelector: 'status.phase!=Succeeded,status.phase!=Failed',
    limit: '1',
  });
  if (continueToken) query.set('continue', continueToken);
  return `/api/v1/namespaces/fcloud-sandbox/pods?${query}`;
}

export async function hasActiveSandboxPods({ listPage, timeoutMs, now = monotonicMs }) {
  const deadline = now() + timeoutMs;
  let token = '';
  do {
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error('查询沙盒 Pod 超时');
    const page = await listPage({ path: podListPath(token), timeoutMs: remaining });
    if (now() >= deadline) throw new Error('查询沙盒 Pod 超时');
    const next = page?.metadata?.continue;
    if (page?.kind !== 'PodList' || !page.metadata || typeof page.metadata !== 'object' ||
        Array.isArray(page.metadata) || !Array.isArray(page.items) ||
        (next !== undefined && typeof next !== 'string')) {
      throw new Error('Kubernetes 返回了无效的 Pod 列表');
    }
    if (page.items.length > 0) return true;
    token = next ?? '';
  } while (token);
  return false;
}

export async function waitForIdle({
  hasActivePods,
  now = monotonicMs,
  sleep = delay,
  timeoutMs = WAIT_MS,
  pollMs = POLL_MS,
}) {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const active = await hasActivePods({ timeoutMs: Math.min(remaining, API_TIMEOUT_MS) });
    if (now() >= deadline) break;
    if (!active) return 'idle';
    const pause = Math.min(pollMs, deadline - now());
    if (pause > 0) await sleep(pause);
  }
  return 'busy-timeout';
}

function requestPodPage({ hostname, port, ca, token, path, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname,
      port,
      path,
      ca,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    }, (response) => {
      response.on('error', () => reject(new Error('读取 Kubernetes 响应失败')));
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Kubernetes API 返回 HTTP ${response.statusCode}`));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error('Kubernetes 响应不是有效 JSON'));
        }
      });
    });
    req.on('error', (error) => reject(new Error(error.name === 'AbortError' ? '查询沙盒 Pod 超时' : '无法连接 Kubernetes API')));
    req.end();
  });
}

async function main() {
  const hostname = process.env.KUBERNETES_SERVICE_HOST;
  if (!hostname) throw new Error('缺少 Kubernetes 服务地址');
  const port = process.env.KUBERNETES_SERVICE_PORT_HTTPS ?? process.env.KUBERNETES_SERVICE_PORT ?? '443';
  const [ca, tokenFile] = await Promise.all([
    readFile(join(KUBE_CREDENTIALS, 'ca.crt')),
    readFile(join(KUBE_CREDENTIALS, 'token'), 'utf8'),
  ]);
  const token = tokenFile.trim();
  if (!token || ca.length === 0) throw new Error('缺少 Kubernetes API token 或 CA');
  const listPage = (options) => requestPodPage({ hostname, port, ca, token, ...options });
  console.log('[backup-drill] 等待任务沙盒空闲，最长 30 分钟');
  const result = await waitForIdle({
    hasActivePods: ({ timeoutMs }) => hasActiveSandboxPods({ listPage, timeoutMs }),
  });
  if (result === 'busy-timeout') {
    const dir = process.env.BACKUP_DIR || '/backup';
    await writeFile(join(dir, 'skip-drill'), 'busy-timeout\n', { flag: 'wx', mode: 0o600 });
    console.log('[backup-drill] 任务沙盒持续繁忙，跳过本次恢复演练');
    return;
  }
  console.log('[backup-drill] 未发现运行中的任务沙盒，开始准备恢复演练');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(`[backup-drill] 查询任务沙盒失败，停止演练：${error.message}`);
    process.exitCode = 1;
  }
}
