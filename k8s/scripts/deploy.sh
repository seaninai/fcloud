#!/usr/bin/env bash
# 在服务器上运行：把某个服务部署到指定镜像版本（commit sha），等待滚动更新完成。
#   bash deploy.sh api <sha>
# 回滚：用上一个 sha 再跑一次，或 kubectl -n fcloud rollout undo deploy/<服务>
set -euo pipefail
svc=${1:?用法: deploy.sh <api|worker|web> <sha>}
tag=${2:?缺少镜像版本 sha}
[[ "$tag" =~ ^[0-9a-f]{7,40}$ ]] || { echo "sha 格式不对: $tag" >&2; exit 1; }
dir=$(cd "$(dirname "$0")/.." && pwd)
case "$svc" in
  api)    file=21-api.yaml ;;
  worker) file=22-worker.yaml ;;
  web)    file=23-web.yaml ;;
  *) echo "未知服务: $svc" >&2; exit 1 ;;
esac
sed "s/IMAGE_TAG/${tag}/g" "$dir/$file" | kubectl apply -f -
kubectl -n fcloud rollout status "deploy/$svc" --timeout=300s
