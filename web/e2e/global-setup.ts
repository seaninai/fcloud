// Playwright global setup（issue #41）：把 api / worker / vite + 依赖服务全部拉起来。
// 失败信息要能直接指向原因（端口占用 / docker 没开 / 镜像拉不下来），不要把栈错误吞成超时。
import { startStack } from './stack.js';

export default async function globalSetup(): Promise<void> {
  await startStack();
}
