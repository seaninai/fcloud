# MySQL 备份与恢复（issue #105）

每天 UTC 19:00（北京时间次日凌晨 3:00）自动备份一次 `fcloud` 库。本机对象存储保留最近
7 份。配置 [异地备份 Secret](../k8s/README.md#mysql-异地备份可选) 后，外部 S3 兼容存储
保留最近 30 份完整备份，整机故障时可从异地取回。

## 组成

| 东西 | 位置 | 说明 |
|---|---|---|
| CronJob | `k8s/15-mysql-backup.yaml` → `cronjob/mysql-backup` | `schedule: "0 19 * * *"`，`timeZone: Etc/UTC`，`concurrencyPolicy: Forbid`，`backoffLimit: 1` |
| 备份脚本 | `k8s/scripts/mysql-backup.sh` | `dump` / `ship` / `prune-names` 三个子命令 |
| 恢复脚本 | `k8s/scripts/mysql-restore.sh` | `drill` / `restore` / `download` / `counts` |
| 异地恢复脚本 | `k8s/scripts/mysql-offsite-restore.sh` | 下载最新完整备份，调用 `mysql-restore.sh drill` 逐表核对 |
| 脚本挂载 | ConfigMap `mysql-backup-scripts` | 由 `k8s/scripts/deploy-backup.sh` 从脚本源文件生成 |
| 备份文件 | `s3://src/backups/mysql/mysql-<UTC 时间>.sql.gz` | 复用 worker 的私有 `src` 桶；`sites` 才是对外公开的桶，备份不会被外部访问到 |
| 资源 | requests `50m / 64Mi`，limits `300m / 256Mi` | 备份是 I/O 型，CPU 权重按 requests 算（50m 已经很低），不会跟沙箱抢 CPU |

一次执行的两个容器（initContainer 先跑完才起下一个）：

1. `dump`（`mysql:8.4` 镜像）：`mysqldump --single-transaction` → `gzip` → emptyDir `/backup`
2. `ship`（`amazon/aws-cli:2.22.35` 镜像）：上传 dump 与清单到本机桶，核对两个对象大小并轮转。
   异地配置齐全时，再把同一对文件上传到异地桶，核对大小并轮转。

资源 requests 都是 `50m / 64Mi`（limits `300m / 256Mi`），`readOnlyRootFilesystem: true`，
`automountServiceAccountToken: false`。**不动** mysql / redis / rabbitmq / api 的 requests 和探针。

## 凭据

| Secret | key | 用在 | 为什么不用 root |
|---|---|---|---|
| `mysql-credentials` | `password` | `dump` 的 `MYSQL_PASSWORD` | 备份只需读 `fcloud` 库；应用用户 `fcloud` + `--no-tablespaces` 足够，权限更小 |
| `s3-credentials` | `access-key` / `secret-key` | `ship` 的 `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | 和 worker 用同一个存储账号 |
| `offsite-backup`（可选） | `endpoint` / `bucket` / `access-key` / `secret-key` | `ship` 的 `OFFSITE_S3_ENDPOINT` / `OFFSITE_S3_BUCKET` / `OFFSITE_S3_ACCESS_KEY` / `OFFSITE_S3_SECRET_KEY` | 外部桶的专用凭据 |

密码只从环境变量读，`mysqldump` 用 `MYSQL_PWD` 传（不出现在进程列表里），脚本与 yaml 里都没有密码，
日志里也不打印密码（`backup-ci-test.sh` 有一条断言专门检查这点）。

恢复要用能 `CREATE DATABASE` 的账号，线上是 `mysql-credentials` 的 `root-password` —— 只在恢复时用，
备份流程不用它。

## 部署（维护者操作）

```bash
cd ~/fcloud
git pull
bash k8s/scripts/deploy-backup.sh
```

这个脚本先建 / 更新 ConfigMap `mysql-backup-scripts`，再应用每日备份和每周恢复演练的清单。
顺序不能反：只 apply yaml 而没建 ConfigMap 的话，Pod 会因挂不上 `scripts` 卷而失败。

确认：

```bash
kubectl -n fcloud get cronjob mysql-backup
```

## 手动触发一次备份

```bash
kubectl -n fcloud create job --from=cronjob/mysql-backup mysql-backup-manual-$(date -u +%Y%m%dT%H%M%SZ)
kubectl -n fcloud get jobs | grep mysql-backup
```

看日志（`dump` 和 `ship` 两个容器都要看）：

```bash
job=$(kubectl -n fcloud get jobs -o name | grep mysql-backup | tail -1)
kubectl -n fcloud logs "$job" -c dump
kubectl -n fcloud logs "$job" -c ship
```

正常输出长这样（时间、大小随实际变化）：

```
[backup] 开始备份 fcloud（mysql:3306，用户 fcloud）→ mysql-20261205T190000Z.sql.gz
[backup] 备份完成：mysql-20261205T190000Z.sql.gz（1834211 字节）
[backup] 上传 mysql-20261205T190000Z.sql.gz（1834211 字节）→ s3://src/backups/mysql/mysql-20261205T190000Z.sql.gz
[backup] 删除旧备份 backups/mysql/mysql-20261128T190000Z.sql.gz
```

列出已有的备份（在集群里用 aws-cli 镜像跑，避免在宿主机装工具）：

```bash
kubectl -n fcloud run --rm -it awscli --image=amazon/aws-cli:2.22.35 \
  --overrides='{"spec":{"containers":[{"name":"awscli","image":"amazon/aws-cli:2.22.35",
     "env":[{"name":"AWS_ACCESS_KEY_ID","valueFrom":{"secretKeyRef":{"name":"s3-credentials","key":"access-key"}}},
            {"name":"AWS_SECRET_ACCESS_KEY","valueFrom":{"secretKeyRef":{"name":"s3-credentials","key":"secret-key"}}},
            {"name":"AWS_DEFAULT_REGION","value":"us-east-1"}],
     "args":["--endpoint-url","http://s3:9000","s3","ls","s3://src/backups/mysql/"]}]}}' \
  --restart=Never
