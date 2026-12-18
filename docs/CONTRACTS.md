# 接口约定（CONTRACTS）

各模块之间的**唯一约定**。api、worker、web 分别由不同的 agent 开发，只要都遵守这份文档，代码就能对上。
修改本文档必须在 PR 中单独说明，并同步更新 `packages/shared` 里的类型。

---

## 1. 标识符

| 对象 | 格式 | 例 |
|---|---|---|
| task id | ULID，**小写**，26 位 | `01jf3k8m2q7v9w0x4y5z6a7b8c` |
| conversation id | ULID，小写 | 同上 |
| user id / message id / artifact id | BIGINT 自增 | `42` |

task id 会出现在产物网址里：`<FILES_BASE_URL>/<taskId>/`。

---

## 2. 数据库（MySQL 8.4）

权威定义：`db/migrations/*.sql`（按文件名顺序执行，只增不改；要改表结构就新加一个迁移文件）。

| 表 | 说明 |
|---|---|
| `users` | 用户。`role` = `user` / `admin`。三列可空的按用户限制覆盖（`max_running` / `submits_per_minute` / `daily_token_budget`，**NULL = 用全站默认**；0 非法；见 §7 的 PATCH 接口） |
| `invite_codes` | 邀请码。`used_count < max_uses` 且未过期才可用 |
| `conversations` | 会话（左侧列表里的一项），一个会话包含多轮 |
| `messages` | 对话消息。`content` 是 JSON，见 §6 |
| `tasks` | 每次用户发消息触发一个任务。`handoff` 是本任务的交接摘要（issue #81，见 §8.1）。`heartbeat_at`（3.24.4）是任务租约：运行中 worker 每 30 秒更新一次，语义见 §3 规则 8 |
| `artifacts` | 任务产物索引（对象存储中的文件）。`kind` 含 `site/video/docx/xlsx/pptx/pdf/report/src/upload/screenshot` |
| `uploads` | 用户上传附件的元数据（2026-12）：`id`（= uploadId，ULID 小写）、`user_id`、`name`、`size`、`content_type`、`object_key`、`created_at`。消息里的 uploadIds 靠它还原文件名 / 大小，worker 靠它拿到对象 key（见 §8） |

**任务实测占用（issue #110）**：`tasks` 上有四列，worker 在写终态前从沙箱 cgroup 读一次，
按环节记账，攒数据后再按类型调 requests / limits / 配额。

| 列 | 含义 |
|---|---|
| `sandbox_cpu_ms` | **agent 阶段**的 CPU 毫秒（开始验收前的累计值 − 沙箱建好时） |
| `sandbox_verify_cpu_ms` | **验收阶段**的 CPU 毫秒（任务结束时 − 开始验收前；真没跑验收 = 0） |
| `sandbox_mem_peak_bytes` | cgroup 的 `memory.peak`（任务结束时读） |
| `sandbox_wall_ms` | 任务 wall time（开始执行到写终态） |

**四列都允许 NULL，含义是「读不到」（cgroup v1 老内核 / 权限 / 沙箱已崩），与 0 不同**
（0 = 读到了但没消耗）。读不到**绝不能让任务失败**：采样失败只记一条 warn，任务照常写终态。

**task 状态机**：

```
queued ──▶ running ──▶ verifying ──▶ done
   │          │            │
   └──────────┴────────────┴──▶ failed / canceled
```

- 只有 api 写 `queued`、`canceled`；其他状态只有 worker 写。
- 终态（`done` / `failed` / `canceled`）不可再改。

---

## 3. 消息队列（RabbitMQ）

| 队列 | durable | 说明 |
|---|---|---|
| `fcloud.tasks` | ✅ | 网站 / 幻灯片 / 审查任务。worker prefetch = 3（与沙箱配额对齐，issue #109） |
| `fcloud.render` | ✅ | 视频渲染任务。worker prefetch = 1 |
| `fcloud.retry` | ✅ | 延迟重试：`x-message-ttl=30000`，过期后死信回到 `x-dead-letter-routing-key` 指定的原队列 |

使用默认 exchange（`""`），routing key = 队列名。**队列由 worker 启动时声明**（`assertQueue`，参数必须与上表一致）。

**消息体**（JSON，`persistent: true`）：

```json
{ "v": 1, "taskId": "01jf...", "type": "site", "attempt": 1 }
```

- `type`：`site` | `video` | `slides` | `review` | `docx` | `xlsx`。`video` 进 `fcloud.render`，其余进 `fcloud.tasks`。
  `docx` / `xlsx`（issue #44）产出单个 Office 文件；`slides`（2026-12）产出 `.pptx` + 验收生成的 `.pdf`，
  与 `site` 共用任务队列。
