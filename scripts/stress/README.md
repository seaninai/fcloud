# 重活令牌压测 / 正确性验证

`heavy-token.sh` 在**本地 k3d** 或**线上现有集群**上跑一批固定混合比例的任务（site / slides / docx / video），验证重活令牌（`HEAVY_TOKEN_ENABLED`）的行为并输出结构化报告。

> 本地硬件和假 LLM **不能代表线上容量**。本地只验证正确性（端到端、参数化、令牌不泄漏、视频不饿死、kill worker 后 TTL 回收）；吞吐 / 内存等容量数字请用同一脚本在线上节点跑。

## 它验证什么

- 任务混合：site 50% / slides + docx 30% / video 20%（比例可参数化），三组使用**同一批任务**（任务类型序列、prompt、假 LLM 等待时间都由固定种子决定）。
- 开关打开后：
  - `heavy:leases` / `heavy:queue` 在压测结束后为空（先等 TTL，再发一个清扫探针任务触发过期租约 / 僵尸队首清理）；
  - 视频（权重 3）不被饿死：所有 video 任务到 `done`；
  - `kill -9` 一个 worker（`kubectl delete pod --grace-period=0 --force`）后，新副本接管、任务全部到终态，租约 / 排队在 TTL 内回收；
  - 降级执行（拿不到令牌）次数，以及降级时刻的节点 CPU（`heavy_wait` 日志时间对齐采样）。
- 节点 CPU / 内存 / OOM 计数：从 kubelet `/metrics` 每 2 秒采样（不可用时退到 `kubectl top node`）。
- 每任务耗时、重活排队时间（`heavy_wait task=... wait_ms=...`）、attempt、错误。

## 本地跑（k3d）

前置：Docker Desktop（建议 ≥12 CPU / ≥24 GiB 可用）、`kubectl`、`node`、`curl`，以及本地已存在：

- `ghcr.io/k3d-io/k3d:5.9.0`（脚本用它创建/删除集群）
- `rancher/k3s:v1.35.5-k3s1`（或通过 `K3S_IMAGE` 指定已拉取的版本）
- `ghcr.io/seaninai/fcloud-sandbox:000cd00…`（默认沙箱镜像，可用 `SANDBOX_IMAGE` 覆盖）

```bash
# 默认：cap=6、并发=6、10 个任务、20 秒时 kill worker、保留集群
# 当前 main（#130 降低渲染峰值后）720p/15s（450 帧）在 1536Mi 通过，实测峰值约 1.0 GiB；
# 想留更大余量可加 --render-memory 2Gi。压测脚本默认 1536Mi。
bash scripts/stress/heavy-token.sh --mode local --keep --kill-after 20
```

首次会构建 `fcloud-api:stress` / `fcloud-worker:stress`、把 8 个镜像导入 k3d 节点（沙箱镜像约 2.8GB，导入要几分钟），然后部署 MySQL / Redis / RabbitMQ / S3 / api / worker / 假 LLM。

报告写到 `.stress/<run-id>/report.md` 和 `report.json`（`.stress/` 已在 `.gitignore`）。`--keep` 保留集群便于复跑；不加会在结束时删除集群。

先 dry-run 看计划（不建集群、不导入镜像、不创建账号、不提交任务）：

```bash
bash scripts/stress/heavy-token.sh --mode local --dry-run --cap 6 --concurrency 6 \
  --tasks 10 --mix "site=5,slides=2,docx=1,video=2" --tokens-total 4 --kill-after 20
```

