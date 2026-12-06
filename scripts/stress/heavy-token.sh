#!/usr/bin/env bash
# 重活令牌压测 / 正确性验证（本地 k3d 或线上现有集群）。
#
# 本地模式会起一个独立的 k3d 集群（默认 fcloud-stress），部署整套 fcloud
# （MySQL / Redis / RabbitMQ / S3 / api / worker / 假 LLM），跑一批混合任务，
# 输出结构化报告后删除集群（--keep 可保留）。线上模式不部署任何东西，
# 只对现有栈提交任务；显式传 --apply-config --yes 才会改 worker 环境 / 沙箱配额。
#
# 用法：
#   bash scripts/stress/heavy-token.sh --mode local --cap 6 --concurrency 6 \
#     --tasks 10 --mix "site=5,slides=2,docx=1,video=2" --kill-after 20 --render-memory 2Gi
#
#   # 线上（在能 kubectl 的节点上；建议先不加 --apply-config 只跑任务）
#   # 方式一（推荐）：--as-user 单账号，不登录、不建会话、不需要密码 / Cookie，
#   # 在 api 容器里（kubectl exec）用 api 自己的建任务逻辑以该用户身份提交。
#   # 前提：该用户已通过后台「用户」页把 max_running / submits_per_minute / 每日额度提上去。
#   bash scripts/stress/heavy-token.sh --mode existing --base-url http://127.0.0.1:8000 \
#     --as-user stress@example.test \
#     --cap 6 --concurrency 6 --heavy on --tokens-total 4 --apply-config --yes
#
#   # 方式二：账号池（老路径，需要 ceil(tasks / max_running) 个账号）
#   bash scripts/stress/heavy-token.sh --mode existing --base-url http://127.0.0.1:8000 \
#     --accounts-file /secure/stress-accounts.json \
#     --cap 6 --concurrency 6 --heavy on --apply-config --yes
#
#   # --dry-run：只打印将要改的配置和任务计划，不改集群、不创建账号、不提交任务
#   # 加了 --apply-config 时会把将要写入的配额值 / worker env 逐项列出来
#   bash scripts/stress/heavy-token.sh --mode existing --cap 6 --concurrency 6 \
#     --heavy on --tokens-total 4 --as-user stress@example.test --dry-run --apply-config --yes
#
#   # 令牌总份额（HEAVY_TOKENS_TOTAL，默认 3）：分级压测建议 3 / 4 / 6
#   bash scripts/stress/heavy-token.sh --mode existing --cap 10 --concurrency 10 \
#     --heavy on --tokens-total 6 --tasks 30 --mix "site=15,slides=6,docx=3,video=6"
#
#   # 或者让脚本在 api Pod 里创建账号（会写 users 表，必须 --yes）：
#   bash scripts/stress/heavy-token.sh --mode existing --base-url http://127.0.0.1:8000 \
#     --admin-email stress@example.test --admin-password "$PASS" --create-accounts --yes \
#     --cap 6 --concurrency 6 --heavy on --apply-config --yes
#
# 安全边界：
#   - 不打印任何密码 / 密钥；本地凭据随机生成，线上只从参数 / 环境变量读。
#   - 线上模式默认只读；改配置必须显式 --apply-config --yes，且 --restore（默认开）
#     会在结束时把 worker Deployment / 沙箱配额恢复原样。
#   - 只操作带 --cap / --concurrency 的压测，不做线上集群管理。
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"

MODE=local
CAP=6
CONCURRENCY=6
TASKS=10
MIX="site=5,slides=2,docx=1,video=2"
HEAVY=on
TOKENS_TOTAL=3
RENDER_MEMORY=1536Mi
KILL_AFTER=0
TASKS_DELAY_MEAN=1500
VIDEO_FRAMES=450
KEEP=0
REBUILD=0
APPLY_CONFIG=0
RESTORE=1
YES=0
DRY_RUN=0
CREATE_ACCOUNTS=0
AS_USER=""
ACCOUNTS_FILE=${STRESS_ACCOUNTS_FILE:-}
MAX_RUNNING_PER_USER=${STRESS_MAX_RUNNING_PER_USER:-2}
BASE_URL=""
ADMIN_EMAIL=""
ADMIN_PASSWORD=""
KUBE_CONTEXT=""
CLUSTER=${STRESS_CLUSTER:-fcloud-stress}
K3D_IMAGE=${K3D_IMAGE:-ghcr.io/k3d-io/k3d:5.9.0}
K3S_IMAGE=${K3S_IMAGE:-rancher/k3s:v1.35.5-k3s1}
SANDBOX_IMAGE=${SANDBOX_IMAGE:-ghcr.io/seaninai/fcloud-sandbox:000cd0099e106ee8db8aff6c6bae66549326a388}
API_IMAGE=${API_IMAGE:-fcloud-api:stress}
WORKER_IMAGE=${WORKER_IMAGE:-fcloud-worker:stress}
APP_NAMESPACE=${APP_NAMESPACE:-fcloud}
SANDBOX_NAMESPACE=${SANDBOX_NAMESPACE:-fcloud-sandbox}
RUN_ID=${STRESS_RUN_ID:-$(date +%Y%m%d-%H%M%S)}
OUT_DIR=${STRESS_OUT_DIR:-.stress}
LOCAL_LEASE_MS=20000
LOCAL_HEARTBEAT_MS=7000
LOCAL_QUEUE_ALIVE_MS=10000
LOCAL_POLL_MS=100
LOCAL_ACQUIRE_TIMEOUT_MS=120000

