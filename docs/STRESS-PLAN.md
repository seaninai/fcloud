# 线上重活令牌压测方案（沙箱上限 3 → 6 → 10）

**这份文档只描述维护者在线上执行的操作，不包含任何自动化执行。**
仓库里没有任何东西会自己跑这些命令；`scripts/stress/heavy-token.sh` 的线上模式默认只读，
改配置必须显式 `--apply-config --yes`。

> **2026-12-05 更新（单账号）**：现在推荐用 `--as-user <email>` 只用一个现有账号跑，不需要密码 / Cookie，
> 也不用预建几十个测试账号（脚本在 api 容器里用 api 自己的建任务逻辑提交）。
> 前提是先在该用户的限制里把 `max_running` 与 `submits_per_minute` 提到**任务总数**以上
> （准入统计的是该用户累计的 queued/running/verifying 任务数，一批任务会同时存在），每日额度按 §0.1 估算；
> 跑完在后台「用户」页点「恢复默认」。下文按账号池写的步骤保留为 fallback。

---

## 0. 前提

| 项 | 要求 |
|---|---|
| 执行人 | 维护者（有 `fcloud` / `fcloud-sandbox` 两个 namespace 的管理权限） |
| 执行环境 | 能 `kubectl` 的节点，仓库在 `~/fcloud` 且 `git pull` 到最新 main |
| 压测账号 | **由维护者预先创建**，`ceil(tasks / 2)` 个（api 对单用户有 `maxRunningPerUser = 2`）；L0–L3 共 70 个任务需 35 个账号（各级可复用同一批） |
| 凭据 | 只放在 `--accounts-file`（`/secure/stress-accounts.json`，权限 0600）。**文档里不出现任何密码，也不在命令行里输入密码** |
| 预期时长 | L0 + 三级合计约 1.5–2 小时（含每级之间的观察期与 TTL 回收） |
| 影响面 | 压测期间线上会有真实任务负载；**建议选低峰时段**，并在群里告知 |

### 0.1 真模型费用预估（需要你确认能不能接受）

四级加起来 **70 个任务全部走真网关**。按线上实测的单任务量级估算（`docx` 最贵，
`site` 中等，`video` 主要是渲染不太费 token）：

| 级别 | 任务数 | 估算 tokens_in | 估算 tokens_out |
|---|---|---|---|
| L0 | 10 | 约 250 万 | 约 8 万 |
| L1 | 10 | 约 250 万 | 约 8 万 |
| L2 | 20 | 约 500 万 | 约 16 万 |
| L3 | 30 | 约 750 万 | 约 24 万 |
| **合计** | **70** | **约 1750 万** | **约 56 万** |

> 这些数字是**估的**，不是实测：按「每个 site 约 15 万 / docx 约 78 万 / slides 约 20 万 /
> video 约 10 万 tokens_in」的线上量级 × 各级 mix 推算，上下可能差 2 倍。
> 实际值以 `tasks.tokens_in` 汇总为准（§4.5 加一条查询）。

**会不会撞每日额度（#77 / #95）** —— 需要先核这两个值，**不够就先调大或分批跑**：

```bash
# 当前生效的额度（ConfigMap 里的默认值；改过就以 Deployment 实际值为准）
kubectl -n fcloud get configmap fcloud-config -o jsonpath='{.data.DAILY_TOKEN_BUDGET}{"\n"}'
kubectl -n fcloud get configmap fcloud-config -o jsonpath='{.data.DAILY_TOKEN_BUDGET_PER_USER}{"\n"}'

# 今天已经用掉多少（全站 / 单用户）
kubectl -n fcloud exec deploy/redis -- sh -c \
  'redis-cli --scan --pattern "tokens:*" | while read k; do echo "$k=$(redis-cli GET "$k")"; done'
```

判断口径：

- **每用户额度**（`DAILY_TOKEN_BUDGET_PER_USER`，线上 3 亿）：单个压测账号最多跑
  `ceil(任务数 / 账号数)` 个任务，所以单账号用量 ≈ 1750 万 / 35 ≈ 50 万，**远低于 3 亿，不会撞**。
  真正的风险在 L3：如果账号数只给 15 个，单账号会跑到 ~120 万，仍然安全。
- **全站总闸**（`DAILY_TOKEN_BUDGET`，线上 10 亿）：1750 万只占 1.75%，**不会撞**。
  但如果当天已有大量真实用户流量，要先看上面那条 Redis 命令的 `tokens:<date>`。
- **API 单分钟提交限制**：`submitsPerMinute = 6` / 账号，脚本已按并发节流；不需要额外处理。

如果嫌 1750 万太多，**降费用的办法是把 L3 的 `tasks` 从 30 降到 20**（L3 的 mix 同步改成
`site=10,slides=4,docx=2,video=4`）—— 那样总计约 1250 万，但 L3 就压不满 cap 10，需要接受这个折中。

**为什么三级只递增不递减**：配额调到某一级后跑完就停在那一级继续观察，直到出现止损信号才回退。
不要「跑完就降回去」，那样测不出更高一级的稳态。

---

## 1. 分级方案（L0 基线 + L1 / L2 / L3）

沙箱上限（`cap`）= 同时能起的沙箱 Pod 数。它由 **`pods` 配额**卡住（不是 CPU）。

