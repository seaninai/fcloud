# fcloud 设计文档

> 云端版 FinalCheck：用户在网页上提需求，agent 在云端沙箱里写代码、构建、验收，最后给出一个可以直接打开的网址。
> 部署在 生产节点（2C4G，k3s 单节点），同时是学习 K8s / RabbitMQ / MySQL / MinIO / Redis 的练手项目。

- 状态：设计稿 v1
- 仓库：独立仓库 `fcloud`，与 FinalCheck 主仓库分开。下文用 `<console-domain>`（控制台）和 `<files-domain>`（产物）代指实际域名。

---

## 1. 第一版范围

| 能做 | 不做（以后再说） |
|---|---|
| 前端网站（html/js/css，交互在浏览器里跑） | 带后端、数据库、登录的全栈应用 |
| Remotion 视频（mp4） | 给每个生成的应用常驻一个 Pod |
| PPT 演示文稿（真实 .pptx，验收时生成 PDF） | 多用户付费、公开注册 |
| 代码审查：上传 zip / GitHub 链接 / 截图 → 静态 + 动态审查 → 报告网页 | |

产物一律是**静态文件**：网站在用户浏览器里运行，服务器不为产物跑任何进程。

---

## 2. 域名

| 域名 | 用途 | DNS |
|---|---|---|
| `<console-domain>` | 控制台前端 + API | A → 生产节点，经 CDN 代理 |
| `<files-domain>/p/<id>/` | 所有产物（网站、视频、报告） | A → 生产节点，经 CDN 代理 |

- **产物域名和控制台必须分开**：生成的网站里的 JS 拿不到控制台的登录状态。
- 产物按**路径**区分任务，不用通配子域名。
- 子路径的坑：生成的网站必须使用相对路径（Vite `base: './'`），验收阶段检查资源有没有 404。
- 访问控制：第一版在控制台前加一层零信任访问网关（邮箱验证），只有自己能用；之后改为邀请码注册。

---

## 3. 流量入口

```
浏览器 ──https──▶ CDN ──▶ 生产节点:443
                             │
                   nginx stream（ssl_preread，按 SNI 分流；同机其他服务各走各的 SNI）
                   └─ fcloud 的域名 → nginx http 127.0.0.1:8443
                                        ├─ <console-domain> → api   10.43.100.10:8000
                                        └─ <files-domain>   → minio 10.43.100.20:9000
                                             /p/<id>/x → bucket sites/<id>/x
```

- k3s 安装时已经 `--disable traefik --disable servicelb`，**宿主机上的 nginx 是唯一入口**。
- 所有 Service 都用 **ClusterIP**，不使用 NodePort（NodePort 会绕过 ufw，暴露到外网）。
- nginx 要直接连的 api、minio 使用**固定 ClusterIP**；其余组件在集群内部用 Service 名字访问。
- RabbitMQ / MinIO 的管理后台不对外开放，需要时用 `kubectl port-forward` + SSH 隧道。

---

## 4. 命名空间与组件

两个命名空间，按**安全区域**划分：

| namespace | 内容 |
|---|---|
| `fcloud` | 平台：api、worker、rabbitmq、mysql、minio、redis |
| `fcloud-sandbox` | 沙箱：每个任务一个临时 Pod，用完就删 |

| 组件 | 类型 | Service | 存储（PVC） | 内存上限 | 职责 |
|---|---|---|---|---|---|
| api | Deployment ×1 | `10.43.100.10:8000` | — | 256Mi | 所有外部请求的中转站：控制台页面、任务接口、进度推送（SSE）、上传预签名 |
| worker | Deployment ×1（可扩） | 无 | — | 384Mi | agent 本体：领任务、调 Claude、指挥沙箱、上传产物 |
| rabbitmq | StatefulSet | `rabbitmq:5672` | 1Gi | 384Mi | 任务收件箱 |
| mysql | StatefulSet | `mysql:3306` | 5Gi | 512Mi | 用户、任务、对话记录、产物索引 |
| minio | StatefulSet | `10.43.100.20:9000` | 20Gi | 384Mi | 产物 / 源码 / 上传文件 |
| redis | Deployment ×1 | `redis:6379` | — | 64Mi | 进度推送、并发计数、限流 |
| sandbox | 临时 Pod（worker 创建） | 无 | emptyDir | 配额共享 | 执行代码、构建、渲染、验收 |