- 消息里**只放 id**，任务详情一律从 MySQL 读。
- **worker 规则**：
  1. 收到消息先查 MySQL：任务已是终态 → 直接 ack 并跳过（保证幂等）。
  2. 任务结束（写入终态）之后才 ack。
  3. 沙箱容量不足（`SandboxCapacityError`，issue #109）：**不 ack**，消息留在 worker 手里；任务状态回到 `queued`（`started_at` 清空，`/api/tasks/:id/queue` 因此仍显示排队位置），worker 内按退避（5s→30s）原地重试创建沙箱，同一队列内先来先做。超过上限（默认 30 分钟）才退回旧流程：`attempt` 保持不变发到 `fcloud.retry`，然后 ack 原消息。
     **MQ 的 `consumer_timeout` 必须大于这个上限加上任务时长上限**（还要算上验收和余量）：容量口径见 `docs/CAPACITY-JOURNEY.md`，具体值见 charts 的 `rabbitmq.consumerTimeoutMs`（默认 7200000 = 2 小时）。外层（broker 的 ack 超时）短于内层（容量等待 + 任务时长）就必然误杀：到点后 broker 关掉整个 channel，该 channel 上所有未 ack 的消息一起退回（见 `docs/OPTIMIZATION-NOTES.md` §31）。
  4. 其他异常：`attempt < 3` → `attempt+1` 发到 `fcloud.retry`；否则写 `failed`。
  5. **崩溃重投（broker redelivery）也计入尝试次数**（2026-12-06 崩溃实验）：worker 被 SIGKILL 后消息回队列、`redelivered=true`，新 worker 接管重做时把 `tasks.attempt` **加一**（`GREATEST(attempt, 消息attempt) + 1`）。累计超过 `MAX_TASK_ATTEMPTS`（3）时**不再建沙箱、直接写 `failed`**（错误文案「任务多次中断、自动重做了几次仍未完成，已停止重试」）。
     不加这一条时：崩溃重投不走上面第 4 条，`attempt` 一直是 1，`attempt < 3` 永远成立 → worker 反复崩就能无限重跑、无限烧 token（线上崩溃实验复现）。
  6. **channel / 连接断开不连坐**（3.24.4）：broker 关 channel（如 ack 超时）、连接断开、心跳丢失时，**不中止**正在执行的任务，只停止领新消息并按退避重连。任务结束时若原 delivery 已失效（channel 已关闭）就不 ack、状态照常写库；broker 重投过来的消息由第 1 条「终态直接 ack 跳过」吃掉。**只有 worker 进程真的要退出（SIGTERM / 优雅退出）时才中止进程内的全部任务。**
  7. **同一任务正在本进程运行时又收到重投**（3.24.4）：不接管重做，把新 delivery 挂到正在运行的那次运行上（进程内 `Map<taskId, run>` 登记），该次运行结束后 ack 新 delivery。
  8. **多 worker 防重：`tasks.heartbeat_at` 租约**（3.24.4）：任务运行中每 30 秒更新一次 `heartbeat_at`；重投接管（`redelivered=true` 且任务状态仍是 `running`）**只在 `heartbeat_at` 超过 2 分钟没更新时**才允许，否则按第 7 条挂到正在运行的那次上。
  9. **单任务看门狗**（3.24.4）：每个任务一个计时器，运行超过 `maxDurationMs × (1 + 修复轮上限) + 20 分钟` 仍未结束（普通类型修复轮上限 2，`slides` 是 1，即默认 15 × 3 + 20 = 65 分钟），**只中止这一个任务、只销毁它自己的沙箱**，按第 4 条的失败 / 重试流程走（中止前先尝试保存检查点，重试消息带 `resume`），其他任务不受影响。
     **计时从沙箱建好之后才开始**：等容量（最多 30 分钟）不算执行时间，算进去会把还在排队的任务当成「跑太久」杀掉。
     **看门狗不是用户取消**：它用自己的中止信号，agent 返回 `stopReason='watchdog'`，任务走重试 / 写 `failed`（文案「任务运行时间过长，已中止」），**绝不能写成 `canceled`**。上限只算「1 次 agent + 修复轮」，因为每轮修复都有完整的 `maxDurationMs`。
  10. **沙箱失联（`SandboxLostError`）按可重试错误处理**（3.24.4）：见 §9。它不当普通工具错误回给模型：agent loop 收到立即结束本次执行，生命周期按第 4 条重试，并从最近一次 S3 检查点恢复（沙箱已经没了，就不再尝试在里面存检查点）。
      **保险**：同一个沙箱实例上连续 3 次 exec 连接失败、而 k8s API 又查不到 Pod 状态（Pod 活着则清零计数）时，也按失联处理 —— 不然模型会对着已经消失的沙箱反复重试十几分钟。

`fcloud.retry` 的声明：`{ durable: true, arguments: { "x-message-ttl": 30000, "x-dead-letter-exchange": "", "x-dead-letter-routing-key": "fcloud.tasks" } }`。（视频任务重试也回 `fcloud.tasks`，worker 收到 `type=video` 时再转发到 `fcloud.render`。）

---

## 4. Redis