| 级别 | `cap` | `pods` | `limits.cpu` | `limits.memory` | `requests.cpu` | `requests.memory` | `WORKER_PREFETCH` | `SANDBOX_MAX_CONTAINERS` | `HEAVY_TOKEN_ENABLED` | `HEAVY_TOKENS_TOTAL` | 任务数 | 混合比例 | 预计耗时 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **L0 基线（必做）** | 3 | 3 | 4500m | 4608Mi | 300m | 768Mi | 3 | 3 | **`false`** | （不生效） | 10 | 默认 mix | 8–15 分钟 |
| **L1** | 3 | 3 | 4500m | 4608Mi | 300m | 768Mi | 3 | 3 | `true` | 3 | 10 | 默认 mix | 8–15 分钟 |
| **L2** | 6 | 6 | 9000m | 9216Mi | 600m | 1536Mi | 6 | 6 | `true` | 4 | 20 | 默认 mix | 15–25 分钟 |
| **L3** | 10 | 10 | 15000m | 15360Mi | 1000m | 2560Mi | 10 | 10 | `true` | 6 | 30 | 默认 mix | 25–40 分钟 |

**L0 为什么必做**：它是「开关关」的对照组 —— 没有它就无法证明令牌带来了收益，
也无法量化「降级 / 超额跑」的代价。L0 与 L1 用**同样的 cap / 任务数 / mix**，
唯一差别是 `HEAVY_TOKEN_ENABLED=false`，两者的差值就是令牌的效果。
**不做 L0 的话，后面三级的数字都没有参照物。**

配额公式（`scripts/stress/heavy-token.sh` 的 `apply_quota`，与上表一致）：

```
pods            = cap
limits.cpu      = cap × 1500m      # 每个沙箱都按 render 规格（1500m）预留
limits.memory   = cap × render_mi  # render_mi = SANDBOX_RENDER_MEMORY 的 Mi 值，默认 1536
requests.cpu    = cap × 100m
requests.memory = cap × 256Mi
LimitRange max.memory = SANDBOX_RENDER_MEMORY（必须 ≥ render 规格，否则 render Pod 起不来）
```

### 1.1 每级开始前：核对 requests 总和是否超过节点 allocatable（L3 尤其重要）

`requests` 是**调度**依据：节点先生成 Pod，再谈配额。L3 的 `requests.memory = 2560Mi` 加上
核心服务（mysql / redis / rabbitmq / s3 / api / worker）的 requests，如果超过节点
`Allocatable`，沙箱 Pod 会 **Pending** —— 那 L3 测出来的就不是「容量上限」而是「调度失败」，
数据直接失真。

**每级开始前先查，超了就把这一级标为「不可行」、不硬跑**：

```bash
# ① 节点 allocatable（total 减去系统预留）
kubectl describe node "$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')" \
  | sed -n '/Capacity:/,/Allocatable:/p'

# ② 两个 namespace 的 requests 总和（沙箱配额 + 核心服务实际值）
python3 - <<'PY'
import subprocess, json
def used(ns):
    pods = json.loads(subprocess.check_output(['kubectl','get','pods','-n',ns,'-o','json']))['items']
    cpu = mem = 0
    for p in pods:
        if p['status'].get('phase') in ('Succeeded','Failed'):
            continue
        for c in p['spec'].get('containers', []):
            r = (c.get('resources') or {}).get('requests') or {}
            cpu += float(str(r.get('cpu','0')).rstrip('m')) / (1000 if str(r.get('cpu','0')).endswith('m') else 1)
            m = str(r.get('memory','0'))
            mem += float(m[:-2]) if m.endswith('Mi') else (float(m[:-2]) * 1024 if m.endswith('Gi') else 0)
    return cpu, mem
for ns in ('fcloud','fcloud-sandbox'):
    c, m = used(ns)
    print(f'{ns}: requests.cpu={c:.2f} 核  requests.memory={m:.0f} Mi')
PY

# ③ 一眼看 Allocated resources（k8s 已经算好的百分比）
kubectl describe node "$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')" \
  | sed -n '/Allocated resources/,/Events/p'
```

**判据**：`fcloud` + `fcloud-sandbox` 的 `requests.memory` 之和 ≤ 节点 `Allocatable` 的
**85%**（留 15% 给系统进程与突发），`requests.cpu` 之和 ≤ allocatable 的 90%。
**任一超了就把该级标为不可行**（在 §5.1 的「结论」列写「不可行：requests 超 allocatable」），
不要硬跑 —— 硬跑得到的是 Pending 任务与超时，不是容量数据。

混合比例用脚本默认 `site=5,slides=2,docx=1,video=2`（**site 50% / slides+docx 30% / video 20%**）。
`--tasks` 必须**等于** `--mix` 的总数（不是「整除」）：默认 mix 总数是 10，所以 L2 用
`--mix site=10,slides=4,docx=2,video=4`（仍 50/30/20、总数 20），L3 用
`--mix site=15,slides=6,docx=3,video=6`（总数 30）。不一致时 `scripts/stress/stress.mjs:142`
会直接报错退出（exit 2）：`--tasks=… 与 --mix 总数 … 不一致`。
**三组必须用同一份 mix 形状**，否则脚本的「同一批任务」前提就没了。

**`HEAVY_TOKENS_TOTAL` 为什么不同比放大**：令牌的作用是保护「同时在跑的重活」不把节点压满，
不是「让所有沙箱同时重活」。cap 翻倍时重活并发适度上调（3 → 4 → 6），仍显著低于 cap ——
多出来的沙箱价值在于「等模型回复时也不占 CPU 份额」。

`L1` 是本轮上线后的现状（`HEAVY_TOKEN_ENABLED` 仍为 `false`，**跑 L1 前要先打开**，否则
「开关关」和「开关开」的对照就混在一起了。**如果要留一组关开关的对照，见 §6 的 L0 基线（必做）**）。

---

## 2. 每级的操作步骤

> 所有命令都在仓库根目录执行。`$NS=fcloud`、`$SNS=fcloud-sandbox`。
> 每级开始前先拍一份配置快照，回滚时用它。

### 2.1 每级开始前：保存快照