usage() {
  # 打印从第 2 行到 set -euo 之前的头部注释（不写死行号，改注释不会截断）
  sed -n '2,/^set -euo pipefail/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE=${2:?}; shift 2 ;;
    --cap) CAP=${2:?}; shift 2 ;;
    --concurrency) CONCURRENCY=${2:?}; shift 2 ;;
    --tasks) TASKS=${2:?}; shift 2 ;;
    --mix) MIX=${2:?}; shift 2 ;;
    --heavy) HEAVY=${2:?}; shift 2 ;;
    --tokens-total) TOKENS_TOTAL=${2:?}; shift 2 ;;
    --render-memory) RENDER_MEMORY=${2:?}; shift 2 ;;
    --kill-after) KILL_AFTER=${2:?}; shift 2 ;;
    --delay-mean) TASKS_DELAY_MEAN=${2:?}; shift 2 ;;
    --video-frames) VIDEO_FRAMES=${2:?}; shift 2 ;;
    --base-url) BASE_URL=${2:?}; shift 2 ;;
    --admin-email) ADMIN_EMAIL=${2:?}; shift 2 ;;
    --admin-password) ADMIN_PASSWORD=${2:?}; shift 2 ;;
    --accounts-file) ACCOUNTS_FILE=${2:?}; shift 2 ;;
    --as-user) AS_USER=${2:?}; shift 2 ;;
    --create-accounts) CREATE_ACCOUNTS=1; shift ;;
    --kube-context) KUBE_CONTEXT=${2:?}; shift 2 ;;
    --run-id) RUN_ID=${2:?}; shift 2 ;;
    --out-dir) OUT_DIR=${2:?}; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --rebuild) REBUILD=1; shift ;;
    --apply-config) APPLY_CONFIG=1; shift ;;
    --no-restore) RESTORE=0; shift ;;
    --yes) YES=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "未知参数：$1" >&2; usage 2 ;;
  esac
done

[[ "$MODE" == "local" || "$MODE" == "existing" ]] || { echo "--mode 只能是 local / existing" >&2; exit 2; }
[[ "$HEAVY" == "on" || "$HEAVY" == "off" ]] || { echo "--heavy 只能是 on / off" >&2; exit 2; }
[[ "$CAP" =~ ^[0-9]+$ && "$CAP" -gt 0 ]] || { echo "--cap 必须是正整数" >&2; exit 2; }
[[ "$CONCURRENCY" =~ ^[0-9]+$ && "$CONCURRENCY" -gt 0 ]] || { echo "--concurrency 必须是正整数" >&2; exit 2; }
[[ "$VIDEO_FRAMES" =~ ^[0-9]+$ && "$VIDEO_FRAMES" -gt 0 ]] || { echo "--video-frames 必须是正整数" >&2; exit 2; }
[[ "$RENDER_MEMORY" =~ ^[0-9]+(Mi|Gi)$ ]] || { echo "--render-memory 形如 1536Mi / 2Gi" >&2; exit 2; }
# 令牌总份额：正整数。上限不设硬限制（配置类参数），但 0 会让所有重活都拿不到令牌、
# 全部走降级，压测就没有意义了，所以要求 ≥ 1。
[[ "$TOKENS_TOTAL" =~ ^[0-9]+$ && "$TOKENS_TOTAL" -ge 1 ]] \
  || { echo "--tokens-total 必须是 ≥ 1 的整数（HEAVY_TOKENS_TOTAL，默认 3）" >&2; exit 2; }
[[ -z "$AS_USER" || "$AS_USER" == *@* ]] || { echo "--as-user 需要一个邮箱（api 里已存在的用户）" >&2; exit 2; }
[[ -z "$AS_USER" || "$MODE" == "existing" ]] \
  || { echo "local 模式不支持 --as-user：本地 k3d 是全新库、没有这个用户。本地验证请用账号池（脚本会自动建账号）；--as-user 用于线上现有集群。" >&2; exit 2; }

