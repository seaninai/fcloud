# k8s 部署清单（生产节点，k3s）

> **3.14.0 起，核心部署改用 Helm chart [`charts/fcloud`](../charts/fcloud)**（自己部署见 [`docs/SELF-HOSTING.md`](../docs/SELF-HOSTING.md)；我们线上用 `charts/fcloud/examples/host-nginx.yaml` 那种配置）。
> 下面这些清单保留作参考和「每一项为什么这么配」的注释；监控、备份、告警仍按本文单独部署。

按文件名顺序 `kubectl apply`。只由维护者操作。

| 文件 | 内容 |
|---|---|
| `00-namespaces.yaml` | `fcloud`（应用）、`fcloud-sandbox`（沙箱，PSA restricted） |
| `01-sandbox-quota.yaml` | 沙箱总配额 + 默认/最大资源 |
| `02-sandbox-netpol.yaml` | 沙箱只能访问 DNS 与公网（公网**只放行 TCP 80/443**，封死 SSH / SMTP / RDP / 数据库端口与任意 UDP） |
| `03-worker-rbac.yaml` | worker 只能管理沙箱命名空间的 Pod |
| `05-worker-alerts-rbac.yaml` | worker 告警只读 `fcloud` 命名空间的 mysql-backup Job / CronJob（最小权限） |
| `10-mysql.yaml` / `11-redis.yaml` / `12-objstore.yaml` / `13-rabbitmq.yaml` | 数据服务 |
| `14-data-netpol.yaml` | 数据服务只接受 `fcloud` 命名空间的访问 |
| `15-mysql-backup.yaml` | MySQL 每日备份 CronJob（见 `docs/BACKUP.md`；要先跑 `k8s/scripts/deploy-backup.sh` 建 ConfigMap） |
| `16-mysql-backup-drill.yaml` | MySQL 每周恢复演练 CronJob 和沙箱 Pod 列表权限（由同一备份脚本部署） |
| `20-app-config.yaml` | api / worker 共用的非敏感配置 |
| `21-api.yaml` | api（固定 ClusterIP `10.43.100.10`，宿主机 nginx 转发到这里） |
| `22-worker.yaml` | worker（队列消费者，`SANDBOX_DRIVER=k8s`，无 Service） |
| `25-objstore-init.yaml` | 建 `sites` / `src` / `uploads` 桶并给 `uploads` 配 CORS（上传预签名直传用；幂等，apply 一次） |

## 部署前替换占位符

仓库里**不写任何真实的公网 IP / 主机名**（它们属于部署环境，不该进 git）。清单里用占位符，
apply 之前替换成你的实际值。

| 文件 | 占位符 | 替换成什么 |
|---|---|---|
| `02-sandbox-netpol.yaml` | `HOST_PUBLIC_IP` | 宿主机（跑 nginx / ssh 的那台机器）的**公网 IP**。沙箱出站要挡住它，避免沙箱访问宿主机的 nginx 与 ssh |

```bash
# 在仓库根执行；把 192.0.2.10 换成你的宿主机公网 IP（示例用 RFC 5737 文档地址，不是真实 IP；不要提交这个改动）
cd ~/fcloud
HOST_PUBLIC_IP=192.0.2.10 \
  sed -i.bak "s#HOST_PUBLIC_IP/32#${HOST_PUBLIC_IP}/32#g" k8s/02-sandbox-netpol.yaml
kubectl apply -f k8s/02-sandbox-netpol.yaml
rm -f k8s/02-sandbox-netpol.yaml.bak     # 别把带真实 IP 的备份留在仓库里
```

**为什么必须挡**：沙箱可以访问公网（npm / git），如果不挡住宿主机公网 IP，
沙箱里的任意代码就能打到宿主机上的 nginx（暴露控制台入口）和 ssh（爆破）。
私人网段已经在 `except` 里挡了，但公网 IP 只能由部署者填 —— 仓库里猜不出来。

### 公网出站只放行 TCP 80 / 443