```bash
NS=fcloud; SNS=fcloud-sandbox; LEVEL=L1   # 换成 L2 / L3
mkdir -p /tmp/stress-$LEVEL/original

kubectl -n $NS     get deployment worker -o json          > /tmp/stress-$LEVEL/original/worker.json
kubectl -n $SNS    get resourcequota sandbox-quota -o json > /tmp/stress-$LEVEL/original/quota.json
kubectl -n $SNS    get limitrange sandbox-limits -o json   > /tmp/stress-$LEVEL/original/limits.json

# 记下当前实际生效的值（写进结果表格）
kubectl -n $SNS get resourcequota sandbox-quota -o jsonpath='{.spec.hard}{"\n"}'
kubectl -n $NS  get deploy worker -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}={.value}{"\n"}{end}'
```

### 2.2 改沙箱配额（ResourceQuota + LimitRange）

**方式 A（推荐）：让脚本算**——它用的就是 §1 的公式：

```bash
bash scripts/stress/heavy-token.sh --mode existing \
  --base-url http://127.0.0.1:8000 \
  --accounts-file /secure/stress-accounts.json \
  --cap 3 --concurrency 3 --heavy on \
  --render-memory 1536Mi \
  --apply-config --no-restore --yes --run-id "prod-L1"
```

- `--no-restore`：**不要**在结束时回到压测前的配置，否则下一级要重新 apply。
  （脚本默认 `--restore` 是开的，用 `kubectl replace` 恢复 worker Deployment / quota / limitrange。）
- 加上 `--no-restore` 后，回滚只能靠 §2.1 的快照或 §3 的命令 —— 这是有意的：压测要留在当前级继续观察。

**方式 B（不想用脚本改配额时）**：手写 apply，值照 §1 的表填：

```bash
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: ResourceQuota
metadata:
  name: sandbox-quota
  namespace: fcloud-sandbox
spec:
  hard:
    pods: "3"                 # ← cap
    requests.cpu: "300m"
    requests.memory: 768Mi
    limits.cpu: "4500m"       # ← cap × 1500m
    limits.memory: 4608Mi     # ← cap × 1536Mi
---
apiVersion: v1
kind: LimitRange
metadata:
  name: sandbox-limits
  namespace: fcloud-sandbox
spec:
  limits:
    - type: Container
      default:
        cpu: "500m"
        memory: 512Mi
      defaultRequest:
        cpu: "100m"
        memory: 256Mi
      max:
        cpu: "1500m"
        memory: 1536Mi        # ← SANDBOX_RENDER_MEMORY，必须 ≥ render 规格
YAML
```

### 2.3 改 worker 环境变量

**注意脚本有固定写入的问题**：`--apply-config` 会执行

```
kubectl -n fcloud set env deployment/worker SANDBOX_MAX_CONTAINERS=$CAP WORKER_PREFETCH=$CONCURRENCY
                                          SANDBOX_RENDER_MEMORY=$RENDER_MEMORY \
                                          HEAVY_TOKEN_ENABLED=$heavy_bool HEAVY_TOKENS_TOTAL=3
```

**`HEAVY_TOKENS_TOTAL` 被固定写成 `3`**（`scripts/stress/heavy-token.sh:435`）。
所以 L2 / L3 要 4 / 6 时，**必须在脚本跑完之后再覆盖一次**（脚本已经 rollout 完，这一步只改一个 env，
不会重新拉镜像）：

```bash
# L2 用 4，L3 用 6；L1 就是 3，不需要这步
kubectl -n fcloud set env deployment/worker HEAVY_TOKENS_TOTAL=4
kubectl -n fcloud rollout status deployment/worker --timeout=300s
```

不想依赖脚本时，整段一次性设置：

```bash
kubectl -n fcloud set env deployment/worker \
  WORKER_PREFETCH=3 \
  SANDBOX_MAX_CONTAINERS=3 \
  SANDBOX_RENDER_MEMORY=1536Mi \
  HEAVY_TOKEN_ENABLED=true \
  HEAVY_TOKENS_TOTAL=3
kubectl -n fcloud rollout status deployment/worker --timeout=300s
```

**api 不用改，但它的「看板」会和 worker 不一致**：

- 令牌行为由 **worker** 决定，`task_ops.token_wait_ms` / `token_degraded` 也是 worker 写的 ——
  这两项是压测结论的来源，不受 api 影响。
- 后台「重活统计」页的令牌面板（已用份额 / 排队）读的是 api 进程里的 `HEAVY_TOKEN_ENABLED`，
  而 api 的取值来自 `k8s/20-app-config.yaml` 的 ConfigMap（`HEAVY_TOKEN_ENABLED: "false"`）。
  §2.3 用 `kubectl set env` 只改了 **worker 的 Deployment**，api 的 Deployment 没动，
  所以**重启 api 也不会让它变成 true**（重启只是重新读同一份 ConfigMap）。

所以压测期间：

- 令牌面板会显示「未启用」——**这是预期的，不是 bug**；不要把它的「0 / —」当成压测数据。
- 要看真实令牌状态，用 Redis（`ZCARD heavy:leases` / `heavy:queue`）或 worker 日志
  （`heavy_wait task=... wait_ms=... outcome=...`），或干脆看 `task_ops`（§4.5）。
- 如果确实想让看板对齐：把 ConfigMap 里的 `HEAVY_TOKEN_ENABLED` 改成 `"true"` 并重启 api，
  **但那是长期配置变更，压测结束后要改回 `"false"`** —— 建议压测不改 ConfigMap，用上面三条够用了。

### 2.4 跑任务

脚本自身会提交并等待（`--run-harness`），跑完后写报告到 `.stress/<run-id>/`：

