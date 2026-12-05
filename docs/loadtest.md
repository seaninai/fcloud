# 并发压测（`scripts/loadtest.ts`，issue #41）

用若干测试账号几乎同时提交 N 个任务，记录排队 / 运行时长、最终状态、重试次数，
期间每 5 秒读 `/api/admin/system` 采样节点 CPU / 内存 / 沙箱数 / 队列深度，
最后输出一份 Markdown 报告。

> **只写脚本，不对线上跑。** 线上压测由维护者执行。仓库里没有任何默认地址。

## 跑一次（本地）

```bash
# 1. 起一套本地栈（e2e 的独立栈也可以，见 docs/e2e.md）
docker compose -f docker-compose.dev.yml up -d
npm run -w api dev        # 另开一个终端
npm run -w worker start   # 另开一个终端

# 2. 准备账号：注册 2 个普通账号 + 1 个管理员（管理员用来读 /api/admin/system）
#    本地可以直接用 api 的 create-admin（它会把一次性密码打到 stdout）：
npm run -w api create-admin -- admin@example.com

# 3. 先演算（不发任何请求）
npx tsx scripts/loadtest.ts \
  --base-url http://127.0.0.1:8000 --allow-host 127.0.0.1 \
  --accounts user1@example.com:... ,user2@example.com:...

# 4. 真跑
npx tsx scripts/loadtest.ts \
  --base-url http://127.0.0.1:8000 --allow-host 127.0.0.1 \
  --admin-email admin@example.com --admin-password ... \
  --accounts user1@example.com:pass1,user2@example.com:pass2 \
  --tasks 4 --yes
```

## 参数

| 参数 | 说明 |
|---|---|
| `--base-url <URL>` | **必填**。目标地址；代码里没有默认值 |
| `--allow-host <host,...>` | **必填**。host 白名单，必须包含目标的 host（可写 `host` 或 `host:port`） |
| `--accounts <邮箱:密码,...>` | **必填**。逗号分隔；也可用 `LOADTEST_ACCOUNTS` |
| `--tasks <N>` | 任务数，默认 3 |
| `--admin-email` / `--admin-password` | 读 `/api/admin/system` 用；两个要一起给，缺省则跳过采样 |
| `--prompt` | 任务描述，默认「压测：做一个静态页面」 |
| `--type` | `site` / `slides` / `video` / `review`，默认 `site` |
| `--timeout <秒>` | 单任务等待上限，默认 600 |
| `--interval <秒>` | 系统采样间隔，默认 5（issue 要求） |
| `--yes` | 真的发请求；不加就是演算 |

环境变量（命令行优先）：`LOADTEST_BASE_URL`、`LOADTEST_ALLOW_HOST`、`LOADTEST_ACCOUNTS`、
`LOADTEST_ADMIN_EMAIL`、`LOADTEST_ADMIN_PASSWORD`。

## 防误打的三道闸

1. **没有默认地址**：不给 `--base-url` 直接退出码 2。
2. **host 白名单**：`--allow-host` 不含目标 host 就拒绝执行——复制粘贴错地址也不会打出去。
3. **默认演算**：不加 `--yes` 只打印计划（host、账号数、任务数、报告路径），一个请求都不发。

另外：报告只写到当前目录下固定的 `.loadtest/`（已 gitignore），文件名由脚本生成，
不接受任何路径参数；日志里不打印密码 / Cookie / token，出错只打状态码与错误码。

## 指标口径

| 指标 | 定义 | 来源 |
|---|---|---|
| 排队时长 | `startedAt - createdAt` | `GET /api/tasks/:id` |
| 运行时长 | `finishedAt - startedAt` | `GET /api/tasks/:id` |
| 重试次数 | `attempt - 1` | `GET /api/tasks/:id` |
| 系统采样 | CPU / 内存 / 沙箱数 / 队列深度 | `GET /api/admin/system` |

脚本不直连数据库。`/api/admin/system` 服务端有 10 秒缓存（`api/src/system.ts`），
5 秒采样会有一半是同一快照，所以报告里同时记 `fetchedAt` 便于识别重复。

本地 docker 环境读不到 k8s 指标（node CPU / 内存 / 沙箱数），报告里显示「—」属正常；
队列深度与消费者数在本地是有值的。

## 账号数量

每用户同时最多 2 个任务（`LIMITS.maxRunningPerUser`），所以 `--tasks 5` 至少需要 3 个账号。
账号不够时脚本在提交前就退出，并说明需要几个账号。

## 报告

默认 `./.loadtest/report-<时间戳>.md`：

- **汇总**：成功 / 失败 / 取消 / 超时、排队与运行时长的 p50/p95、重试总数、峰值 CPU / 内存 / 沙箱 / 队列深度
- **明细**：每个任务的 id、账号、状态、重试、排队、运行、提交状态码、错误摘要
- **系统采样**：逐次采样表 + 最后一条的队列明细（消息数 / 消费者）

有任务没成功时脚本以退出码 1 结束（方便 CI 里发现失败）。

## 本地验证记录（N=3）

在 `docs/e2e.md` 那套独立栈上跑（假模型，任务约 6 秒）：

```
完成：3/3 成功
排队时长 p50 / p95   54 ms / 109 ms
运行时长 p50 / p95   5.9 s / 6.1 s
重试总数             0
队列明细             fcloud.tasks 0/1 consumers、fcloud.render 0/1、fcloud.retry 0/0
```

（完整报告见 PR 描述。）