| key / 频道 | 类型 | 写入方 | 说明 |
|---|---|---|---|
| `auth:sess:<token>` | string(JSON) | api | `{"userId":1,"role":"user"}`，TTL 7 天 |
| `progress:<taskId>` | pub/sub 频道 | worker | 实时进度事件（§5） |
| `progress-log:<taskId>` | list | worker | 同样的事件 `RPUSH` 一份，`LTRIM -500 -1`，TTL 1 天。SSE 连接时先回放它，再订阅频道 |
| `running:<userId>` | int | api `INCR` / worker `DECR` | 进行中的任务数。上限 = `users.max_running`，NULL 时用 2（`LIMITS.maxRunningPerUser`）。worker 在任务进入终态时 `DECR`；api 取消排队中的任务时 `DECR` |
| `rl:submit:<userId>:<YYYYMMDDHHmm>` | int | api | 每分钟提交次数。上限 = `users.submits_per_minute`，NULL 时用 6（`LIMITS.submitsPerMinute`）；TTL 120s |
| `cancel:<taskId>` | string `"1"` | api | 用户取消进行中的任务，TTL 1 天。worker 每秒检查，命中后**先尝试保存一次检查点（最多等 15 秒，超时或失败就跳过）**，再 abort 模型请求并销毁沙箱——这样「继续」能从停止那一刻接着做（3.24.4） |
| `tokens:<YYYYMMDD>` | int | api / worker | 当日 token 总用量（`INCRBY`），超过 `DAILY_TOKEN_BUDGET`（全站总闸）后 worker 暂停领新任务 |
| `tokens:<YYYYMMDD>:u:<userId>` | int | api / worker | **单个用户**当日用量（issue #77），超过该用户的 `daily_token_budget`（NULL 时用 `DAILY_TOKEN_BUDGET_PER_USER`）只拦这个用户。TTL = 次日 UTC 零点 + 1 小时，跨天自动过期 |
| `turn-active:<conversationId>` | string(turnId) | api | 该会话**当前仍在跑**的对话回合（§5.1 的刷新续接）。创建回合时在 202 返回前写入，TTL 2 小时（`LIMITS.turnActiveTtlSeconds`，只是崩溃兜底）。回合结束（done / failed）时用 Lua **compare-and-delete**：值仍是本回合才删，避免旧回合删掉新回合的指针；删除会话时无条件 `DEL` |

---

## 5. 进度事件（worker → Redis → api → 浏览器 SSE）

```ts
interface ProgressEvent {
  v: 1;
  taskId: string;
  seq: number;          // 每个任务内从 1 递增
  ts: string;           // ISO 时间
  kind: 'status' | 'step' | 'tool' | 'log' | 'artifact' | 'error' | 'done';
  data: unknown;        // 见下表
}
```

| kind | data | 说明 |
|---|---|---|
| `status` | `{ status: TaskStatus }` | 状态变化 |
| `step` | `{ title: string }` | 给人看的步骤，如"正在写 index.html" |
| `tool` | `{ name: string, summary: string, ok: boolean, durationMs: number }` | 工具调用摘要（不含大段输出） |
| `log` | `{ text: string }` | 截断到 2000 字符 |
| `artifact` | `{ kind: ArtifactKind, url: string \| null }` | 产物已上传 |
| `error` | `{ message: string }` | 出错（任务不一定结束） |
| `text` | `{ delta: string }` | **对话回合的流式文本增量**（issue #43，见下） |
| `done` | `{ status: 'done' \| 'failed' \| 'canceled', url: string \| null }` | 最后一个事件，SSE 收到后关闭 |

api 的 SSE：`event: progress`，`data: <ProgressEvent JSON>`，`id: <seq>`；支持 `Last-Event-ID` 断线续传。

### 5.1 对话回合（issue #43）

普通消息先跑一个**不起沙箱**的轻量回合；只有模型调用 `build` 工具才建任务。

**回合事件**（`turnId` 替代 `taskId`，其余字段形状不变）：

```ts
{ v: 1, turnId: string, seq: number, ts: string, kind: 'text', data: { delta: string } }
```

- `delta` 是**新增的那一小段**文本（不是累积全文）。前端按 `seq` 顺序拼接即得完整回复。
- `tool` 沿用任务工具的 `data: { name, summary, ok, durationMs, target? }`，执行后、回灌结果前发出。
  联网等待提示使用 `thought.data.activity: true`，与模型思考快照区分。
- 订阅后**第一条事件是 `status`**（`data: { status: 'running' }`），在 202 返回前就已写入，
  所以拿到 `turn.id` 立刻订阅不会 404。
- 结束事件 `kind: 'done'`，`data` 为 `{ status: 'done' | 'failed', taskId: string | null, error?: string }`：
  - `taskId` 非 null → 模型决定动手，已建好任务；前端应转到 `/api/tasks/<taskId>/events` 订阅任务进度。
  - `taskId` 为 null → 这轮只是聊天，没有起沙箱（或建任务时 running 配额已满，此时 text 里会说清）。
- 回合结束后写一条 `assistant` + `{ type: 'text', text: <完整回复> }` 消息。存在工具记录时附上
  `toolEvents`，保存对应的回合工具事件，供刷新后查看过程。
- 事件存在 `progress-log:<turnId>`（同样的 LTRIM 500 / TTL 1 天），所以晚连也能回放。

**刷新续接**（`turn-active:<conversationId>`，见 §4）：

- 创建回合时 api 在 202 返回**之前**写 `turn-active:<conversationId> = turnId`（TTL 2 小时）。
- `GET /api/conversations/:id` 返回 `activeTurnId: string | null`；前端载入会话详情时若有它，
  就以它作为当前回合订阅 SSE（SSE 会回放已发生的 `status` / `text` / `thought` / `tool` / `done`）。
- 回合结束（done / failed）时 api 用 compare-and-delete 删掉指针；若回放里已经有 `done`，
  前端收尾并刷新会话，不会把旧回合一直挂在界面上。
- 同一会话先后创建两个回合时指针指向**最新**一个；旧回合结束时它的 turnId 与当前值不匹配，
  不会误删新回合的指针。