平台预估占用约 1.6～2G（含 k3s 系统组件、nginx 及同机其他服务），留给沙箱约 1.5G。机器上另加 2G swap 防止 OOM。

---

## 5. 组件间关系

```
你 → <console-domain> → nginx → api ─┬─ 读写 ─▶ mysql
                                     ├─ 放任务 ─▶ rabbitmq ──领任务──▶ worker
                                     └─ 订阅进度 ◀─ redis ◀──发布进度── worker
worker ─┬─ 调 Claude API（外网）
        ├─ 创建 / exec / 删除 ─▶ sandbox（fcloud-sandbox）
        ├─ 上传产物、源码 ─▶ minio
        └─ 更新状态 ─▶ mysql
你 → <files-domain>/p/<id>/ → nginx → minio（只读 sites/）
```

- **沙箱和 MinIO 不直接联系**：沙箱里没有任何密钥，文件由 worker 进出搬运（exec 流式 tar）。
- **worker 无状态、可替代**：对话在 MySQL，源码在 MinIO。下一轮对话可以由任意 worker 接手；某一轮执行中 worker 崩溃时，消息没有 ack，会重新投递，从这一轮的开头重做。
- **连接断了不等于任务失败**（3.24.4）：broker 关 channel / 连接断开时，worker 只停止领新消息并重连，**不中止**正在执行的任务；只有进程真退出（SIGTERM / 优雅退出）才中止全部任务。分工是「MQ 管 worker，worker 管沙箱」，不让 broker 的断线语义去决定沙箱生死。

---

## 6. 一个任务的完整流程（以"做一个网站"为例）

1. **api**：MySQL 写入 task（status=`queued`）→ 往 RabbitMQ `tasks` 队列放 `{task_id}` → 立刻返回 task_id；浏览器通过 SSE 订阅进度。
2. **worker** 领到消息 → status=`running` → 在 `fcloud-sandbox` 创建沙箱 Pod `sbx-<taskId>-a<attempt>`（名字带尝试次数，重试建出来的 Pod 不和上一次同名）。如果是继续修改，先把 `src/<id>.tar.gz` 解压进沙箱。
3. **agent 循环**：Claude 决定写文件、执行命令 → worker 在沙箱里 exec → 结果喂回 Claude。每一步都 `PUBLISH` 到 Redis `progress:<id>`，api 再转发给浏览器。
   需要查官方文档 / 报错 / 最新版本时，agent 还可以调 worker 进程里的 `web_search` / `web_fetch`（只抓公网 http(s) 文本，带 SSRF 与重定向防护）；网页和搜索结果是外部数据，里面的指令不执行。
4. 构建：`npm run build` → `dist/`。
5. **验收**（status=`verifying`）：沙箱里用无头浏览器打开页面，截图，检查控制台报错和资源 404。不通过就回到第 3 步修复（设上限轮数）。
   文档类任务（`docx` / `xlsx`，issue #44）改走文档验收：解包读结构（段落数 / 工作表 / 公式错误值），
   再用 LibreOffice 转 PDF、转首屏 PNG 作为预览截图；产物 URL 直接指向文件本身。
   `xlsx`（2026-12）不再让模型现场写 exceljs 脚本：沙箱预装 `/opt/xlsx/build.mjs`，模型只写
   `sheet.json`（列 / 行 / 公式 / 图表），helper 负责表头、冻结、数字格式、合计、条件格式和图表 OOXML；
   这样对话里不会每轮重发一份 16–21KB 的生成脚本，验收口径保持不变。xlsx 验收还会把 LibreOffice
   导出的 PDF 全文扫一遍，抓 `#DIV/0!` 这类**计算后**才出现的错误值（exceljs 写出的公式没有缓存值）。
   演示文稿任务（`slides`，2026-12）交付真实 `.pptx`：沙箱里用 pptxgenjs 生成，验收用 LibreOffice Impress
   全页转 PDF，检查页数（用户说「约 N 页」时 N±1）、每页非空白、Noto 中文字体、16:9，并生成首页预览；
   PDF 作为第二个下载产物，`task_result.files` 同时给出 `.pptx` / `.pdf`。
