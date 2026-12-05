-- issue #81：上一轮交接摘要（handoff）。
--
-- agent 在任务中触发上下文压缩时，会把最后一份 9 段交接摘要留下；同一会话的下一个任务
-- 带**最近一个**任务的 handoff，让它知道上一轮做到哪了（工程笔记 NOTES.md 讲的是
-- 「为什么这么设计 / 试过什么」，handoff 讲的是「进度到哪」）。
--
-- 只存最近一个任务的：新任务写自己的、下一个任务读上一个，超出部分由应用层截断到 4000 字
-- （见 worker/src/agent/notes.ts 的 clampHandoff）。用 TEXT 而不是 VARCHAR(4000)：
-- 中文按字符计、TEXT 上限远超 4000 字，应用层负责长度，库层不做隐式截断。
ALTER TABLE tasks
  ADD COLUMN handoff TEXT NULL AFTER error;