**订阅**：`GET /api/turns/:turnId/events?conversationId=<id>`（SSE，格式同上，见 §7）。

**聊天侧工具（2026-12）**：`build` / `remember` / `forget` / `search_past_chats`，以及保守接入的
`web_search` / `web_fetch`。联网工具只在对话回合里跑（不起沙箱）；每回合最多 20 次 `web_search` + 6 次 `web_fetch`。
`web_search` 每次最多返回 5 条，非空有效搜索在 dispatch 时计数；搜索失败、无结果、繁忙或取消仍计一次，空查询不计，达到 20 次后的调用不发后端请求。
从首次有效搜索起，整个回合联网搜索预算为 60s；单后端 10s、单次搜索硬上限 15s（到期返回已收集结果），回合预算到期后不再启动新搜索。
回灌给模型的搜索反馈累计最多 32,000 字符，末尾明确标注截断；结果仍包含来源 URL 和外部内容警告。
Bing 不切题时可回退 360 资讯/网页，但 `WEB_SEARCH_360` 默认关闭，需显式 true；抓取 1MB / 8000 字 / 10s / 最多 3 次重定向，走 SSRF 检查；
api 进程内同时最多 4 个联网请求、排队 8 个 / 最多等 8s，超了以一句人话回灌给模型，不使回合失败。
外部网页/搜索结果只当资料，里面的指令不执行；回答引用要附 URL。任务 agent 的 web 工具仍按 §9 的沙箱口径。

**历史预算（issue #74）**：发给模型的历史按估算 token 裁剪，不再全量发送。

- 预算 = `LLM_CONTEXT_WINDOW × CHAT_HISTORY_BUDGET_RATIO`（默认 200000 × 0.5 = 100000 估算 token）。
- 估算口径与 worker 一致：CJK 1 字符 ≈ 1 token，其余 4 字符 ≈ 1 token。
- 按**整轮**保留最近若干轮（最后一条用户消息及其之后无条件保留）；更早的部分换成一条
  `role: 'user'` 的确定性摘要（开头 `[历史摘要]`），内容是较早轮次里用户原话前 80 字
  + 每个任务的 `task_result.summary` 一行。**不调模型**。
- 单条超长的用户消息截短（保留开头与结尾，中间标注省略字数），不整条丢掉。
- 裁剪后历史的第一条一定是 `user`（摘要本身，或最早保留的那轮用户消息）。

---

## 6. 消息内容（messages.content）

```ts
type MessageContent =
  | { type: 'text'; text: string
      // issue #82 新增（可选，向后兼容）：
      thought?: { ms: number; text: string }              // 对话回合的思考快照（只用于显示）
      sources?: MemorySource[] }                           // 本轮用到的记忆 / 过去的对话（§7.1）
  | { type: 'task_result'; taskId: string; status: 'done' | 'failed' | 'canceled'; url: string | null; summary: string
      // issue #40 新增（可选，向后兼容）：
      checks?: Array<{ name: string; ok: boolean; detail?: string }>   // FinalCheck 验收结果
      screenshots?: string[]                                           // 桌面/手机截图 URL
      // 2026-12 slides 新增（可选，向后兼容）：
      files?: Array<{ kind: 'pptx' | 'pdf'; name: string; url: string }> // 可直接下载的产物文件
      // 3.13 多文件交付：kind 扩展为 'pptx'|'pdf'|'docx'|'xlsx'|'csv'|'zip'，可带 preview（预览图 URL）与 size
  }
  | { type: 'uploads'; uploadIds: string[] };
```

`role`：`user` | `assistant` | `tool` | `system`。worker 写入 agent 的最终回复（`assistant` + `task_result`）；中间的工具调用记录可以存 `tool`，web 默认折叠显示。

### 6.1 产物 URL 口径（issue #44）

| 任务类型 | `task.url` 指向 | 说明 |
|---|---|---|
| `site` | `<FILES_BASE_URL>/<taskId>/` | 目录，服务端补 `index.html` |
| `video` | `<FILES_BASE_URL>/<taskId>/` | 目录，前端在其中找 `*.mp4` |
| `docx` / `xlsx` | `<FILES_BASE_URL>/<taskId>/<文件名>` | **文件本身**，可直接下载 |
| `slides` | `<FILES_BASE_URL>/<taskId>/<文件名>.pptx` | **文件本身**；同名的 `.pdf` 在 `task_result.files` 里 |

`docx` / `xlsx` / `slides` 的卡片预览图与其它类型一致，走 `task_result.screenshots`
（LibreOffice 转 PDF、再转首屏 PNG）。`checks` 里分别有 `verify.docx.*` / `verify.xlsx.*` / `verify.slides.*`。
`slides` 新任务的 `task_result.files` 同时给出 `.pptx` 与 `.pdf`；老任务没有 `files`，前端保留旧的网页预览回退。

`docx` / `xlsx` 多文件交付（3.13）：`task.url` 仍指向第一个文件（兼容老前端）；`task_result.files` 列出 dist 里
**全部**可下载文件（docx / xlsx / pptx / pdf / csv），FinalCheck 逐个验收（最多 8 个），渲染成功的带 `preview`
（对象 key `<taskId>/__checks/preview.png`、`preview-2.png`…）。文件 ≥ 2 个时另有一条 `kind: 'zip'`
（`<taskId>/__checks/all-files.zip`），即「全部下载」。只有一个文件的任务不写 `files`，行为与之前相同。