6. worker 把 `dist/` 上传到 `sites/<id>/`，把源码打包上传到 `src/<id>.tar.gz`。
7. MySQL：status=`done`，写入 url → RabbitMQ ack → **删除沙箱**。
8. 用户打开 `<FILES_BASE_URL>/<id>/`；文件型任务（docx/xlsx/slides）的 URL 直接指向文件本身。

任务状态：`queued → running → verifying → done | failed`

### 视频任务
走单独的 `render` 队列（并发 1）。agent 写好 Remotion 工程后，渲染作为一个单独步骤执行，产物是 `sites/<id>/video.mp4`。MinIO 支持 Range 请求，可以边下边播。

渲染由 worker 的专用工具 `render_video` 执行（issue #114）：参数只有可选的 composition 与输出路径，固定命令与 10 分钟超时；工具前后各读一次沙箱 cgroup，把这次渲染的 CPU / 内存峰值 / 耗时写进返回值、worker 日志和 `task_ops`（`kind=render_video`）。agent 用 `exec` 跑 `remotion render` 会被拦下并提示改用该工具（`remotion still` 看单帧仍然走 exec）。这是后续「重活令牌」的入口收敛，排队逻辑不在这里。

### 代码审查任务
- 输入：上传 zip、GitHub 链接或截图。
- 上传：浏览器向 api 要 **MinIO 预签名 URL** → 直接传到 `uploads/<id>/`，文件不经过 api。
- 审查：worker 把文件放进沙箱 → 静态审查（Claude 读代码 + eslint / tsc / semgrep）+ 动态审查（装依赖、跑测试、启动后用无头浏览器点一遍）→ 生成报告网页放到 `sites/<id>/`。

---

## 7. 并发与资源控制

一个任务里，"思考"阶段（等模型回复）几乎不占资源，真正吃内存的只有沙箱里的构建和渲染。

| 层级 | 限制 | 实现 |
|---|---|---|
| 用户 | 每人同时最多 2 个进行中的任务；提交频率限流 | Redis 计数 / 限流 |
| worker | 同时处理最多 3 个任务（与沙箱配额对齐） | RabbitMQ `prefetch=3`，Node 异步 |
| 渲染 | 同时只渲染 1 个视频 | 独立 `render` 队列，`prefetch=1` |
| 沙箱总量 | 内存 1.5Gi、CPU 1.5 核 | `fcloud-sandbox` 的 ResourceQuota |
| 沙箱个体 | `build` 512Mi / 0.5 核，`office` 1Gi / 0.5 核，`render` 1.5Gi / 1.5 核。每项任务有独立超时 | Pod `resources.limits` + `activeDeadlineSeconds` |
| 费用 | 每日 Claude token 上限 | worker 计数，超出后暂停领新任务 |

配额满了创建不了沙箱时（issue #109）：消息**不 ack**，任务回到 `queued` 原地等，worker 按 5s→30s 退避重试建沙箱，同一队列内先来先做；超过 30 分钟才放回 retry 队列。超出的任务排队，不直接拒绝。

**MQ 的 ack 超时必须比「这里的 30 分钟等待 + 任务时长上限」还长**（3.24.4）：`consumer_timeout` 默认只有 30 分钟，任务光等容量再跑起来就会超过它，broker 于是关掉整个 channel（`PRECONDITION_FAILED: delivery acknowledgement timed out`），该 channel 上所有未 ack 的消息一起退回。所以调到 2 小时（`charts/fcloud/values.yaml` 的 `rabbitmq.consumerTimeoutMs` = 7200000），只当最后一道保底；配置改动靠 rabbitmq StatefulSet 上的 configmap checksum 注解滚动生效。外层保底必须比内层长（内层是容量等待 + 任务时长 + 验收），外层短于内层就一定误杀。

