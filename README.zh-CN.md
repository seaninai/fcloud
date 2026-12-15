<p align="center">
  <img src="docs/assets/banner-zh.svg" alt="fcloud — 说出需求，Agent 动手做，FinalCheck 把关验收。" width="100%">
</p>

<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/github/package-json/v/seaninai/fcloud?style=flat-square&color=d9a95c&label=version">
  <img alt="node" src="https://img.shields.io/badge/node-%E2%89%A522-3c873a?style=flat-square&logo=node.js&logoColor=white">
  <img alt="typescript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white">
  <img alt="k3s" src="https://img.shields.io/badge/k3s-single%20node-ffc61c?style=flat-square&logo=k3s&logoColor=black">
  <img alt="license" src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square">
  <img alt="ci" src="https://img.shields.io/github/actions/workflow/status/seaninai/fcloud/ci.yml?branch=main&style=flat-square&label=CI">
</p>

---

**fcloud** 是 [FinalCheck](https://github.com/seaninai/finalcheck) 的云端版。你在浏览器里和它聊天；需要做东西时，Agent 在隔离的沙箱里写代码、构建，**自己先验收一遍**，再把能直接打开的链接或文件交给你。

> 每个产物都要过 FinalCheck 自动验收：网站用真实浏览器在桌面和手机两种尺寸下检查，文档用 LibreOffice 渲染检查，视频检查画面帧。不通过就把问题清单交回 Agent 修。

<p align="center">
  <img src="docs/pr-assets/ui-polish/01-light-zh-1440.png" alt="fcloud 工作台" width="88%">
</p>

## ✨ 能做什么

| | 产物 | 怎么验收 |
|---|---|---|
| 🌐 | **网站**：落地页、作品集、数据看板、网页小工具 | 无头 Chromium，1440px 和 375px 两种宽度：控制台报错、请求失败、断链、横向溢出、截图 |
| 📊 | **PPT**：真实 `.pptx`，附 PDF | LibreOffice Impress 渲染：页数、空白页、中文字体、16:9 |
| 📝 | **Word**：`.docx` 报告、指南、方案 | 转 PDF 出预览，检查结构 |
| 📈 | **Excel**：多工作表 `.xlsx`，含公式、条件格式和原生图表 | 解析工作表，抓公式错误（包括计算后才出现的 `#DIV/0!`），渲染预览 |
| 🎬 | **视频**：产品宣传、讲解、动效（`.mp4`） | 在专用渲染沙箱里生成，检查能否播放和画面帧 |

<table>
  <tr>
    <td width="50%"><img src="docs/pr-assets/pptx/card-desktop.png" alt="PPT 交付：PPTX + PDF"></td>
    <td width="50%"><img src="docs/pr-assets/xlsx/after-b-budget.png" alt="Excel 产物预览"></td>
  </tr>
  <tr>
    <td align="center"><sub>PPT：首页预览，下载 PPTX / PDF，验收通过</sub></td>
    <td align="center"><sub>Excel：公式、格式和图表</sub></td>
  </tr>
</table>

## 🧭 亮点

- **先聊天，要做时再动手**：对话 Agent 能联网搜索/读网页、看图、收附件；只有你明确要做东西时才启动构建任务。
- **模板库**：网站、PPT、视频的精选起点。
- **隔离沙箱**：每个任务一个独立的 Kubernetes Pod，有 CPU/内存上限、受限的网络策略，非 root 用户运行。
- **会自我验收的 Agent**：验收失败会变成具体的问题清单交回 Agent，修复轮数有上限。
- **控制成本**：按用户的每日 token 额度、并发和频率限制；每种任务都有调好的提示词和预装工具（例如 Excel 任务从约 40 万 token 降到约 3 万）。
- **记忆和历史搜索**：记住长期偏好（绝不记密钥、证件号等敏感信息），能搜索过去的对话。
- **中英双语界面**，浅色 / 深色主题。
- **可运维**：系统状态页、每个重活的资源指标、告警接口、MySQL 每日备份 + 异地副本 + 每周自动恢复演练。

<p align="center">
  <img src="docs/template-previews/templates-4x4.png" alt="模板库" width="88%">
</p>

## 🏗️ 架构

```mermaid
flowchart LR
  U([浏览器]) -->|HTTPS| N[nginx]
  N --> W[web · React]
  N --> A[api · Node.js]
  N -->|"/p/:task/"| S3[(对象存储<br/>S3 兼容)]
  A <--> R[(Redis<br/>会话 · 限额 · 实时进度)]
  A <--> M[(MySQL<br/>用户 · 对话 · 任务)]
  A -->|入队| Q[[RabbitMQ<br/>tasks · render]]
  Q --> K[worker · Agent 循环]
  K -->|调用模型| L{{LLM 网关}}
  K -->|创建 Pod| SB[[沙箱 Pod<br/>build · office · render]]
  SB -->|产物| S3
  K -->|状态 · token · 资源指标| M
  K -->|进度事件| R
```

| 目录 | 作用 |
|---|---|
| `web/` | React 工作台：对话、任务卡片、预览、模板、设置、管理后台 |
| `api/` | 登录、对话、聊天 Agent、上传、限额、管理接口、数据库迁移 |
| `worker/` | 消费任务队列，跑 Agent 循环，驱动沙箱，执行验收，上传产物 |
| `sandbox/` | 沙箱镜像：Node、Chromium、LibreOffice、Remotion、pptx / xlsx 工具、中文字体 |
| `packages/shared` | api、worker、web 共用的类型和约定 |
| `k8s/` | 单节点 k3s 部署清单（配额、网络策略、备份、演练） |

设计说明：[`docs/DESIGN.md`](docs/DESIGN.md) · 接口约定：[`docs/CONTRACTS.md`](docs/CONTRACTS.md) · 容量是怎么定出来的：[`docs/CAPACITY-JOURNEY.md`](docs/CAPACITY-JOURNEY.md)

## 🛳️ 自己部署

fcloud 打包成了 Helm chart（[`charts/fcloud`](charts/fcloud)）。在一台全新的 k3s 服务器上，一条 `helm install` 就能装好：随机密码、Ingress、数据库迁移、沙箱隔离都会自动配好。步骤和「多大机器怎么配」见 [`docs/SELF-HOSTING.md`](docs/SELF-HOSTING.md)。

## 🚀 本地开发

需要：**Node.js ≥ 22**、**Docker**。

```bash
git clone https://github.com/seaninai/fcloud.git && cd fcloud
npm ci

# 启动 MySQL、Redis、RabbitMQ 和 S3 兼容存储
docker compose -f docker-compose.dev.yml up -d

cp .env.example .env          # 填 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
npm run -w api migrate

npm run -w api dev            # API
npm run -w web dev            # 前端
npm run -w worker start       # 任务 worker（本地用 Docker 沙箱）
```

检查：

```bash
npm run typecheck
npm test
npm run build
```

## 📏 工程实践

这个项目由几个 AI 编程 Agent 像团队一样协作完成：Issue、分支、PR、CI、审查、部署，由一位维护者把关。规则写在 [`AGENTS.md`](AGENTS.md)。几条值得借鉴的习惯：

- 先量再设计：任务大部分时间在等模型回复，所以并发受**内存**限制而不是 CPU（2 核 4G 节点跑 6 个沙箱，见容量手记）。
- 所有和模型相关的改动都在真实网关上测过，PR 里写明轮数和 token。
- 线上只跑 `main` 上的代码；每次部署后都跑一个真实任务。
- 备份只有恢复过才算数：每周自动演练一次。

## 📚 文档

| | |
|---|---|
| [`docs/DESIGN.md`](docs/DESIGN.md) | 架构与决策 |
| [`docs/CONTRACTS.md`](docs/CONTRACTS.md) | 接口、队列和事件约定 |
| [`docs/SELF-HOSTING.md`](docs/SELF-HOSTING.md) | 用 Helm 部署到自己的 k3s 服务器；容量配置表 |
| [`docs/CAPACITY-JOURNEY.md`](docs/CAPACITY-JOURNEY.md) | 从 2 个到 6 个并发沙箱：数据与推理 |
| [`docs/OPTIMIZATION-NOTES.md`](docs/OPTIMIZATION-NOTES.md) | 优化笔记：每次改动的现象、根因、改法与前后数据 |
| [`docs/STRESS-PLAN.md`](docs/STRESS-PLAN.md) | 压测计划与安全措施 |
| [`docs/BACKUP.md`](docs/BACKUP.md) | 备份、异地副本、恢复演练 |
| [`docs/templates.md`](docs/templates.md) | 模板库 |
| [`docs/THIRD_PARTY.md`](docs/THIRD_PARTY.md) | 第三方软件与许可证 |

## 📄 许可证

fcloud 采用 [Apache License 2.0](LICENSE) 开源。版权与第三方软件说明见 [`NOTICE`](NOTICE) 和 [`docs/THIRD_PARTY.md`](docs/THIRD_PARTY.md)。

<p align="center">
  <img src="docs/assets/logo.svg" width="56" alt="FinalCheck logo"><br>
  <sub>FinalCheck 团队出品 · <a href="https://github.com/seaninai/finalcheck">FinalCheck 桌面端</a></sub>
</p>
