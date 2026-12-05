// 消费者健康心跳（issue #101 第 3 条）。
//
// worker 没有 HTTP 端口，所以 livenessProbe 用**文件心跳**：
// 健康时不断刷新 /tmp/worker-healthy 的 mtime，k8s 的 exec 探针读这个文件的年龄。
//
// 为什么不用 HTTP 端口（写进 PR 也要说明）：
//   1. worker 本来不对外提供服务，为探针开 HTTP server 等于凭空多一个监听面，
//      还要配鉴权与 NetworkPolicy；
//   2. 真正该探的是「消费者还在吗」，不是「进程能响应 HTTP」——
//      线上事故里进程活得好好的、只是没有消费者，HTTP 探针照样 200，探不出来；
//   3. 文件心跳由消费者自检的结果驱动，语义与自检完全一致（同一个健康判断）。
//
// 这个模块只做「写文件 + 删文件」，便于单测（不依赖 k8s）。

import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 心跳文件路径：k8s/22-worker.yaml 的 livenessProbe 读的就是它。 */
export const HEALTH_FILE_PATH = join(tmpdir(), 'worker-healthy');

/**
 * 刷新心跳文件。
 *
 * 用 writeFile 覆写（而不是 utimes）：utimes 要求文件已存在，第一次还得先创建；
 * 每次写几个字节的成本可以忽略。
 *
 * 永不抛错：心跳写不进去（磁盘满 / 只读）不应该让 worker 崩，
 * 但会让探针失败 —— 这正是我们想要的，k8s 会重启它。
 */
export async function touchHealthFile(path: string = HEALTH_FILE_PATH): Promise<boolean> {
  try {
    await writeFile(path, String(Date.now()), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 退出前删掉心跳文件：让探针立刻失败（也能防「上一个容器留下的老文件被误读」）。 */
export async function removeHealthFile(path: string = HEALTH_FILE_PATH): Promise<void> {
  await rm(path, { force: true }).catch(() => undefined);
}

/**
 * 判断心跳文件是否「还新鲜」（给测试与探针脚本共用的口径）。
 * 超过 maxAgeMs 视为不健康。
 */
export function isHealthFileFresh(mtimeMs: number, now: number = Date.now(), maxAgeMs = 90_000): boolean {
  return now - mtimeMs <= maxAgeMs;
}