```bash
# 已在 2.2/2.3 里用脚本跑的话，这一步已经完成 —— 直接看报告
cat .stress/prod-L1/report.md
```

只想跑任务、配置由你自己管时：

```bash
bash scripts/stress/heavy-token.sh --mode existing \
  --base-url http://127.0.0.1:8000 \
  --accounts-file /secure/stress-accounts.json \
  --cap 3 --concurrency 3 --heavy on \
  --tasks 10 --mix site=5,slides=2,docx=1,video=2 \
  --run-id "prod-L1-tasks"
```

**每级的任务数与时长**：

| 级别 | 任务数 | `--mix` | 并发 | 说明 |
|---|---|---|---|---|
| L1 | 10 | `site=5,slides=2,docx=1,video=2` | 3 | 基线；`cap` 与并发一致，正好把配额跑满 |
| L2 | 20 | `site=10,slides=4,docx=2,video=4` | 6 | 样本量翻倍，减少单次抖动影响 |
| L3 | 30 | `site=15,slides=6,docx=3,video=6` | 10 | 最大压力；`video` 6 个渲染 |

三级保持 **site 50% / slides+docx 30% / video 20%** 不变 —— 变的是规模，不是构成。

`video` 每个约 3–6 分钟（720p / 450 帧，实测峰值约 1.0 GiB），所以 L3 的挂钟时间
由「30 个任务 / 10 并发 × 混合比例」决定，**预计 25–40 分钟**。跑完后**再等 90 秒**
（租约 60s + 存活键 30s 过期）才采集令牌终态 —— 脚本自带的清扫探针会做这件事。

### 2.5 进入下一级前

1. 确认 §3 的止损线全部未触发（尤其「降级次数」应为 0 或已回落）。
2. 确认 `.stress/prod-Lx/report.md` 已写出、`correctness` 全 `true`。
3. 采完 §4 的数据。
4. 再执行下一级的 §2.1 → §2.4。

---

## 3. 止损线与回滚

**任何一条命中 → 立刻停当前级别（`Ctrl-C` 或让任务自然跑完不提交新的）→ 回滚到上一级 → 记录。**

### 3.1 止损线（可直接复制）

```bash
# ① 节点内存使用率 > 85%
kubectl top nodes
# 或用 metrics-server 的百分比（若 top 不可用，看 kubelet /metrics）：
#   sum(container_memory_working_set_bytes) / node_memory_MemTotal_bytes

# ② 任何 OOM（节点级或 Pod 级）
kubectl get pods -A --field-selector reason=OOMKilled
kubectl get events -A --field-selector reason=OOMKilling --sort-by=.lastTimestamp | tail -5

# ③ 降级次数 > 0 且持续增长（连续两次采样都在涨）
#    a) 官方接口（api 若已重启并读到开关）
curl -fsS --cookie "fc_sess=$STRESS_COOKIE" http://127.0.0.1:8000/api/admin/ops-stats \
  | jq '[.kinds[] | select(.tokenDegraded > 0) | {kind, tokenDegraded}]'
#    b) 直接问 MySQL（不依赖 api 状态，压测期间用这个更稳）
kubectl -n fcloud exec statefulset/mysql -- sh -c \
  'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot fcloud -e "
     SELECT kind, SUM(token_degraded) AS degraded
       FROM task_ops
      WHERE created_at >= UTC_TIMESTAMP(3) - INTERVAL 30 MINUTE
      GROUP BY kind HAVING degraded > 0"'

# ④ 核心服务探针失败
kubectl -n fcloud get pods
kubectl -n fcloud get pods -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.phase}{"\t"}{range .status.containerStatuses[*]}{.name}={.ready}{" "}{end}{"\n"}{end}'
# mysql / rabbitmq / api 任一 NotReady 或重启次数上涨：
kubectl -n fcloud get pods -o wide --sort-by=.status.containerStatuses[0].restartCount | tail -6
```

**判定口径**（写进结果表格，避免事后争论）：

| 指标 | 止损阈值 | 采法 |
|---|---|---|
| 节点内存 | > **85%** 持续 1 分钟 | `kubectl top nodes` 的 `MEMORY%` 列 |
| OOM | **任何一次** | 上面 ② 的两条命令，任一条有输出即命中 |
| 降级 | **> 0 且连续两次采样递增** | 上面 ③ 的 SQL，间隔 2 分钟采两次 |
| 探针 | mysql / rabbitmq / api 任一 `Ready=false` 或 restart 增加 | 上面 ④ |

单次降级**不算**命中（`--task` 里有 video 权重 3、`TOKENS_TOTAL` 偏低时本来就可能排满一次）；
**持续增长**才说明份额不够、任务在超额跑。

### 3.2 回滚

回滚分两种，**都不要停在 `kubectl set env`** —— 那样 worker Deployment 会和仓库清单漂移，
下次有人 `kubectl apply` 又变回去，故障时更难判断当前配置是什么。

#### A. 回滚到上一级（继续压测）

用 §2.1 的快照 `replace`（配额 + LimitRange + worker Deployment 一起）：

```bash
PREV=/tmp/stress-L2/original     # 换成上一级（或本级开始前）的快照目录

kubectl replace -f $PREV/quota.json
kubectl replace -f $PREV/limits.json

# worker Deployment：去掉 k8s 加的元数据再 replace
python3 - "$PREV/worker.json" <<'PY' > "$PREV/worker.clean.json"
import json, sys
obj = json.load(open(sys.argv[1]))
for k in ("resourceVersion", "uid", "creationTimestamp", "generation", "managedFields"):
    obj["metadata"].pop(k, None)
obj.pop("status", None)
print(json.dumps(obj))
PY
kubectl replace -f $PREV/worker.clean.json
kubectl -n fcloud rollout status deployment/worker --timeout=300s
```

