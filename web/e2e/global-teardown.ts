// Playwright global teardown（issue #41）：停掉 api / worker / vite，
// 删除本次运行的沙箱容器与 compose 容器（含卷）。
// 失败路径也必须清理干净——否则下一次运行会撞端口、读到上一轮的脏数据。
import { stopStack } from './stack.js';

export default async function globalTeardown(): Promise<void> {
  await stopStack();
}