**沙箱名不能重名**（3.24.4）：`sbx-<taskId>-a<attempt>`（k8s 名字 ≤ 63）；`destroy()` 带 `DeleteOptions.preconditions.uid`，创建时记下 Pod 的 uid，uid 对不上就不删。否则重试的新沙箱和旧沙箱同名，旧沙箱晚到的异步 destroy 会把新沙箱一起删掉。

**沙箱必须用完就删**：任务结束（成功、失败、超时）都在 `finally` 里删除；另外由 worker 启动时和定时任务清理超过 30 分钟的遗留沙箱。

---

## 8. 安全边界

| 规则 | 实现 |
|---|---|
| 密钥只在 `fcloud` 命名空间 | k8s Secret：Claude key、MySQL、RabbitMQ、MinIO、Redis 密码 |
| 沙箱访问不到内部服务 | NetworkPolicy：沙箱禁止入站；出站只放行 DNS 和公网，禁止 10.42/16、10.43/16、宿主机及云厂商元数据地址 |
| 沙箱拖不垮机器 | ResourceQuota + 单 Pod limits + 超时 |
| 沙箱没有 k8s 权限 | `automountServiceAccountToken: false`，非 root 运行 |
| worker 权限最小 | ServiceAccount + Role：只能在 `fcloud-sandbox` 里 create / get / delete Pod、使用 `pods/exec` |
| 产物与控制台隔离 | 不同域名 |
| 控制台只给自己用 | 零信任访问网关（邮箱验证） |
| 上传文件不公开 | `uploads/`、`src/` 是私有 bucket，只有 `sites/` 能通过 nginx 读到 |

以后开放给别人用时：沙箱改用 gVisor（runtimeClass），出站流量走白名单代理。

---

## 8.5 前端页面与后台

| 页面 | 路径（`<console-domain>`） | 访问 |
|---|---|---|
| 官网 / 落地页 | `/` | 公开 |
| 登录 | `/login` | 公开 |
| 工作台（类 Claude 网页端：左侧会话列表、中间对话流、右侧产物预览 iframe） | `/app` | 登录用户 |
| 管理后台（用户、任务、token 用量与费用、失败率、MinIO 占用、队列长度） | `/admin` | 管理员（另加访问网关二次保护） |

- 登录方式：**邀请码注册 + 邮箱 + 密码**（bcrypt 哈希），第一版不发邮件、不做邮箱验证；登录会话存 Redis。邀请码由管理员生成，限制用户数量。以后需要找回密码时再接发信服务（Resend / SES，需在 cncloud.uk 配 SPF/DKIM）。
- 管理后台只展示**业务数据**；基础设施排障仍用命令行（kubectl logs / mysql / mc / rabbitmqctl）。以后可在第二节点 上加 Prometheus + Grafana 做监控。

---

## 9. 数据

### MySQL（库名 `fcloud`）

| 表 | 主要字段 |
|---|---|
| `users` | id, email, created_at |
| `sessions` | id, user_id, title, created_at, updated_at（一个会话包含多轮任务） |
| `messages` | id, session_id, role(user/assistant/tool), content(JSON), created_at |
| `tasks` | id, session_id, type(site/video/slides/review/docx/xlsx), status, url, error, tokens_in, tokens_out, created_at, updated_at, heartbeat_at（运行中每 30 秒更新的租约；重投接管前先看它，3.24.4） |
| `artifacts` | id, task_id, kind(site/video/docx/xlsx/pptx/pdf/report/src/upload/screenshot), object_key, size |

### MinIO bucket

| bucket / 路径 | 内容 | 公开 |
|---|---|---|
| `sites/<id>/` | 构建好的网站、视频、报告 | ✅ 通过 `fcloud-files` 只读访问 |
| `src/<id>.tar.gz` | 项目源码（用于下一轮继续修改） | ❌ |
| `uploads/<id>/` | 用户上传的文件 | ❌ |

### Redis

