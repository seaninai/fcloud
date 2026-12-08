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
COPY api/tsconfig.json api/tsup.config.ts ./api/
COPY api/src ./api/src
COPY packages/shared/src ./packages/shared/src
COPY packages/web-tools/src ./packages/web-tools/src
RUN npm run -w api build

FROM manifests AS runtime
ENV NODE_ENV=production
# issue #120：tini 做 PID 1，理由与 worker/Dockerfile 相同 ——
# Linux 对 PID 1 不执行信号默认动作，而 `process.on('SIGTERM')`（api/src/index.ts 末尾）
# 要等模块加载完才注册；启动瞬间收到的 SIGTERM 会被忽略，Pod 卡在 Terminating 直到宽限期结束。
# tini 把信号转发给 node（PID 2），没注册 handler 时按默认动作立即退出。
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/*
RUN npm ci --omit=dev --workspace api \
    && npm pkg set --workspace api scripts.migrate="node dist/migrate.js" scripts.create-admin="node dist/create-admin.js" \
    && npm cache clean --force
COPY --from=build /app/api/dist ./api/dist
COPY db/migrations ./db/migrations
USER node
EXPOSE 8000
ENTRYPOINT ["tini", "--"]
CMD ["node", "api/dist/index.js"]
