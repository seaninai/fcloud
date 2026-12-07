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

## 360 搜索兜底（WEB_SEARCH_360，默认关闭）

### 背景

聊天与 worker 的 `web_search` 原先只有 Bing + DuckDuckGo 两个无需 API key 的后端。国内网络实测：

- `www.bing.com` 会被重定向到 `cn.bing.com`，后者对「实体 + 主题」query 只返回实体官网/百科，忽略主题词、`site:` 和引号；
- DuckDuckGo HTML（`html.duckduckgo.com`）直连超时，原「0 条结果才回退」永远触发不了；
- Bing News RSS 会重定向到 cn.bing.com 首页，Google News RSS / GDELT API 也不可达。

因此增加了 360 资讯（`news.so.com/ns`）和 360 网页（`www.so.com/s`）作为**可选**兜底。

### 默认状态：关闭

- `WEB_SEARCH_360` 不设置或为 `false` 时，代码**完全不会请求 360**；只走 Bing / DuckDuckGo。
- 只有显式设置 `WEB_SEARCH_360=true` 才启用；`1`、`yes` 等写法会被当作 `false`（api 配置非法值会直接报错）。
- 这保证生产行为默认不变，是否开启由用户/维护者决定。

### 开启方式

```bash
WEB_SEARCH_360=true
# 可选：worker 整次搜索硬上限（默认 40s；api 固定 15s）
WEB_SEARCH_TOTAL_TIMEOUT_MS=40000
```

- api：`WEB_SEARCH_360` 经 `ApiConfig.webSearch` → 对话回合 → `runChatWebTool`，整次搜索硬上限 15s。
- worker：`WEB_SEARCH_360` 经 `WorkerConfig.webSearch` → lifecycle → `ToolContext.webSearch`，默认整次 40s。
- 到期（deadline）会返回已经收集到的结果并带「搜索总超时」note；只有调用方显式取消（外部 signal）才返回 `cancelled`。

### 合规与稳定性风险

- `so.com/robots.txt`：`Disallow: /s`、`/link`；
- `news.so.com/robots.txt`：`Disallow: /ns?`。
- 这里的实现是**用户主动触发、低频、单条**的查询转发，不爬取、不批量抓取，与仓库现有的 Bing/DDG HTML 抓取属于同一类风险；但严格来说仍不是 robots 合规的抓取方式。
- 如果部署/客户要求严格执行 robots 或第三方条款，保持 `WEB_SEARCH_360=false`，并改用有合同的搜索 API（Bing Search API、SerpAPI 等付费服务）。
- 360 页面可能触发风控/返回空页；资讯最多 3 次请求（原始 + 异常重试 + 去“最近/news/年份”填充词重试），网页最多 2 次（原始 + 异常重试）；每次重试前重算剩余预算，失败就交给下一个后端。生产开启时需要监控失败率与延迟。

### 解析约束

- 只接受 http(s) 链接（`data-url` / `data-mdurl`）：协议相对 `//host/path` 会补成 `https://host/path`；纯相对路径、空值、非 http(s)、带账号密码、以及所有 `so.com` / `*.so.com` 站内页拒绝。
- `site:` / `allowedDomains` 支持 ASCII 域名与引号写法；`-site:` 进排除名单；IDN（如 `site:例子.com`）明确忽略（移除运算符但不加白名单）。
- 解析失败返回 0 条，不伪造结果；`site:` 与 `allowedDomains` 是两个独立硬白名单，必须同时满足。