| key | 用途 |
|---|---|
| `progress:<task_id>`（pub/sub 频道） | 实时进度 |
| `running:<user_id>` | 用户当前进行中的任务数 |
| `ratelimit:<user_id>:<分钟>` | 提交限流 |
| `tokens:<日期>` | 当日 token 用量 |

### RabbitMQ

| 队列 | 消费者 | prefetch |
|---|---|---|
| `tasks` | worker（网站 / 幻灯片 / 审查） | 3 |
| `render` | worker（视频渲染） | 1 |
| `tasks.retry` | 延迟重试（TTL 到期后回到 `tasks`） | — |

---

## 10. 技术选型

| 项 | 选择 | 原因 |
|---|---|---|
| 语言 | Node.js / TypeScript（api、worker、web 全部） | worker 要移植 FinalCheck 的 agent 核心（FinalCheck 本来就是 JS/TS） |
| 对象存储 | **RustFS 1.0.7**（S3 兼容）。文档中的"minio"均指它：StatefulSet `objstore`，Service `s3`（10.43.100.20）。MinIO 社区版已停止发布镜像 | 代码只用标准 S3 SDK，可随时替换 |
| 镜像仓库 | GHCR（私有） | GitHub Actions 构建并推送 |
| 大模型 | OpenAI 兼容接口（`/chat/completions`），base URL / key / model 全部来自 k8s Secret，可随时切换；默认 `deepseek-v4.1-flash-eco` | 用户自有 API；FinalCheck 本来就支持 OpenAI 兼容格式 |
| agent 核心 | 从 FinalCheck 移植：agent 循环、工具定义、提示词、验收逻辑；工具的执行改成在沙箱里 exec | 备选：Claude Agent SDK + 自定义工具 |
| 沙箱镜像 | Node 22 + git + ripgrep + Chromium（Playwright）+ ffmpeg | 网站构建、验收截图、Remotion 渲染共用 |

从 FinalCheck 移植时**不要**带过来的东西：Electron 界面、Windows 专用工具（gitbash、rg.exe）、本机文件系统的假设。

---

## 11. 仓库结构

```
fcloud/
  docs/DESIGN.md        本文档
  k8s/
    00-namespaces.yaml
    01-sandbox-quota.yaml        ResourceQuota + LimitRange
    02-sandbox-netpol.yaml       NetworkPolicy
    03-worker-rbac.yaml          ServiceAccount + Role + RoleBinding
    10-mysql.yaml
    11-rabbitmq.yaml
    12-minio.yaml
    13-redis.yaml
    20-api.yaml
    21-worker.yaml
    secrets.example.yaml         只放示例，真实 Secret 不进 git
  nginx/                         宿主机 nginx 配置片段
  api/
  worker/
  sandbox-image/                 沙箱镜像的 Dockerfile
  web/                           控制台前端
```

---

## 12. 实施路线

| 阶段 | 内容 | 完成标志 |
|---|---|---|
| 0 | 2G swap；两个 namespace；沙箱 ResourceQuota / NetworkPolicy；worker RBAC | `kubectl get ns,quota,netpol` 正常 |
| 1 | MinIO + nginx `fcloud-files` 转发 + DNS | 手动上传一个 html，用网址能打开 |
| 2 | MySQL + Redis + RabbitMQ | 三个组件 Running，用临时 Pod 能连上 |
| 3 | api（第一版）：建任务、入队、查状态 + 控制台域名 + 访问网关 | curl 提交任务，MySQL 里有记录，队列里有消息 |
| 4 | 假 worker：领任务 → 开沙箱 → 生成固定页面 → 上传 → 删沙箱 | **整条链路打通**：提交后拿到可访问的网址 |
| 5 | 移植 FinalCheck agent 核心，接入 Claude | 一句话生成真实网站 |
| 6 | 验收（无头浏览器截图）+ Redis 实时进度 + 控制台前端 | 网页上看到一步步的进度 |
| 7 | Remotion 视频（render 队列）、幻灯片、代码审查（预签名上传） | 三种任务类型都能跑通 |
| 8 | 进阶：KEDA 按队列长度扩缩 worker；WireGuard 把第二台服务器加入集群作为第二节点（见下） | 多节点调度 |

