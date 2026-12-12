# fcloud 可观测性地图

> 这份文档回答两个问题：**fcloud 记下了什么**，以及**出了问题先看哪里**。
> 也是学后端监控的入门索引：每一节都对应一个行业通用概念。

## 1. 三类数据，fcloud 各有什么

| 类型 | 回答的问题 | fcloud 里在哪 | 怎么看 |
|---|---|---|---|
| **指标** Metrics | 多少、多快、多满（随时间变化） | VictoriaMetrics（`k8s/monitoring/`），15 秒一次，存 15 天 | Grafana：`/grafana/` →「fcloud 总览」 |
| **业务记录** | 每个任务、每一步用了多少资源 | MySQL 的 `tasks`、`task_ops` 表 | 管理后台 `/admin` →「重活统计」/「任务」 |
| **日志** Logs | 某件事为什么出错 | api / worker 输出的 JSON 日志（pino） | `kubectl -n fcloud logs deploy/api`（**容器重启就没了**，还没集中收集） |
| **链路** Traces | 一个任务时间花在哪一步 | 暂无专门系统；任务详情页的时间线可近似 | 管理后台 → 任务 → 详情 |

## 2. 指标：Grafana「fcloud 总览」每张图是什么

数据来源：

- **node-exporter**：整台服务器（`node_*` 开头的指标）
- **cAdvisor**（kubelet 内置）：每个容器（`container_*`）
- **kube-state-metrics**：k8s 对象状态（`kube_*`）

### 整机

| 图 | 指标 | 怎么读 |
|---|---|---|
| 内存使用率 | `1 - MemAvailable / MemTotal` | > 90% 危险。「可用」已扣除可回收的文件缓存，比 `free` 的 used 更准 |
| 内存：已用 / 可用 / Swap | `node_memory_*` | 看**尖峰**：什么时候、多高、持续多久 |
| 内存压力（PSI） | `node_pressure_memory_*` | 进程因等内存而卡住的时间比例。平时≈0；有尖峰 = 那一刻内存真的不够 |
| CPU | `node_cpu_seconds_total` | 只有 2 核；iowait 高 = 在等磁盘 |
| 各命名空间内存 | `container_memory_working_set_bytes` | fcloud（常驻）/ fcloud-sandbox（任务）/ monitoring / kube-system 各占多少 |

### fcloud 常驻服务

| 图 | 怎么读 |
|---|---|
| 各服务内存 | 某个服务一路上涨不回落 → 可能内存泄漏 |
| 各服务 CPU | 单位是核，1 = 占满一个核 |
| 重启次数 | 不为 0 就查：`kubectl -n fcloud describe pod <名字>` 看 Last State |
| OOM 次数 | 被系统因内存不足杀掉。任何一次都值得查 |

### 任务沙箱

| 图 | 怎么读 |
|---|---|
| 沙箱内存配额已用 | 配额按 **limits（峰值）** 记账，满了新任务就排队 |
| 配额（预留）vs 实际用量 | **两条线之间的空白 = 按峰值预留浪费掉的内存**，也就是削峰能多挤出来的并发 |
| 每个沙箱的内存 | 每条线一个任务；尖峰一般出现在装依赖 / 构建 / 截图 / 渲染 |

## 3. 业务记录：`tasks` / `task_ops` 表

表结构在 `db/migrations/`，文件开头的注释写了每一列的含义：

- `006_task_sandbox_usage.sql`：`tasks` 表上每个任务的沙箱 CPU、内存峰值、总时长
- `007_task_ops.sql`：`task_ops` 表，每一步「重活」一行
  - `verify_browser` 截图验收、`verify_document` 文档转 PDF、`verify_video` / `render_video` 视频、
    `exec_heavy` 耗时超过 5 秒的命令（装依赖、构建）
- `011_task_ops_oom_drain.sql`：加了 `oom_killed`（这一步有没有被内存不足杀掉）
- `013_task_ops_mem_delta.sql`：加了 `mem_delta_bytes`（这一步自己涨了多少）

**口径注意**（读数字之前先读口径）：

- `mem_peak_bytes` 来自 cgroup 的 `memory.peak`，是**任务开始以来的累计最大值**，而且**包含文件缓存**，
  所以常常正好顶在 limit 上，比真实占用偏高。
- `mem_delta_bytes` 只有这一步创了新高才不为 0；没超过之前峰值的步骤记 0，不代表没用内存。
- 要看真实占用，用 Grafana 的 working set 曲线（k8s 判断 OOM 用的就是它）。

## 4. 出问题时先看哪里

| 现象 | 先看 |
|---|---|
| 网站打不开 / 很慢 | Grafana 整机 CPU、内存压力；`kubectl -n fcloud get pods` 有没有在重启 |
| 任务排队很久 | 沙箱「配额已用」是不是满了；「正在运行的沙箱」有几个 |
| 任务失败 | 管理后台任务详情的失败原因 → `kubectl -n fcloud logs deploy/worker` |
| 某个服务反复重启 | 「重启次数」「OOM 次数」→ `kubectl describe pod` 的 Last State |
| 感觉内存不够 | 「内存压力（PSI）」有没有尖峰；「配额 vs 实际」差多少 |

## 5. 行业通用的方法（学习路线）

- **USE**（资源）：Utilization 使用率 / Saturation 饱和度（排队）/ Errors 错误。
  对应本看板：内存使用率 / 配额已用 + 内存压力 / OOM 次数。
- **RED**（服务）：Rate 请求量 / Errors 错误率 / Duration 耗时。fcloud 的 api 还没有这组指标（下一步可加）。
- **四个黄金信号**（Google SRE）：延迟、流量、错误、饱和度。
- **SLO**：先定目标（例如「95% 的网页任务 10 分钟内完成」），再按目标报警，而不是对每次异常报警。

主流工具对照：**Prometheus**（指标，我们用兼容它的 VictoriaMetrics，省一半内存）、
**Grafana**（看板 + 报警）、**Loki** / ELK（日志）、**OpenTelemetry**（统一采集标准，含链路追踪）。

推荐资料：《Google SRE》第 6 章 *Monitoring Distributed Systems*；Brendan Gregg 的 USE Method；
Prometheus 官方文档 *Getting started*。

## 6. 还缺什么（待办）

- [ ] 日志集中收集（Loki）：现在容器重启日志就丢
- [ ] api 的 RED 指标（每个接口的请求数、错误率、耗时 p95）
- [ ] Grafana 报警：内存 > 90% 持续 5 分钟 → 通知（需要先确定通知渠道）
- [ ] 内存削峰：按 working set 实测数据调整沙箱 requests / 配额，重活按内存排队
