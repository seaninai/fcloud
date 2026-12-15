# 自己部署 fcloud（k3s + Helm）

> English summary at the end.

fcloud 打包成了一个 Helm chart：[`charts/fcloud`](../charts/fcloud)。在一台装了 k3s 的 Linux 服务器上，几条命令就能装好，所有可调的东西都集中在一个 `values.yaml` 里。

## 你需要准备

| | 说明 |
|---|---|
| 一台 Linux 服务器 | 最低 2 核 / 4G 内存 / 40G 硬盘（x86_64）。规格越大能同时跑的任务越多，见下面的表 |
| 两个域名 | 一个给网站（如 `fcloud.example.com`），一个给生成的文件（如 `files.fcloud.example.com`），都解析到这台服务器 |
| 一个模型网关 | OpenAI 兼容的 `/chat/completions` 接口地址 + API Key |

镜像都是公开的（`ghcr.io/seaninai/fcloud-*`），不需要登录镜像仓库。

## 安装

```bash
# 1. 装 k3s（自带 Traefik 做 Ingress、local-path 做硬盘）
curl -sfL https://get.k3s.io | sh -
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml

# 2. 装 Helm（https://helm.sh/docs/intro/install/）

# 3. 不用下载源码：chart 已经发布在 GHCR，每个版本一份（版本号见 GitHub Releases）
#    下面第 6 步直接用 oci://ghcr.io/seaninai/charts/fcloud --version <版本号>
#    想改 chart 本身时再 git clone，用 charts/fcloud 目录安装

# 4. 模型密钥单独建 Secret（不进 Helm 的记录，更安全）
kubectl create namespace fcloud
kubectl -n fcloud create secret generic fcloud-llm --from-literal=LLM_API_KEY='<你的密钥>'

# 5. 写自己的配置（最少这几项）
cat > my-values.yaml <<'EOF'
image:
  tag: latest            # 建议换成具体的 commit sha，升级时再改
ingress:
  appHost: fcloud.example.com
  filesHost: files.fcloud.example.com
  tlsSecretName: ""      # 有证书就填 Secret 名；用 cert-manager 时再加 annotations
llm:
  baseUrl: https://your-gateway.example/v1
  model: your-model-name
EOF

# 6. 安装（发布版的 chart 默认就钉死了同版本的镜像，my-values.yaml 里可以不写 image.tag）
helm install fcloud oci://ghcr.io/seaninai/charts/fcloud --version 3.14.1 -n fcloud -f my-values.yaml --wait --timeout 20m
```

装完 Helm 会打印接下来的步骤（创建第一个管理员等）。第一次启动要拉约 2.4GB 的沙箱镜像，可能要几分钟。

**没有 HTTPS 时**（比如先在内网试）：再加 `--set config.COOKIE_SECURE=false`，否则登录 Cookie 不会生效。

## 升级 / 回滚 / 卸载

```bash
helm upgrade fcloud oci://ghcr.io/seaninai/charts/fcloud --version <新版本号> -n fcloud -f my-values.yaml
helm history fcloud -n fcloud        # 看历史版本
helm rollback fcloud <版本号> -n fcloud
helm uninstall fcloud -n fcloud      # 数据库、硬盘、密码会保留（keep），要彻底清掉再手动删
```

升级时：
- 密码不会变（chart 会读回集群里已有的值）；
- 数据服务（MySQL / Redis / RabbitMQ / 对象存储）不会重启，除非你改了它们自己的配置；
- 数据库表结构由 api 启动前的 migrate 自动升级；
- 改了配置（`config:` 里的值），api 和 worker 会自动滚动重启。

## 按机器大小调容量

默认值对应 **2 核 / 4G**（我们线上就是这个规格，数据来自压测，见 [`OPTIMIZATION-NOTES.md`](OPTIMIZATION-NOTES.md) 第 7–9 条）。更大的机器可以按下表放大。

| 机器 | `sandbox.quota.pods` 和 `config.WORKER_PREFETCH` | `config.HEAVY_TOKENS_TOTAL` | `sandbox.quota.requestsCpu` / `requestsMemory` | `sandbox.quota.limitsCpu` / `limitsMemory` |
|---|---|---|---|---|
| 2 核 / 4G（默认，已压测） | 14 | 6 | 1500m / 1024Mi | 9000m / 9216Mi |
| 4 核 / 8G（推算） | 24 | 14 | 3000m / 2048Mi | 18000m / 18Gi |
| 8 核 / 16G（推算） | 40 | 30 | 6000m / 4096Mi | 36000m / 36Gi |