# ---------------------------------------------------------------- dry-run
#
# 只打印「将要改什么 + 任务计划」，绝不执行：不建/删集群、不 apply、不登录 api、
# 不创建账号、不提交任务、不写报告目录。CI 里用两个 mode 各跑一次。
if [[ "$DRY_RUN" == "1" ]]; then
  command -v node >/dev/null 2>&1 || { echo "dry-run 需要 node（生成任务计划）" >&2; exit 2; }

  render_mi=${RENDER_MEMORY%Mi}
  [[ "$RENDER_MEMORY" == *Gi ]] && render_mi=$(( ${RENDER_MEMORY%Gi} * 1024 ))
  quota_cpu=$((CAP * 1500))m
  quota_mem=$((CAP * render_mi))Mi
  account_count=$(( (TASKS + MAX_RUNNING_PER_USER - 1) / MAX_RUNNING_PER_USER ))
  [[ "$account_count" -lt 1 ]] && account_count=1
  if [[ -n "$ACCOUNTS_FILE" && -f "$ACCOUNTS_FILE" ]]; then
    file_count=$(node -e '
      const fs = require("node:fs");
      try {
        const rows = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.stdout.write(String(Array.isArray(rows) ? rows.length : 0));
      } catch { process.stdout.write("0"); }
    ' "$ACCOUNTS_FILE" 2>/dev/null || echo 0)
    [[ "$file_count" =~ ^[0-9]+$ && "$file_count" -gt 0 ]] && account_count=$file_count
  fi

  heavy_bool=false
  [[ "$HEAVY" == "on" ]] && heavy_bool=true
  echo "[dry-run] 只打印计划：不建/删集群、不 apply、不创建账号、不提交任务。"
  echo "[dry-run] 配置：mode=$MODE cap=$CAP concurrency=$CONCURRENCY tasks=$TASKS mix=$MIX heavy=$HEAVY tokens_total=$TOKENS_TOTAL render=$RENDER_MEMORY video_frames=$VIDEO_FRAMES kill_after=${KILL_AFTER}s"
  if [[ "$MODE" == "local" ]]; then
    echo "[dry-run] 本地计划：k3d 集群 $CLUSTER（存在则复用，不会创建/删除）；导入 $API_IMAGE / $WORKER_IMAGE / $SANDBOX_IMAGE 等；部署数据服务与 api / worker / 假 LLM"
    echo "[dry-run] 沙箱配额：pods=$CAP，requests.cpu=$((CAP * 100))m，requests.memory=$((CAP * 256))Mi，limits.cpu=${quota_cpu}，limits.memory=${quota_mem}；LimitRange max.memory=$RENDER_MEMORY"
    echo "[dry-run] worker env：WORKER_PREFETCH=$CONCURRENCY SANDBOX_MAX_CONTAINERS=$CAP SANDBOX_RENDER_MEMORY=$RENDER_MEMORY HEAVY_TOKEN_ENABLED=$heavy_bool HEAVY_TOKENS_TOTAL=$TOKENS_TOTAL（本地还会设 HEAVY_LEASE_MS=$LOCAL_LEASE_MS / HEAVY_HEARTBEAT_MS=$LOCAL_HEARTBEAT_MS / HEAVY_QUEUE_ALIVE_MS=$LOCAL_QUEUE_ALIVE_MS / HEAVY_POLL_MS=$LOCAL_POLL_MS / HEAVY_ACQUIRE_TIMEOUT_MS=$LOCAL_ACQUIRE_TIMEOUT_MS）"
  else
    echo "[dry-run] 线上计划：${BASE_URL:-（未指定 --base-url，正式跑必须给）}（提交任务 / 读 task / Redis）"
    if [[ "$APPLY_CONFIG" == "1" ]]; then
      # 别只写「不会改集群」——正式跑会改，所以这里逐项列出**将要写入的值**，
      # 让人在按回车之前就能核对数字对不对（这正是 dry-run 的用处）。
      echo "[dry-run] 会改集群（--apply-config --yes 已给出）："
      echo "[dry-run]   ResourceQuota sandbox-quota（namespace $SANDBOX_NAMESPACE）："
      echo "[dry-run]     pods            $CAP"
      echo "[dry-run]     requests.cpu    $((CAP * 100))m"
      echo "[dry-run]     requests.memory $((CAP * 256))Mi"
      echo "[dry-run]     limits.cpu      ${quota_cpu}      （= cap × 1500m）"
      echo "[dry-run]     limits.memory   ${quota_mem}      （= cap × ${render_mi}Mi）"
      echo "[dry-run]   LimitRange sandbox-limits：default.cpu=500m default.memory=512Mi defaultRequest.cpu=100m defaultRequest.memory=256Mi max.cpu=1500m max.memory=$RENDER_MEMORY"
      echo "[dry-run]   deployment/worker（namespace $APP_NAMESPACE）set env："
      echo "[dry-run]     WORKER_PREFETCH=$CONCURRENCY"
      echo "[dry-run]     SANDBOX_MAX_CONTAINERS=$CAP"
      echo "[dry-run]     SANDBOX_RENDER_MEMORY=$RENDER_MEMORY"
      echo "[dry-run]     HEAVY_TOKEN_ENABLED=$heavy_bool"
      echo "[dry-run]     HEAVY_TOKENS_TOTAL=$TOKENS_TOTAL"
      echo "[dry-run]   改完会 rollout status deployment/worker --timeout=300s；结束 --restore=$RESTORE"
      [[ "$RESTORE" == "1" ]] \
        && echo "[dry-run]   --restore=1：结束时用压测前保存的快照恢复上面三个对象" \
        || echo "[dry-run]   --restore=0：结束时**不恢复**，配置留在压测值（回滚要手工做）"
    else
      echo "[dry-run] 未加 --apply-config：不会改 worker / 配额（只读跑）"
      echo "[dry-run]   （若加 --apply-config --yes，这里会逐项列出将要写入的配额值与 worker env）"
    fi
    if [[ -z "$AS_USER" && -z "$ACCOUNTS_FILE" && "$CREATE_ACCOUNTS" != "1" ]]; then
      echo "[dry-run] 注意：未提供 --as-user / --accounts-file / --create-accounts；只给单个账号时最多跑 $MAX_RUNNING_PER_USER 个并发任务"
    fi
  fi
  if [[ -n "$AS_USER" ]]; then
    echo "[dry-run] 提交方式：--as-user $AS_USER（kubectl exec ${APP_NAMESPACE}/deploy/api 里的 stress-cli：不登录、不建会话、不需要密码 / Cookie；并发 / 频率 / 额度按该用户的覆盖算）"
    echo "[dry-run] 账号计划：1 个（--as-user，不用账号池）"
  else
    echo "[dry-run] 账号计划：$account_count 个（每个最多 $MAX_RUNNING_PER_USER 个进行中任务）"
  fi
  echo "[dry-run] 任务计划（由 stress.mjs 生成，不登录 / 不建会话 / 不提交）："

  STRESS_DRY_RUN=1 \
  STRESS_ACCOUNT_COUNT="$account_count" \
  STRESS_TASKS="$TASKS" \
  STRESS_MIX="$MIX" \
  STRESS_CONCURRENCY="$CONCURRENCY" \
  STRESS_TOKENS_TOTAL="$TOKENS_TOTAL" \
  STRESS_AS_USER="$AS_USER" \
  STRESS_APP_NAMESPACE="$APP_NAMESPACE" \
  STRESS_MAX_RUNNING_PER_USER="$MAX_RUNNING_PER_USER" \
  STRESS_KILL_AFTER_MS=$((KILL_AFTER * 1000)) \
  STRESS_SWEEP_PROBE="${STRESS_SWEEP_PROBE:-1}" \
  node scripts/stress/stress.mjs --dry-run

  echo "[dry-run] 完成：没有改集群、没有创建账号、没有提交任务。"
  exit 0
fi

REPORT_DIR="$OUT_DIR/$RUN_ID"
mkdir -p "$REPORT_DIR"
WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/fcloud-stress.XXXXXX")
PORT_FORWARD_PIDS=()
HARNESS_EXIT=0
KILL_WORKER_ENV=0
[[ "$KILL_AFTER" -gt 0 ]] && KILL_WORKER_ENV=1

kill_port_forward() {
  local pid=$1
  if command -v taskkill >/dev/null 2>&1 && [[ "${OSTYPE:-}" == msys* || "${OSTYPE:-}" == cygwin* ]]; then
    # Git Bash 里 $! 是包装进程，kubectl 是子进程；/T 连树一起杀
    MSYS_NO_PATHCONV=1 taskkill /PID "$pid" /T /F >/dev/null 2>&1 || true
  else
    kill "$pid" 2>/dev/null || true
  fi
}

cleanup() {
  local code=$?
  for pid in "${PORT_FORWARD_PIDS[@]:-}"; do
    kill_port_forward "$pid"
  done
  rm -rf "$WORK_DIR"
  exit "$code"
}
trap cleanup EXIT INT TERM

log() { echo "[heavy-token] $*"; }

need() {
  command -v "$1" >/dev/null 2>&1 || { echo "缺少命令：$1" >&2; exit 2; }
}

need kubectl
need node
need docker
need curl

# ---------------------------------------------------------------- kubeconfig

KUBECONFIG_FILE=${KUBECONFIG:-}
if [[ -n "$KUBECONFIG_FILE" ]]; then
  export KUBECONFIG="$KUBECONFIG_FILE"
fi

kube() {
  if [[ -n "$KUBE_CONTEXT" ]]; then kubectl --context "$KUBE_CONTEXT" "$@"; else kubectl "$@"; fi
}

kube_ok() { kube get nodes >/dev/null 2>&1; }

setup_local_kubeconfig() {
  local container="k3d-${CLUSTER}-server-0"
  if ! docker inspect "$container" >/dev/null 2>&1; then
    return 1
  fi
  local port
  port=$(docker port "k3d-${CLUSTER}-serverlb" 6443/tcp 2>/dev/null | head -1 | sed 's/.*://') || true
  [[ -n "$port" ]] || { echo "拿不到 k3d API 端口" >&2; return 1; }
  MSYS_NO_PATHCONV=1 docker exec "$container" cat /etc/rancher/k3s/k3s.yaml > "$WORK_DIR/kubeconfig"
  sed -i "s#server: https://127.0.0.1:6443#server: https://127.0.0.1:${port}#" "$WORK_DIR/kubeconfig"
  export KUBECONFIG="$WORK_DIR/kubeconfig"
}

ensure_local_cluster() {
  if setup_local_kubeconfig && kube_ok; then
    log "复用 k3d 集群 $CLUSTER"
    return 0
  fi
  log "创建 k3d 集群 $CLUSTER（首次需要本地已有 $K3S_IMAGE）"
  MSYS_NO_PATHCONV=1 docker run --rm -e HOME=/root \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "fcloud-k3d-config:/root/.k3d" \
    "$K3D_IMAGE" cluster create "$CLUSTER" --image "$K3S_IMAGE" \
    --servers 1 --agents 0 --k3s-arg "--disable=traefik@server:0" \
    --kubeconfig-update-default=false --kubeconfig-switch-context=false \
    --wait --timeout 5m
  setup_local_kubeconfig || { echo "集群建好了但拿不到 kubeconfig" >&2; exit 1; }
  kube_ok || { echo "k3d 集群不可用" >&2; exit 1; }
}

# ---------------------------------------------------------------- 本地部署

CTR_SOCK=/run/k3s/containerd/containerd.sock

node_has_image() {
  local image=$1
  MSYS_NO_PATHCONV=1 docker exec "k3d-${CLUSTER}-server-0" \
    ctr -a "$CTR_SOCK" -n k8s.io images ls -q 2>/dev/null | grep -qF "$image"
}

import_image() {
  local image=$1
  if [[ "$REBUILD" == "1" ]] || ! node_has_image "$image"; then
    log "导入镜像 $image"
    MSYS_NO_PATHCONV=1 docker save "$image" | \
      MSYS_NO_PATHCONV=1 docker exec -i "k3d-${CLUSTER}-server-0" \
        ctr -a "$CTR_SOCK" -n k8s.io images import - >/dev/null
  fi
}

build_app_images() {
  if [[ "$REBUILD" == "1" ]] || ! docker image inspect "$API_IMAGE" >/dev/null 2>&1; then
    log "构建 $API_IMAGE"
    docker build -t "$API_IMAGE" -f api/Dockerfile .
  fi
  if [[ "$REBUILD" == "1" ]] || ! docker image inspect "$WORKER_IMAGE" >/dev/null 2>&1; then
    log "构建 $WORKER_IMAGE"
    docker build -t "$WORKER_IMAGE" -f worker/Dockerfile .
  fi
}

create_secrets() {
  local ns=$1
  local mysql_root mysql_pw redis_pw rmq_pw s3_ak s3_sk
  if ! kube -n "$ns" get secret mysql-credentials >/dev/null 2>&1; then
    mysql_root=$(node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))')
    mysql_pw=$(node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))')
    kube -n "$ns" create secret generic mysql-credentials \
      --from-literal=root-password="$mysql_root" --from-literal=password="$mysql_pw" >/dev/null
  fi
  if ! kube -n "$ns" get secret redis-credentials >/dev/null 2>&1; then
    redis_pw=$(node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))')
    kube -n "$ns" create secret generic redis-credentials --from-literal=password="$redis_pw" >/dev/null
  fi
  if ! kube -n "$ns" get secret rabbitmq-credentials >/dev/null 2>&1; then
    rmq_pw=$(node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))')
    kube -n "$ns" create secret generic rabbitmq-credentials \
      --from-literal=username=fcloud --from-literal=password="$rmq_pw" >/dev/null
  fi
  if ! kube -n "$ns" get secret s3-credentials >/dev/null 2>&1; then
    s3_ak=$(node -e 'console.log("stress" + require("crypto").randomBytes(8).toString("hex"))')
    s3_sk=$(node -e 'console.log(require("crypto").randomBytes(20).toString("hex"))')
    kube -n "$ns" create secret generic s3-credentials \
      --from-literal=access-key="$s3_ak" --from-literal=secret-key="$s3_sk" >/dev/null
  fi
  # 沙箱镜像拉取凭据：本地镜像已在节点里，给一个占位 Secret，避免 Pod 事件报缺 Secret
  for secret_ns in "$ns" "$SANDBOX_NAMESPACE"; do
    if ! kube -n "$secret_ns" get secret ghcr-pull >/dev/null 2>&1; then
      kube -n "$secret_ns" create secret docker-registry ghcr-pull \
        --docker-server=ghcr.io --docker-username=stress --docker-password=stress >/dev/null
    fi
  done
  bash k8s/scripts/make-app-secret.sh >/dev/null
}

