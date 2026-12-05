# web 镜像：构建 Vite 产物，用非 root 的 nginx 提供静态文件。
# 构建（仓库根执行）：docker build -f web/Dockerfile -t fcloud-web .
# 线上：宿主机 nginx 把 /api/* 转给 api，其余路径转给这里（见 nginx/fcloud.conf）。
#
# 注意：这里**只 COPY web 和 packages/shared**，没有 api 源码。
# 所以 `npm run -w web build` 必须只类型检查应用代码（web/tsconfig.app.json = src + vite.config.ts）；
# 完整 web/tsconfig.json（含 e2e）留给 CI 的 typecheck —— e2e/seed.ts 会 import api/src/users.js，
# 那是**测试**用的跨包引用，不该出现在镜像里（曾经把 build 指向完整 tsconfig，镜像构建因此失败）。
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json ./api/
COPY packages/shared/package.json ./packages/shared/
COPY worker/package.json ./worker/
COPY web/package.json ./web/
RUN npm ci
COPY tsconfig.base.json ./
COPY packages/shared/src ./packages/shared/src
COPY web ./web
RUN npm run -w web build

FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY web/deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 8080