#### B. 压测结束 / 止损后回到原始状态：**用仓库清单重新 apply**

这样 Deployment 与 `k8s/*.yaml` 恢复一致（不是「谁都不知道当前 env 是什么」的状态）。
`22-worker.yaml` 里的镜像标签是占位符 `IMAGE_TAG`，要替换成当前线上在跑的版本
（取值方式见下），否则 apply 会打出一个不存在的镜像：

```bash
# 0) 先记下现在线上跑的镜像（替换 IMAGE_TAG 用）
CURRENT_WORKER_IMAGE=$(kubectl -n fcloud get deploy worker \
  -o jsonpath='{.spec.template.spec.containers[0].image}')

# 1) worker 清单：把 IMAGE_TAG 替换成当前线上版本，再 apply
sed "s#ghcr.io/seaninai/fcloud-worker:IMAGE_TAG#${CURRENT_WORKER_IMAGE}#g" \
  k8s/22-worker.yaml | kubectl apply -f -

# 2) api / 共享配置：ConfigMap 里的 HEAVY_TOKEN_ENABLED 是 "false"（压测期间没改过它，
#    但如果你为了看板改过，这里 apply 会把它改回来）
kubectl apply -f k8s/20-app-config.yaml

# 3) 沙箱配额回到仓库值（pods 14 / limits.cpu 9000m / limits.memory 9216Mi（3.5.1 起））
kubectl apply -f k8s/01-sandbox-quota.yaml

# 4) 等 rollout，并确认配额真的回到仓库值
kubectl -n fcloud rollout status deployment/worker --timeout=300s
kubectl -n fcloud-sandbox get resourcequota sandbox-quota -o jsonpath='{.spec.hard}{"\n"}'
kubectl -n fcloud-sandbox get limitrange sandbox-limits -o jsonpath='{.spec.limits}{"\n"}'

# 5) 确认 worker 的 env 与清单一致（应看不到压测时加的那几个值）
kubectl -n fcloud get deploy worker \
  -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}={.value}{"\n"}{end}'
```

**核对点**（都过了才算回滚完成）：

| 对象 | 期望 |
|---|---|
| `resourcequota sandbox-quota` | `pods: 10` / `limits.cpu: 6000m` / `limits.memory: 6144Mi` / `requests.cpu: 1500m` / `requests.memory: 1024Mi`（与 `k8s/01-sandbox-quota.yaml` 一致） |
| `limitrange sandbox-limits` | `max.memory: 1536Mi` |
| `deploy/worker` 的 env | 没有 `HEAVY_TOKENS_TOTAL` / `SANDBOX_MAX_CONTAINERS` / `WORKER_PREFETCH` 的压测值（这些由 `fcloud-config` 提供，或不在清单里） |
| Pod 状态 | `kubectl -n fcloud get pods` 全部 `Ready` |

如果 `<CURRENT_WORKER_IMAGE>` 里本身就是 `IMAGE_TAG`（说明线上是从清单直接 apply 的），
那就先把真实镜像填进变量再跑，别让 apply 打出占位符。

回滚后必做：把那一级的数据与命中原因写进 §5 的表格，并在 PR / issue 里说明。

---

## 4. 每级采集的数据与来源

| 数据 | 来源 | 命令 / 查法 |
|---|---|---|
| 每 kind 的次数 / CPU / 内存 / 耗时 / **排队时间 / 降级次数** | `GET /api/admin/ops-stats` | 见 4.1 |
| 令牌实时状态（已用份额 / 排队长度） | `GET /api/admin/heavy-tokens` | 见 4.1 |
| 节点 CPU 内存、OOM 计数 | `kubectl top nodes` / kubelet `/metrics` | 见 4.2 |
| 每任务明细（类型 / 耗时 / attempt / 错误） | `.stress/<run-id>/report.json` 的 `tasks[]` | 见 4.3 |
| 重活排队逐条（含降级时刻） | `report.json` 的 `heavyWaits[]`（解析 worker 日志 `heavy_wait`） | 见 4.3 |
| 令牌终态（应为 0） | `report.json` 的 `tokensAtEnd` / Redis `ZCARD` | 见 4.4 |
| 压测窗口内的 SQL 明细 | `task_ops` 表 | 见 4.5 |

### 4.1 API（可选，且默认不可靠 —— 优先用 4.5 的 SQL 与 4.3 的报告）

> **不在这里读管理员密码**：压测账号由维护者预先创建，凭据只放在 `--accounts-file`
> （`/secure/stress-accounts.json`，权限 0600），文档里不出现任何密码。
> 需要看接口时，用脚本自己的会话或你自己的管理后台登录态，别在命令行里输密码。
>
> 而且这两个接口在压测期间**本来就不可靠**：api 的 `HEAVY_TOKEN_ENABLED` 来自 ConfigMap
> （`"false"`），`kubectl set env` 只改 worker。所以令牌字段会是 `enabled=false` / 全 `null`
> （页面显示「未启用」）—— **那是预期的**。要真实令牌数据请看 4.4（Redis）与 4.5（`task_ops`），
> 4.3 的报告里也已经有（脚本解析 worker 日志得到的 `heavyWaits`）。

如果你已经有一个管理员浏览器会话，可以直接在页面里看（`/admin` → 「重活统计」），
或用浏览器的 Cookie 打一次接口：

