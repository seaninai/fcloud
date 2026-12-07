# 第三方内容与授权

## 从 FinalCheck 移植的代码

worker 的 agent 循环、文件工具、提示词（`worker/src/agent/`、`worker/src/tools/index.ts`）从 FinalCheck 移植，FinalCheck 使用 **Apache License 2.0**（https://github.com/seaninai/finalcheck）。`worker/src/tools/web-tools.ts` 的 web_fetch / web_search 也移植自其 `desktop/src/main/web-tools.mjs`，并按云端 worker 改成纯 Node fetch + SSRF 防护；原始版权归 FinalCheck 作者所有，许可证全文见其仓库 LICENSE。

## 模板设计规范（web/src/workbench/styles.ts）

风格描述改编自以下 MIT 授权仓库。原文由真实品牌官网反推而来；我们只保留抽象风格（色板、字体层级、组件与布局规则），去掉了品牌名与品牌专有元素，模板不以任何品牌名义呈现。

- rohitg00/awesome-claude-design — https://github.com/rohitg00/awesome-claude-design
- VoltAgent/awesome-design-md — https://github.com/VoltAgent/awesome-design-md

## 模板机制

「挑模板 → 提示词进输入框 → 替换 [变量]」的机制参考了 vibefather.ai。

## VibeFather 免费模板（web/src/workbench/templates.ts 置顶 8 个）

网页模板库置顶的 8 个模板（香水单品页、寿司 Omakase、3D 摄影走廊、Techno 酸性之夜、哥特教堂光之旅、雪景球玩具、黎明热气球、Y2K 铬色发售）参考了 VibeFather 的免费模板，许可证为 **CC BY-NC 4.0**：

- 来源：https://vibefather.ai/templates
- 各模板来源页：
  - 香水单品页 — https://vibefather.ai/templates/perfume-product-page
  - 寿司 Omakase — https://vibefather.ai/templates/sushi-omakase-restaurant-website
  - 3D 摄影走廊 — https://vibefather.ai/templates/3d-photo-gallery
  - Techno 酸性之夜 — https://vibefather.ai/templates/techno-club-night-event-page
  - 哥特教堂光之旅 — https://vibefather.ai/templates/3d-cathedral-light-tour
  - 雪景球玩具 — https://vibefather.ai/templates/snow-globe-toy
  - 黎明热气球 — https://vibefather.ai/templates/hot-air-balloon-rides-website
  - Y2K 铬色发售 — https://vibefather.ai/templates/y2k-chrome-fashion-drop-page
- 许可证：https://creativecommons.org/licenses/by-nc/4.0/
- 改动说明：提示词全部重写为中文；照片 / 3D 素材改为纯 CSS、SVG、Canvas 代码绘制（交付纯静态，不依赖构建链或外部 CDN）。
- 演示站：由本仓库自行实现的单文件静态页（`web/public/templates/<id>/index.html`），上传到对象存储 `sites` bucket 的 `tpl-<id>/`，卡片「看演示」指向 `https://fcloud-files.cncloud.uk/p/tpl-<id>/`；预览图也是这些演示站的真实截图。
- 商用限制：当前仓库未记录 VibeFather Pro 授权，按 CC BY-NC 4.0 仅可用于非商业展示；若 fcloud 作为商业产品分发这些模板，必须先取得 VibeFather Pro 授权（https://vibefather.ai/pricing）。演示源码属于 VibeFather Pro，本仓库没有复制。

## 沙箱运行时依赖

- `pptxgenjs`（MIT）— https://github.com/gitbrent/PptxGenJS
  用于 slides 任务在沙箱里生成真实 `.pptx`（`sandbox/pptx/build.mjs`）；镜像构建时从 npm 安装，
  许可证文件随包分发在 `/opt/pptx/node_modules/pptxgenjs/LICENSE`。
- `exceljs`（MIT）— https://github.com/exceljs/exceljs
  用于 xlsx 任务在沙箱里生成真实 `.xlsx`（`sandbox/xlsx/build.mjs`）；镜像构建时安装到 `/opt/xlsx`。
- `jszip`（MIT / GPLv3 双许可，本项目按 MIT 使用）— https://github.com/Stuk/jszip
  exceljs 的依赖，`build.mjs` 直接用它把图表 OOXML 注入生成的 xlsx（exceljs 自身没有图表 API）。

---

### awesome-claude-design LICENSE
```
MIT License

Copyright (c) 2026 Rohit Ghumare

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### awesome-design-md LICENSE
```
MIT License

Copyright (c) 2026 VoltAgent

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
