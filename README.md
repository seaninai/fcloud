<p align="center">
  <img src="docs/assets/banner-en.svg" alt="fcloud — Describe it. The agent builds it. FinalCheck verifies it." width="100%">
</p>

<p align="center">
  <b>English</b> · <a href="README.zh-CN.md">简体中文</a>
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

**fcloud** is the cloud edition of [FinalCheck](https://github.com/seaninai/finalcheck). You chat with it in the browser; when you ask for something to be made, an agent writes the code in an isolated sandbox, builds it, and **checks the result itself** before handing you a link or a file you can actually use.

> Every deliverable passes an automated FinalCheck acceptance run: real browser on desktop + mobile for websites, LibreOffice rendering for documents, frame checks for video. If it fails, the agent gets the findings and fixes it.

<p align="center">
  <img src="docs/pr-assets/ui-polish/01-light-zh-1440.png" alt="fcloud workspace" width="88%">
</p>

## ✨ What it makes

| | Deliverable | How it is verified |
|---|---|---|
| 🌐 | **Websites** — landing pages, portfolios, dashboards, small web tools | Headless Chromium at 1440px and 375px: console errors, failed requests, broken links, horizontal overflow, screenshots |
| 📊 | **Slides** — a real `.pptx` plus a PDF | Rendered with LibreOffice Impress: page count, blank pages, CJK fonts, 16:9 |
| 📝 | **Word** — `.docx` reports, guides, proposals | Converted to PDF, previewed, structure checked |
| 📈 | **Excel** — multi-sheet `.xlsx` with formulas, conditional formatting and native charts | Sheets parsed, formula errors (incl. computed `#DIV/0!`) caught, preview rendered |
| 🎬 | **Video** — product promos, explainers, motion graphics (`.mp4`) | Rendered in a dedicated sandbox, playable output and frames checked |

<table>
  <tr>
    <td width="50%"><img src="docs/pr-assets/pptx/card-desktop.png" alt="Slides delivered as PPTX + PDF"></td>
    <td width="50%"><img src="docs/pr-assets/xlsx/after-b-budget.png" alt="Excel deliverable preview"></td>
  </tr>
  <tr>
    <td align="center"><sub>Slides: preview, download PPTX / PDF, acceptance passed</sub></td>
    <td align="center"><sub>Excel: formulas, formatting and charts</sub></td>
  </tr>
</table>

## 🧭 Highlights

- **Chat first, build when asked** — a conversational agent with web search / fetch, image understanding and file attachments; it only starts a build task when you want something made.
- **Template gallery** — curated starting points for sites, decks and videos.
- **Isolated sandboxes** — every task runs in its own Kubernetes pod with CPU/memory limits, a restricted network policy and a non-root user.
- **Self-verifying agent loop** — acceptance failures are fed back as concrete findings, with a bounded number of fix rounds.
- **Cost-aware** — per-user daily token budgets, per-user concurrency and rate limits; task types use tuned prompts and pre-installed helpers (e.g. Excel went from ~400k to ~30k tokens per task).
- **Memory & history search** — remembers long-term preferences (never secrets or personal identifiers) and can search past conversations.
- **Bilingual UI** — Chinese / English, light / dark.
- **Operable** — admin system page, ops metrics per heavy step, alert hooks, daily MySQL backups with offsite copy and a weekly automated restore drill.

<p align="center">
  <img src="docs/template-previews/templates-4x4.png" alt="Template gallery" width="88%">
</p>

## 🏗️ Architecture

```mermaid
flowchart LR
  U([Browser]) -->|HTTPS| N[nginx]
  N --> W[web · React]
  N --> A[api · Node.js]
  N -->|"/p/:task/"| S3[(Object storage<br/>S3-compatible)]
  A <--> R[(Redis<br/>sessions · limits · live progress)]
  A <--> M[(MySQL<br/>users · conversations · tasks)]
  A -->|enqueue| Q[[RabbitMQ<br/>tasks · render]]
  Q --> K[worker · agent loop]
  K -->|LLM calls| L{{LLM gateway}}
  K -->|create pod| SB[[Sandbox pods<br/>build · office · render]]
  SB -->|artifacts| S3
  K -->|status · tokens · ops| M
  K -->|progress events| R
```

| Component | Role |
|---|---|
| `web/` | React workspace: chat, task cards, previews, templates, settings, admin |
| `api/` | Auth, conversations, chat agent, uploads, limits, admin APIs, DB migrations |
| `worker/` | Consumes the task queue, runs the agent loop, drives sandboxes, runs acceptance, uploads artifacts |
| `sandbox/` | Sandbox image: Node, Chromium, LibreOffice, Remotion, pptx / xlsx helpers, CJK fonts |
| `packages/shared` | Types and contracts shared by api, worker and web |
| `k8s/` | Manifests for a single-node k3s deployment (quotas, network policy, backups, drills) |

Design notes: [`docs/DESIGN.md`](docs/DESIGN.md) · API contracts: [`docs/CONTRACTS.md`](docs/CONTRACTS.md) · How the capacity was sized: [`docs/CAPACITY-JOURNEY.md`](docs/CAPACITY-JOURNEY.md)

## 🛳️ Self-hosting

fcloud ships as a Helm chart ([`charts/fcloud`](charts/fcloud)). On a fresh k3s server it is one `helm install`: random credentials, Ingress, migrations and sandbox isolation are set up for you. See [`docs/SELF-HOSTING.md`](docs/SELF-HOSTING.md) for the steps and a sizing table.

## 🚀 Local development

Requirements: **Node.js ≥ 22**, **Docker**.

```bash
git clone https://github.com/seaninai/fcloud.git && cd fcloud
npm ci

# MySQL, Redis, RabbitMQ and S3-compatible storage
docker compose -f docker-compose.dev.yml up -d

cp .env.example .env          # fill in LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
npm run -w api migrate

npm run -w api dev            # API
npm run -w web dev            # web UI
npm run -w worker start       # task worker (Docker sandbox driver locally)
```

Checks:

```bash
npm run typecheck
npm test
npm run build
```

## 📏 Engineering practice

This project is built by several AI coding agents working like a team — issues, branches, pull requests, CI, review, deploy — under one maintainer. The rules live in [`AGENTS.md`](AGENTS.md). Some habits worth copying:

- Measure before designing: tasks spend most of their time waiting on the model, so concurrency is bounded by **memory**, not CPU (6 sandboxes on a 2-core / 4 GB node — see the capacity notes).
- Every model-facing change is tested against a real gateway, with rounds and tokens reported in the PR.
- Production only runs what is on `main`; every deploy is followed by a real task.
- Backups are only real once restored — a drill runs every week.

## 📚 Docs

| | |
|---|---|
| [`docs/DESIGN.md`](docs/DESIGN.md) | Architecture and decisions |
| [`docs/CONTRACTS.md`](docs/CONTRACTS.md) | API, queue and event contracts |
| [`docs/SELF-HOSTING.md`](docs/SELF-HOSTING.md) | Install on your own k3s server with Helm; sizing table |
| [`docs/CAPACITY-JOURNEY.md`](docs/CAPACITY-JOURNEY.md) | From 2 to 6 concurrent sandboxes: measurements and reasoning |
| [`docs/OPTIMIZATION-NOTES.en.md`](docs/OPTIMIZATION-NOTES.en.md) | Optimization log: each change with symptom, root cause, fix and before/after numbers |
| [`docs/STRESS-PLAN.md`](docs/STRESS-PLAN.md) | Load-test plan and safety rails |
| [`docs/BACKUP.md`](docs/BACKUP.md) | Backups, offsite copies, restore drills |
| [`docs/templates.md`](docs/templates.md) | Template gallery |
| [`docs/THIRD_PARTY.md`](docs/THIRD_PARTY.md) | Third-party software and licenses |

## 📄 License

fcloud is licensed under the [Apache License 2.0](LICENSE). See [`NOTICE`](NOTICE) and [`docs/THIRD_PARTY.md`](docs/THIRD_PARTY.md) for attributions.

<p align="center">
  <img src="docs/assets/logo.svg" width="56" alt="FinalCheck logo"><br>
  <sub>Built with care by the FinalCheck team · <a href="https://github.com/seaninai/finalcheck">FinalCheck desktop</a></sub>
</p>
