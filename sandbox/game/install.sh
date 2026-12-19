#!/usr/bin/env bash
# 把 Phaser 3.90 与 ZzFX 的单文件版本放进 /opt/fcloud-game（**构建期**执行，运行期零外网、零 npm install）。
#
# 为什么只留单文件：产物挂在 <FILES_BASE_URL>/<taskId>/ 这样的普通静态子路径下，用户机器上离线打开也要能玩。
# 带 node_modules 或 CDN 链接的游戏会白屏。phaser 整包解包 22MB，真正要的只有 dist/phaser.min.js（1.2MB）。
#
# 许可：两者都是 MIT（构建期逐个核对 LICENSE 原文），不含 GPL / AGPL / CC BY-NC。
# 参考调研：docs/research/2026-12-19-open-source-ecosystem-survey.md 模块 2。
set -euo pipefail

VENDOR=/opt/fcloud-game
SRC=/opt/fcloud-game-src

cd "$SRC"

# 1) 许可证核对：必须是 MIT，且不能出现 copyleft / 非商用条款，否则让构建失败。
#    只查「文件存在」不够：换版本时许可证可能变，这一条把许可要求钉死在构建期。
check_mit() {
  local pkg=$1 file=$2
  [ -f "$file" ] || { echo "缺少 $pkg 的许可证文件：$file" >&2; exit 1; }
  grep -qi "MIT License" "$file" || { echo "$pkg 不是 MIT 许可证：$file" >&2; exit 1; }
  if grep -Eqi "GNU (AFFERO )?GENERAL PUBLIC LICENSE|AGPL|CC BY-NC|NonCommercial|ShareAlike" "$file"; then
    echo "$pkg 的许可证里出现 copyleft / 非商用条款（禁止引入）：$file" >&2
    exit 1
  fi
  echo "OK license $pkg = MIT"
}

check_mit phaser node_modules/phaser/LICENSE.md
check_mit zzfx node_modules/zzfx/LICENSE

# 2) 只拷单文件 + 许可证原文（产物里附带许可证是 MIT 的分发要求）。
install -m 0644 node_modules/phaser/dist/phaser.min.js "$VENDOR/phaser.min.js"
install -m 0644 node_modules/zzfx/ZzFXMicro.min.js "$VENDOR/zzfx.min.js"
install -m 0644 node_modules/phaser/LICENSE.md "$VENDOR/LICENSE-phaser.md"
install -m 0644 node_modules/zzfx/LICENSE "$VENDOR/LICENSE-zzfx.md"

# 3) 语法有效性：node --check 解析不过就让构建失败（半截文件 / 被截断的下载会在这里暴露）。
for f in phaser.min.js zzfx.min.js; do
  node --check "$VENDOR/$f" >/dev/null 2>&1 \
    || { echo "语法无效：$VENDOR/$f" >&2; exit 1; }
  echo "OK syntax $f $(wc -c < "$VENDOR/$f") bytes"
done

# 4) 版本指纹：把实际装进去的版本写进 VERSIONS.json，worker / 提示词 / 后续排查都能核对是同一版。
node -e '
const fs = require("fs");
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8")).version;
const v = { phaser: read("node_modules/phaser/package.json"), zzfx: read("node_modules/zzfx/package.json") };
fs.writeFileSync("'"$VENDOR"'/VERSIONS.json", JSON.stringify(v, null, 2) + "\n");
console.log("OK VERSIONS.json " + JSON.stringify(v));
'

# 5) 真跑一次：只查文件存在发现不了「文件是坏的」。用镜像里的 Chromium 打开 selftest.html，
#    页面把每个 API 的探测结果写进 #out，--dump-dom 取回来，出现 "fails":0 才算通过。
chromium --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage \
  --virtual-time-budget=5000 --dump-dom "file://$VENDOR/selftest.html" 2>/dev/null \
  | grep -q '"fails":0' \
  || { echo "游戏运行库冒烟测试失败：Phaser / zzfx 在无头 Chromium 里没跑起来" >&2; exit 1; }
echo "OK runtime smoke test (headless chromium)"

rm -rf "$SRC"
chmod -R a+rX "$VENDOR"