```bash
# 需要你自己已有管理会话（Cookie 从浏览器开发者工具复制，别在命令行输密码）
curl -fsS --cookie "fc_sess=$STRESS_COOKIE" http://127.0.0.1:8000/api/admin/ops-stats | jq '.kinds[] | {
  kind, count,
  cpu_avg: .cpuMs.avg, cpu_p90: .cpuMs.p90,
  mem_avg: .memPeakBytes.avg,
  wall_avg: .wallMs.avg,
  wait_avg: .tokenWaitMs.avg, wait_p90: .tokenWaitMs.p90, wait_samples: .tokenWaitSamples,
  degraded: .tokenDegraded }'

curl -fsS --cookie "fc_sess=$STRESS_COOKIE" http://127.0.0.1:8000/api/admin/heavy-tokens | jq
```

### 4.2 节点

```bash
kubectl top nodes
kubectl describe node "$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')" \
  | sed -n '/Allocated resources/,/Events/p'

# kubelet 的 OOM 计数（有 metrics 时）
kubectl get --raw /api/v1/nodes/$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')/proxy/metrics \
  | grep -E 'node_vmstat_oom_kill|node_memory_MemAvailable_bytes|node_memory_MemTotal_bytes'
```

脚本每 `STRESS_SAMPLE_MS`（默认 2000ms）采一次节点 CPU / 内存 / OOM，汇总进 `report.json` 的
`summary.node`（明细在采样数组里，但**统计用 `summary.node` 更方便**）。
所以**优先用报告里的数字**（它有峰值 / 均值，且与任务时间对齐，见 4.3）。

### 4.3 脚本报告

```bash
cat .stress/prod-L1/report.md
jq '.summary | {counts, durations, throughputPerMin, heavy, node, correctness}' .stress/prod-L1/report.json

# 令牌相关（这几个字段是脚本算好的，直接抄进 §5 的表）
jq '.summary.heavy | {total, avgWaitMs, p90WaitMs, maxWaitMs, degradedCount, degradedCpuPctPeak}' \
  .stress/prod-L1/report.json
jq '.tokensAtEnd' .stress/prod-L1/report.json

# 节点：峰值 / 均值 / OOM
jq '.summary.node | {cpuPctPeak, cpuPctAvg, memUsedPeakBytes, memTotalBytes, oomCounterDelta, oomPods, workerOomRestarts, sampleCount}' \
  .stress/prod-L1/report.json

# 降级的每一条（含当时的节点 CPU）
jq '.summary.heavy.degradedRows' .stress/prod-L1/report.json
```

字段口径（与 `scripts/stress/stress.mjs:790-830` 一致）：

| 你要的 | 报告字段 |
|---|---|
| 重活次数 | `summary.heavy.total` |
| 排队均值 / P90 / 最大 (ms) | `summary.heavy.avgWaitMs` / `p90WaitMs` / `maxWaitMs` |
| 降级次数 | `summary.heavy.degradedCount` |
| 降级时刻节点 CPU 峰值 | `summary.heavy.degradedCpuPctPeak` |
| 节点 CPU 峰值 / 均值 | `summary.node.cpuPctPeak` / `cpuPctAvg` |
| 节点内存峰值 / 总量 | `summary.node.memUsedPeakBytes` / `memTotalBytes` |
| OOM 计数（节点 + Pod） | `summary.node.oomCounterDelta` / `oomPods` / `workerOomRestarts` |
| 令牌终态 | `tokensAtEnd.leases` / `.queue` / `.aliveKeys` |
| 正确性 | `summary.correctness`（`allTerminal` / `videosNotStarved` / `tokensReleased` / `killRecovered` / `sweepProbeOk`） |

脚本每 `STRESS_SAMPLE_MS`（默认 2000ms）采一次节点 CPU / 内存 / OOM，写进 `report.json`。
**优先用报告里的数字**：它有峰值 / 均值，且与任务时间戳对齐（`kubectl top` 只能看到当下一个点）。

### 4.4 令牌终态（确认没泄漏）

```bash
kubectl -n fcloud exec deploy/redis -- sh -c 'redis-cli ZCARD heavy:queue; redis-cli ZCARD heavy:leases'
# 两个都应为 0。不为 0 时：等 90 秒再查一次（租约 60s / 存活键 30s 过期）
# 仍不为 0 → 有 worker 没释放，记一笔（但不一定影响任务结果，租约最终会过期）
```

### 4.5 SQL（压测窗口内的明细，最可靠）

```sql
-- ① 按 kind：次数 / 排队均值 / P90 / 降级次数
SELECT kind,
       COUNT(*)                                        AS n,
       ROUND(AVG(token_wait_ms))                       AS wait_avg_ms,
       ROUND(AVG(wall_ms))                             AS wall_avg_ms,
       SUM(token_degraded)                             AS degraded,
       SUM(token_wait_ms IS NULL)                      AS wait_null   -- NULL = 开关关 / 不占令牌
  FROM task_ops
 WHERE created_at >= UTC_TIMESTAMP(3) - INTERVAL 2 HOUR
 GROUP BY kind
 ORDER BY n DESC;

-- ② 排队 P90（最近秩法，与 api 的口径一致：第 ceil(0.9*n) 个）
WITH ranked AS (
  SELECT kind, token_wait_ms,
         ROW_NUMBER() OVER (PARTITION BY kind ORDER BY token_wait_ms) AS rn,
         COUNT(*)     OVER (PARTITION BY kind)                        AS cnt
    FROM task_ops
   WHERE created_at >= UTC_TIMESTAMP(3) - INTERVAL 2 HOUR
     AND token_wait_ms IS NOT NULL
)
SELECT kind, token_wait_ms AS wait_p90_ms, cnt AS samples
  FROM ranked
 WHERE rn = CEIL(0.9 * cnt)
 ORDER BY kind;

-- ③ 任务级：每类任务的耗时与失败（压测期间 vs 之前对照）
SELECT type, status, COUNT(*) AS n,
       ROUND(AVG(TIMESTAMPDIFF(SECOND, started_at, finished_at))) AS avg_sec
  FROM tasks
 WHERE created_at >= UTC_TIMESTAMP(3) - INTERVAL 2 HOUR
 GROUP BY type, status
 ORDER BY type, status;

-- ④ token 用量（核算 §0.1 的费用预估是否估歪）
SELECT type,
       COUNT(*)             AS n,
       SUM(tokens_in)       AS tokens_in_total,
       SUM(tokens_out)      AS tokens_out_total,
       ROUND(AVG(tokens_in))  AS tokens_in_avg,
       ROUND(AVG(tokens_out)) AS tokens_out_avg
  FROM tasks
 WHERE created_at >= UTC_TIMESTAMP(3) - INTERVAL 2 HOUR
 GROUP BY type
 ORDER BY tokens_in_total DESC;
```

