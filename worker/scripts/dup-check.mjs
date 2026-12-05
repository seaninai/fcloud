// 验收「重复投递同一条消息不会重复执行」：把已完成任务的 id 再投一次，看 worker 是否跳过。
import { seedTask, publishTask, waitForTerminal } from './e2e-queue.mjs';
const seeded = await seedTask({ prompt: '重复投递测试' });
await publishTask({ taskId: seeded.taskId });
const row = await waitForTerminal(seeded.taskId);
console.log(`第一次：${row.status}`);
// 再投同一条（同一个 taskId，attempt 仍是 0）
await publishTask({ taskId: seeded.taskId });
await new Promise(r => setTimeout(r, 4000));
const again = await waitForTerminal(seeded.taskId, 5000);
console.log(`第二次投递后：${again.status}（应保持 ${row.status}，不应被重新执行）`);
process.exitCode = again.status === row.status ? 0 : 1;