挡住宿主机 IP 只能防「打自己」。另一半是防止沙箱被当成**跳板去打别人**，
所以公网 egress 显式写了端口白名单：只放 `TCP 80` 与 `TCP 443`。

- 沙箱真正需要的：npm / pip 下载、`git clone`（https）、抓网页 —— 全部是 HTTP(S)；
- 被内核网络层封死的：SSH（22）、SMTP（25 / 465 / 587）、RDP（3389）、
  数据库端口（3306 / 5432 / 6379 / 27017 …）以及**任意 UDP 出站**（UDP 泛洪 / 反射放大）。
  这些没有一个是「做网页」需要的，但都能让我们的出口 IP 被投诉 / 拉黑；
- 白名单在 NetworkPolicy 里编译成 iptables/nftables 规则，比在应用层拦命令可靠；
- DNS（`UDP/TCP 53` 到 kube-dns）是单独一条规则，不受影响。

它挡不住「通过 80/443 的定向流量攻击」—— 那本来也是被滥用最多的端口。
这层的作用是**不给沙箱开新的攻击面**。

> Helm 部署（`charts/fcloud`）有同一套规则（`templates/sandbox.yaml`）；
> 两条路径的端口白名单都有单测守着（`worker/src/sandbox/netpol.test.ts`），
> 改一处忘了另一处会红。

**改完怎么确认**（应该只剩占位符，没有真实 IP）：

```bash
grep -n 'HOST_PUBLIC_IP' k8s/02-sandbox-netpol.yaml
kubectl -n fcloud-sandbox get networkpolicy sandbox-isolation \
  -o jsonpath='{.spec.egress[1].to[0].ipBlock.except[-1]}{"\n"}'
```

**其它不要写真实地址的地方**：`docs/DESIGN.md` 只用 `<console-domain>` / `<files-domain>` 占位，
不写真实域名；`nginx/*.conf` 里的域名与证书路径同样由维护者在宿主机上维护。
真正的部署值只从 `k8s/*.yaml` + Secret 来。

> 说明：`nginx/fcloud.conf` 里那一串 IP 段是 **Cloudflare 官方公开的 CDN 段**
> （文件里标注了来源 `https://www.cloudflare.com/ips/`），用于 `geo` 判断请求是否真的来自
> Cloudflare，不是我们自己的服务器地址，可以留在仓库里。

## Secret（都不进 git）

| Secret | 命名空间 | 谁创建 | 内容 |
|---|---|---|---|
| `mysql-credentials` / `redis-credentials` / `rabbitmq-credentials` / `s3-credentials` | fcloud | 维护者，服务器上随机生成 | 各数据服务密码 |
| `fcloud-app` | fcloud | `scripts/make-app-secret.sh` 由上面几个拼出 | 连接串、S3 密钥 |
| `ghcr-pull` | fcloud、fcloud-sandbox | **用户本人** | 拉取私有镜像的只读 token |
| `fcloud-llm` | fcloud | **用户本人** | `LLM_API_KEY`、`LLM_BASE_URL` |
| `offsite-backup` | fcloud | 维护者，可选 | 异地 S3 的 `endpoint`、`bucket`、`access-key`、`secret-key` |
| `fcloud-alert` | fcloud | **用户本人**（可选） | `ALERT_WEBHOOK_URL`、`ALERT_WEBHOOK_KIND`（telegram 另加 `ALERT_TELEGRAM_CHAT_ID`）；不建 = 告警关闭 |

用户创建（在服务器上执行，输入时不回显、不进命令历史）：

```bash
export KUBECONFIG=~/.kube/config

# 1. GitHub classic token，只勾 read:packages
read -s -p "ghcr token: " T; echo
for ns in fcloud fcloud-sandbox; do
  kubectl -n $ns create secret docker-registry ghcr-pull \
    --docker-server=ghcr.io --docker-username=seaninai --docker-password="$T"
done; unset T

# 2. 大模型：key 和网关地址都要给
#    LLM_BASE_URL 在 fcloud-config 里是空字符串，worker 要求它和 LLM_API_KEY 同时存在，
#    所以两个都放进这个 Secret（Secret 会覆盖 ConfigMap 里的同名 key）。
read -s -p "LLM key: " K; echo
read -p "LLM base url (如 https://gw.example/v1): " U
kubectl -n fcloud create secret generic fcloud-llm \
  --from-literal=LLM_API_KEY="$K" --from-literal=LLM_BASE_URL="$U"
unset K U
```

