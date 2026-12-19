# fcloud 沙箱镜像：agent 在这里写代码、构建、自检。
# 不含任何密钥；以非 root 用户运行；工作目录 /workspace（由 k8s emptyDir 挂载）。
#
# 内容：Node 22 + npm、git、ripgrep、Chromium（无头截图/验收）、ffmpeg（视频）、中文字体，
#      LibreOffice（docx / xlsx / pptx 验收时转 PDF 出预览图）+ poppler-utils（pdftoppm/pdffonts），
#      pptxgenjs（slides 任务生成真实 .pptx，预装在 /opt/pptx），
#      Phaser 3.90 + ZzFX（网页游戏运行时，MIT 单文件，预装在 /opt/fcloud-game）。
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
           python3 python3-numpy python3-pandas python3-matplotlib python3-pil python3-openpyxl \
      && apt-get install -y --no-install-recommends --fix-missing -t bookworm-backports \
           libreoffice-writer libreoffice-calc libreoffice-impress \
      && rm -rf /var/lib/apt/lists/* \
      && break \
      || { echo "apt 第 $attempt 轮失败，重试"; rm -rf /var/lib/apt/lists/*; }; \
    done

# Python（3.24.2）：数据分析 + 出图。
# 用 apt 装而不用 pip：Debian 自带 python3 的 PEP 668 会拒装到系统环境（externally-managed-environment），
# 绕过它要么 --break-system-packages、要么建 venv，两者都会让版本漂移；apt 的包和 python3 同一版仓库，
# 每次构建拿到的版本可复现。
# 中文字体：matplotlib 默认字体不含 CJK，图里的中文会变成方框（Glyph missing）。
# 镜像里已有的中文字体是 fonts-noto-cjk（Noto Sans CJK SC），直接设成首选；
# 注意：Noto CJK 是 .ttc 字体集，matplotlib 3.6 只读集合里的第一个字体，名字是「Noto Sans CJK JP」（同样含全部汉字），所以候选里两个都写。
# axes.unicode_minus=False 让负号用 ASCII 减号（默认的 U+2212 在多数 CJK 字体里缺字形）。
# MPLCONFIGDIR 指到 /tmp：matplotlib 首次导入会写字体缓存，容器里是 UID 10001 非 root，
# 写 $HOME/.config/matplotlib 在只读 / 受限 home 上会失败并回退到每次重建缓存（很慢，还刷警告）。
# 写在 /etc（XDG 全局位置之一，位于 site-packages 之前）而不是用户目录，所有进程都生效。
RUN printf '%s\n' \
      "backend: Agg" \
      "font.family: sans-serif" \
      "font.sans-serif: Noto Sans CJK SC, Noto Sans CJK JP, WenQuanYi Zen Hei, DejaVu Sans, sans-serif" \
      "axes.unicode_minus: False" \
      > /etc/matplotlibrc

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

# 3.24.2：Python 数据分析 / 出图的构建断言。
# 为什么要在构建时跑：apt 的重试循环会把失败吞成 0 退出（同上），少装一个 python 包不会报错，
# 要等线上任务里 import 失败才发现。这里逐个 import，缺一个就让构建失败。
# 中文图单独画一张：只 import matplotlib 发现不了「字体没配好 / 缓存目录不可写」，
# 必须真渲染一次，并确认 stderr 里没有 Glyph missing（有就说明中文会显示成方框）。
RUN set -eu; \
    for mod in numpy pandas matplotlib PIL openpyxl; do \
      python3 -c "import $mod; print('OK $mod', getattr($mod, '__version__', ''))" \
        || { echo "沙箱镜像缺少 Python 包：$mod" >&2; exit 1; }; \
    done; \
    printf '%s\n' \
      'import matplotlib' \
      'matplotlib.use("Agg")' \
      'import matplotlib.pyplot as plt' \
      'from matplotlib import font_manager' \
      'names = {f.name for f in font_manager.fontManager.ttflist}' \
      'assert any(n.startswith("Noto Sans CJK") for n in names), "Noto Sans CJK not found by matplotlib"' \
      'fig, ax = plt.subplots(figsize=(4, 2.5))' \
      'ax.plot([1, 2, 3], [2, -1, 3], label="销售额")' \
      'ax.set_title("中文标题测试：季度销售额")' \
      'ax.set_xlabel("月份"); ax.set_ylabel("金额（万元）"); ax.legend()' \
      'fig.tight_layout(); fig.savefig("/tmp/mpl-cjk-check.png", dpi=100)' \
      > /tmp/mpl-cjk-check.py; \
    MATPLOTLIBRC=/etc/matplotlibrc MPLCONFIGDIR=/tmp/mpl-check python3 /tmp/mpl-cjk-check.py 2>/tmp/mpl-cjk-check.err \
      || { cat /tmp/mpl-cjk-check.err >&2; exit 1; }; \
    test -s /tmp/mpl-cjk-check.png \
      || { echo "matplotlib 没能写出 PNG" >&2; exit 1; }; \
    if grep -qi "glyph" /tmp/mpl-cjk-check.err; then \
      echo "matplotlib 中文缺字形，检查 /etc/matplotlibrc 的 font.sans-serif" >&2; \
      cat /tmp/mpl-cjk-check.err >&2; exit 1; \
    fi; \
    rm -rf /tmp/mpl-cjk-check.* /tmp/mpl-check; \
    echo "OK python3 $(python3 --version) + matplotlib 中文渲染"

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

# 网页游戏运行时预装在 /opt/fcloud-game（版本钉死在 sandbox/game/package.json）。
# 只留 MIT 的单文件 phaser.min.js + zzfx.min.js（共 1.2MB）：agent 直接 cp 进 dist/，
# 零外网 CDN、零 npm install，产物在任何机器上离线都能玩。
# install.sh 在构建期做三件事：核对 LICENSE 是 MIT（出现 GPL/AGPL/CC BY-NC 直接失败）、
# node --check 语法有效、用无头 Chromium 真跑一次 selftest.html。
COPY game/package.json /opt/fcloud-game-src/package.json
COPY game/install.sh /opt/fcloud-game-src/install.sh
COPY game/selftest.html /opt/fcloud-game-src/selftest.html
RUN mkdir -p /opt/fcloud-game \
 && cd /opt/fcloud-game-src \
 && cp selftest.html /opt/fcloud-game/selftest.html \
 && npm install --no-audit --no-fund \
 && npm cache clean --force \
 && bash install.sh
# 速查卡单独拷（install.sh 不管它）：模型要读它，所以必须在最终镜像里且归 10001 所有。
COPY game/PHASER_CHEATSHEET.md /opt/fcloud-game/PHASER_CHEATSHEET.md
RUN chown -R 10001:10001 /opt/fcloud-game \
 && test -f /opt/fcloud-game/phaser.min.js \
 && test -f /opt/fcloud-game/zzfx.min.js \
 && test -f /opt/fcloud-game/PHASER_CHEATSHEET.md \
 && wc -l /opt/fcloud-game/PHASER_CHEATSHEET.md

USER 10001:10001
WORKDIR /workspace
ENV HOME=/home/sandbox \
    NPM_CONFIG_CACHE=/tmp/npm-cache \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    # 3.24.2：matplotlib 的字体缓存固定到 /tmp（非 root 用户；/tmp 是 emptyDir，必可写）
    MPLCONFIGDIR=/tmp/mpl \
    MATPLOTLIBRC=/etc/matplotlibrc \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

# 默认常驻，命令一律由 worker 通过 exec 发进来
CMD ["sleep", "infinity"]