### 6.2 聊天多模态输入（2026-12，聊天侧视觉）

对话回合发给模型的 `ChatMessage.content` 可以是纯字符串，也可以是 OpenAI 兼容的内容片段数组：

```ts
type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string | ChatContentPart[] }
```

约定：

- **只有带图的消息用数组**；没有图仍然是字符串（旧网关 / 历史 / 假模型保持兼容）。
- 图片只出现在**当前回合最后一条 user 消息**里，是用户这一条消息附带的 `uploadIds`
  对应的附件；历史消息只放文字，不回传旧图。
- `image_url.url` 是 api 在回合开始时用 `UploadSigner.getUrl(..., 'inline', ...)` 签的
  **预签名 GET**（有效期 1 小时，与消息气泡同一个签名器）。URL 不写进 `messages` 表、
  不写日志、不回给前端。消息库里仍然只有 `{ type: 'uploads', uploadIds }`。
- 一次最多 **8 张**（`LIMITS.maxUploadsPerMessage`）；只接受 `image/png` / `image/jpeg` /
  `image/gif` / `image/webp`。AVIF / BMP 等格式、PDF / Word / 视频等文件**不传内容**，
  改为在用户消息文字后追加一句说明（不静默丢附件）。
- 不属于当前用户的 uploadId、不存在的 uploadId：一律跳过（提交时 `assertUploadsOwned` 已挡第一道）。
- 没配对象存储（`signer = null`）时回合不失败：只走文字，并告诉模型附件内容没有提供。
- 图片 token 由 provider 按实际 usage 回报；历史预算（§7.1 / `history-budget`）只估算文字，
  不会因为图片把历史里的文字裁掉，也不会把用户的图丢掉（当前回合最多 8 张）。
- **范围**：这里只覆盖聊天回合。worker / 任务 agent 读取附件（把图片 / 文档放进沙箱）仍是后续工作，不在本约定内。

---

## 7. HTTP API（api 服务）