怎么理解这几个数：
- **任务大部分时间在等模型回复**，这时沙箱几乎不占内存。所以沙箱数量可以比“内存 ÷ 每个沙箱上限”多很多（超卖），真正的内存峰值由**重活令牌**控制：1 份 ≈ 256Mi，留给“同时在截图 / 转 PDF / 渲染视频”的沙箱。
- **重活令牌 ≈ (总内存 − 常驻服务约 2.5G) ÷ 256Mi**，再留点余量。
- **能同时跑多少任务，还取决于你的模型套餐的并发上限**（`config.LLM_CONCURRENCY_TOTAL`）。套餐只允许 10 个并发时，开 40 个沙箱也只是在排队。
- 后两行是按同样的方法推算的，**没有压测过**。上线后看管理后台的「系统」页和 Grafana，按实际内存峰值再调。

## 常见问题

| 现象 | 原因 / 解决 |
|---|---|
| worker 日志每分钟一行「缺少大模型配置」 | 没建 `fcloud-llm` Secret，或 `llm.baseUrl` 没填。建好后 `kubectl -n fcloud rollout restart deploy/worker deploy/api` |
| 第一个任务很久才开始 | 节点在拉 2.4GB 的沙箱镜像。`sandbox.prepull: true`（默认）会在安装时就开始拉 |
| 生成的网站打不开 | 检查文件域名是否解析到服务器、`ingress.filesHost` 是否正确；`kubectl -n fcloud logs deploy/files-gateway` |
| 能打开网站但登录后马上掉线 | 用 HTTP 访问但 `COOKIE_SECURE` 还是 `true` |
| 任务一直排队 | 沙箱配额满了（`kubectl -n fcloud-sandbox describe resourcequota`），或模型并发满了 |

## 不用 Ingress（自己的反向代理）

我们线上用的是宿主机 nginx + 固定 ClusterIP，配置见 [`charts/fcloud/examples/host-nginx.yaml`](../charts/fcloud/examples/host-nginx.yaml) 和仓库根目录的 `nginx/`。

## 没有放进 chart 的可选组件

这些仍是 `k8s/` 下的独立清单，按 [`k8s/README.md`](../k8s/README.md) 单独装：
- 监控：`k8s/monitoring/`（VictoriaMetrics + Grafana + 节点指标）
- MySQL 每日备份、异地备份和每周恢复演练：`k8s/15-*`、`k8s/16-*`，见 [`BACKUP.md`](BACKUP.md)
- 告警推送：`k8s/examples/alerts-secret.yaml.example`

---

## English summary

fcloud ships as a Helm chart in [`charts/fcloud`](../charts/fcloud).

**Requirements**
- A Linux server with at least 2 vCPU, 4 GB RAM and 40 GB disk, running k3s.
- Two DNS names: one for the app, one for generated files.
- An OpenAI-compatible model gateway.

**Install**
0. Every release publishes the chart to `oci://ghcr.io/seaninai/charts/fcloud` (pinned to that release's images) and the images as `ghcr.io/seaninai/fcloud-{api,worker,web}:<version>`, so you don't need the source.
1. Create the namespace and the `fcloud-llm` Secret holding `LLM_API_KEY`.
2. Write a small `my-values.yaml` with the image tag, both hosts and the LLM URL and model.
3. Run `helm install fcloud oci://ghcr.io/seaninai/charts/fcloud --version <version> -n fcloud -f my-values.yaml`.

**What the chart takes care of**
- Generates random credentials for MySQL, Redis, RabbitMQ and the object store, and keeps them stable across upgrades.
- Creates an Ingress for both hosts, plus a small read-only gateway that serves generated sites from the object store.
- Runs database migrations before each API rollout.
- Keeps data volumes and Secrets on `helm uninstall`.

**Sizing**: the table above. Only the 2 vCPU / 4 GB row is load-tested; the larger rows are extrapolated with the same method. The real limit on concurrent tasks is usually your model plan's concurrency, not the machine.

**Not in the chart yet**: monitoring, MySQL backups and alerting. They remain standalone manifests under `k8s/`.
