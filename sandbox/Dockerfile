# fcloud 沙箱镜像：agent 在这里写代码、构建、自检。
# 不含任何密钥；以非 root 用户运行；工作目录 /workspace（由 k8s emptyDir 挂载）。
#
# 内容：Node 22 + npm、git、ripgrep、Chromium（无头截图/验收）、ffmpeg（视频）、中文字体，
#      LibreOffice（docx / xlsx / pptx 验收时转 PDF 出预览图）+ poppler-utils（pdftoppm/pdffonts），
#      pptxgenjs（slides 任务生成真实 .pptx，预装在 /opt/pptx）。
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
# 3.24：LibreOffice 用 bookworm-backports 的 25.2（bookworm 自带 7.4）。
# 7.4 把页脚内容控件（w:sdt）里的页码域显示成「PAGE \* MERGEFORMAT2」源码，Word 实验报告模板常见；
# 25.2 实测正常显示页码。只有 LibreOffice 走 backports，其它包不变。
RUN echo "deb http://deb.debian.org/debian bookworm-backports main" > /etc/apt/sources.list.d/bookworm-backports.list
# 循环重试：本机与 CI 到 deb.debian.org 都出现过单包 500 / unexpected EOF
# （实测 coinor-libclp1 失败一次，整层就得重来）。--fix-missing 先跳过坏包，
# 再 update 重拉，最多 3 轮。
RUN for attempt in 1 2 3; do \
      apt-get update \
      && apt-get install -y --no-install-recommends --fix-missing \
           ca-certificates curl git ripgrep tar gzip xz-utils unzip jq procps \
           chromium fonts-noto-cjk fonts-noto-color-emoji \
           ffmpeg poppler-utils \
      && apt-get install -y --no-install-recommends --fix-missing -t bookworm-backports \
           libreoffice-writer libreoffice-calc libreoffice-impress \
      && rm -rf /var/lib/apt/lists/* \
      && break \
      || { echo "apt 第 $attempt 轮失败，重试"; rm -rf /var/lib/apt/lists/*; }; \
    done

# 断言 apt 真的装上了必需的可执行文件。
# 为什么需要：上面重试循环的 `||` 分支最后一条命令是 `rm`，三轮全部失败时循环仍以 0 退出，
# 构建会「成功」产出一个没有 chromium / ffmpeg 的镜像（本机实测发生过，直到线上任务报错才发现）。
# 缺任何一个都让构建在这里失败，而不是把坏镜像推上去。字体同理（截图 / Office 转 PDF 依赖）。
RUN set -eu; \
    for bin in node npm npx git rg jq curl tar gzip xz unzip chromium ffmpeg ffprobe \
               soffice pdftoppm fc-list; do \
      command -v "$bin" >/dev/null 2>&1 \
        || { echo "沙箱镜像缺少必需的可执行文件：$bin" >&2; exit 1; }; \
      echo "OK $bin -> $(command -v "$bin")"; \
    done; \
    soffice --version | grep -Eq "LibreOffice (2[5-9]|[3-9][0-9])\." \
      || { echo "LibreOffice 版本太旧（需要 25.x 以上，见上面 backports 的说明）：$(soffice --version)" >&2; exit 1; }; \
    fc-list :lang=zh | head -n 1 | grep -q . \
      || { echo "沙箱镜像缺少中文字体（fc-list :lang=zh 为空）" >&2; exit 1; }

# writer + calc + impress（Impress 会带 Draw）：
#   - docx / xlsx：Writer / Calc 转 PDF 出预览；
#   - slides：Impress 把 pptx 全页转 PDF，再做页数 / 空白页 / 字体验收。
# 不装整套 LibreOffice（Base 等）。冷启动：soffice 首次调用要初始化用户 profile（约 3~6s），
# 之后每次转换 2~5s。

# 无头浏览器：用系统 Chromium，不让 Playwright / Puppeteer 再下载一份
ENV CHROME_PATH=/usr/bin/chromium \
    PUPPETEER_SKIP_DOWNLOAD=1 \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# 固定 UID 10001，和 k8s Pod 的 runAsUser 一致；node 镜像自带的 node(1000) 保留不用
RUN groupadd -g 10001 sandbox \
 && useradd -u 10001 -g 10001 -m -d /home/sandbox -s /bin/bash sandbox \
 && mkdir -p /workspace && chown 10001:10001 /workspace

# 视频任务的 Remotion 依赖预装在 /opt/remotion（版本钉死在 sandbox/remotion/package.json）。
# 现场 npm i 实测 5 分钟以上；agent 按 VIDEO_SYSTEM_PROMPT 把 node_modules 软链接进工程即可。
# 渲染用系统 Chromium（--browser-executable），不让 Remotion 再下载 chrome-headless-shell。
# 归 10001 所有：webpack 打包缓存会写进 node_modules/.cache。
COPY remotion/package.json /opt/remotion/package.json
RUN cd /opt/remotion \
 && npm install --no-audit --no-fund \
 && test -x node_modules/.bin/remotion \
 && npm cache clean --force \
 && chown -R 10001:10001 /opt/remotion
COPY remotion/starters/ /opt/remotion/starters/

# slides 任务的 pptxgenjs 预装在 /opt/pptx（版本钉死在 sandbox/pptx/package.json）。
# 现场 npm i 在旧镜像里会因 /home/sandbox/.npm 权限 EACCES；预装 + 把 npm cache 指到 /tmp
# 让 docx 的现场安装也能稳定工作。helper 与 node_modules 同目录，ESM 解析不依赖 NODE_PATH。
COPY pptx/package.json /opt/pptx/package.json
RUN cd /opt/pptx \
 && npm install --no-audit --no-fund \
 && test -f node_modules/pptxgenjs/package.json \
 && npm cache clean --force \
 && chown -R 10001:10001 /opt/pptx
COPY pptx/build.mjs /opt/pptx/build.mjs

# xlsx 任务的 exceljs + 图表注入预装在 /opt/xlsx（版本钉死在 sandbox/xlsx/package.json）。
# exceljs 本身没有图表 API，helper 自己补 OOXML；预装是为了不让每个任务都现场 npm i exceljs。
COPY xlsx/package.json /opt/xlsx/package.json
RUN cd /opt/xlsx \
 && npm install --no-audit --no-fund \
 && test -f node_modules/exceljs/package.json \
 && test -f node_modules/jszip/package.json \
 && npm cache clean --force \
 && chown -R 10001:10001 /opt/xlsx
COPY xlsx/build.mjs /opt/xlsx/build.mjs
# 3.11.0 照模板做：读格式 / 渲染页面图 / 在原文件上原地修改 / 和模板对比（docx、pptx、xlsx、pdf）。
# worker 放入上传文件后调用 prepare；构建时跑自检（含渲染），工具坏了直接构建失败。
COPY office/package.json /opt/office/package.json
RUN cd /opt/office \
 && npm install --no-audit --no-fund \
 && test -f node_modules/jszip/package.json \
 && test -f node_modules/@xmldom/xmldom/package.json \
 && npm cache clean --force
COPY office/template.mjs office/selftest.mjs /opt/office/
COPY office/fixtures/ /opt/office/fixtures/
RUN node /opt/office/selftest.mjs --render \
 && rm -rf /tmp/fc-office-* \
 && chown -R 10001:10001 /opt/office

USER 10001:10001
WORKDIR /workspace
ENV HOME=/home/sandbox \
    NPM_CONFIG_CACHE=/tmp/npm-cache \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

# 默认常驻，命令一律由 worker 通过 exec 发进来
CMD ["sleep", "infinity"]
