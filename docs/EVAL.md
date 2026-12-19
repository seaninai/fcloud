# agent 评测（scripts/eval）

> 英文版：[EVAL.en.md](./EVAL.en.md)

改工具、改提示词之后，**到底是不是变好了**？靠人点几道题看不出来：有的题本来就会通过，
有的题只是换了个方式失败。这套脚本把固定的题库在某个 fcloud 环境上跑一遍，收集指标，
再把两次结果并排比出来 —— 用来回答「改前 vs 改后」。

两条命令：

```bash
# 1. 跑一轮，结果写进 results/before.json
EVAL_COOKIE=<你的 fc_sess> node scripts/eval/run.mjs \
  --base http://127.0.0.1:8000 --cases all --repeat 3 \
  --out results/before.json --label before

# 2. 对比两次
node scripts/eval/compare.mjs results/before.json results/after.json
```

---

## 1. 准备 EVAL_COOKIE

脚本**不处理账号和密码**，只接受一个已经登录的会话 cookie（`fc_sess`）。

1. 在浏览器里打开目标环境（例如 `http://127.0.0.1:8000/app`），正常登录。
2. 开发者工具 → **Application / 应用** → Cookies → 选这个站点 → 找到 `fc_sess`，复制它的值
   （或者 Network / 网络面板里任意一个 `/api/...` 请求的 `Cookie: fc_sess=...` 整段也可以）。
3. 放进环境变量：

   ```bash
   # bash / Git Bash
   export EVAL_COOKIE='fc_sess=粘贴的值'
   # PowerShell
   $env:EVAL_COOKIE='fc_sess=粘贴的值'
   ```

**不要把 cookie 贴进 issue、PR、聊天记录或截图。** 它等同于这个账号的登录态。
脚本自己也不会打印它 —— 日志里只会出现 `abcd…（已隐藏 39 字符）` 这样的脱敏形式。

cookie 的有效期是 7 天（Redis `auth:sess:<token>` 的 TTL）；过期后脚本会报
「登录态无效或已过期（EVAL_COOKIE 需要重新获取）」，重新复制一份即可。

> **跑哪里的环境**：本地 `docker compose -f docker-compose.dev.yml up -d` 起的那套、
> 或你被授权的测试环境都可以。**不要拿线上跑**：每跑一轮都会真的建任务、真的消耗模型 token。

---

## 2. 常用命令

```bash
# 全量：13 题 × 3 次
node scripts/eval/run.mjs --base http://127.0.0.1:8000 --cases all --repeat 3 --out results/after.json --label after

# 只跑几道题（改提示词只影响文档类时最省时间）
node scripts/eval/run.mjs --base http://127.0.0.1:8000 --cases docx-from-attachment,pptx-pitch --out results/docx.json

# 失败后自动补一句「继续」（次数会单独记在结果里）
node scripts/eval/run.mjs --base http://127.0.0.1:8000 --cases all --repeat 1 --auto-continue --out results/ac.json

# 中途 Ctrl+C 之后接着跑（跳过结果文件里已完成的题）
node scripts/eval/run.mjs --base http://127.0.0.1:8000 --cases all --repeat 3 --out results/after.json --resume

# 留下这次的测试会话排查（默认跑完会删）
node scripts/eval/run.mjs --base http://127.0.0.1:8000 --cases web-landing --keep --out results/one.json

# 对比（写到文件再贴进 PR）
node scripts/eval/compare.mjs results/before.json results/after.json --out results/diff.md
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--base` | 必填 | 目标环境地址（api 的根，例如 `http://127.0.0.1:8000`） |
| `--cases` | `all` | `all`，或逗号分隔的题目 id |
| `--repeat` | `1` | 每道题跑几次。**对比用建议 3**：低于 3 次的结论在表里会标「样本少，仅供参考」 |
| `--out` | 必填 | 结果文件（JSON）。目录不存在会自动建；跑的过程里**增量写盘** |
| `--concurrency` | `2` | 同时最多几个任务。线上每用户上限就是 2（`LIMITS.maxRunningPerUser`），调大只会更快拿到 429 |
| `--auto-continue` | 关 | 失败 / 没建任务时自动回复一次「继续」，次数单独记录 |
| `--keep` | 关 | 保留本次创建的测试会话（默认删掉） |
| `--resume` | 关 | 跳过结果文件里已经 `completed` 的题 |
| `--timeout` | `1500` | 单条消息等待上限（秒）。超时按「执行出错」记，不会拖住整轮 |
| `--label` | 空 | 写进结果文件的标签，对比时当标题用（`before` / `after` 之类） |

