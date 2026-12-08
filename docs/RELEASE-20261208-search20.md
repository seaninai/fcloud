# fcloud 2.1.0 — 2026-12-08 聊天联网搜索提升

> 版本：**2.1.0**。本次只提升聊天侧联网搜索的调用上限，其他行为不变。

## 中文

### 这次更新了什么

聊天里问「最近发生了什么 / 帮我查一下」时，模型以前**一轮只能搜索一次**，一个关键词没搜到就只能说「没查到」。现在可以在同一轮里最多搜索 **20 次**，用不同关键词反复补查，更接近 FinalCheck 客户端那种多轮检索的体验。

### 具体改动

- `web_search` 每回合累计上限从 **1 次提升到 20 次**；第 21 次直接拒绝，不再向搜索引擎发请求。
- 新增**回合搜索总预算 60 秒**：用完就停止后续搜索，已搜到的结果保留给模型作答。
- 所有搜索反馈合计限制 **32,000 字符**：超出后按完整标题 + URL 截断，末尾明确标注已截断。
- `web_fetch` 仍是每回合 **1 次**，没有放宽。
- 取消回合时，排队中的搜索会被移除并释放并发名额。

### 计数口径

- 非空有效搜索在发起时计一次；失败、无结果、限流繁忙、被取消**都计一次**，不能靠重试绕过上限。
- 空查询不计数，也不发请求。

### 不变的部分

- 每次搜索仍最多返回 5 条结果。
- 单次搜索 10 秒、单次硬上限 15 秒；进程内 4 个并发名额、最多 8 个排队、最多等 8 秒。
- 360 资讯/网页兜底仍默认关闭（`WEB_SEARCH_360=false`）。
- 外部网页和搜索结果仍只当资料，不执行其中指令；引用要附 URL。
- 任务 agent 在 worker 里，本来就允许 60 个模型/工具轮次，本次不改。

### 验证

- `npm run typecheck`、`npm test` 全 workspace 通过：shared 23、web-tools 35、API 437、worker 701（70 个需外部服务的集成测试按默认规则跳过）、web 254。
- API 构建通过。
- 新增测试覆盖：0/1/19/20 次允许、第 21 次拒绝且无后端请求；同一响应多个搜索调用与跨轮累计共享计数；60 秒预算到期停止新请求；32,000 字符反馈上限保留 URL；取消释放并发名额。

### 已知限制

- 20 次搜索 × 多并发的 API 内存边界仍在隔离压测中，本次未给出 OOM 结论。
- 搜索仍依赖 Bing HTML 解析（失败回退 DuckDuckGo）；360 兜底默认关闭。
- 单轮 20 次搜索会明显增加延迟和 token 消耗，实际使用应只在需要多轮补查时触发。

## English

### What changed

In chat, when you ask “what happened recently” or “look this up”, the model could previously search **only once per turn**. One keyword with no useful result meant saying “couldn't find anything”. It can now search up to **20 times in the same turn**, refining with new keywords — closer to the multi-round retrieval behaviour of the FinalCheck client.

### Changes

- Cumulative `web_search` cap per turn raised from **1 to 20**. The 21st call is rejected without any backend request.
- New **60-second search budget per turn**: once used up, no further searches start; already collected results are kept for the answer.
- All search feedback is capped at **32,000 characters** in total; beyond that it is truncated on whole title + URL boundaries with an explicit truncation note.
- `web_fetch` remains **once per turn** and was not widened.
- Cancelling a turn removes queued searches and releases their concurrency slots.

### Counting rules

- A non-empty valid search counts when it is dispatched. Failures, zero results, limiter-busy and cancellations **still count**, so retries cannot bypass the cap.
- Empty queries are not counted and send no request.

### Unchanged

- Each search still returns at most 5 results.
- 10s per backend, 15s hard ceiling per search; 4 in-process slots, up to 8 queued, 8s maximum wait.
- The 360 news/web fallback stays off by default (`WEB_SEARCH_360=false`).
- External pages and search results remain data only; their instructions are not executed, and citations must include URLs.
- The task agent in the worker already allows 60 model/tool rounds and is unchanged.

### Verification

- `npm run typecheck` and `npm test` pass across the workspace: shared 23, web-tools 35, API 437, worker 701 (70 external-service integration tests skipped by the default command), web 254.
- API build passes.
- New tests cover: 0/1/19/20 calls allowed and the 21st rejected with no backend request; multiple calls in one model response and cross-round calls sharing the counter; the 60-second budget stopping new requests; the 32,000-character feedback cap preserving URLs; cancellation releasing slots.

### Known limitations

- The API memory boundary for 20 searches under concurrency is still being measured in an isolated environment; no OOM conclusion yet.
- Search still depends on Bing HTML parsing (falling back to DuckDuckGo); the 360 fallback remains disabled by default.
- 20 searches per turn noticeably increases latency and token usage; it should only trigger when multi-round refinement is genuinely needed.