### 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--cap N` | 6 | 沙箱上限（同时写 `SANDBOX_MAX_CONTAINERS`、ResourceQuota `pods`、`limits.cpu/memory`） |
| `--concurrency N` | 6 | worker `WORKER_PREFETCH` + 提交并发 |
| `--tasks N` | 10 | 任务总数，必须等于 `--mix` 的总数 |
| `--mix` | `site=5,slides=2,docx=1,video=2` | 任务混合（50 / 30 / 20） |
| `--heavy on\|off` | on | `HEAVY_TOKEN_ENABLED` |
| `--tokens-total N` | 3 | `HEAVY_TOKENS_TOTAL`（令牌总份额；分级压测建议 3 / 4 / 6） |
| `--render-memory` | `1536Mi` | render 规格内存上限（如 `2Gi`；同时放开 LimitRange 的 max） |
| `--video-frames` | 450 | 视频任务的帧数（450 = 720p/15s，180 = 6s，本地缩短时间用） |
| `--kill-after S` | 0 | 第 S 秒强制删除一个 worker Pod（0 = 不 kill） |
| `--accounts-file` | — | 线上账号池 JSON `[{email,password}]`（本地自动创建）。**推荐改用 `--as-user`**，不需要账号池 |
| `--as-user <email>` | — | 单账号模式：不登录、不需要密码 / Cookie，在 api 容器里（`kubectl exec`）用 api 自己的建任务逻辑以该用户身份提交 / 查询。要求 api 镜像包含 `api/dist/stress-cli.js`，且该用户的 `max_running` / `submits_per_minute` 已按任务数提高（见下文） |
| `--create-accounts` | 关 | 线上用 `create-admin` 创建 `ceil(tasks/2)` 个账号（需 `--yes`；与 `--as-user` 互斥，给了 as-user 时忽略） |
| `--dry-run` | 关 | 只打印配置 / 任务计划：不建集群、不 apply、不创建账号、不提交任务 |
| `--delay-mean MS` | 1500 | 假 LLM 每轮等待的对数正态均值（本地正确性用） |
| `--keep` | 关 | 保留 k3d 集群 |
| `--rebuild` | 关 | 重新构建 api / worker 镜像 |
| `--run-id` / `--out-dir` | 时间戳 / `.stress` | 报告位置 |

## 线上复用（现有集群）

在能 `kubectl`（有权限管理 `fcloud` / `fcloud-sandbox`）的节点上，用仓库里的脚本直接跑。线上模式**默认只读**：只提交任务、读日志 / Redis，不改部署。

### 单账号（`--as-user`，推荐）

不需要账号池、不登录、不经手任何密码：脚本在 api 容器里跑 `api/dist/stress-cli.js`，
以指定用户的身份调用 api 自己的建任务逻辑（额度 / 频率 / 并发 / 入队全走同一条代码路径）。

前提（两条，缺了会大量 429）：

1. api 镜像里有 `api/dist/stress-cli.js` —— 本功能合并后部署的 api 镜像都带；旧镜像会明确报
   `api 镜像里没有 api/dist/stress-cli.js`。
2. 该用户的三项限制在后台「用户」页（或 `PATCH /api/admin/users/:id/limits`）里提高：
   - `max_running` ≥ **任务总数**（准入统计的是该用户 `queued` / `running` / `verifying` 的**累计**任务数，
     而压测是一批一起提交的：10 个任务同时存在，只填「并发数」会从第 4 个开始 429）
   - `submits_per_minute` ≥ 任务总数（同一个 60 秒窗口内会连续提交）
   - `daily_token_budget` 够这一轮用（NULL = 按全站默认）
   跑完在后台点「恢复默认」即可（清成 NULL），不影响其他用户。

```bash
# 先 dry-run（不登录、不提交、不改集群）
bash scripts/stress/heavy-token.sh --mode existing --dry-run \
  --base-url http://127.0.0.1:8000 --as-user stress@example.test \
  --cap 3 --concurrency 3 --heavy on --tasks 10 \
  --mix "site=5,slides=2,docx=1,video=2"

# 正式跑（加上 --apply-config --yes 才会改 worker / 配额）
bash scripts/stress/heavy-token.sh --mode existing \
  --base-url http://127.0.0.1:8000 --as-user stress@example.test \
  --cap 3 --concurrency 3 --heavy on --tasks 10 \
  --mix "site=5,slides=2,docx=1,video=2" \
  --apply-config --yes --run-id online-L1
```

- 提交失败（429 / 额度）时，CLI 会把 api 返回的错误原样带回报告（`submit_failed` + `submitError`），
  不会静默跳过。
- 报告 `summary.config.asUser` 记录本次用哪个用户提交。
- `status` 按用户过滤：这个 CLI 只回答 `--user` 自己的任务。

### 账号池（老路径，可选）

先 dry-run 看一眼会改什么、会提交什么（不登录、不建会话、不提交、不改集群）：