apply_quota() {
  local render_mi=${RENDER_MEMORY%Mi}
  [[ "$RENDER_MEMORY" == *Gi ]] && render_mi=$(( ${RENDER_MEMORY%Gi} * 1024 ))
  local quota_cpu=$((CAP * 1500))m
  local quota_mem=$((CAP * render_mi))Mi
  local req_cpu=$((CAP * 100))m
  local req_mem=$((CAP * 256))Mi
  kube apply -f - >/dev/null <<YAML
apiVersion: v1
kind: ResourceQuota
metadata:
  name: sandbox-quota
  namespace: ${SANDBOX_NAMESPACE}
spec:
  hard:
    pods: "${CAP}"
    requests.cpu: "${req_cpu}"
    requests.memory: ${req_mem}
    limits.cpu: "${quota_cpu}"
    limits.memory: ${quota_mem}
---
apiVersion: v1
kind: LimitRange
metadata:
  name: sandbox-limits
  namespace: ${SANDBOX_NAMESPACE}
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
        memory: ${RENDER_MEMORY}
YAML
}

apply_fake_llm() {
  kube -n "$APP_NAMESPACE" create configmap fake-llm-script \
    --from-file=fake-llm.mjs=scripts/stress/fake-llm.mjs \
    --dry-run=client -o yaml | kube apply -f - >/dev/null
  kube apply -f - >/dev/null <<YAML
apiVersion: apps/v1
kind: Deployment
metadata:
  name: fake-llm
  namespace: ${APP_NAMESPACE}
spec:
  replicas: 1
  selector:
    matchLabels: { app: fake-llm }
  template:
    metadata:
      labels: { app: fake-llm }
    spec:
      containers:
        - name: fake-llm
          image: ${WORKER_IMAGE}
          command: ["node", "/app/fake-llm.mjs"]
          env:
            - { name: FAKE_LLM_PORT, value: "8080" }
            - { name: FAKE_LLM_DELAY_MEAN_MS, value: "${TASKS_DELAY_MEAN}" }
            - { name: FAKE_LLM_DELAY_SIGMA, value: "0.6" }
            - { name: FAKE_LLM_DELAY_MIN_MS, value: "300" }
            - { name: FAKE_LLM_DELAY_MAX_MS, value: "8000" }
            - { name: FAKE_VIDEO_FRAMES, value: "${VIDEO_FRAMES}" }
          ports:
            - { containerPort: 8080 }
          readinessProbe:
            httpGet: { path: /healthz, port: 8080 }
            periodSeconds: 2
          resources:
            requests: { cpu: 50m, memory: 64Mi }
            limits: { cpu: 500m, memory: 256Mi }
          volumeMounts:
            - { name: script, mountPath: /app/fake-llm.mjs, subPath: fake-llm.mjs }
      volumes:
        - name: script
          configMap: { name: fake-llm-script }
---
apiVersion: v1
kind: Service
metadata:
  name: fake-llm
  namespace: ${APP_NAMESPACE}
spec:
  selector: { app: fake-llm }
  ports:
    - { name: http, port: 8080, targetPort: 8080 }
YAML
}

