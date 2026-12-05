// 沙箱驱动的错误类型（issue #66）。
//
// 单独一个文件是为了让「人话映射」（verify/report.ts 的 humanizeError）能按类型判断，
// 而不用去匹配中文 / 英文原文——原文只有日志和管理后台该看到。

/**
 * 等沙箱就绪超时（Pod 一直 Pending / ContainerCreating，包括拉镜像拉太久）。
 *
 * message 里留的是给日志的原始原因（Pod 相位、是否仍在 Pulling、等了多久），
 * 用户看到的是 humanizeError 映射出的「运行环境准备超时，请稍后重试」。
 */
export class SandboxReadyTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxReadyTimeoutError';
  }
}