```

> **两处坑（#116 修掉，之前照抄跑不起来）**
> 1. 凭据必须用 `secretKeyRef` 映射到 `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`。
>    `s3-credentials` 里的 key 名是 `access-key` / `secret-key`，直接 `envFrom` 注入的话
>    aws-cli 不认这两个名字（它只读 `AWS_ACCESS_KEY_ID`）。
>    另外**不要**再写 `kubectl run --env AWS_ACCESS_KEY_ID`：那会让 kubectl 生成一个空值 `env`，
>    而 `env` 优先于 `envFrom`，反而把凭据覆盖成空。
> 2. `amazon/aws-cli` 镜像的 ENTRYPOINT 已经是 `/usr/local/bin/aws`，所以参数要放 `args`，
>    写 `command` 会**替换** entrypoint（不是追加）。

删除手工触发的 Job（跑完的 Job 不会自动消失）：

```bash
kubectl -n fcloud delete job mysql-backup-manual-<时间戳>
```

## 从异地恢复演练

在安装了 AWS CLI v2 和 MySQL 客户端的机器上执行。为演练准备一个可用的 MySQL 8.4 实例，
账号需要创建和删除临时库、导入表和查询数据的权限。通过环境变量提供异地桶配置和演练库连接信息。

```bash
(
  set -e
  IFS= read -r -p 'S3 API endpoint: ' OFFSITE_S3_ENDPOINT
  IFS= read -r -p 'Bucket: ' OFFSITE_S3_BUCKET
  IFS= read -rs -p 'Access Key ID: ' OFFSITE_S3_ACCESS_KEY; printf '\n'
  IFS= read -rs -p 'Secret Access Key: ' OFFSITE_S3_SECRET_KEY; printf '\n'
  IFS= read -r -p '演练 MySQL 主机: ' MYSQL_HOST
  IFS= read -r -p '演练 MySQL 账号: ' MYSQL_USER
  IFS= read -rs -p '演练 MySQL 密码: ' MYSQL_PASSWORD; printf '\n'
  : "${MYSQL_HOST:?需要演练 MySQL 主机}" "${MYSQL_USER:?需要演练 MySQL 账号}"
  export OFFSITE_S3_ENDPOINT OFFSITE_S3_BUCKET OFFSITE_S3_ACCESS_KEY OFFSITE_S3_SECRET_KEY
  export MYSQL_HOST MYSQL_USER MYSQL_PASSWORD MYSQL_PORT=3306
  bash k8s/scripts/mysql-offsite-restore.sh
)
```

若异地 S3 需要指定签名区域，先执行 `export OFFSITE_S3_REGION='<区域>'`，值与 Secret 的 `region` 一致。
脚本选取异地 `backups/mysql/` 中最新的一对 dump 与 counts。下载后导入临时库，沿用下文的
逐表行数与迁移版本判据。演练结束后清理临时文件与临时库。遇到无完整备份、下载失败或核对失败时，
脚本返回非零退出码。

## 每周自动恢复演练

`mysql-backup-drill` 每周日 UTC 06:00（北京时间 14:00）运行。任务先查询
`fcloud-sandbox` 中尚未结束的任务 Pod。有任务时最多等待 30 分钟，届时仍有任务就记录跳过。
沙箱状态查询失败会使 Job 失败。

演练先下载本机桶中最新的一对完整 dump 和 counts。异地 Secret 配置齐备时，也独立下载异地
最新完整的一对。每一对各恢复到一个临时库，沿用逐表行数与迁移版本判据。任务结束时清理临时库，
实际下载或核对失败会使 Job 失败。

## 从某一份恢复

**第一步永远是演练**：把备份灌进一个临时库、与**同一次备份的 counts 清单**比对，确认这份备份是好的。
不要直接往 `fcloud` 库上灌 —— 那会把线上数据冲掉。

**#116 起，演练不和线上库比了。** 线上每天都在写新对象，拿备份跟当前库比必然对不上
（线上实测：04:08 的备份演练报 `schema_migrations 源=6 恢复=5`，备份本身是好的）。
判据改为与 `<备份名>.counts.tsv`（备份时采的行数清单）比对：

| 判据 | 说明 |
|---|---|
| 表集合一致 | 清单里的每张表都在恢复库存在，恢复库也不能多出清单之外的表 |
| 每表行数 **≥** 清单 | 备份期间 / 之后的写入只会让 dump 里更多，不算失败 |
| `schema_migrations` 最大版本 **≥** 清单 | 版本落后说明这份备份缺了之后的迁移 |
| 某表远超清单（> 2 倍且多出 > 100 行） | 只打 warning、不判失败 |

下面的命令是**一个 Pod 两个容器**：initContainer（aws-cli）把备份 + 清单下载到 emptyDir，
主容器（mysql:8.4）在同一个 Pod 里跑 drill。不用 hostPath，也就不会把用户数据写到宿主机的
`/tmp`（那是隔离策略上不该做的事，也容易残留）。

```bash
# 换成你要演练的那一份（dump 与 counts 成对，基名相同）。
# 注意：overrides 用单引号，里面的 $BASE 不会被 shell 展开，所以这里用 sed 把基名替换进去
# （否则 kubectl 会拿到字面量 $(BASE) 而 404）。这是 #116 顺手修的第二个「照抄跑不起来」。
BASE=mysql-20261205T190000Z
OVERRIDES=$(cat <<JSON
{"spec":{
  "initContainers":[
   {"name":"download","image":"amazon/aws-cli:2.22.35",
    "env":[{"name":"AWS_ACCESS_KEY_ID","valueFrom":{"secretKeyRef":{"name":"s3-credentials","key":"access-key"}}},
           {"name":"AWS_SECRET_ACCESS_KEY","valueFrom":{"secretKeyRef":{"name":"s3-credentials","key":"secret-key"}}},
           {"name":"AWS_DEFAULT_REGION","value":"us-east-1"}],
    "args":["--endpoint-url","http://s3:9000","s3","cp",
            "s3://src/backups/mysql/BASE.sql.gz","/backup/dump.sql.gz"],
    "volumeMounts":[{"name":"backup","mountPath":"/backup"}]},
   {"name":"download-counts","image":"amazon/aws-cli:2.22.35",
    "env":[{"name":"AWS_ACCESS_KEY_ID","valueFrom":{"secretKeyRef":{"name":"s3-credentials","key":"access-key"}}},
           {"name":"AWS_SECRET_ACCESS_KEY","valueFrom":{"secretKeyRef":{"name":"s3-credentials","key":"secret-key"}}},
           {"name":"AWS_DEFAULT_REGION","value":"us-east-1"}],
    "args":["--endpoint-url","http://s3:9000","s3","cp",
            "s3://src/backups/mysql/BASE.counts.tsv","/backup/dump.counts.tsv"],
    "volumeMounts":[{"name":"backup","mountPath":"/backup"}]}],
  "containers":[{"name":"restore-drill","image":"mysql:8.4",
    "command":["bash","/scripts/mysql-restore.sh","drill","/backup/dump.sql.gz","/backup/dump.counts.tsv"],
    "env":[{"name":"MYSQL_HOST","value":"mysql"},{"name":"MYSQL_PORT","value":"3306"},
           {"name":"MYSQL_USER","value":"root"},
           {"name":"MYSQL_PASSWORD","valueFrom":{"secretKeyRef":{"name":"mysql-credentials","key":"root-password"}}}],
    "volumeMounts":[{"name":"scripts","mountPath":"/scripts","readOnly":true},
                    {"name":"backup","mountPath":"/backup","readOnly":true}]}],
  "volumes":[{"name":"scripts","configMap":{"name":"mysql-backup-scripts"}},
             {"name":"backup","emptyDir":{"sizeLimit":"1Gi"}}]}}
JSON
)
OVERRIDES=${OVERRIDES//BASE/$BASE}
kubectl -n fcloud run --rm -i restore-drill --image=mysql:8.4 --overrides="$OVERRIDES" --restart=Never
```

演练通过会打印：

```
[restore] 恢复到临时库 fcloud_restore_20261205_191500
[restore] 行数一致：8 张表（恢复库行数均 ≥ 备份时）
[restore] 迁移版本：清单=005_tasks_handoff.sql 恢复=005_tasks_handoff.sql
[restore] 演练通过（与备份时的清单比对；临时库 fcloud_restore_20261205_191500 会自动删除）
```

演练失败（少表 / 少行 / 迁移版本落后 / 恢复库多出表）会打印每张表的差异并以非 0 退出，临时库照样删掉。

**旧备份（#116 之前，没有 counts 文件）**：`drill` 会直接失败并提示这样做：

```bash
# 退回旧口径：和当前线上库比行数。备份之后有任何写入都会失败，只是证明「能完整灌入」。
bash /scripts/mysql-restore.sh drill /backup/dump.sql.gz --live
```

`--live` 的输出里会明确写出「备份之后线上有任何写入都会导致失败」。
更推荐的做法是用 #116 之后的新备份做演练。

**第二步（演练通过后）才真正恢复。** 两种做法，二选一：

- **先恢复到另一个库、验证后再切换**（更安全）：`mysql-restore.sh restore <dump> --into fcloud_verify`
  （默认拒绝覆盖已存在的库，要覆盖必须显式 `ALLOW_OVERWRITE=1`），确认数据对后再改连接串 / 库名。

- **原地恢复（把 `fcloud` 库覆盖成备份内容）**：先停 api / worker（避免灌到一半还有新写入），
  再把备份灌进 `fcloud`。`dump` 是纯数据的 `INSERT`，不会自动 `DROP` 旧表，所以要先清空：

  ```bash
  kubectl -n fcloud scale deploy/api --replicas=0
  kubectl -n fcloud scale deploy/worker --replicas=0

  # 备份文件先从对象存储取到本机（用上面的「列出已有的备份」那条命令的写法）：
  #   kubectl -n fcloud run --rm -it awscli ... args: ["...","s3","cp","s3://src/backups/mysql/<base>.sql.gz","/dev/stdout"]
  # 或者直接在集群里起一个带 emptyDir 的 Pod 下载（见上面演练的命令），再从那个 Pod 里 cp 出来。
  kubectl -n fcloud cp <本机路径>/backup.sql.gz statefulset/mysql:/tmp/backup.sql.gz
  kubectl -n fcloud exec -it statefulset/mysql -- bash -c '
    set -e
    MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -e \
      "DROP DATABASE fcloud; CREATE DATABASE fcloud CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci"
    MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot fcloud -e "source /tmp/backup.sql.gz"'

  kubectl -n fcloud scale deploy/api --replicas=1
  kubectl -n fcloud scale deploy/worker --replicas=1
  ```

  恢复完用 `mysql-restore.sh counts fcloud` 对一下行数，再重启 api / worker。

**恢复后必做的事**：

1. api 的迁移表和 `schema_migrations` 是备份里的一部分，恢复后版本会退回备份那一刻 ——
   重启 api 时它的 initContainer 会把缺的迁移补上（`api/dist/migrate.js` 幂等）。
2. 恢复那一刻之后的用户数据（任务、消息、记忆）**没有**，这是备份的天然边界。
3. 恢复完删掉本机 / 临时 Pod 里的备份副本（含用户数据的文件不该长期留在宿主机或 emptyDir 之外）。

## 备份文件与行数清单（#116）

每次备份产出**成对**的两个对象，基名相同：

| 对象 | 内容 |
|---|---|
| `<base>.sql.gz` | `mysqldump --single-transaction` 的 gzip |
| `<base>.counts.tsv` | 每张表的**精确** `COUNT(*)`（`表名<TAB>行数`），外加 `schema_migrations_max<TAB>最新迁移文件名` |

- 清单在 `mysqldump` **之前**用独立连接采（维护者确认的方案）。drill 的判据是「恢复库行数 ≥ 清单」，
  所以备份期间 / 备份之后的写入不会让演练失败；而少表、少行、迁移版本落后仍然会被抓到。
  （issue 正文写「同一个 --single-transaction 快照里」，与维护者最新指示不同，这里按最新指示实现。）
- `ship` 会校验两个对象都上传成功（大小一致）；缺清单会**直接失败**，不留半份备份。
- 保留 7 份按**基名**计数，dump 与清单同时删，不会留下孤儿清单。

## 备份轮转

`mysql-backup.sh prune-names` 先按基名归组（`<base>.sql.gz` 与 `<base>.counts.tsv` 属于同一份），
按基名倒序（名字带 UTC 时间戳，字典序 = 时间序），第 `KEEP`（默认 7）份之后的**两个文件一起删**。
非备份对象（例如误放进 `backups/mysql/` 的其它文件）不会被算进去、也不会被删。
`KEEP` 小于 1 会被直接拒绝（否则会把最新的一份删掉）。

异地轮转按 UTC 时间保留最近 30 对完整备份。孤立的 dump 或 counts 不计入 30 份，
也不会被恢复演练选中。异地操作失败时，Job 返回失败，已上传的本机备份保留。

## CI

`.github/workflows/ci.yml` 的 `backup` job 跑 `k8s/scripts/backup-ci-test.sh`（真 docker、真 MySQL）：

1. 起 `mysql:8.4`、应用 `db/migrations`、塞几行数据
2. 以应用用户跑 `dump`，断言 dump 里**没有** `CREATE DATABASE` / `USE`（否则不能恢复到别的库名）、
   里面有 `INSERT`、日志里不出现密码；并断言**同时生成了 counts 清单**且计数正确
3. `drill`：恢复到临时库 → 与清单比对（行数 ≥、迁移版本 ≥）→ 断言临时库被删掉
4. **#116 的关键用例**：备份之后往源库再插几行 → 用同一份备份演练**必须通过**；
   同时用 `--live`（旧口径）跑一次**必须失败**（这正是线上踩到的场景）
5. 旧备份（只有 dump 没有清单）→ drill 必须**直接失败**并提示 `--live`
6. 反向验证：把备份里 `users` 的插入删掉（清单不变）再 drill → **必须失败**
7. `prune-names`：9 份留 7 份；成对的 dump + counts 一起删（18 个对象删 4 个）；
   非备份对象不受影响；`KEEP=0` 被拒绝
8. 两个 MinIO 容器分别模拟本机和异地桶，验证实际上传、7/30 份轮转、下载异地最新完整备份、
   逐表恢复和清理。验证异地配置缺失或为空时跳过，以及异地上传失败后本机对象仍可取回。
9. 调用每周演练的下载和恢复入口，验证两份备份都通过、损坏异地清单后演练退出非零、临时库已清理。
   同时覆盖沙箱等待逻辑与异地错误摘要的凭据过滤。

本机也能跑同一套（需要 Docker）：`bash k8s/scripts/backup-ci-test.sh`。

## 已知边界

- 未配置异地桶时，备份与数据库同节点，整机损坏时两者可能一起丢失。
- `--single-transaction` 对 InnoDB 一致，但 `db/migrations` 里现在全是 InnoDB 表，没有 MyISAM。
- 备份里不含 MySQL 用户 / 授权（不加 `--databases` 也不导 `mysql` 库）——恢复只需要 `fcloud` 库，
  账号由 `mysql-credentials` 负责，恢复流程不依赖备份里的用户。
- 单份备份大小与库大小同阶；`emptyDir` 限 512Mi、Job 超时 20 分钟，库显著变大时要同步调大这两处。
