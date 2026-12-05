# worker：agent 核心（从 FinalCheck 移植）

本目录的实现按 `docs/CONTRACTS.md` §9 的 `Sandbox` 接口组织：**agent 逻辑只通过 Sandbox 操作沙箱**，
不碰 worker 本机的文件系统，也不假设 Windows / Git Bash / `rg.exe`。

## 模块与 FinalCheck 的对应关系

| 本仓库 | FinalCheck 源文件 | 移植了什么、去掉了什么 |
|---|---|---|
| `src/llm/openai.ts` | `desktop/src/main/agent-service.mjs` 的 `consumeStream`(:845)、`mergeStreamingToolCall`(:1150)、`STREAM_USAGE`(:1985) | SSE 逐行解析、tool_calls 流式拼接、usage 采集、「网关不认 `stream_options` 时降级」。去掉：桌面端接口、落盘、看门狗。**不传 `tool_choice`**：实测 `none` 会换渲染方式、破坏前缀缓存；收尾轮改成「不带 tools」。 |
| `src/agent/loop.ts` | `runAgentTurn`(:1739) 的主循环 | 轮次循环 → 取消/预算检查 → 压缩 → 请求 → 执行工具 → 回填；收尾轮不带 tools。去掉：Electron、会话落库、子代理、复读看门狗。 |
| `src/agent/compact.ts` | `compact.mjs`、`context.mjs` | token 估算（CJK 1 字≈1 token）、`compactThreshold`、`splitByTurns`(:340)、9 段交接摘要 `compactInstruction`(:61)、`formatSummary`、`localSummary`(:272)、`microcompact`(:311) 的索引行折叠、边界消息 `renderBoundary`。去掉：写 transcript 文件、重读本机文件、`git status`（这些要经 Sandbox，属后续 issue）。 |
| `src/agent/prompts.ts` | `agent-service.mjs` 的 `SYSTEM_DEV_BASE`(:445) 中「交付标准」相关段落 | 改写成 site 任务：产物在 `/workspace/dist`、资源必须相对路径（Vite `base: './'`）、不能依赖后端。 |
| `src/tools/index.ts` | `desktop/src/main/agent-tools.mjs`、`src/fs-tools.mjs`、`src/fs-find.mjs` | 6 个工具的参数 schema 与返回 JSON 形状；`edit_file` 的唯一性校验与 CRLF 兼容；`list_dir` 目录在前；`keepEnds` 头尾保留。**执行全部改成 `Sandbox.exec/writeFile/readFile`**，路径统一经 `resolveWorkspacePath` 限制在 `/workspace`。`grep` 优先 `rg`，镜像里没有就回退 `grep -rn`。 |
| `src/sandbox/docker.ts` | 无（FinalCheck 用本机进程 / Windows ACL 沙箱） | 按 CONTRACTS §9 新写：`docker run -d` + `docker exec` + `docker rm -f`，按 profile 限内存/CPU，非 root exec，超时 exitCode=-1，容量不足抛 `SandboxCapacityError`。 |
| `src/test-support/fakes.ts`、`scripts/mock-llm-gateway.mjs` | `scripts/sim/gateway.mjs`、`tests/agent-service.test.mjs` | 假 LLM 的有序回复队列 + SSE 拟真（tool_calls 拆两个 chunk）、内存沙箱；另有一个可独立启动的假网关用于 `run-once` 全链路。 |

## 本地跑一次

```bash
cp .env.example .env         # 填 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
docker pull node:22-bookworm # SANDBOX_IMAGE 默认就是它
npm run -w worker run-once -- "做一个番茄钟网页"
```

没有真实 key 时，可以先用本地假网关验证链路（真 HTTP + 真 SSE + 真 Docker + 真工具）：

```bash
node worker/scripts/mock-llm-gateway.mjs &
LLM_BASE_URL=http://127.0.0.1:8799/v1 LLM_API_KEY=mock LLM_MODEL=mock \
  npm run -w worker run-once -- "做一个番茄钟网页"
```