apply_s3_init() {
  kube -n "$APP_NAMESPACE" create configmap s3-init-script \
    --from-file=s3-init.sh=dev/s3-init.sh --dry-run=client -o yaml | kube apply -f - >/dev/null
  kube -n "$APP_NAMESPACE" delete job s3-init --ignore-not-found >/dev/null
  kube apply -f - >/dev/null <<YAML
apiVersion: batch/v1
kind: Job
metadata:
  name: s3-init
  namespace: ${APP_NAMESPACE}
spec:
  backoffLimit: 3
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: init
          image: amazon/aws-cli:2.22.35
          command: ["sh", "/s3-init.sh"]
          env:
            - name: AWS_ACCESS_KEY_ID
              valueFrom: { secretKeyRef: { name: s3-credentials, key: access-key } }
            - name: AWS_SECRET_ACCESS_KEY
              valueFrom: { secretKeyRef: { name: s3-credentials, key: secret-key } }
            - { name: AWS_DEFAULT_REGION, value: us-east-1 }
          volumeMounts:
            - { name: script, mountPath: /s3-init.sh, subPath: s3-init.sh }
      volumes:
        - name: script
          configMap: { name: s3-init-script, defaultMode: 0555 }
YAML
  kube -n "$APP_NAMESPACE" wait --for=condition=complete job/s3-init --timeout=180s >/dev/null
}