```bash
bash scripts/stress/heavy-token.sh --mode existing --dry-run \
  --cap 6 --concurrency 6 --heavy on \
  --tasks 10 --mix "site=5,slides=2,docx=1,video=2" --apply-config --yes
```

**只读跑法**（建议先用它核对任务与报告格式；任务数 >2 需要账号池）：

```bash
bash scripts/stress/heavy-token.sh --mode existing \
  --base-url http://127.0.0.1:8000 \
  --accounts-file /secure/stress-accounts.json \
  --cap 3 --concurrency 3 --heavy off --tasks 10
```

**三组容量对照（可直接复制）**：下面三条命令只差 `--cap / --concurrency / --tasks / --mix / --tokens-total / --heavy / --run-id`，
与 `docs/STRESS-PLAN.md` 的分级方案一致（L1 / L2 / L3）。
先把两处改成你的环境：`http://127.0.0.1:8000`（api 地址）和 `/secure/stress-accounts.json`
（账号池；L3 要 30 个任务 × 每账号最多 2 个进行中 → 至少 15 个账号）。
`--apply-config --yes` 会改 worker env / 沙箱配额，`--restore`（默认开）在每组结束时恢复。

```bash
# 第 1 组（L1）：沙箱上限 3，令牌 3 份，10 个任务
bash scripts/stress/heavy-token.sh --mode existing \
  --base-url http://127.0.0.1:8000 \
  --accounts-file /secure/stress-accounts.json \
  --cap 3 --concurrency 3 --heavy on --tokens-total 3 \
  --tasks 10 --mix "site=5,slides=2,docx=1,video=2" \
  --apply-config --yes --run-id online-L1-cap3

# 第 2 组（L2）：沙箱上限 6，令牌 4 份，20 个任务（mix 按 50/30/20 放大到 20）
bash scripts/stress/heavy-token.sh --mode existing \
  --base-url http://127.0.0.1:8000 \
  --accounts-file /secure/stress-accounts.json \
  --cap 6 --concurrency 6 --heavy on --tokens-total 4 \
  --tasks 20 --mix "site=10,slides=4,docx=2,video=4" \
  --apply-config --yes --run-id online-L2-cap6

# 第 3 组（L3）：沙箱上限 10，令牌 6 份，30 个任务（cap 10 只跑 10 个任务压不满）
bash scripts/stress/heavy-token.sh --mode existing \
  --base-url http://127.0.0.1:8000 \
  --accounts-file /secure/stress-accounts.json \
  --cap 10 --concurrency 10 --heavy on --tokens-total 6 \
  --tasks 30 --mix "site=15,slides=6,docx=3,video=6" \
  --apply-config --yes --run-id online-L3-cap10
```

每组开跑前先 dry-run 核对（会把将要写入的配额值和 worker env 逐项列出来）：

```bash
bash scripts/stress/heavy-token.sh --mode existing --dry-run \
  --cap 6 --concurrency 6 --heavy on --tokens-total 4 \
  --tasks 20 --mix "site=10,slides=4,docx=2,video=4" \
  --apply-config --yes
```

**账号池（重要）**：api 对单个用户有 `maxRunningPerUser=2` 和 `submitsPerMinute=6` 的限制，
一次压 10 个任务必须用至少 `ceil(tasks / 2) = 5` 个账号，否则后面的任务会收到 429、
只有前两个能提交。本地模式会自动 `create-admin` 创建账号；线上模式用
`--accounts-file`（JSON 数组 `[{"email":"...","password":"..."}]`，权限 0600），
或 `--create-accounts --yes` 让脚本在 api Pod 里创建（会写 users 表）。只给一个
`--admin-email/--admin-password` 时最多只能跑 2 个并发任务。

不想维护账号文件时，用 `--create-accounts`（密码从终端读，别写进命令历史）：

```bash
read -s -p "压测管理员密码: " PASS; echo
bash scripts/stress/heavy-token.sh --mode existing \
  --base-url http://127.0.0.1:8000 \
  --admin-email stress@example.test --admin-password "$PASS" \
  --create-accounts --yes \
  --cap 6 --concurrency 6 --heavy on --apply-config --yes
unset PASS
```

注意：

