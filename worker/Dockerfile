# worker 生产镜像（issue #16）。
#
# 构建（仓库根执行）：
#   docker build -f worker/Dockerfile -t fcloud-worker .
#
# 与 api/Dockerfile 同样的三段式：manifests（铺清单，缓存依赖层）→ build（打包）
# → runtime（只有编译产物 + 生产依赖，node 直接跑 JS）。
#
# 为什么不用 tsx：tsx 是 devDependency，`--omit=dev` 之后不在镜像里，
# `npx tsx` 会在启动时联网下载；线上 Pod 是只读根文件系统，下载也写不进去。
# 这里改成 build 阶段用 tsup 打成 JS，运行阶段 `node worker/dist/main.js`。
#
# 为什么不装 docker CLI：线上 SANDBOX_DRIVER=k8s，走 k8s API 建沙箱 Pod，用不到；
# 本地开发是宿主机 `npm run dev` + Docker 驱动，也不需要镜像里有 CLI。
FROM node:22-bookworm-slim AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json ./api/
COPY packages/shared/package.json ./packages/shared/
COPY packages/web-tools/package.json ./packages/web-tools/
COPY worker/package.json ./worker/
COPY web/package.json ./web/

FROM manifests AS build
RUN npm ci
COPY tsconfig.base.json ./
COPY packages/shared/src ./packages/shared/src
COPY packages/web-tools/src ./packages/web-tools/src
COPY worker/tsconfig.json worker/tsup.config.ts ./worker/
COPY worker/src ./worker/src
# tsup 把 @fcloud/shared 一起打包进 worker/dist，所以运行阶段不再需要 shared
# （api 也是这么做的）。这样就不必在镜像里改写 packages/shared 的 exports——
# 审查意见指出的那个脆弱点整个消失了。
RUN npm run -w worker build

FROM manifests AS runtime
ENV NODE_ENV=production
# issue #120：用 tini 做 PID 1，node 变成 PID 2。
#
# 为什么：Linux 对 **PID 1 不执行信号的默认动作**，而 `process.on('SIGTERM')` 要等
# main.ts 模块加载到最后一行才注册。线上 rollout 时新 Pod 刚 Started 就被 Killing，
# 那一刻的 SIGTERM 被直接忽略 —— 进程活着、没有消费者，Pod 卡在 Terminating 330 秒。
# 有了 tini，SIGTERM 先到 tini 再转发给 node（PID 2），**没注册 handler 的进程走默认动作立即退出**，
# 启动多慢都不会漏掉信号；tini 同时负责回收僵尸进程（它是 subreaper）。
#
# 为什么不用 k8s 的 preStop（sleep 5）兜：那只是把窗口推迟几秒，
# 启动慢一点（冷盘、慢镜像、节点抖动）照样漏；而且每次正常终止都要多等 5 秒，rollout 更慢。
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/*
# 只装 worker 自己的生产依赖（不会带 tsx / typescript / vitest / tsup）。
# 不加 `|| npm ci` 兜底——第一条失败就该让构建失败，而不是静默装全部依赖。
RUN npm ci --omit=dev --workspace worker --include-workspace-root=false \
    && npm cache clean --force
COPY --from=build /app/worker/dist ./worker/dist
# 镜像里确实没有 tsx、没有 tsup、也没有 shared 源码；这条断言让构建失败早于线上。
RUN node -e "for (const m of ['tsx','tsup','typescript']) { try { require.resolve(m); console.error('不该出现在生产镜像里: '+m); process.exit(1); } catch {} }" \
    && node --input-type=module -e "import('./worker/dist/index.js').then(m => { if (Object.keys(m).length === 0) throw new Error('worker/dist/index.js 是空模块'); })"
USER node
# 入口进程本身无状态；任务状态在 MySQL，产物在 S3，临时文件只在沙箱里。
# ENTRYPOINT 只加 tini，CMD 保持原样：拿到 PID 1 的信号语义，又不改变进程参数。
ENTRYPOINT ["tini", "--"]
CMD ["node", "worker/dist/main.js"]