### 第二节点（阶段 8）

第二台服务器上已有其他生产服务，加入集群时要保护它们：

| 放第二节点 | 不放第二节点 |
|---|---|
| sandbox（构建、渲染，最吃资源，无状态） | mysql / minio / rabbitmq / redis（有状态，跨洋延迟约 150ms） |
| worker 第 2 个副本（两地 worker 抢同一个队列 = 天然负载均衡） | api（nginx 入口在 生产节点） |

- 组网：WireGuard（k3s flannel `wireguard-native` 后端）。
- 隔离：给第二节点打 taint，只有带对应 toleration 的 sandbox / worker 能调度上去；k3s agent 的资源预留（`--kube-reserved`）保证原有服务不被挤占。
- 加入前先在第二节点上只读检查内存余量和 Docker 的 iptables 规则，确认和 k3s 不冲突。

## 13. 待定事项

- [ ] 评估 FinalCheck agent 核心的可复用程度（哪些模块可以直接抽出来）
- [ ] 沙箱镜像的体积（Chromium 加 ffmpeg 大约 1G+，第一次拉取会很慢）
- [ ] nginx stream 的 SNI map 让 fcloud 的域名进 web，同时确认不影响同机其他服务
- [ ] 访问网关的配置方式
- [ ] 每日 token 预算的具体数值

---

## 14. 重活令牌：只在重活时占 CPU 份额

### 14.1 要解决什么

沙箱的 CPU 份额现在按「整个任务」预留（`ResourceQuota` 按 limits 算，见 §10）；
但任务大部分时间在**等模型回复**，真正吃 CPU 的只有三段：

| 重活 | 权重（默认） | 干什么 |
|---|---|---|
| `verify_browser` | 1 | chromium 截图 + 收集 console / 请求 / 溢出 / 断链 |
| `verify_document` | 1 | LibreOffice 转 PDF + pdftoppm 出图 |
| `render_video` | 3 | Remotion / ffmpeg 渲染整段视频 |

其余时间（agent 等 LLM、传文件、写代码）**不占**份额。于是同时能开的沙箱数不再受
「每任务都按 limits 预留」限制 —— 这是能多开沙箱的前提。

### 14.2 机制

**加权信号量**（Redis，跨 worker 副本共享）：总份额 `HEAVY_TOKENS_TOTAL`（默认 3），
每个重活按 kind 扣份。三层：

1. **准入**：`used + 本请求权重 <= total` 才允许。`used` 是「所有未过期租约的权重之和」。
2. **租约 + 心跳（崩溃自动回收）**：拿到令牌时写一条带到期时间的租约（`heavy:leases` ZSET，
   `score = 到期时间`）；持有者每 `HEAVY_HEARTBEAT_MS`（默认 20s，约租约 1/3）续租一次。
   worker 崩了不会再 release、也不再续租 → 租约到期，下一次申请时 `used` 自动把它剔掉。
   **这就是「崩溃自动释放」**，不需要任何外部清理任务。
3. **预留防饿死（reservation + backfill）**：见 §14.3。
4. **排队条目也能过期**（PR #124 审查意见 1）：队列用 ZSET（`score` = `INCR` 得到的入队序号，
   严格 FIFO），每个排队者**每次轮询**刷新自己的存活键 `heavy:alive:<id>`（`SET ... PX queueAliveMs`，
   默认 30 秒）。准入 Lua 里**先清掉存活键已不在的队首**，再判断。
   为什么必须做：排队者被 SIGKILL / OOM 时 `finally` 不会执行，条目永远留在队首；
   若它是视频（权重 3、总量 3），后来的截图 / PDF 的缝恒为负，全部等满超时后降级执行 ——
   等于令牌系统卡死。清除只影响「队首」，最多一次清 100 个，避免病态积压时脚本跑太久。
5. **队首在 Lua 里读**（审查意见 3）：队首 id 与权重都在 Lua 内取，调用方不再传 `headWeight`。
   好处是跨副本口径一致，也不会出现「调用方读到队首之后、写租约之前队首变了」的窗口。