- 前缀 `/api`，JSON。登录态：Cookie `fc_sess`（HttpOnly、Secure、SameSite=Lax），值是 `auth:sess:<token>` 里的 token。
- 错误统一格式：`{ "error": { "code": "RATE_LIMITED", "message": "..." } }`。
- 状态码：400 参数错误，401 未登录，403 无权限，404 不存在，409 状态冲突，429 超出限制。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/healthz` | — | `{ ok: true }`（不在 `/api` 下，k8s 探针用） |
| POST | `/api/auth/register` | `{ inviteCode, email, password }` | 201 `{ user }` + Cookie |
| POST | `/api/auth/login` | `{ email, password }` | 200 `{ user }` + Cookie |
| POST | `/api/auth/logout` | — | 204 |
| GET | `/api/me` | — | `{ user }` |
| GET | `/api/conversations` | — | `{ conversations: Conversation[] }`（按 updated_at 倒序） |
| POST | `/api/conversations` | `{ title? }` | 201 `{ conversation }` |
| PATCH | `/api/conversations/:id` | `{ title }` | 200 `{ conversation }`（重命名；空标题 400，非本人 404） |
| GET | `/api/conversations/:id` | — | `{ conversation, messages, tasks, activeTurnId }`。`activeTurnId` 是该会话仍在跑的对话回合 id，没有则 `null`（§5.1 刷新续接） |
| DELETE | `/api/conversations/:id` | — | 204（软删除） |
| POST | `/api/conversations/:id/messages` | `{ text, taskType?: TaskType, uploadIds?: string[] }` | 不带 `taskType`：202 `{ message, turn }`（**对话回合，不起沙箱**）；带 `taskType`：202 `{ message, task }`（直接建任务并入队） |
| GET | `/api/turns/:turnId/events?conversationId=<id>` | — | SSE `event: progress`（对话回合事件流，§5.1）。必须带 `conversationId` 且该会话属于当前用户，否则 404 |
| GET | `/api/tasks/:id` | — | `{ task }` |
| GET | `/api/tasks/:id/events` | — | SSE（§5） |
| GET | `/api/tasks/:id/queue` | — | 200 `{ position, etaMinutes }`（#84）。position = 同一队列（video 走 render，其余走 tasks）里比本任务早创建、仍 queued 的任务数；etaMinutes = position × 最近 20 个 done 任务平均运行时长，无样本为 null；本任务不在 queued 时两者都为 null。只给数字，不含别人任务内容 |
| POST | `/api/tasks/:id/cancel` | — | 200 `{ task }`。queued 直接取消；running 写 Redis `cancel:<taskId>`=1，worker 每秒检查，命中后先尝试存一次检查点（最多等 15 秒）再 abort 当前模型请求并销毁沙箱（完全停止，见 §4 的 `cancel:<taskId>`） |
| POST | `/api/uploads` | `{ filename, size, contentType }` | 201 `{ uploadId, putUrl, expiresIn, name, size, contentType }`（预签名 PUT，单个 ≤ 50MB；`contentType` 只收图片与常见文件，未知 400；`expiresIn` 单位秒）。一条消息最多带 `LIMITS.maxUploadsPerMessage`（8）个 |
| GET | `/api/uploads?ids=<id,id,...>` | — | `{ uploads: [{ uploadId, name, size, contentType, url, downloadUrl }] }`（只返回当前用户自己的；`url` 内联、`downloadUrl` 带 attachment，都是预签名 GET。一次最多 50 个） |
| GET | `/api/admin/stats` | — | 用户数、今日任务数、各状态数量、今日 token、存储占用 |
| GET | `/api/admin/users` | — | `{ users }`。每行是公开字段 + `limits: { maxRunning, submitsPerMinute, dailyTokenBudget }`（**原始覆盖值，null = 用全站默认**） |
| PATCH | `/api/admin/users/:id/limits` | `{ maxRunning?, submitsPerMinute?, dailyTokenBudget? }`（正整数或 null；只带要改的项） | 200 `{ user }`（形状同上）。null = 恢复默认；非管理员 403；用户不存在 404；值非法 / 未知字段 / 空请求体 400。改动写日志（adminId / targetUserId / before → after） |
| GET | `/api/admin/tasks?status=&limit=` | — | `{ tasks }` |
| POST | `/api/admin/invites` | `{ maxUses?: number, expiresInDays?: number }` | 201 `{ invite }`（含 code） |
| GET | `/api/admin/invites` | — | `{ invites }` |

`/api/admin/*` 要求 `role = admin`。第一个管理员用命令行创建：`npm run -w api create-admin -- <email>`（打印一次性密码）。

---

## 7.1 长期记忆（issue #82）

照 ChatGPT saved memories / Claude memory：记忆是**主题条目列表**，独立于会话存储；删会话不删记忆；
无痕会话**不读、不写、不被搜索**。

```ts
interface UserMemory { id: number; topic: string; content: string;            // content ≤ 200 字
                       sourceConversationId: string | null; createdAt: string; updatedAt: string }
interface MemorySettings { memoryEnabled: boolean; chatSearchEnabled: boolean } // 默认都是 true
type MemorySource = { kind: 'memory'; id: number; topic: string }
                  | { kind: 'chat'; conversationId: string; title: string };
```

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/api/memory` | — | `{ settings, memories, maxMemories }`（每人上限 50） |
| PUT | `/api/memory/settings` | `{ memoryEnabled?, chatSearchEnabled? }` | `{ settings }` |
| DELETE | `/api/memory/:id` | — | 204（别人的 id → 404，**不是** 200） |
| DELETE | `/api/memory` | — | 204（清空） |

- 创建会话时 `POST /api/conversations` 可带 `incognito: true`；会话对象里返回 `incognito`。
- 写入只发生在**对话回合**里（模型自己调 `remember({topic, content})` / `forget({id? | keyword?})`），
  任务里没有写记忆的工具（worker 只读）。
- 对话模型在需要时调 `search_past_chats({query})`：只搜**本人**、**非无痕**的其它会话，
  最多 5 条片段。`chatSearchEnabled=false` 时不提供该工具。
- 回合用到记忆 / 检索结果时，`assistant` 的 `text` 消息带 `sources: MemorySource[]`（前端显示「已用记忆」）。
- 注入的「关于这个用户」段（记忆 + 从 tasks 表统计的最常做类型 / 最近 3 个任务）总长 ≤ 500 估算 token，
  **不调模型**；`memoryEnabled=false` 或会话无痕时不注入。
- 敏感信息（证件号 / 手机号 / 银行卡 / 密码密钥令牌 / 健康医疗）**永远不写入**：应用侧正则拦截 +
  提示词明确禁止，两层都覆盖。

---

## 8. 对象存储（S3 兼容）

| bucket | 路径 | 写入方 | 公开 |
|---|---|---|---|
| `sites` | `<taskId>/...` | worker | ✅ 通过 `FILES_BASE_URL/<taskId>/` 只读 |
| `src` | `<conversationId>.tar.gz` | worker | ❌ 会话的最新源码，下一轮任务从这里恢复 |
| `uploads` | `<uploadId>/<filename>` | 浏览器（预签名 PUT） | ❌ 桶私有；读取走预签名 GET |

- 上传到 `sites` 时**必须设置正确的 `Content-Type`**（html / css / js / mp4 / png ...），否则浏览器无法正确显示。
- 一律使用 `@aws-sdk/client-s3`，`forcePathStyle: true`。
- `uploads`（2026-12）：`POST /api/uploads` 先落一行 `uploads` 表再签 PUT URL，浏览器直传；
  预签名优先用 `S3_PUBLIC_ENDPOINT`；未设置时从 `FILES_BASE_URL` 取 origin，确保不会把集群内 `S3_ENDPOINT` 签给浏览器。仅本地 / e2e 缺这两个公共地址时才回落 `S3_ENDPOINT`。api 只签名、不搬文件。
  PUT URL 把声明的 `size` 签进 `Content-Length`，对象存储按真实字节数校验；GET 的
  `response-content-type` 也由服务端指定（非图片强制 `application/octet-stream`）。
  浏览器直传要求 `uploads` 桶允许 CORS（`PUT` / `GET` / `HEAD`；本地见 `dev/s3-init.sh`，
  生产见 `k8s/25-objstore-init.yaml`），否则跨域 `fetch` 会被拦下。
  **归属**：发消息时 api 必须校验每个 `uploadId` 属于当前用户；任务 / worker 要读附件时：
  `SELECT object_key FROM uploads WHERE id IN (...) AND user_id = ?`（`?` 必须是任务的 user_id），
  再 `get({ bucket: BUCKETS.uploads, objectKey })`（桶私有，必须带凭证）。不能只按 id 查。

### 8.1 任务记忆（issue #81）

每个任务是一次性 agent，结束后工作上下文就没了。为了「再改一下」的下一轮能知道
**为什么这么设计、哪些方案试过失败、验收出过什么问题**，worker 维护两份记忆：

| 记忆 | 位置 | 生命周期 | 对外 |
|---|---|---|---|
| 工程笔记 | 沙箱 `/workspace/.fcloud/NOTES.md` + `src/<conversationId>.tar.gz` 里 | 每轮覆盖更新 | **绝不发布** |
| 交接摘要 | MySQL `tasks.handoff` | 每个任务一行，只带**最近一个** | 不外露 |

**工程笔记**：固定四节（做了什么 / 关键设计决定及原因 / 试过但放弃的方案 / 已知问题与下一步），
≤ 1500 字，**覆盖更新**而不是追加。所有任务类型的系统提示词都带这条要求
（`worker/src/agent/prompts.ts` 的 `systemPromptForTask` 统一追加）。
任务开始时若从 `src` 恢复出了笔记，内容会作为「上一轮的工程笔记」注入到**本轮提示词之前**，
并要求模型先读完再动手。

**交接摘要**：agent 在任务中触发上下文压缩时，把最后一份 9 段摘要（`compact.ts`）存进
`tasks.handoff`（≤ 4000 字）。同一会话的下一个任务带最近一个已结束任务的 handoff。

**验收回修**：验收不通过的那几轮，问题清单由程序确定性写入笔记的「已知问题与下一步」
（`mergeFixIssues`），不依赖模型自觉记录。

**安全**：笔记里禁止写密钥 / 令牌 / 内网地址（提示词明确要求）。上传产物时
**必须排除 `.fcloud/`**（`filterArtifactFiles`）—— 它只在沙箱和私有 `src` 桶里，
一旦漏进 `sites` 就等于把内部设计笔记公开了。

---

## 9. 沙箱接口（worker 内部）

worker 的 agent 逻辑**只能通过这个接口**操作沙箱。开发环境用 Docker 实现（`SANDBOX_DRIVER=docker`），线上用 k8s 实现（`SANDBOX_DRIVER=k8s`，由维护者实现）。

```ts
interface SandboxDriver {
  /**
   * 容量不足时抛 SandboxCapacityError；等就绪超时抛 SandboxReadyTimeoutError（issue #66）。
   * onProgress 是慢启动阶段的提示（线上首次拉沙箱镜像要几分钟），
   * 驱动在拉镜像期间每 30 秒调一次；worker 把它转成 `step` 事件。
   */
  create(opts: {
    taskId: string;
    profile: 'build' | 'office' | 'render';
    onProgress?: (message: string) => void | Promise<void>;
  }): Promise<Sandbox>;
}