提交频率：api 的 `submits_per_minute` 默认 **6 次/分钟**，脚本里做了客户端令牌桶，
超过会自动等 —— 所以全量 39 次提交至少需要约 7 分钟的下限时间，这是正常的。

退出码：`0` 全部通过；`1` 有 fail 或执行出错；`2` 参数 / 环境错误。

---

## 3. 题库（`scripts/eval/cases.json`）

13 题，覆盖 8 个 category：

| category | 题 | 考什么 |
|---|---|---|
| `web` | web-landing、web-redesign-followup | 建站 + 追问改样式 |
| `game` | game-2048、game-snake | 交互型小游戏 |
| `docx` | docx-from-attachment | 读附件 + 按模板产出 Word |
| `pptx` | pptx-pitch | 多页 PPT |
| `xlsx` | xlsx-budget、xlsx-from-attachment | 表格 / 公式 / 在附件基础上改 |
| `report-chart` | report-chart | 数据图表报告 |
| `chat-answer` | chat-solve-math、chat-explain-concept | **反例**：该在聊天里答，不该建任务 |
| `image-followup` | image-color-followup | 看图回答 → 追问再建站 |
| `image-followup` | multi-turn-images-combine | 多轮连续传图：第 2 轮再传一张图，两轮的图要同时看到（全程只在聊天里答） |

题目字段：

```jsonc
{
  "id": "docx-from-attachment",        // 唯一
  "category": "docx",
  "prompt": "……",
  "attachments": ["sample-report.docx"], // 可选，指向 scripts/eval/fixtures/
  "followUp": "……",                     // 可选，第二条消息（测追问）
  "followUpAttachments": ["sample-accent.png"], // 可选，追问那条消息带的附件（多轮连续传图用）
  "expect": {
    "mustBuild": true,                  // 该不该建任务（反例写 false）
    "deliverableType": "docx",          // site / docx / xlsx / pptx / video / none
    "keywords": ["工作汇报", "风险"]     // 回复 / 成品 / 验收里至少要出现这些词
  }
}
```

**判 pass / fail 的口径**（纯函数在 `scripts/eval/lib/verdict.mjs`）：

- `mustBuild: true`：必须建了任务，且终态是 `done`，成品类型对得上，关键词齐全；
- `mustBuild: false`：必须**没有**建任务，且回答里关键词齐全（「解这道题」得答出正确答案，不能只聊天不干活）；
- **画面质量不自动判**：配色 / 排版是否好看，脚本只记录成品链接与截图路径（`url` / `screenshots`），留给人看。

重新生成 fixtures（小 PNG / 小 docx / 小 xlsx，纯 Node 生成、内容全是虚构的假数据）：

```bash
node scripts/eval/fixtures/gen-fixtures.mjs
```

---

## 4. 指标

| 指标 | 含义 | 从哪来 |
|---|---|---|
| 成功率 | `completed` 且 `pass` 的运行数 / `completed` 运行数 | 脚本判定 |
| 平均耗时 | 任务从 `started_at` 到 `finished_at`（未结束算到当时） | `GET /api/tasks/:id/metrics` |
| 平均调用次数 | **工具调用次数**（不是模型轮数） | 同上（`toolCalls`） |
| 平均 token | `tokens_in + tokens_out` | 同上 |
| 需要「继续」的比例 | 该次运行有没有用掉自动「继续」 | 脚本记录 |

`compare.mjs` 输出的 markdown：**回归**（改前通过、改后失败）放最上面，然后每个指标一张表
（类别 × 改前 / 改后 / 变化，✅ 变好、⚠️ 变差），再是逐题变化，最后给复现命令。
**样本少于 3 次的类别会标「样本少，仅供参考」**。

口径上要知道的几件事：

- **回归按题算**：改前有任何一次通过、改后一次都没通过，就是回归。3/3 → 2/3 这种波动不算。
- **成功率的分母是各自文件里的 completed 数**：某一侧少跑了几题，不会被另一侧「补齐」。
- **工具调用次数是下限**：它从 Redis 进度日志里数，日志只保留最近 500 条（`LIMITS.progressLogMax`）。
  超长任务里这个数会偏小，接口里带 `truncated: true` 标记。要精确值得让 worker 落库（另一个改动）。
