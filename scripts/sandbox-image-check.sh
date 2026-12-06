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

  # 关键二进制真的能加载（只看文件存在发现不了半装的动态库）
  if [ "$missing" -eq 0 ]; then
    node --version
    chromium --version
    ffmpeg -version | head -n 1
  fi

  exit "$missing"
'