## 测试

```bash
npm test                          # 单元测试（假 LLM + 内存沙箱，CI 跑这个）
SANDBOX_INT_TEST=1 npm run -w worker test:int   # 集成测试：要 Docker，真建容器
```

集成测试覆盖：沙箱 create/exec/超时/destroy 不残留、容量上限、6 个工具在真容器里的行为、
agent 在正常完成 / 工具失败 / 超时 / 模型抛错四种路径下沙箱都被删除。

### 集成测试偶发失败？先对比宿主机与容器的 UTC

`lifecycle.int.test.ts` 偶发 `expected 'retry' to be 'aborted'/'done'` 时，多半不是代码问题，
而是**容器时钟和真实 UTC 不一致**：本地 RustFS 做 SigV4 校验时回
`403 RequestTimeTooSkewed: request time is too far from server time`，
worker 把这一次 403 当成普通失败就走了 retry。

先对比一下：

```bash
date -u                                    # 宿主机真实 UTC
docker exec fcloud-dev-s3-1 date -u        # 容器认为的 UTC（应基本一致）
```

相差几分钟以上就到这一步。注意**重启 Docker Desktop 不一定能纠正**：本机实测过
（VM 刚启动、uptime 只有 72 秒时偏差就已是恒定的约 7 小时 41 分，重启前后都是这个值），
说明它不是「运行久了漂移」，而是 VM 一开始就把时间设错了。确认属实后按自己的环境处理
（校准宿主机时间 / 换 Docker 后端 / 接受它并依赖下面的兜底）。

对象存储层的 `retryOnClockSkew()` 是兜底：它只在对象存储层吃掉这个错误码，
让任务不至于因为一次 403 就走重试。**它不能替代修环境**——时钟一直不对，其他依赖时间的组件同样会出问题。

## 沙箱驱动

| `SANDBOX_DRIVER` | 用途 | 说明 |
|---|---|---|
| `docker`（默认） | 本地开发 | 每个任务一个 `docker run` 容器，worker 要能访问宿主机 docker |
| `k8s` | 线上 | 每个任务一个 Pod（`fcloud-sandbox` 命名空间），需要 SA token + `SANDBOX_IMAGE` |

选择逻辑在 `src/sandbox/index.ts`（`createSandboxDriverFromEnv`），非法值直接抛错。
离线环境里 `SANDBOX_DRIVER=k8s` 还要求 `SANDBOX_K8S_SERVER` + `SANDBOX_K8S_TOKEN_FILE`。

## 生产镜像

```bash
docker build -f worker/Dockerfile -t fcloud-worker .
docker run --rm --read-only --tmpfs /tmp --user 1000:1000 fcloud-worker
```

多阶段构建：build 阶段用 `tsup` 把 worker 和 `@fcloud/shared` 一起打包成
`worker/dist/*.js`，运行阶段只有 `node worker/dist/main.js` + 生产依赖
（没有 tsx / tsup / docker CLI / typescript，也不需要 shared 源码）。
构建时还会断言这几个包不在生产镜像里。
不需要在镜像里跑 `npm install`，启动也不联网。

**缺配置时的行为**（issue #16）：

| 缺什么 | 行为 |
|---|---|
| `MYSQL_URL` / `REDIS_URL` / `AMQP_URL` / `S3_*` / 非法 `SANDBOX_DRIVER` | 打一行清楚的中文错误 + 变量名清单，退出码 2（部署错误，重启没用） |
| `LLM_BASE_URL` / `LLM_API_KEY` | **正常启动、声明队列、不领任务**，每分钟打一行提示，进程不退出 |

后者是为了线上 `fcloud-llm` Secret 还没建时不要 CrashLoop——重启解决不了缺 Secret，
只会把日志刷满。建好 Secret 后重启 Pod 即恢复。
