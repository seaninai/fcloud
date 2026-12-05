#!/usr/bin/env bash
# issue #120：镜像的 PID 1 必须是 tini —— 启动瞬间的 SIGTERM 不能被忽略。
#
# 判定：容器启动后 100ms 内收到 SIGTERM（`docker stop` 发的就是 SIGTERM），
#       必须在 10 秒内退出，并且退出码是 143（128 + 15，被 SIGTERM 杀掉）而不是 137（SIGKILL）。
#
# 为什么这样能测出问题：镜像里没有 tini 时 node 就是 PID 1，而 **Linux 对 PID 1 不执行信号的默认动作**。
# 我们的 CMD 覆盖成一个从不注册 SIGTERM handler 的 node 进程，于是 docker stop 要等满 10 秒
# 再 SIGKILL：退出码 137、耗时约 10 秒，两条断言都会失败。
# 线上事故的形态与此同源：main.ts 的 process.on('SIGTERM') 要等模块加载完才注册，
# 在那之前（正好是 Pod 刚 Started 被 Killing 的瞬间）的 SIGTERM 被内核直接忽略。
#
# 用法（镜像要先 build 好，CI 里见 .github/workflows/ci.yml 的 images job）：
#   scripts/tini-stop-test.sh <镜像>
set -uo pipefail

image="${1:-}"
if [ -z "$image" ]; then
  echo "用法: $0 <镜像>" >&2
  exit 2
fi

container="fcloud-tini-test-$$"
cleanup() { docker rm -f "$container" >/dev/null 2>&1 || true; }
trap cleanup EXIT

# 毫秒时间戳；macOS 的 date 没有 %N，退化成秒（10 秒阈值用秒也够）。
now_ms() {
  local value
  value=$(date +%s%3N 2>/dev/null || true)
  case "$value" in
    ''|*N*) echo $(( $(date +%s) * 1000 )) ;;
    *) echo "$value" ;;
  esac
}

echo "== 启动 $image：CMD 换成不依赖外部服务的 node 进程，ENTRYPOINT（tini）保持原样"
if ! docker run -d --name "$container" "$image" node -e 'setTimeout(() => {}, 600000)' >/dev/null; then
  echo "FAIL: docker run 失败（镜像里的 tini 装了吗？）" >&2
  exit 1
fi

# issue #120 的场景：容器启动后 100ms 内就收到 SIGTERM
sleep 0.1
started=$(now_ms)
if ! docker stop --time 10 "$container" >/dev/null; then
  echo "FAIL: docker stop 失败" >&2
  exit 1
fi
finished=$(now_ms)
elapsed_ms=$(( finished - started ))
exit_code=$(docker inspect --format '{{.State.ExitCode}}' "$container" 2>/dev/null || echo '?')

status=0
# 10 秒是 docker stop 的宽限期：到这个点还没退出，就是被 SIGKILL 了
if [ "$elapsed_ms" -ge 10000 ]; then
  echo "FAIL: ${elapsed_ms}ms 才退出（>= 10000ms：SIGTERM 被忽略，等满宽限期后才被 SIGKILL）"
  status=1
fi
if [ "$exit_code" != "143" ]; then
  echo "FAIL: 退出码 ${exit_code}（期望 143 = SIGTERM；137 = 被 SIGKILL）"
  status=1
fi

if [ "$status" -eq 0 ]; then
  echo "PASS: ${elapsed_ms}ms 内退出，退出码 ${exit_code}（128+15 = SIGTERM）"
fi
exit "$status"