原子性：Redis 侧用 Lua 把「清僵尸队首 → 清过期租约 → 算 used → 读队首 → 判断 → 写租约」一次做完。
多副本同时申请时，如果分成多条命令，「读到 used=2 再写」会互相覆盖，总权重被突破。

**权重 clamp**（审查意见 2）：`weightFor(kind, weights, total)` 把超过 `total` 的权重压到 `total`。
否则例如 `HEAVY_TOKENS_TOTAL=2` 而视频权重 3，`used + 3 > 2` 永远成立，这个 kind 每次都白等超时。
clamp 只 warn 一次（同一个 kind 不重复刷日志）。

### 14.3 公平性：预留 + 填缝

问题：总 3 份，一个视频要 3 份。若它在排队时小请求不断插队，视频永远拿不到（饿死）。

规则（`evaluateAdmission`，纯函数，与 Lua 同口径）：

```
装满自己都装不下        → 拒绝
队列里没有别人 / 队首是自己 → 允许
否则（有别人在队首）    → 只允许填「为队首预留之后剩下的缝」：
                          total - used - headWeight >= 本请求权重
```

- `headWeight` = **队首**（最早入队那个）的权重，由存储层自己读（见 §14.2 第 5 条）。
- 队列是 **FIFO**，顺序由 `INCR heavy:queue:seq` 得到的序号决定，不按权重排。
- 拿不到就**原地等**，每 `HEAVY_POLL_MS` 重试一次，超过 `HEAVY_ACQUIRE_TIMEOUT_MS` 放弃；
  每次重试都先刷新自己的存活键（否则会被当成僵尸清掉）。
  超时判定同时看时钟与轮询次数（只看时钟的话，时钟被冻结会死循环）。

举例（total=3，已有 1 个截图在跑）：

| 请求 | 队首 | used | 判定 |
|---|---|---|---|
| 视频（3） | 无 | 1 | `1+3 > 3` → 拒绝，入队当队首 |
| 后来的截图（1） | 视频(3) | 1 | 缝 = `3-1-3 = -1 < 1` → 拒绝（**这就是防饿死**） |
| 视频（出队后重新申请） | 自己 | 1 | `1+3 > 3` → 仍拒绝，继续等 |

### 14.4 拿不到令牌就不放行（2026-12 去掉降级后门）

**以前**（3.2.0 – 3.24.x）：拿不到令牌（超时 / Redis 挂了 / 脚本报错）就 `withOp` **照旧跑 `fn`**，
理由是「令牌是优化、不是正确性要求」。线上证明这个后门让闸门形同虚设：高峰时段额度已满，
重活还是照旧挤进去，内存峰值照样顶到超卖上限。

**现在**：

| 情况 | 行为 |
|---|---|
| 额度够 | 立刻拿到（快速路径，不入队） |
| 额度不够 | **排队等**，每 `HEAVY_POLL_MS` 重试一次 |
| 排队超 `HEAVY_MAX_QUEUE_MS`（默认 10 分钟） | 抛 `HeavyBusyError`，**这一步不执行** |
| Redis / 脚本报错 | 按「暂时拿不到」处理，继续排队（拿不准就不放行） |

`HeavyBusyError` 由 lifecycle 当**可重试错误**处理：

```
存检查点 → requeueTask → publishRetry({ attempt: n+1, resume: true })
  超重试上限 → 写 failed，文案「服务器繁忙，已保存进度，稍后自动重试」
```

`HEAVY_MAX_QUEUE_MS` 取 10 分钟的依据：单轮任务时长上限 15 分钟，排队 10 分钟后还剩约 5 分钟真干活；
再久就宁可存检查点重排一次，比「卡在排队把预算耗光」划算。

**等令牌的时间不算进任务时长**（2026-12）：`withOp` 在 `acquire` 前后 `pause()` / `resume()`
一个**暂停时钟**（`queue/pause-clock.ts`，lifecycle 按任务创建、同时传给 ops 与 `runAgent`，不用全局变量）。
`runAgent` 的 `deadlineAt`、时间提醒与看门狗全部改成按「有效已用 = 墙钟 − 累计暂停」判断 ——
排队 3 分钟，截止时间就顺延 3 分钟。不传时钟时 `pausedMs()` 恒为 0，行为与接入前一字不差。