deploy_local_stack() {
  ensure_local_cluster
  build_app_images
  import_image "$API_IMAGE"
  import_image "$WORKER_IMAGE"
  import_image "$SANDBOX_IMAGE"
  import_image mysql:8.4
  import_image redis:7.4
  import_image rabbitmq:4.1-management
  import_image rustfs/rustfs:1.0.7
  import_image amazon/aws-cli:2.22.35

  log "应用命名空间 / RBAC / 数据服务"
  kube apply -f k8s/00-namespaces.yaml >/dev/null
  kube apply -f k8s/03-worker-rbac.yaml -f k8s/04-api-monitor-rbac.yaml >/dev/null
  # 沙箱 netpol 里 HOST_PUBLIC_IP 是占位符（公开仓库不写真实 IP，见 k8s/README.md）。
  # 直接 apply 会因为非法 CIDR 失败，set -e 会把整个压测脚本拖停。本地集群用 TEST-NET-3
  # 占位即可：本机的内网段（10/8 等）本来就在 except 列表里，这条规则在本地不会真正命中。
  # 要在真机上跑，显式传 HOST_PUBLIC_IP=<宿主机公网 IP>。
  HOST_PUBLIC_IP="${HOST_PUBLIC_IP:-203.0.113.1}"
  sed "s#- HOST_PUBLIC_IP/32#- ${HOST_PUBLIC_IP}/32#g" k8s/02-sandbox-netpol.yaml | kube apply -f - >/dev/null
  kube apply -f k8s/14-data-netpol.yaml >/dev/null
  kube apply -f k8s/10-mysql.yaml -f k8s/11-redis.yaml -f k8s/12-objstore.yaml -f k8s/13-rabbitmq.yaml >/dev/null
  kube apply -f k8s/20-app-config.yaml >/dev/null
  create_secrets "$APP_NAMESPACE"
  apply_quota

  log "等数据服务就绪"
  kube -n "$APP_NAMESPACE" rollout status statefulset/mysql --timeout=300s >/dev/null
  kube -n "$APP_NAMESPACE" rollout status statefulset/redis --timeout=180s >/dev/null
  kube -n "$APP_NAMESPACE" rollout status statefulset/rabbitmq --timeout=300s >/dev/null
  kube -n "$APP_NAMESPACE" rollout status statefulset/objstore --timeout=300s >/dev/null
  apply_s3_init

  log "部署 api / worker / 假 LLM"
  sed "s#ghcr.io/seaninai/fcloud-api:IMAGE_TAG#${API_IMAGE}#g" k8s/21-api.yaml | kube apply -f - >/dev/null
  sed "s#ghcr.io/seaninai/fcloud-worker:IMAGE_TAG#${WORKER_IMAGE}#g" k8s/22-worker.yaml | kube apply -f - >/dev/null
  apply_fake_llm

  local heavy_bool=false
  [[ "$HEAVY" == "on" ]] && heavy_bool=true
  kube -n "$APP_NAMESPACE" set env deployment/worker \
    LLM_BASE_URL=http://fake-llm:8080/v1 \
    LLM_API_KEY=stress-fake \
    LLM_MODEL=stress-fake \
    WORKER_PREFETCH="$CONCURRENCY" \
    SANDBOX_MAX_CONTAINERS="$CAP" \
    SANDBOX_RENDER_MEMORY="$RENDER_MEMORY" \
    SANDBOX_IMAGE_PULL_SECRET=ghcr-pull \
    HEAVY_TOKEN_ENABLED="$heavy_bool" \
    HEAVY_TOKENS_TOTAL="$TOKENS_TOTAL" \
    HEAVY_LEASE_MS="$LOCAL_LEASE_MS" \
    HEAVY_HEARTBEAT_MS="$LOCAL_HEARTBEAT_MS" \
    HEAVY_QUEUE_ALIVE_MS="$LOCAL_QUEUE_ALIVE_MS" \
    HEAVY_POLL_MS="$LOCAL_POLL_MS" \
    HEAVY_ACQUIRE_TIMEOUT_MS="$LOCAL_ACQUIRE_TIMEOUT_MS" >/dev/null
  # 镜像内容可能变了但 tag 没变（--rebuild / 手动导入）；set env 值没变时不会触发滚动，
  # 显式 restart 一次，保证新 Pod 用的是刚构建的 worker 镜像。
  kube -n "$APP_NAMESPACE" rollout restart deployment/worker >/dev/null

  # ConfigMap 内容变了不会自动重启 Pod；假 LLM 脚本只在启动时加载，必须重启才生效
  kube -n "$APP_NAMESPACE" rollout restart deployment/fake-llm >/dev/null
  kube -n "$APP_NAMESPACE" rollout status deployment/fake-llm --timeout=120s >/dev/null
  # api 镜像可能也换了（迁移 008 / 本地重构建）；重启让 initContainer 重新跑 migrate
  kube -n "$APP_NAMESPACE" rollout restart deployment/api >/dev/null
  kube -n "$APP_NAMESPACE" rollout status deployment/api --timeout=300s >/dev/null
  kube -n "$APP_NAMESPACE" rollout status deployment/worker --timeout=300s >/dev/null
  log "栈已就绪"
}

