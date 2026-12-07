# 第三方内容与授权

## 从 FinalCheck 移植的代码

worker 的 agent 循环、文件工具、提示词（`worker/src/agent/`、`worker/src/tools/index.ts`）从 FinalCheck 移植，FinalCheck 使用 **Apache License 2.0**（https://github.com/seaninai/finalcheck）。`worker/src/tools/web-tools.ts` 的 web_fetch / web_search 也移植自其 `desktop/src/main/web-tools.mjs`，并按云端 worker 改成纯 Node fetch + SSRF 防护；原始版权归 FinalCheck 作者所有，许可证全文见其仓库 LICENSE。

## 模板设计规范（web/src/workbench/styles.ts）

风格描述改编自以下 MIT 授权仓库。原文由真实品牌官网反推而来；我们只保留抽象风格（色板、字体层级、组件与布局规则），去掉了品牌名与品牌专有元素，模板不以任何品牌名义呈现。

- rohitg00/awesome-claude-design — https://github.com/rohitg00/awesome-claude-design
- VoltAgent/awesome-design-md — https://github.com/VoltAgent/awesome-design-md

## 模板机制

「挑模板 → 提示词进输入框 → 替换 [变量]」的机制参考了 vibefather.ai。其模板提示词为 CC BY-NC 4.0，且服务条款禁止批量复制模板库，因此**没有使用其任何文案或设计**。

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
