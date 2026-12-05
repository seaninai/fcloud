#!/usr/bin/env bash
# 在服务器上运行：部署 MySQL 备份与恢复演练 CronJob。
#
#   bash k8s/scripts/deploy-backup.sh
#
# 做两件事：
#   1. 用 k8s/scripts/ 下的备份 / 恢复脚本生成本 ConfigMap mysql-backup-scripts
#      （脚本只有一份源文件，yaml 里不内联，避免两边内容漂移）；
#   2. apply 备份和恢复演练清单
#
# 顺序不能反：CronJob 的 Pod 要挂这个 ConfigMap，缺了它 Pod 起不来。
# 不会碰 mysql / redis / rabbitmq / api 的 requests 和探针。
set -euo pipefail
dir=$(cd "$(dirname "$0")/.." && pwd)
ns=fcloud

kubectl -n "$ns" create configmap mysql-backup-scripts \
  --from-file=mysql-backup.sh="$dir/scripts/mysql-backup.sh" \
  --from-file=mysql-restore.sh="$dir/scripts/mysql-restore.sh" \
  --from-file=mysql-offsite.sh="$dir/scripts/mysql-offsite.sh" \
  --from-file=mysql-offsite-restore.sh="$dir/scripts/mysql-offsite-restore.sh" \
  --from-file=mysql-backup-drill.sh="$dir/scripts/mysql-backup-drill.sh" \
  --from-file=wait-for-sandbox.mjs="$dir/scripts/wait-for-sandbox.mjs" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl apply -f "$dir/15-mysql-backup.yaml" -f "$dir/16-mysql-backup-drill.yaml"
kubectl -n "$ns" get cronjob mysql-backup mysql-backup-drill