在线上跑（不直连数据库）：

```bash
kubectl -n fcloud exec statefulset/mysql -- sh -c \
  'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot fcloud -e "<上面的 SQL>"'
```

> 用 2 小时间窗而不是「整次压测」：三级是连着跑的，用时间窗能避免上一级的样本混进来。
> 每级开始前记下 UTC 时间，跑完用它截取更精确。

---

## 5. 结果记录模板

### 5.1 每级一行（主表）

| 级别 | cap | pods | limits.cpu | limits.memory | PREFETCH | MAX_CONTAINERS | `HEAVY_TOKEN_ENABLED` | `HEAVY_TOKENS_TOTAL` | 任务数 / 并发 | 挂钟时长 | 完成 / 失败 / 超时 | 吞吐（完成/分钟） | 总耗时 P50 / P90 | 重活次数 | 排队均值 / P90 / 最大 (ms) | 降级次数 | 节点 CPU 峰值 / 均值 | 节点内存峰值 / 总量 | OOM 计数 | 令牌终态（leases / queue） | 结论 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| L0 | 3 | 3 | 4500m | 4608Mi | 3 | 3 | false | — | 10 / 3 | | | | | | | | | | | 0 / 0 | |
| L1 | 3 | 3 | 4500m | 4608Mi | 3 | 3 | true | 3 | 10 / 3 | | | | | | | | | | | 0 / 0 | |
| L2 | 6 | 6 | 9000m | 9216Mi | 6 | 6 | true | 4 | 20 / 6 | | | | | | | | | | | 0 / 0 | |
| L3 | 10 | 10 | 15000m | 15360Mi | 10 | 10 | true | 6 | 30 / 10 | | | | | | | | | | | 0 / 0 | |

### 5.2 每级按 kind 的明细

| 级别 | kind | 次数 | CPU 均值 / P90 | 内存峰值均值 | 用时均值 / P90 | **排队均值 / P90** | 排队样本数 | **降级次数** |
|---|---|---|---|---|---|---|---|---|
| L1 | verify_browser | | | | | | | |
| L1 | verify_document | | | | | | | |
| L1 | render_video | | | | | | | |
| L1 | exec_heavy | | | | | | | |
| L2 | … | | | | | | | |

### 5.3 止损记录（命中时填）

| 级别 | 命中时间 (UTC) | 命中项 | 实测值 | 阈值 | 当时在跑的任务数 | 处理（回滚到哪级） | 备注 |
|---|---|---|---|---|---|---|---|
| | | 节点内存 / OOM / 降级 / 探针 | | | | | |

### 5.4 结论草稿（供维护者填）

- 能稳定跑到第几级：____
- 该级下的瓶颈：____（CPU / 内存 / 令牌排队 / 其他）
- 建议的线上 `HEAVY_TOKENS_TOTAL`：____（依据：该级 `tokenWaitMs.p90` 与 `tokenDegraded`）
- 建议的 `WORKER_PREFETCH` / `SANDBOX_MAX_CONTAINERS`：____

---

## 6. L0 基线（开关关，**必做，放在 L1 之前**）

没有「开关关」的对照，就证明不了令牌带来的收益 —— 后面三级（L1/L2/L3）全是开关打开的数据，
维护者无法判断「多开这些沙箱到底是不是令牌换来的」。所以 L0 是**必做项**，不占递增序列：

- **配置**：`cap 3 / concurrency 3 / 10 个任务 / 默认 mix`，**唯一差别是 `--heavy off`**
  （即 `HEAVY_TOKEN_ENABLED=false`）。
- **与 L1 的关系**：L0 与 L1 除开关外完全相同，**两者的差值就是令牌的效果**
  （吞吐、总耗时 P50/P90、节点 CPU / 内存峰值、OOM 次数）。
- **`HEAVY_TOKENS_TOTAL` 在 L0 不起作用**：开关关时 worker 根本不申请令牌，
  `task_ops.token_wait_ms` 会是 **NULL**（不是 0），所以 §5.2 里那一行「排队均值」填「—」。

```bash
# L0：开关关的基线（先跑这个，再跑 L1）
bash scripts/stress/heavy-token.sh --mode existing \
  --base-url http://127.0.0.1:8000 --accounts-file /secure/stress-accounts.json \
  --cap 3 --concurrency 3 --heavy off \
  --tasks 10 --mix "site=5,slides=2,docx=1,video=2" \
  --no-restore --apply-config --yes --run-id "prod-L0-heavy-off"
```

跑完先核对一件事，否则 L0 就是白跑：

```bash
# 令牌应从没被申请过 —— 这些 kind 的 token_wait_ms 全是 NULL，token_degraded 全是 0
kubectl -n fcloud exec statefulset/mysql -- sh -c \
  'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot fcloud -e "
     SELECT kind, COUNT(*) AS n,
            SUM(token_wait_ms IS NULL) AS wait_null,
            SUM(token_degraded)        AS degraded
       FROM task_ops
      WHERE created_at >= UTC_TIMESTAMP(3) - INTERVAL 30 MINUTE
      GROUP BY kind"'
```