port_forward() {
  local ns=$1 svc=$2 local_port=$3 remote_port=$4
  kube -n "$ns" port-forward "svc/$svc" "${local_port}:${remote_port}" >"$WORK_DIR/port-forward-${local_port}.log" 2>&1 &
  PORT_FORWARD_PIDS+=("$!")
  for _ in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:${local_port}/healthz" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "port-forward $svc 没起来：$(cat "$WORK_DIR/port-forward-${local_port}.log" 2>/dev/null)" >&2
  return 1
}

create_accounts() {
  local count=$(( (TASKS + MAX_RUNNING_PER_USER - 1) / MAX_RUNNING_PER_USER ))
  [[ "$count" -lt 1 ]] && count=1
  local ndjson="$WORK_DIR/accounts.ndjson"
  : > "$ndjson"
  local i email out pw
  for i in $(seq 1 "$count"); do
    email="stress-${RUN_ID}-${i}@example.test"
    out=$(kube -n "$APP_NAMESPACE" exec deploy/api -- node api/dist/create-admin.js "$email" 2>&1)
    pw=$(printf '%s\n' "$out" | sed -n 's/^Password: //p' | head -1)
    if [[ -z "$pw" ]]; then
      echo "创建压测账号失败（$email）：$out" >&2
      exit 1
    fi
    printf '{"email":"%s","password":"%s"}\n' "$email" "$pw" >> "$ndjson"
  done
  node -e '
    const fs = require("node:fs");
    const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    fs.writeFileSync(process.argv[2], JSON.stringify(rows), { mode: 0o600 });
  ' "$ndjson" "$WORK_DIR/accounts.json"
  ACCOUNTS_FILE="$WORK_DIR/accounts.json"
  log "已创建 $count 个压测账号（每个账号最多 $MAX_RUNNING_PER_USER 个进行中任务）"
}

run_harness() {
  local base_url=$1
  log "跑压测：run=$RUN_ID tasks=$TASKS mix=$MIX cap=$CAP heavy=$HEAVY"
  local kill_flag=()
  [[ "$KILL_AFTER" -gt 0 ]] && kill_flag=(--kill-worker)
  STRESS_RUN_ID="$RUN_ID" \
  STRESS_BASE_URL="$base_url" \
  STRESS_ADMIN_EMAIL="$ADMIN_EMAIL" \
  STRESS_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  STRESS_ACCOUNTS_FILE="$ACCOUNTS_FILE" \
  STRESS_MAX_RUNNING_PER_USER="$MAX_RUNNING_PER_USER" \
  STRESS_TASKS="$TASKS" \
  STRESS_MIX="$MIX" \
  STRESS_CONCURRENCY="$CONCURRENCY" \
  STRESS_OUT_DIR="$OUT_DIR" \
  STRESS_CAP="$CAP" \
  STRESS_HEAVY="$HEAVY" \
  STRESS_TOKENS_TOTAL="$TOKENS_TOTAL" \
  STRESS_AS_USER="$AS_USER" \
  STRESS_RENDER_MEMORY="$RENDER_MEMORY" \
  STRESS_VIDEO_FRAMES="$VIDEO_FRAMES" \
  STRESS_MODE="$MODE" \
  STRESS_KILL_WORKER="$KILL_WORKER_ENV" \
  STRESS_KILL_AFTER_MS=$((KILL_AFTER * 1000)) \
  STRESS_LEASE_MS="$LEASE_MS" \
  STRESS_QUEUE_ALIVE_MS="$QUEUE_ALIVE_MS" \
  STRESS_APP_NAMESPACE="$APP_NAMESPACE" \
  STRESS_SANDBOX_NAMESPACE="$SANDBOX_NAMESPACE" \
  STRESS_FAKE_LLM_URL="http://127.0.0.1:18001" \
  STRESS_KUBE_CONTEXT="$KUBE_CONTEXT" \
  ${STRESS_SKIP_METRICS:+STRESS_SKIP_METRICS="$STRESS_SKIP_METRICS"} \
  node scripts/stress/stress.mjs "${kill_flag[@]}" || HARNESS_EXIT=$?
}