- 老环境（还没部署这个接口）拿不到 metrics 时，调用次数与 token 显示 `—`，不影响其它指标。

---

## 5. 一次全量大概要花多少

**下面是估算，不是实测**（按 `docs/STRESS-PLAN.md` 记录的线上单任务量级推算）：
`site` 约 15 万 tokens_in、`docx` 约 78 万、`slides` 约 20 万、解题类聊天几千。

| 项 | 13 题 × 1 次 | 13 题 × 3 次（对比用） |
|---|---|---|
| tokens_in | 约 90–150 万 | 约 270–450 万 |
| tokens_out | 约 3–6 万 | 约 10–18 万 |
| 时长（并发 2） | 约 20–30 分钟 | 约 50–90 分钟 |
| 调用次数上限 | 13 次提交 | 39 次提交（按 6 次/分钟限流，至少约 7 分钟） |

单用户日额度 `DAILY_TOKEN_BUDGET_PER_USER` 默认 3 亿，跑一轮远低于这个值；
全站日额度默认 10 亿。真正的开销是**模型费用**和**时间**，所以：

- 改提示词只影响某一类时，用 `--cases` 只跑那几题；
- 只看「有没有变差」，`--repeat 1` 就够（但表里会标「样本少」）；
- 正式结论用 `--repeat 3`。

---

## 6. 规则：每次改工具或提示词，上线前必须跑一次

**任何改动 `worker/src/agent/` 的工具、验收逻辑、系统提示词，或 `api/src/chat-*.ts` 的对话提示词的 PR，
合并前必须跑一次评测，并把 `compare.mjs` 的输出贴进 PR 描述。**

- 对比基线用上一个已发布的版本（或 main）在同一环境上跑出来的结果；
- 出现回归（表最上面那节）要在 PR 里说明原因，或者修掉再跑；
- 只改文档 / 只改 UI 的 PR 不需要跑。

这么定是因为：提示词和工具的改动**很容易一边修好一边弄坏**别的题型 ——
比如为了省 token 收紧文档轮数，可能让 PPT 少一页；为了少一次追问，可能让「解题」那类反例去建任务。
单看某一个题看不出来，跑一遍全量对比才看得见。

---

## 7. 实现说明（给改这份脚本的人）

| 文件 | 作用 |
|---|---|
| `scripts/eval/run.mjs` | 主流程：建会话 → 发消息（带附件）→ 等 SSE → 追问 → 自动继续 → 判分 → 增量写盘 → 清理 |
| `scripts/eval/compare.mjs` | 对比两份结果，输出 markdown |
| `scripts/eval/lib/client.mjs` | 公开 API 客户端（手写 SSE 解析、cookie 脱敏、提交令牌桶） |
| `scripts/eval/lib/verdict.mjs` | **纯函数**：pass / fail 判定、成品类型推断、关键词归一化 |
| `scripts/eval/cases.json` | 题库 |
| `scripts/eval/fixtures/` | 题库附件 + 生成器（`node scripts/eval/fixtures/gen-fixtures.mjs`） |
| `api/src/task-metrics.ts` | `GET /api/tasks/:id/metrics`（只读，只看自己的任务） |

脚本走的是**和网页前端同一套公开接口**，不直连数据库：

1. `POST /api/conversations` 建会话；
2. `POST /api/conversations/:id/messages` 发消息（不传 `taskType` → 对话回合；模型调 `build` 才建任务）；
3. `GET /api/turns/:turnId/events` 订阅回合，`done` 里的 `taskId` 非 null 就是建了任务；
4. 有任务就 `GET /api/tasks/:id/events` 等到终态，再读 `GET /api/tasks/:id` 与 `/metrics`；
5. 附件走 `POST /api/uploads` 拿预签名 PUT 地址，直接 PUT 字节（uploadId 放进消息体）。

测试（CI 与本地都跑，不需要真环境）：

```bash
npm run test:eval          # 假 HTTP 服务器 + compare 快照 + 纯函数
```

其中 `scripts/eval/__tests__/fake-api.mjs` 是一个只实现这几个端点的假服务器，
覆盖建会话 / 等待 / 追问 / 自动继续 / 清理 / `--resume` / 401 脱敏。