`wait_null` 应等于 `n`（全部没申请过）。若出现非 NULL，说明开关没真的关掉
（检查 `kubectl -n fcloud get deploy worker -o jsonpath='{.spec.template.spec.containers[0].env}'` 里
`HEAVY_TOKEN_ENABLED` 是否为 `false`），这一组作废重跑。

---

## 7. 已知陷阱（都是实际踩过的）

| 陷阱 | 现象 | 处理 |
|---|---|---|
| **`--apply-config` 把 `HEAVY_TOKENS_TOTAL` 固定写成 3** | L2/L3 设了 4/6 却被重置回 3 | 脚本跑完后单独 `kubectl set env ... HEAVY_TOKENS_TOTAL=4`（§2.3） |
| `--restore` 默认开 | 跑完一级自动回到压测前的配置，下一级要重新 apply | 用 `--no-restore`，回滚显式做（§3.2） |
| 账号不够 | 任务返回 429，只有前 2 个能提交 | `ceil(tasks/2)` 个账号（L3 要 15 个） |
| api 与 worker 的开关不同源 | 后台令牌面板显示「未启用」/「—」 | **压测期间是预期的**（ConfigMap 里是 false，`set env` 只改 worker）；用 4.4 / 4.5 采数，别改 ConfigMap |
| 令牌终态不是 0 | `ZCARD heavy:leases` > 0 | 等 90 秒再查；仍不为 0 记一笔（租约最终会过期） |
| `--tasks` 与 `--mix` 总数不相等 | 脚本报错退出（exit 2，见 `stress.mjs:142`） | 调任务数时同步改 mix，保持 50/30/20（§1） |
| 只给 `--admin-email/--admin-password` | 最多只能跑 2 个并发任务 | 用 `--accounts-file` 或 `--create-accounts --yes` |
| `limits.memory` < render 规格 | render Pod 起不来（配额拒绝） | `LimitRange max.memory` 与 `limits.memory` 都要 ≥ `SANDBOX_RENDER_MEMORY`（§1） |
| 回滚只做 `kubectl set env` | Deployment 与仓库清单漂移，下次 apply 又变回去 | 压测结束用 §3.2 方式 B：重新 apply `k8s/22-worker.yaml` + `20-app-config.yaml` + `01-sandbox-quota.yaml` |
| requests 总和超节点 allocatable | 沙箱 Pod Pending，L3 数据失真 | 每级前按 §1.1 核对，超了把该级标为不可行 |

---

## 8. 附：三级一次跑完的循环（需人工盯止损线）

```bash
for spec in "3 off - 10 5,2,1,2 L0" "3 on 3 10 5,2,1,2 L1" "6 on 4 20 10,4,2,4 L2" "10 on 6 30 15,6,3,6 L3"; do
  set -- $spec   # cap / heavy / tokens / tasks / mix(site,slides,docx,video) / level
  echo "=== $6: cap=$1 heavy=$2 tokens=$3 tasks=$4 ==="
  IFS=, read -r S SL D V <<< "$5"
  MIX="site=$S,slides=$SL,docx=$D,video=$V"
  mkdir -p /tmp/stress-$6/original
  kubectl -n fcloud-sandbox get resourcequota sandbox-quota -o json > /tmp/stress-$6/original/quota.json
  kubectl -n fcloud-sandbox get limitrange sandbox-limits -o json   > /tmp/stress-$6/original/limits.json
  kubectl -n fcloud          get deployment worker -o json          > /tmp/stress-$6/original/worker.json

  # §1.1：先核对 requests 是否超节点 allocatable，超了就跳过这一级
  kubectl describe node "$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')" \
    | sed -n '/Allocated resources/,/Events/p'

  # L0 的 tokens 传 - 占位（开关关，不生效）
  TOKENS_FLAG=()
  [[ "$3" != "-" ]] && TOKENS_FLAG=(--tokens-total "$3")

  bash scripts/stress/heavy-token.sh --mode existing \
    --base-url http://127.0.0.1:8000 \
    --accounts-file /secure/stress-accounts.json \
    --cap "$1" --concurrency "$1" --heavy "$2" "${TOKENS_FLAG[@]}" \
    --tasks "$4" --mix "$MIX" --run-id "prod-$6" \
    --apply-config --no-restore --yes

  kubectl -n fcloud rollout status deployment/worker --timeout=300s
  # 采数（§4）→ 判断止损（§3.1）→ 写进 §5 的表
  cat ".stress/prod-$6/report.md"
done

# 全部跑完（或中途止损）→ 用仓库清单回滚到原始状态（§3.2 方式 B）
CURRENT_WORKER_IMAGE=$(kubectl -n fcloud get deploy worker -o jsonpath='{.spec.template.spec.containers[0].image}')
sed "s#ghcr.io/seaninai/fcloud-worker:IMAGE_TAG#${CURRENT_WORKER_IMAGE}#g" k8s/22-worker.yaml | kubectl apply -f -
kubectl apply -f k8s/20-app-config.yaml
kubectl apply -f k8s/01-sandbox-quota.yaml
kubectl -n fcloud rollout status deployment/worker --timeout=300s
kubectl -n fcloud-sandbox get resourcequota sandbox-quota -o jsonpath='{.spec.hard}{"\n"}'
```

**这个循环不会自动停**：§3 的止损判定必须人工看（尤其是「降级持续增长」和「节点内存 >85%」）。
脚本退出码 `1` 只代表「正确性检查没过」，不等于「该止损」——两者都要看。