- `--apply-config` 会改 `deployment/worker` 的 env 和 `sandbox-quota` / `sandbox-limits`，写入的正是
  `--cap / --concurrency / --tokens-total / --heavy / --render-memory` 对应的值（`--dry-run` 会把它们逐项列出来）。
  `--restore`（默认开）在结束时用压测前保存的 JSON 恢复。恢复前请确认这段时间没有别人改这两个对象。
- api 与 worker 的 `HEAVY_TOKEN_ENABLED` **不同源**：`set env` 只改 worker，api 读的是 ConfigMap
  （`HEAVY_TOKEN_ENABLED: "false"`）。所以压测期间后台「重活统计」页的令牌面板会显示「未启用」，
  重启 api 也不会变 —— 那是**预期**的。令牌数据看 `task_ops`（`token_wait_ms` / `token_degraded`）、
  Redis `ZCARD heavy:leases`，或报告里的 `summary.heavy`。
- 线上模式需要账号：**推荐 `--as-user`（不登录、不需要密码）**；用账号池 / Cookie 的老路径才需要
  管理员账号（`/api/admin/system` 不是必须，但登录 / 建会话需要账号；脚本用 `--admin-email` / `--admin-password`，或 `STRESS_COOKIE` 直接给 Cookie）。
- 摄像头 / 视频重活会真的跑；`--mix` 里 video 占比越高，耗时越长。
- 不要把密码写进命令历史；用环境变量或 `read -s`。
- 线上分级压测（3 → 6 → 10）的止损线、回滚与采数口径见 `docs/STRESS-PLAN.md`（若该文件尚未合并，按
  「节点内存 >85% / 任何 OOM / 降级次数持续增长 / 核心服务探针失败 → 立刻停并回退上一级」执行）。

## 报告字段

`report.json` 的 `summary`：

- `counts`：提交 / done / failed / canceled / timeout / 提交失败 / 视频完成数 / 失败率
- `durations`：P50 / P90 / 平均 / 最大总耗时（created → finished）
- `throughputPerMin`：完成数 / 从首个提交到最后一个终态的分钟数
- `heavy`：重活次数、平均 / P90 / 最大排队时间、降级次数、降级时刻 CPU 峰值
- `node`：CPU 峰值 / 平均、内存峰值 / 总量、OOM 计数（kubelet `node_vmstat_oom_kill` + Pod OOMKilled）
- `tokensAtEnd`：`heavy:leases` / `heavy:queue` / `heavy:alive:*` 的最终数量
- `correctness`：`allTerminal` / `videosNotStarved` / `tokensReleased` / `killRecovered` / `sweepProbeOk`
- `tasks[]`：每任务类型、状态、排队 / 执行 / 总耗时、attempt、错误
- `heavyWaits[]`：worker 日志里的每一条 `heavy_wait`（task / kind / wait_ms / outcome / 时间）
- `samples[]`：节点 CPU / 内存 / OOM 时间序列

退出码：`0` = 正确性检查全通过；`1` = 有检查未通过（报告仍会写出）；`2` = 参数 / 环境错误。

## 实现说明

- 假 LLM：`scripts/stress/fake-llm.mjs`，OpenAI 兼容 SSE；按 prompt 里的 `[stress:<type>:<index>]` 回放固定工具调用（site/slides 写 index.html；docx 写 HTML 后用 `soffice` 转 docx；video 复制 `/opt/remotion/starters/explainer` 并渲染 720p/450 帧）。等待时间是对数正态，种子由 `(index, turn)` 决定 —— 三组完全一致。
- 执行器：`scripts/stress/stress.mjs`。只依赖 Node 内置模块 + `kubectl`；不直连数据库，任务数据全走 API。
- 令牌观测：`ops.withOp` 在每次重活过闸后打 `heavy_wait task=... kind=... wait_ms=... outcome=acquired|degraded`，执行器解析它算排队 / 降级。
- 清扫探针：压测结束后等 `max(leaseMs, queueAliveMs) + 3s`，再发一个 site 任务；它的 `verify_browser` 会触发 `heavy:leases` 过期回收 + `heavy:queue` 僵尸队首清理，然后正常释放。这样最后读到的两个 ZSET 应该都是 0。