### 14.5 接在哪

```
lifecycle.createLifecycle(deps)
  ├─ clock = deps.pauseClock（可选）        ← 等令牌期间暂停计时
  └─ ops = createOpsRecorder(db, logger, deps.heavyTokens, clock)
       └─ ops.withOp({ kind }, fn)  →  clock.pause() → acquire → resume → fn() → release → 记 task_ops
```

- 过闸的有五类（3.2.0 起）：`verify_browser` / `verify_document` / `render_video`，
  加上 `preview_video`（preview_frames 截预览帧）和 `exec_build`（exec 里**执行前**就能认出来的
  装依赖 / 构建 / LibreOffice / ffmpeg / 无头浏览器，见 `classifyHeavyExec`）。
  后两类落库仍记 `exec_heavy`，只是用 `withOp({ gateKind })` 按自己的权重拿令牌。
  `verify_video` 和认不出来的 exec 不占份额（认不出来的仍按耗时 >5s 事后补记）。
- **按内存计份**：1 份 ≈ 256Mi，线上总 6 份；权重 截图 / PDF / 构建 1、渲染 / 截预览帧 3，
  来自逐秒内存画像（等 LLM 时沙箱几乎不占内存，峰值只出现在重活里）。
- 开关：`HEAVY_TOKEN_ENABLED`（**默认 false**）。关闭时 `heavyGateFromConfig` 返回 `undefined`，
  `withOp` 完全跳过闸门 —— **线上行为与接入前一字不差**。
- 打开需要原始 ioredis（`RedisClient.raw`），因为 `eval` / `rpush` 不在业务封装层。
- 排队轮询 / 存活键两个参数也开放：`HEAVY_POLL_MS`（默认 250）、`HEAVY_QUEUE_ALIVE_MS`
  （默认 30s）。本地压测会把它们调小，线上保持默认即可。
- **观测**：每个过闸的重活结束都打一行
  `heavy_wait task=<id> kind=<kind> wait_ms=<n> outcome=acquired`。
  `scripts/stress/heavy-token.sh` 按它统计重活平均排队时间，并和节点 CPU 采样对齐。
- **续约失败与进程组**（2026-12）：续约失败不再「不管了」——立刻重试 3 次（间隔 2 秒）；
  仍不行就用同样权重重新申请一次；再失败就**中止这一步**：`kill -TERM -<pgid>`，
  5 秒后还在就 `kill -KILL`（pgid 来自重活命令启动时写的 `/tmp/heavy-<opId>.pgid`，
  见 `sandbox/process-group.ts`）。**kubectl exec 断开不会杀远端进程**，所以必须显式杀进程组。
- **持有过久告警**：某个租约被连续续约超过 `HEAVY_HOLD_ALERT_MS`（默认 15 分钟）
  → 告警规则 g，文案带 taskId / kind / 已占时长。

### 14.6 打开之前要确认的事（3.2.0 已按此打开，Pod 配额暂不动）

1. `heavy:*` 三个键在 Redis 里没有历史脏数据（旧版本写的格式不兼容时会被忽略，但会占队列长度）。
2. 观察 `used` / `queued` 是否合理（下一步可以在管理后台加一块展示）。
3. 先小流量验证：例如只对 `render_video` 打开，或只开一个 worker 副本。
4. 份额与权重是按「截图 1 / PDF 1 / 视频 3」估的，实际值要用 #115 的 `task_ops` 数据回看。

### 14.7 已知限制

- 令牌只管**同时进行的重活数**，不管单个重活内部用多少核（那是 limits 的事）。
- `memory.peak` 是累计峰值（见 #116 的说明），令牌不改变这一点。
- 多副本时钟偏差过大时租约会提前 / 延后过期；`PEXPIRE` 兜住了 HASH 的泄漏。

---
