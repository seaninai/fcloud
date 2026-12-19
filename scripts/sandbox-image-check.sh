#!/usr/bin/env bash
# 沙箱镜像自检：worker 在沙箱里真正依赖的可执行文件、字体、Remotion 预装必须都在。
#
# 为什么需要（issue）：sandbox/Dockerfile 的 apt 重试循环在「三轮全失败」时仍以 0 退出，
# 会构建出一个没有 chromium / ffmpeg 的镜像；Dockerfile 里已经加了 command -v 断言，
# 这个脚本再以**镜像默认用户（10001）**跑一遍，覆盖 PATH / 权限 / 动态库加载的问题。
#
# 用法: bash scripts/sandbox-image-check.sh <image>
# 只读：docker run --rm，不修改镜像、不留容器。
set -euo pipefail

image=${1:?用法: bash scripts/sandbox-image-check.sh <image>}
echo "检查沙箱镜像：$image"

docker run --rm --entrypoint sh "$image" -c '
  set -eu
  missing=0

  # apt 安装的可执行文件（与 sandbox/Dockerfile 的断言清单保持一致）
  for bin in node npm npx git rg jq curl tar gzip xz unzip chromium ffmpeg ffprobe \
             soffice pdftoppm pdfinfo pdffonts pdftotext fc-list; do
    if path=$(command -v "$bin" 2>/dev/null); then
      echo "OK   $bin -> $path"
    else
      echo "MISS $bin" >&2
      missing=1
    fi
  done

  # 中文字体：截图验收与 Office 转 PDF 都依赖它
  if fc-list :lang=zh | head -n 1 | grep -q .; then
    echo "OK   中文字体（fc-list :lang=zh 非空）"
  else
    echo "MISS 中文字体（fc-list :lang=zh 为空）" >&2
    missing=1
  fi

  # Remotion CLI：视频任务预装在 /opt/remotion
  if [ -x /opt/remotion/node_modules/.bin/remotion ]; then
    echo "OK   /opt/remotion/node_modules/.bin/remotion"
  else
    echo "MISS /opt/remotion/node_modules/.bin/remotion" >&2
    missing=1
  fi

  # slides：pptxgenjs helper + LibreOffice Impress 必须能真的生成/转换一份 pptx。
  # 只查文件存在发现不了「没有 Impress 时 soffice 仍退出 0、却不出 PDF」。
  tmp=$(mktemp -d)
  mkdir -p /workspace/dist
  cat > "$tmp/spec.json" <<JSON
{"title":"沙箱自检","slides":[{"title":"封面","subtitle":"fcloud"},{"title":"要点","bullets":["中文显示正常","表格与图表可用"]}]}
JSON
  if [ -f /opt/pptx/build.mjs ] && node /opt/pptx/build.mjs "$tmp/spec.json" "/workspace/dist/smoke.pptx" >/dev/null 2>&1; then
    echo "OK   pptxgenjs helper 生成 pptx"
  else
    echo "MISS pptxgenjs helper 无法生成 pptx" >&2
    missing=1
  fi
  if [ -s /workspace/dist/smoke.pptx ]; then
    soffice --headless --norestore --nolockcheck -env:UserInstallation="file://$tmp/profile" \
      --convert-to pdf:impress_pdf_Export --outdir "$tmp" /workspace/dist/smoke.pptx >/dev/null 2>&1 || true
    if [ -s "$tmp/smoke.pdf" ] && pdfinfo "$tmp/smoke.pdf" | grep -q "Pages:[[:space:]]*2"; then
      echo "OK   LibreOffice Impress 转 pptx → 2 页 PDF"
    else
      echo "MISS LibreOffice Impress 不能把 pptx 转成 PDF（或页数不对）" >&2
      missing=1
    fi
    if [ -s "$tmp/smoke.pdf" ] && pdffonts "$tmp/smoke.pdf" | grep -qi "Noto.*CJK"; then
      echo "OK   PDF 嵌入 Noto CJK 字体"
    else
      echo "MISS PDF 没有嵌入 Noto CJK 字体" >&2
      missing=1
    fi
  fi
  rm -rf "$tmp" /workspace/dist/smoke.pptx

  # xlsx：exceljs helper 生成带公式/合计/图表的表格，LibreOffice Calc 必须能转成 PDF 并算出数值。
  # 只看 /opt/xlsx 目录存在发现不了「图表 OOXML 注入失败」或「公式没有缓存值」。
  xlsx_tmp=$(mktemp -d)
  cat > "$xlsx_tmp/spec.json" <<JSON
{"sheets":[
 {"name":"Detail","columns":[{"header":"项目"},{"header":"金额","format":"currency"},{"header":"数量","format":"int"}],"rows":[["A",1200,3],["B",800,5]],"totals":{"label":"合计","formulas":{"金额":"=SUM({金额})","数量":"=SUM({数量})"}}},
 {"name":"Summary","columns":[{"header":"项目"},{"header":"金额","format":"currency","formula":"=SUMIF(Detail!\$A\$2:\$A\$3,\$A{row},Detail!\$B\$2:\$B\$3)"}],"rows":[["A",null],["B",null]]}
],"charts":[{"sheet":"Summary","type":"bar","title":"汇总","categories":"A{first}:A{last}","series":[{"name":"金额","values":"B{first}:B{last}"}],"anchor":"D2"}]}
JSON
  if [ -f /opt/xlsx/build.mjs ] && node /opt/xlsx/build.mjs "$xlsx_tmp/spec.json" "/workspace/dist/smoke.xlsx" >/dev/null 2>&1; then
    echo "OK   exceljs helper 生成 xlsx"
  else
    echo "MISS exceljs helper 无法生成 xlsx" >&2
    missing=1
  fi
  if [ -s /workspace/dist/smoke.xlsx ] && unzip -Z1 /workspace/dist/smoke.xlsx | grep -qx "xl/charts/chart1.xml"; then
    echo "OK   xlsx 内含图表 OOXML"
  else
    echo "MISS xlsx 没有图表部件" >&2
    missing=1
  fi
  if [ -s /workspace/dist/smoke.xlsx ]; then
    soffice --headless --norestore --nolockcheck -env:UserInstallation="file://$xlsx_tmp/profile" \
      --convert-to pdf --outdir "$xlsx_tmp" /workspace/dist/smoke.xlsx >/dev/null 2>&1 || true
    if [ -s "$xlsx_tmp/smoke.pdf" ] && pdfinfo "$xlsx_tmp/smoke.pdf" | grep -q "Pages:"; then
      echo "OK   LibreOffice Calc 转 xlsx → PDF"
      if pdftotext "$xlsx_tmp/smoke.pdf" - | grep -q "1,200"; then
        echo "OK   xlsx 公式已计算（1,200）"
      else
        echo "MISS xlsx 公式没有算出值" >&2
        missing=1
      fi
      if pdftotext "$xlsx_tmp/smoke.pdf" - | grep -Eq "#(REF!|DIV/0!|VALUE!|NAME\?|N/A)"; then
        echo "MISS xlsx 转 PDF 后仍有公式错误值" >&2
        missing=1
      else
        echo "OK   xlsx 没有公式错误值"
      fi
    else
      echo "MISS LibreOffice Calc 不能把 xlsx 转成 PDF" >&2
      missing=1
    fi
  fi
  rm -rf "$xlsx_tmp" /workspace/dist/smoke.xlsx

  # 网页游戏运行时：phaser.min.js / zzfx.min.js / 速查卡必须都在，且语法有效。
  # 这三样缺失时网页游戏任务会退回「裸 Canvas 色块」，所以按 worker 真实用到的路径逐个断言。
  for f in /opt/fcloud-game/phaser.min.js /opt/fcloud-game/zzfx.min.js /opt/fcloud-game/PHASER_CHEATSHEET.md; do
    if [ -f "$f" ]; then
      echo "OK   $f ($(wc -c < "$f") bytes)"
    else
      echo "MISS $f" >&2
      missing=1
    fi
  done
  for f in /opt/fcloud-game/phaser.min.js /opt/fcloud-game/zzfx.min.js; do
    if [ -f "$f" ] && node --check "$f" >/dev/null 2>&1; then
      echo "OK   语法有效 $f"
    else
      echo "MISS 语法无效 $f" >&2
      missing=1
    fi
  done
  # 速查卡不能退化：有起始标题 + 覆盖玩法骨架 + 在 150 行以内（提示词里承诺「≤150 行」）
  if [ -f /opt/fcloud-game/PHASER_CHEATSHEET.md ] \
     && head -n 1 /opt/fcloud-game/PHASER_CHEATSHEET.md | grep -q "# Phaser 3.90" \
     && grep -q "generateTexture" /opt/fcloud-game/PHASER_CHEATSHEET.md \
     && grep -q "zzfx" /opt/fcloud-game/PHASER_CHEATSHEET.md \
     && [ "$(wc -l < /opt/fcloud-game/PHASER_CHEATSHEET.md)" -le 150 ]; then
    echo "OK   速查卡内容与行数（$(wc -l < /opt/fcloud-game/PHASER_CHEATSHEET.md) 行）"
  else
    echo "MISS 速查卡内容不对或超过 150 行" >&2
    missing=1
  fi
  # 真跑一次运行库（headless Chromium），只查文件存在发现不了「文件是坏的」
  # 注意：默认用户 10001 下 Chromium crashpad/profile 需落在可写的 /tmp 目录
  game_tmp=$(mktemp -d /tmp/fc-game-smoke.XXXXXX)
  game_dom=$(HOME="$game_tmp" XDG_CONFIG_HOME="$game_tmp" XDG_CACHE_HOME="$game_tmp" \
    chromium --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage \
      --no-first-run --disable-crash-reporter --user-data-dir="$game_tmp/profile" \
      --virtual-time-budget=5000 --dump-dom "file:///opt/fcloud-game/selftest.html" 2>"$game_tmp/err.log" || true)
  if printf '%s' "$game_dom" | grep -q '"fails":0'; then
    echo "OK   phaser/zzfx 在无头 Chromium 里跑通（selftest fails=0）"
  else
    echo "MISS phaser/zzfx 冒烟测试失败" >&2
    printf '%s\n' "$game_dom" | grep -o '{[^}]*"fails"[^}]*}' >&2 || true
    tail -n 20 "$game_tmp/err.log" >&2 || true
    missing=1
  fi
  rm -rf "$game_tmp"

  # 关键二进制真的能加载（只看文件存在发现不了半装的动态库）
  if [ "$missing" -eq 0 ]; then
    node --version
    chromium --version
    ffmpeg -version | head -n 1
  fi

  exit "$missing"
'