建好 Secret 后重启 worker 使配置生效：`kubectl -n fcloud rollout restart deploy/worker`。
（worker 只在启动时读一次配置。）

### MySQL 异地备份（可选）

1. 在 Cloudflare 控制台的 **R2 Object Storage** 创建一个专用私有 bucket，保持公共访问关闭。
2. 在 **Manage R2 API Tokens** 创建 API Token，权限选 **Object Read & Write**，范围选
   **Apply to specific buckets only** 并只勾选上一步的 bucket。保存生成的 **Access Key ID**、
   **Secret Access Key** 和 **S3 API endpoint**。 [Cloudflare R2 配置步骤](https://developers.cloudflare.com/r2/get-started/s3/)
3. 维护者在 `fcloud` 命名空间创建或更新 Secret。端点填上一步的 S3 API endpoint，
   例如 `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`，bucket 填上一步的专用桶名。

```bash
(
  set -eo pipefail
  umask 077
  secret_dir=$(mktemp -d)
  trap 'rm -f -- "$secret_dir"/{endpoint,bucket,access-key,secret-key}; rmdir -- "$secret_dir"' EXIT

  IFS= read -r -p 'S3 API endpoint: ' endpoint
  IFS= read -r -p 'Bucket: ' bucket
  IFS= read -rs -p 'Access Key ID: ' access_key; printf '\n'
  IFS= read -rs -p 'Secret Access Key: ' secret_key; printf '\n'
  : "${endpoint:?需要 S3 API endpoint}" "${bucket:?需要 bucket}"
  : "${access_key:?需要 Access Key ID}" "${secret_key:?需要 Secret Access Key}"

  printf '%s' "$endpoint" >"$secret_dir/endpoint"
  printf '%s' "$bucket" >"$secret_dir/bucket"
  printf '%s' "$access_key" >"$secret_dir/access-key"
  printf '%s' "$secret_key" >"$secret_dir/secret-key"
  kubectl -n fcloud create secret generic offsite-backup \
    --from-file=endpoint="$secret_dir/endpoint" --from-file=bucket="$secret_dir/bucket" \
    --from-file=access-key="$secret_dir/access-key" --from-file=secret-key="$secret_dir/secret-key" \
    --dry-run=client -o yaml | kubectl apply -f -
)
```

配置会在下一次备份 Pod 启动时读取。四项齐全时，Job 先保存本机备份，再把同一份 dump 和
counts 清单上传到异地 `backups/mysql/`。本机保留 7 份，异地保留最近 30 份完整备份。
Secret 缺失或任一项为空时，日志会说明跳过异地上传。异地操作失败时，Job 报失败，已上传的本机备份仍可用。
签名区域默认使用 R2 支持的 `auto`。接入要求指定区域的其他 S3 服务时，在 Secret 中额外设置 `region`。
恢复演练的命令见 [MySQL 备份与恢复](../docs/BACKUP.md#从异地恢复演练)。
## 告警推送（可选）

worker 每 60 秒检查一次下面 5 类问题，命中就向 webhook 发一条中文消息；
同一类告警 30 分钟内只发一次（去重 key 在 Redis，跨 worker 副本 / 滚动更新生效）。
持续存在的问题（失败率、排队、备份未成功）每 30 分钟最多提醒一次；
OOM / 建沙箱失败按时间窗判定，不会把很久以前的事件反复重发。

| 规则 | 触发条件 |
|---|---|
| 任务失败率 | 最近 30 分钟 `failed ≥ 3` 且 `failed / (done + failed) ≥ 30%` |
| 排队过久 | 有任务在 `queued` 停留超过 20 分钟（消息附任务类型与最久时长） |
| 沙箱异常 | 沙箱 Pod `OOMKilled`（15 分钟窗口），或建沙箱连续失败 3 次（10 分钟窗口） |
| 备份失败 | mysql-backup 最近一次终态 Job 失败，或超过 26 小时没有成功 |
| 磁盘 | PVC 使用率 ≥ 85%；**当前跳过**（拿不到可靠数据源，见下） |

**配置**（只放 `fcloud-alert` Secret，不进 ConfigMap / `fcloud-app`）：

| key | 说明 |
|---|---|
| `ALERT_WEBHOOK_URL` | 完整 webhook 地址；**空 = 整个功能关闭**（不装定时器、不查库、不发请求） |
| `ALERT_WEBHOOK_KIND` | `feishu` / `wecom` / `dingtalk` / `telegram` / `generic`（默认 generic） |
| `ALERT_TELEGRAM_CHAT_ID` | 仅 telegram 需要；也可以写在 URL 的 `?chat_id=` 里 |

五种格式的请求体（由 worker 自动组装，不需要自己拼）：

- `feishu`：`{"msg_type":"text","content":{"text":"..."}}`
- `wecom` / `dingtalk`：`{"msgtype":"text","text":{"content":"..."}}`
- `telegram`：`{"chat_id":"...","text":"..."}`（URL 用 `https://api.telegram.org/bot<TOKEN>/sendMessage`）
- `generic`：`{"text":"..."}`（Slack 等兼容格式）

创建（在服务器上执行；模板见 `k8s/examples/alerts-secret.yaml.example`，**不要提交填好的文件**）：

```bash
export KUBECONFIG=~/.kube/config

# 飞书 / 企微 / 钉钉 / 通用：把 <WEBHOOK_URL> 换成你自己的地址
kubectl -n fcloud create secret generic fcloud-alert \
  --from-literal=ALERT_WEBHOOK_KIND=feishu \
  --from-literal=ALERT_WEBHOOK_URL='<WEBHOOK_URL>'

# telegram：额外给 chat_id（URL 是 Bot API 的 sendMessage 地址）
# kubectl -n fcloud create secret generic fcloud-alert \
#   --from-literal=ALERT_WEBHOOK_KIND=telegram \
#   --from-literal=ALERT_WEBHOOK_URL='https://api.telegram.org/bot<TOKEN>/sendMessage' \
#   --from-literal=ALERT_TELEGRAM_CHAT_ID='<CHAT_ID>'

# 配置无误后重启 worker（只在启动时读一次）
kubectl -n fcloud rollout restart deploy/worker
```

配置写错（kind 拼错、URL 非法、telegram 缺 chat_id）不会让 worker 退出：
启动日志会打一行「告警已禁用：<原因>」，其余功能照常。

**RBAC**：备份规则需要 `fcloud` 命名空间里读 mysql-backup 的 Job / CronJob，先应用：

```bash
kubectl apply -f k8s/05-worker-alerts-rbac.yaml
# 自检（应输出 yes）
kubectl -n fcloud auth can-i list jobs --as=system:serviceaccount:fcloud:fcloud-worker
```

**磁盘规则为什么跳过**：K8s 的 PVC / PV 对象只有 capacity、没有 used；metrics-server 也不提供卷用量。
进 mysql / objstore 容器 `df` 需要给 worker 数据服务的 `pods/exec`（安全边界倒退），
而且 local-path 的 PV 只是节点上的目录，读到的是节点文件系统而不是 PVC 用量。
按「拿不到就跳过」处理：不告警、不报错、不新增任何 exec / nodes/proxy 权限。
（`evaluateDisk` 的判定逻辑已实现并有单测，以后接入真实 volume metrics 时只需替换数据源。）

> 已知限制：
> - worker 进程自己崩溃 / 被 OOM 时无法给自己发 webhook，需要外部监控。
> - OOM 只回看 15 分钟，worker 停机超过这个窗口的事件可能漏报。
> - 建沙箱失败计数在进程内；滚动更新 / 多副本时各进程独立计数（Redis 去重只保证不重复发消息）。
> - 平台要求加签的机器人（钉钉加签、飞书签名校验）不在本实现范围内，请用不需要加签的机器人或自行加网关。

## 监控（Grafana 看板）

文件在 `k8s/monitoring/`，独立的 `monitoring` 命名空间，不影响 fcloud 服务。
说明与每条曲线的含义见 `docs/OBSERVABILITY.md`。

| 组件 | 作用 | 内存上限 |
|---|---|---|
| node-exporter | 整机 CPU / 内存 / 内存压力 / 磁盘 | 48Mi |
| kube-state-metrics | Pod 状态、重启、OOM、沙箱配额 | 96Mi |
| VictoriaMetrics | 存指标，15 秒一次、保留 15 天（兼容 Prometheus） | 256Mi |
| Grafana | 看板，地址 `https://<console-domain>/grafana/` | 256Mi |

**1. 用户本人创建 Grafana 登录账号**（不进 git；没建这个 Secret 时 Grafana 不会启动）：

```bash
kubectl apply -f ~/fcloud/k8s/monitoring/00-namespace.yaml
read -p "Grafana 用户名: " U
read -s -p "Grafana 密码（至少 12 位）: " P; echo
kubectl -n monitoring create secret generic grafana-admin \
  --from-literal=user="$U" --from-literal=password="$P"
unset U P
```

> 注意：Grafana 只在**第一次启动**时用这个密码建管理员账号。之后改密码请在 Grafana 页面里改
> （右上角头像 → 修改密码），改 Secret 不会生效。

**2. 部署 / 更新**：

```bash
cd ~/fcloud
kubectl apply -f k8s/monitoring/
kubectl -n monitoring create configmap grafana-dashboards \
  --from-file=k8s/monitoring/dashboards/ --dry-run=client -o yaml | kubectl apply -f -
kubectl -n monitoring rollout status deploy/grafana
```

改了看板 JSON 后，重跑第二条命令再 `kubectl -n monitoring rollout restart deploy/grafana`。

**3. 访问**：web 容器的 nginx 把 `/grafana/` 转给 Grafana（`web/deploy/nginx.conf`），
不需要新域名、不改宿主机 nginx。没装监控时访问 `/grafana/` 返回 502，不影响站点其它页面。

## 部署

```bash
bash ~/fcloud/k8s/scripts/deploy.sh api <commit sha>
bash ~/fcloud/k8s/scripts/deploy.sh worker <commit sha>
```

镜像由 GitHub Actions（`.github/workflows/images.yml`）在 main 更新后构建，标签就是 commit sha。

### worker 上线前要确认

- `k8s/22-worker.yaml` 的 `terminationGracePeriodSeconds: 330` 要大于 worker 的
  `WORKER_SHUTDOWN_GRACE_MS`（默认 300000 = 5 分钟），否则滚动更新会把跑到一半的任务 SIGKILL。
- `fcloud-llm` 是 `optional: true`：**没建这个 Secret 时 worker 照样启动**，
  只是不领任务、每分钟打一行「缺少大模型配置」，进程不退出（不会 CrashLoop）。
  建好 Secret 后重启 Pod 即恢复。
- 换沙箱镜像时，先把 `24-sandbox-prepull.yaml` 的 image 改成同一个 sha、apply 并等
  `kubectl -n fcloud rollout status ds/sandbox-prepull` 完成，再改 `SANDBOX_IMAGE` 重启 worker：
  镜像约 2.4GB，冷拉超过 worker 等沙箱就绪的 120s，第一批任务会连续重试直到失败。
- `SANDBOX_IMAGE_PULL_SECRET=ghcr-pull` 在 `fcloud-config` 里，`ghcr-pull` 必须已经在
  `fcloud-sandbox` 命名空间里（见上文）。
- 告警功能：`fcloud-alert` Secret 可选（不建 = 关闭）；备份规则依赖
  `k8s/05-worker-alerts-rbac.yaml`。**首次部署带告警的版本前先 apply 这个 RBAC**，
  否则备份规则会 403（引擎按 30 分钟节流打 warn，不影响任务与其它规则）。