# ---------------------------------------------------------------- 线上模式

save_original() {
  local dir="$REPORT_DIR/original"
  mkdir -p "$dir"
  kube -n "$APP_NAMESPACE" get deployment worker -o json > "$dir/worker-deployment.json"
  kube -n "$SANDBOX_NAMESPACE" get resourcequota sandbox-quota -o json > "$dir/sandbox-quota.json" 2>/dev/null || true
  kube -n "$SANDBOX_NAMESPACE" get limitrange sandbox-limits -o json > "$dir/sandbox-limits.json" 2>/dev/null || true
}

restore_original() {
  local dir="$REPORT_DIR/original"
  [[ -d "$dir" ]] || return 0
  log "恢复 worker Deployment / 沙箱配额"
  node -e '
    const fs = require("node:fs");
    for (const [file, out] of [["worker-deployment.json","worker-deployment.clean.json"],["sandbox-quota.json","sandbox-quota.clean.json"],["sandbox-limits.json","sandbox-limits.clean.json"]]) {
      const p = process.argv[1] + "/" + file;
      if (!fs.existsSync(p)) continue;
      const obj = JSON.parse(fs.readFileSync(p, "utf8"));
      delete obj.metadata.resourceVersion;
      delete obj.metadata.uid;
      delete obj.metadata.creationTimestamp;
      delete obj.metadata.generation;
      delete obj.metadata.managedFields;
      delete obj.status;
      fs.writeFileSync(process.argv[1] + "/" + out, JSON.stringify(obj));
    }
  ' "$dir"
  [[ -f "$dir/worker-deployment.clean.json" ]] && kube replace -f "$dir/worker-deployment.clean.json" >/dev/null
  [[ -f "$dir/sandbox-quota.clean.json" ]] && kube replace -f "$dir/sandbox-quota.clean.json" >/dev/null
  [[ -f "$dir/sandbox-limits.clean.json" ]] && kube replace -f "$dir/sandbox-limits.clean.json" >/dev/null
}

apply_existing_config() {
  [[ "$APPLY_CONFIG" == "1" ]] || return 0
  [[ "$YES" == "1" ]] || { echo "改线上配置必须加 --yes（当前只读）" >&2; exit 2; }
  save_original
  apply_quota
  local heavy_bool=false
  [[ "$HEAVY" == "on" ]] && heavy_bool=true
  kube -n "$APP_NAMESPACE" set env deployment/worker \
    WORKER_PREFETCH="$CONCURRENCY" \
    SANDBOX_MAX_CONTAINERS="$CAP" \
    SANDBOX_RENDER_MEMORY="$RENDER_MEMORY" \
    HEAVY_TOKEN_ENABLED="$heavy_bool" \
    HEAVY_TOKENS_TOTAL="$TOKENS_TOTAL" >/dev/null
  kube -n "$APP_NAMESPACE" rollout status deployment/worker --timeout=300s >/dev/null
}

# ---------------------------------------------------------------- 主流程

if [[ "$MODE" == "local" ]]; then
  LEASE_MS=$LOCAL_LEASE_MS
  QUEUE_ALIVE_MS=$LOCAL_QUEUE_ALIVE_MS
  deploy_local_stack
  if [[ -z "$ACCOUNTS_FILE" ]]; then
    create_accounts
  fi
  port_forward "$APP_NAMESPACE" api 18000 8000
  port_forward "$APP_NAMESPACE" fake-llm 18001 8080
  run_harness "http://127.0.0.1:18000"
  if [[ "$KEEP" != "1" ]]; then
    log "删除 k3d 集群 $CLUSTER"
    MSYS_NO_PATHCONV=1 docker run --rm -e HOME=/root \
      -v /var/run/docker.sock:/var/run/docker.sock \
      -v "fcloud-k3d-config:/root/.k3d" \
      "$K3D_IMAGE" cluster delete "$CLUSTER" >/dev/null 2>&1 || true
  fi
else
  LEASE_MS=${HEAVY_LEASE_MS:-60000}
  QUEUE_ALIVE_MS=${HEAVY_QUEUE_ALIVE_MS:-30000}
  [[ -n "$BASE_URL" ]] || { echo "existing 模式需要 --base-url" >&2; exit 2; }
  if [[ -z "$ACCOUNTS_FILE" && "$CREATE_ACCOUNTS" == "1" && -z "$AS_USER" ]]; then
    [[ "$YES" == "1" ]] || { echo "创建线上压测账号必须加 --yes" >&2; exit 2; }
    create_accounts
  fi
  if [[ -z "$AS_USER" && -z "$ACCOUNTS_FILE" && -z "$ADMIN_PASSWORD" && -z "${STRESS_COOKIE:-}" ]]; then
    echo "existing 模式需要 --as-user、--accounts-file、--create-accounts，或（admin-password / STRESS_COOKIE）" >&2
    exit 2
  fi
  if [[ -n "$AS_USER" && ( -n "$ACCOUNTS_FILE" || "$CREATE_ACCOUNTS" == "1" ) ]]; then
    log "提示：同时给了 --as-user 和账号池，本次只用 --as-user（不登录）"
  fi
  apply_existing_config
  run_harness "$BASE_URL"
  if [[ "$APPLY_CONFIG" == "1" && "$RESTORE" == "1" ]]; then
    restore_original
  fi
fi

log "报告：$REPORT_DIR/report.md"
exit "$HARNESS_EXIT"
