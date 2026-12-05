#!/usr/bin/env bash
# 在服务器上运行：用各数据服务已有的随机密码拼出应用连接串，写入 Secret fcloud-app。
# 密码只在服务器内存里流转，不打印、不落盘。可重复运行（覆盖更新）。
#
# 大模型 key 单独放在 Secret fcloud-llm（由用户自己创建，见 k8s/README.md），本脚本不碰它。
set -euo pipefail
ns=fcloud
get() { kubectl -n "$ns" get secret "$1" -o "jsonpath={.data.$2}" | base64 -d; }

mysql_pw=$(get mysql-credentials password)
redis_pw=$(get redis-credentials password)
rmq_user=$(get rabbitmq-credentials username)
rmq_pw=$(get rabbitmq-credentials password)
s3_ak=$(get s3-credentials access-key)
s3_sk=$(get s3-credentials secret-key)

kubectl -n "$ns" create secret generic fcloud-app \
  --from-literal=MYSQL_URL="mysql://fcloud:${mysql_pw}@mysql:3306/fcloud?allowPublicKeyRetrieval=true" \
  --from-literal=REDIS_URL="redis://:${redis_pw}@redis:6379" \
  --from-literal=AMQP_URL="amqp://${rmq_user}:${rmq_pw}@rabbitmq:5672" \
  --from-literal=S3_ACCESS_KEY="${s3_ak}" \
  --from-literal=S3_SECRET_KEY="${s3_sk}" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
echo "secret/fcloud-app updated (keys: MYSQL_URL REDIS_URL AMQP_URL S3_ACCESS_KEY S3_SECRET_KEY)"