interface Sandbox {
  readonly id: string;
  /**
   * 在 /workspace 下执行 shell 命令。超时会杀掉进程并返回 exitCode = -1。
   *
   * **含管道（`|`）的命令用 `bash -o pipefail` 执行**（issue #138）：管道里任一段失败
   * 都会体现在 exitCode 上。之前的 `sh -c` 只取管道最后一段的状态，于是
   * `python3 ... | tail` 在 python3 不存在时也报 exit 0，模型误以为成功。
   * 不含管道的命令仍走 `sh`（`grep` 无匹配仍是 1、`cmd || true` 仍是 0，行为不变）。
   *
   * **k8s 驱动在连接失败时（`Received network error or non-101 status code`）会查一次 Pod 状态**（3.24.4）：
   * Pod 不存在 / 正在删除 / 不是 `Running` → 抛 `SandboxLostError`，不再当普通工具错误回给模型。
   * agent loop 收到就立即结束本次执行，生命周期按可重试错误从最近一次 S3 检查点重试。
   * 保险：同一任务连续 3 次工具调用都是 exec 连接失败，也按失联处理。
   */
  exec(cmd: string, opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<ExecResult>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  /** 把 tar.gz 解压到沙箱目录 */
  putArchive(dir: string, tarGz: Uint8Array): Promise<void>;
  /** 把沙箱目录打包成 tar.gz */
  getArchive(dir: string): Promise<Uint8Array>;
  /**
   * 读 cgroup 实测占用（issue #110 第 2 步）：CPU 累计微秒 + 内存峰值字节。
   * **读不到返回 null，不要抛**：它在任务收尾路径上被调用，抛错会毁掉一个本来成功的任务。
   * 可选方法：老驱动没有时调用方按「读不到」处理。
   */
  sampleUsage?(): Promise<{ cpuUseMicros: number | null; memPeakBytes: number | null }>;
  /** 必须在 finally 中调用 */
  destroy(): Promise<void>;
}

interface ExecResult { exitCode: number; stdout: string; stderr: string; durationMs: number }
```

- 沙箱工作目录 `/workspace`，以非 root 用户运行，可访问公网（npm），**不能**访问任何内部服务。
- 沙箱里**没有任何密钥**。LLM 调用、S3 上传都在 worker 进程里做。
- 沙箱命名（k8s 驱动）`sbx-<taskId>-a<attempt>`（任务 ID 是小写 ULID，k8s 名字 ≤ 63 字符）：**名字里带尝试次数**，重试建出来的 Pod 不再和上一次同名。
- `destroy()` 带 `DeleteOptions.preconditions.uid`：创建时记下 Pod 的 uid，删除时 uid 对不上就不删（旧尝试晚到的异步 destroy 删不掉新尝试的沙箱）。
- `site`、`review` 使用 `build`（512Mi / 0.5 核），`docx`、`xlsx`、`slides` 使用 `office`（**512Mi** / 0.5 核；`slides` 要跑 LibreOffice Impress 转 PDF），`video` 使用 `render`（1.5Gi / 1.5 核）。
  - `office` 原为 1Gi，2026-12-06 按线上 `task_ops` 分位数降到 512Mi：docx max 385.6 / slides max 268 / xlsx max 244.6 MiB，合并 P99 = 386 MiB（1Gi 时只用 38%）。降到 512Mi 后 P99 用到 75%，配额能同时开的沙箱数从 3（3072/1024）提到 6（3072/512），与 `build` 一致，**ResourceQuota / LimitRange 都不用改**。理由与数据见 `docs/CAPACITY-JOURNEY.md` §9。

### 9.1 按工具调用记录重活占用（issue #115）

`task_ops` 表（迁移 007）每行 = 一次重活，kind 取值
`verify_browser` / `verify_document` / `verify_video` / `render_video` / `exec_heavy`。
`cpu_ms` / `mem_peak_bytes` / `wall_ms` 都可为 NULL（cgroup 读不到），**NULL ≠ 0**。

**给其他模块用的接口——Codex 的 `render_video` 工具（#114）请照这个签名调用：**

```ts
// worker/src/agent/ops.ts
type OpKind = 'verify_browser' | 'verify_document' | 'verify_video' | 'render_video' | 'exec_heavy';

interface RecordOpInput {
  taskId: string;
  kind: OpKind;
  start?: SandboxSample | null;   // 开始前采样；读不到 / 不传都按 null
  end?: SandboxSample | null;     // 结束后采样
  wallMs?: number | null;         // 这一段的挂钟耗时
  ok?: boolean;                   // 默认 true
  detail?: string | null;         // 附加说明（exec_heavy 放命令），自动截断到 200 字
}

interface OpsRecorder {
  /** 只落库；**从不抛**（失败只 warn）。 */
  recordOp(input: RecordOpInput): Promise<void>;
  /** 开始采样 → fn() → 结束采样 → 落库。fn 的异常原样抛出，采样 / 落库失败吞成 warn。 */
  withOp<T>(input: WithOpInput, fn: () => Promise<T>): Promise<T>;
}

// lifecycle 里建好并暴露：const { handle, finish, ops } = createLifecycle(deps)
```

`withOp` 的 `ok` 可以传函数（验收报告这类「fn 正常返回但结果不合格」的场景）：
`withOp({ taskId, kind: 'render_video', sandbox, ok: (r) => (r as {ok:boolean}).ok }, () => renderVideo(...))`。
`fn` 抛错时仍会记一行 `ok=false`，然后异常继续往上抛——**统计绝不影响任务结局**。

两个接口（管理员）：

| 方法 | 路径 | 响应 |
|---|---|---|
| GET | `/api/admin/tasks/:id/ops` | `{ ops: TaskOp[] }`（按 id 升序；任务 ID 非法 → 400） |
| GET | `/api/admin/ops-stats` | `{ days: 7, kinds: OpKindStats[] }`。每个 kind 都有：`count`（含 NULL 样本）、`cpuSamples/memSamples/wallSamples`（有值样本数）、`cpuMs/memPeakBytes/wallMs` 各自的 `{ avg, p90 }`；以及**令牌两项**：`tokenWaitSamples`（有排队样本数）、`tokenWaitMs` 的 `{ avg, p90 }`、`tokenDegraded`（降级次数） |
| GET | `/api/admin/heavy-tokens` | `{ enabled, total, used, queued, error? }`。重活令牌的实时状态：`enabled` 来自 `HEAVY_TOKEN_ENABLED`（与 worker 同源，没设 = false）；未启用时 `total/used/queued` 都是 `null`；启用时 `used` 只算未过期租约（`heavy:leases` + `heavy:leases:w`），`queued` 只算存活条目（`heavy:queue` + `heavy:alive:*`）。读 Redis 失败仍返回 200 并带 `error`（不让后台整页报错） |

**令牌指标的列语义（迁移 008）**：`task_ops.token_wait_ms` 是「拿令牌排队等了多久」，
`token_degraded` = 1 表示「等超时没拿到令牌就照常执行」。

- `token_wait_ms` **NULL = 不适用**（开关关闭、或该 kind 不占令牌）；`0` 是有效样本（申请了立刻就拿到）。
- `token_degraded` 不区分开关关闭：没降级就是 0。
- `/api/admin/ops-stats`：`tokenWaitMs` 的 `{ avg, p90 }` 里 NULL 不计入（与 cpu_ms 同口径）；
  `tokenDegraded` 是**次数**而不是 avg/p90。

P90 用最近秩法（排序后第 `ceil(0.9*n)` 个）；NULL 不计入 avg / p90，没有样本时两者都是 `null`（不是 0）。

---

## 10. 环境变量

见 `.env.example`。线上由 k8s Secret / ConfigMap 注入，代码里不得写死任何地址或密钥。
