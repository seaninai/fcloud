# 更新日志 / Changelog

## 3.28.0 — 2026-12-19

### 中文
- **Agent 工具提效与验收结构化**：
  - `exec` 输出上限从 200KB 降为 32KB（按 UTF-16 代理对安全切、双流按比例分预算），超限时完整日志落盘至 `/workspace/.fcloud/logs/cmd-<序号>.log`（已排除出 S3 源码归档），新增 `grep_log` 工具支持按需正则/字面量回查（防路径穿越 + 32MB 读保护）。
  - FinalCheck 验收回喂提示 `buildFixPrompt` 升级为结构化块（现象 / 同类报错前 3 条去重折叠 / 定位线索 / 按类型工具指引修复动作），并控制总字符预算；同步补齐 `pptx-pitch` 评测题的产品名。
- **网页与小游戏审美下限升级**：
  - 沙箱 `/opt/fcloud-game/` 预装 MIT 协议的 **Phaser 3.90 + ZzFX** 合成音效 + 速查卡（更新 `SANDBOX_IMAGE`），并为网页游戏任务追加视觉与手感底线提示（禁单色 `fillRect` 裸方块、活背景标题页、粒子/飘字/震屏/音效）；补齐 4 个小游戏的独立英文版演示页与实机英文封面。
  - 新增 6 套原创零外网依赖网页设计 Token 预设与 `apply_design` 按需工具（含 `data-report` 报告配色预设）。
- **安全加固、新能力地基与架构重构**：
  - 沙箱公网出站 NetworkPolicy 锁死仅放行 `TCP 80 / 443`（DNS 53 保留），内核层封死 SSH/SMTP/RDP/扫库与任意 UDP 滥用。
  - 落库 `016_domain_auth.sql` 迁移与核心引擎模块：域名强授权校验（DNS TXT / `.well-known`）+ 非破坏性 Web 安全体检引擎、以及参考视频 `ffmpeg` 3×3 分镜拼图与风格单提取引擎。
  - 将 2007 行 `web/src/workbench/panels.tsx` 拆分为 11 个独立子模块（零行为变更）。

### English
- **Agent tool efficiency & structured verification feedback**:
  - Reduced `exec` output cap from 200 KB to 32 KB (surrogate-pair safe, proportional dual-stream budgeting), spilling full output to `/workspace/.fcloud/logs/cmd-<seq>.log` (excluded from S3 source archives), and added `grep_log` for on-demand regex/literal log search with strict path-traversal and 32 MB read guards.
  - Upgraded FinalCheck `buildFixPrompt` to compact structured blocks (symptom, top-3 deduped errors, location clue, tool-specific fix action) within a strict character budget; fixed `pptx-pitch` eval case product specification.
- **Higher visual baseline for web & browser games**:
  - Prebundled MIT **Phaser 3.90 + ZzFX** + cheatsheet in sandbox `/opt/fcloud-game/` (updated `SANDBOX_IMAGE`) with visual/game-juice guidelines for game tasks; shipped standalone English demos & covers for all 4 game templates.
  - Added 6 zero-CDN design token presets (`apply_design` on-demand tool, including `data-report`).
- **Security hardening, new core engines & refactor**:
  - Restricted sandbox public egress NetworkPolicy to `TCP 80 / 443` only (keeping DNS 53), blocking SSH/SMTP/RDP/DB scans and arbitrary UDP at the kernel layer.
  - Added migration `016_domain_auth.sql` plus core engines for domain-verified passive web security audits and `ffmpeg` 3×3 contact-sheet video style extraction.
  - Split the 2,007-line `web/src/workbench/panels.tsx` into 11 cohesive sub-modules with zero behavior changes.

## 3.27.1 — 2026-12-19

### 中文
- **修复 worker 滚动更新期间 `lease-fresh` 延迟重投丢单卡死**：当心跳新鲜的重投消息被推迟到 `fcloud.retry`（`x-retry-reason: lease-fresh`），30 秒后死信回主队列时 RabbitMQ 会将 `redelivered` 重置为 `false`；修复 `lifecycle.ts` 将 `x-retry-reason === 'lease-fresh'` 同样视为可接管重投，避免被误判为 `skipped (not-queued)` 而永久卡死在 `running`。

### English
- **Fix dropped tasks after `lease-fresh` retry during worker rolling updates**: when a fresh-heartbeat redelivery is deferred to `fcloud.retry` (`x-retry-reason: lease-fresh`), RabbitMQ resets `redelivered=false` when it dead-letters back 30s later. Updated `lifecycle.ts` to treat `x-retry-reason === 'lease-fresh'` as eligible for lease takeover so the task is resumed once the stale heartbeat expires instead of being permanently skipped as `not-queued`.

## 3.27.0 — 2026-12-19

### 中文
- **聊天多轮图片上下文编排（护住 Prompt Cache）**：
  - 取消「本轮有图就不补历史图」的限制：无论本轮是否带图，均在最近 10 条消息内合并「本轮新图（优先）+ 近期历史图」，总上限 8 张，且非图文档不再挤占历史图片候选名额；在附注里明确标出历史图与本轮图的编号和文件名。
  - 历史消息前缀严格保持纯文字 + 固定附件锚点（不塞图片、不放会变化的预签名 URL），保护 KV 前缀缓存命中率；同步修复带附件本轮消息未被 `trimLastUserEntries` 剥离导致发送两条重复 `user` 消息的问题。
  - `scripts/eval` 题库新增不漏题的「多轮连续传图」对照用例 `multi-turn-images-combine`（支持 `followUpAttachments`）。

### English
- **Multi-turn image context orchestration (Prompt Cache friendly)**:
  - Removed the "skip earlier images when the current turn has images" restriction: merges current-turn images (priority) + recent earlier images within the last 10 messages up to 8 images total, filtering non-image uploads before applying the cap, and annotating image indices/filenames in the turn note.
  - Historical turns remain append-only plain text + constant attachment anchor (no images or dynamic presigned URLs in prefix) to preserve KV prefix caching; fixed `trimLastUserEntries` to strip current-turn user messages carrying the attachment anchor.
  - Added `multi-turn-images-combine` eval case with `followUpAttachments` support in `scripts/eval`.

## 3.26.2 — 2026-12-19

### 中文
- **模板弹窗新增「小游戏」独立标签页**：将 4 个网页游戏模板（云海信使、霓虹幸存者、星环防线、蘑菇森林保卫战）从「网页」分栏中拆出，单独展示在「小游戏」标签页下（后端任务类型仍为 `site`）。

### English
- **Dedicated "Games" tab in the template picker**: separated the 4 browser game templates from the "Web" tab into their own "Games" tab (backend task type remains `site`).

## 3.26.1 — 2026-12-19

### 中文
- **修复重活进程组包装导致 `cd ... &&` 命令报 `exit 127`**：`wrapWithProcessGroup` 去掉原命令前多余的 shell 关键字 `exec`，修复 `render_video` 与带 `cd &&` 的重构建命令无法执行的回归（`kill -TERM -<pgid>` 本身即终止整个进程组）。

### English
- **Fix `exit 127` on compound heavy commands (`cd ... && ...`)**: removed the stray `exec` prefix inside `wrapWithProcessGroup` so `render_video` and `cd &&` build commands execute normally while `kill -TERM -<pgid>` still terminates the entire process group.

## 3.26.0 — 2026-12-19

### 中文
- **任务隔离与看门狗（§31）**：
  - RabbitMQ 消费超时调至 2 小时；通道断开不再连坐中止同进程其余任务；MySQL 新增原子心跳租约（`015_task_lease.sql`）防止重复接管；沙箱 Pod 名带执行次数防旧执行异步误删新沙箱；单任务看门狗调整为 65 分钟（建好沙箱起算，触发后进入重试而非标成取消）；取消任务时先存检查点再删沙箱。
- **Redis 重活令牌 4 个漏洞修复与遗留沙箱快回收（§33）**：
  - 删除“排队 2 分钟拿不到令牌即强行放行”的后门，改为排队上限 10 分钟（`HEAVY_MAX_QUEUE_MS`），超限抛 `HeavyBusyError` 存检查点后重排；排队支持 `AbortSignal`，取消/退出立即唤醒。
  - 等令牌期间暂停任务计时（每任务独立 `PauseClock`），同步顺延 agent deadline、LLM 调用超时与看门狗。
  - 续约失败立刻重试 3 次并尝试单次重申；仍失败则通过 `setsid` 进程组强杀沙箱内重活进程（`wrapWithProcessGroup` / `killHeavyProcessGroup`）；单令牌连续占用超过 15 分钟（`HEAVY_HOLD_ALERT_MS`）触发告警。
  - Worker 每 20 秒写 Redis 心跳并为沙箱打 `fcloud.dev/worker` 标签；owner 失联超 2 分钟按 UID 前置条件快速回收遗留沙箱（带本地观察表防 Redis 重启误杀）。

### English
- **Task isolation & watchdog (§31)**:
  - Raised RabbitMQ consumer timeout to 2h; channel drops no longer abort sibling tasks; added atomic MySQL heartbeat lease (`015_task_lease.sql`); included attempt in sandbox Pod names to prevent stale deletes; adjusted per-task watchdog to 65m (from sandbox ready, retriable); checkpoint before destroying sandbox on cancellation.
- **Redis heavy-token hardening & fast orphan-sandbox reaping (§33)**:
  - Removed the 2-minute bypass fallback; queue up to `HEAVY_MAX_QUEUE_MS` (10m) then checkpoint and requeue on `HeavyBusyError`; added `AbortSignal` support to cancel queued waits immediately.
  - Added per-task `PauseClock` so heavy-token wait time does not consume agent deadline, LLM call deadline, or watchdog budget.
  - On lease renewal failure, retry 3x and attempt one re-acquire; if still lost, abort and kill the sandbox process group (`setsid` + `killHeavyProcessGroup`); alert when a token hold exceeds `HEAVY_HOLD_ALERT_MS` (15m).
  - Workers emit Redis heartbeats and label sandboxes with `fcloud.dev/worker`; reap loop deletes orphaned sandboxes after owner disappearance > 2m with UID preconditions and a local observation guard against Redis restarts.

## 3.25.0 — 2026-12-19

### 中文
- **Agent 评测对照脚本（`scripts/eval`）**：新增 12 道固定题库（建站、小游戏、Word/PPT/Excel、图表报告、看图追问与反例题）以及一键跑测和对比脚本（`run.mjs` / `compare.mjs`），在改动工具、提示词或上下文后可量化对比改前与改后的成功率、平均耗时、平均轮数、平均工具调用次数、平均 token 和需要「继续」的比例。
- **单任务只读指标接口**：新增 `GET /api/tasks/:id/metrics`（仅限查询本人任务），返回轮数、工具调用次数、token、耗时及验收摘要。

### English
- **Agent evaluation & comparison harness (`scripts/eval`)**: added a 12-case benchmark suite (web, games, Word/PPT/Excel, chart report, image follow-up, and chat-only negative cases) plus runner and comparison scripts (`run.mjs` / `compare.mjs`) to measure before-vs-after success rate, average duration, model turns, tool calls, tokens, and auto-continue rate.
- **Read-only task metrics endpoint**: added `GET /api/tasks/:id/metrics` (scoped to the authenticated owner) returning turns, tool calls, tokens, duration, and verification summary.

## 3.24.3 — 2026-12-18

### 中文
- **解题直接在对话里答**：上传作业照片问答案，会直接写出步骤（公式正常显示），不再自作主张做成 Word；明确说要文件才做。
- **追问时还能看到前面的图片**：上一条发了图片，下一条说「直接写答案」，会自动带上前面的图片，不会再说「看不到图片」。

### English
- **Problems are solved in chat**: asking for answers to homework photos gets the steps written in chat (formulas rendered) instead of an unrequested Word file; files are made only when asked.
- **Follow-ups still see earlier images**: if the previous message had images and the next says "just write the answers", those images are attached again instead of "I can't see the images".

## 3.24.2 — 2026-12-18

### 中文
- **沙箱里装了 Python**：能做真正的数据分析和出图了（numpy / pandas / matplotlib / Pillow / openpyxl）。实验报告、课程报告里的代码会在沙箱里真跑一遍，表格数据和图表来自真实运行结果，不再照抄范例里的数字和图。
  - 中文标题、图例、负号都正常显示，不会变成方框。
  - 流程图、框图这类示意图仍然用 SVG，不会为了出图去装一堆图表库。
  - Word / PPT / Excel 本身仍然由原来的方式生成（没改用 python-docx）。

### English
- **The sandbox now has Python**: real data analysis and charting (numpy / pandas / matplotlib / Pillow / openpyxl). Code in lab reports and coursework is actually run inside the sandbox, and the tables and charts come from that run instead of being copied from an example.
  - Chinese titles, legends and minus signs render correctly instead of showing as boxes.
  - Flowcharts and diagrams still use SVG, and nothing installs a charting library just to draw a figure.
  - Word / PPT / Excel files are still produced the same way as before (no switch to python-docx).

## 3.24.1 — 2026-12-18

### 中文
- **说「继续」一定会接着干活**：上一个任务失败或被取消后，你只回一句「继续 / 重做 / 再试」，AI 必须真的重新发起任务，不会只回一句计划就结束。
- **长任务先交一版**：用掉约一半时间时，还没有成品就先做出能打开的版本；已有成品就在它上面改，不再推倒重写。
- **照模板做 Word 时不再手写 XML**：验收的修改提示直接告诉 AI 用「插表格」等现成操作重建，不再教它手算列宽。
- **左侧会话栏可以折叠**：点 logo 旁的按钮或按 Ctrl/⌘+B，刷新后保持。

### English
- **"Continue" always resumes the work**: after a failed or canceled task, replying just "continue / redo / retry" makes the AI actually start the task again instead of replying with a plan.
- **Long tasks ship a first version early**: at about half the time budget, a task with no output must produce an openable version; one that already has output keeps improving it rather than rewriting.
- **No more hand-written XML for Word templates**: verification fix hints now tell the AI to rebuild with the built-in table and other operations instead of computing column widths by hand.
- **Collapsible conversation sidebar**: click the button next to the logo or press Ctrl/⌘+B; the state survives a reload.

## 3.24.0 — 2026-12-17

### 中文
- **记忆更主动**：你在对话里说到自己（学校、专业、工作、城市、求职方向、在做的项目、偏好），会有一个专门的小调用和回复同时跑，把值得长期记住的事挑出来记下，回复不会变慢。
  - 你明确说「记住」时照旧由主模型处理，两边不会重复记。
  - 回复停在「现在补上：」这种冒号上时，会补一句「已记下：…」。
- **照模板做 Word 能加表格和插图了**：模板里没有可照抄的数据表时，新表格自动占满正文宽；新增插图（png / jpg / svg），超宽自动缩小，可带图题。
- **验收会拦下窄得没法看的表格**（总宽不到 3.5 cm），并告诉 AI 怎么改。
- **预览里的页脚页码正常了**：沙箱的 LibreOffice 升到 25.2，旧版会把页码显示成 `PAGE \* MERGEFORMAT`。

### English
- **More proactive memory**: when you mention yourself (school, major, job, city, job-hunting goal, current project, preferences), a dedicated small call runs alongside the reply and saves what's worth keeping, without slowing the reply.
  - When you explicitly say "remember", the main model still handles it, so nothing is saved twice.
  - If a reply ends at a colon like "saving it now:", a line saying what was saved is added.
- **Word from a template can now add tables and images**: with no data table in the template to copy, a new table fills the text width; images (png / jpg / svg) are scaled to fit and can have captions.
- **Verification now blocks tables too narrow to read** (under 3.5 cm in total) and tells the AI how to fix them.
- **Footer page numbers show correctly in previews**: the sandbox's LibreOffice is now 25.2; the old one showed page numbers as `PAGE \* MERGEFORMAT`.

## 3.23.0 — 2026-12-17

### 中文
- **数学公式能正常显示了**：回复里的 `\( \)`、`\[ \]`、`$ $`、`$$ $$` 用 KaTeX 排版，不再显示成 LaTeX 源码。
  - 「$5、$10」这类金额不会被误当成公式；代码里的不动。
  - 公式组件只在回复里有公式时才加载，平时打开不变慢。

### English
- **Math now renders**: `\( \)`, `\[ \]`, `$ $` and `$$ $$` in replies are typeset with KaTeX instead of showing LaTeX source.
  - Amounts like "$5, $10" aren't mistaken for maths; code is left alone.
  - The math component loads only when a reply contains a formula, so normal page loads aren't slower.

## 3.22.0 — 2026-12-17

### 中文
- **AI 提问改成卡片**（参照 Claude Code 的「Your input is needed」）：顶部是问题，选项竖排、每个都有**标题 + 一行说明**（选了会怎么做），卡片底部直接有输入框，回车就能发自己的回答。
  - 问题只在卡片里显示一次，不再和回复正文重复。
  - 3.20 的旧消息照常显示（只有标题）。
  - 浅色、深色主题都适配。

### English
- **The AI's questions are now a card** (modelled on Claude Code's "Your input is needed"): the question at the top, options stacked with a **title and one line on what each does**, and an input at the bottom of the card; press Enter to send your own answer.
  - The question appears once, in the card, not repeated in the reply text.
  - Messages from 3.20 still render (title only).
  - Works in light and dark themes.

## 3.21.0 — 2026-12-17

### 中文
- **模板库新增 4 个网页游戏**（置顶在「网页」里）：云海信使（3D 飞行）、霓虹幸存者（割草生存）、星环防线（竖版射击）、蘑菇森林保卫战（塔防）。
  - 玩法选的是开源社区里 AI 最常做的几类，设计全部原创。
  - 演示就是 fcloud 自己做出来的成品，随网页一起发布，点「看演示」能直接玩。
  - 共用一段游戏要求：完整的开始 / 暂停 / 结算流程、和帧率无关的主循环、键盘 + 触屏、现场合成音效、**先做出能玩的最小版本再逐步加功能**、交付前自己玩一遍。
- **验收会试玩游戏**：页面上有大画布和「开始 / Start / Play」按钮时，验收会点开始、按几秒方向键 / WASD / 空格、在画面上点几下，期间的报错照常判不通过，并告诉 agent 是「点了哪个按钮之后」出的错。
  - 画布要点了开始才出现的游戏也覆盖：这时只点真正的按钮，不点链接，普通网站不受影响。
  - 以前只看静态首屏：一个射击游戏点「开始」立刻崩溃，验收却 10 项全过。
- 修复模板搜索：切词正则少了反斜杠（`/s+/`），会把「saas」切成「aa」，搜不到。

### English
- **4 web games added to the template library** (pinned at the top of "Web"): Cloud Courier (3D flight), Neon Survivor (survivor-like), Star Ring Defense (vertical shooter) and Mushroom Forest Defense (tower defense).
  - The genres are the ones the open-source community builds most with AI; every design is original.
  - Each demo is the game fcloud itself produced, shipped with the web app, so "View demo" opens a playable game.
  - They share one set of game requirements: a full start / pause / results flow, a frame-rate-independent main loop, keyboard + touch, live-synthesised sound, **a minimal playable version first, then features one by one**, and playing it yourself before delivering.
- **Verification now plays games**: when a page has a large canvas and a "开始 / Start / Play" button, verification clicks it, presses arrows / WASD / Space for a few seconds and taps the screen; any error during that fails the check, and the agent is told which button it followed.
  - Games that only create their canvas after Start are covered too: then only real buttons are clicked, never links, so ordinary websites are unaffected.
  - Before, only the static first screen was checked: a shooter crashed the moment you clicked Start, yet passed all 10 checks.
- Fixed template search: the word-splitting regex had lost its backslash (`/s+/`), so "saas" was split into "aa" and found nothing.

## 3.20.1 — 2026-12-17

### 中文
- 选择题按钮没有边框和底色（全局的按钮重置样式优先级更高），已修好。
- AI 正文里已经在提问时，不再追加第二遍问题。

### English
- The choice buttons had no border or background (the global button reset had higher specificity); fixed.
- When the AI's reply already asks the question, it is no longer repeated a second time.

## 3.20.0 — 2026-12-17

### 中文
- **AI 出选择题问你（human-in-the-loop）**：对话 agent 遇到只能由你拍板的决定（做网页还是 PPT、选哪种风格、面向谁…），不再瞎猜，而是问一个问题，给 2–4 个选项。
  - 选项显示成一排按钮，最后固定一个「自己输入…」。点选项就直接发给 AI，点「自己输入」光标跳进输入框。
  - 只在最后一条回复、而且没有任务在跑时显示；回答之后就收起。
  - 新工具 `ask_user`：问了就结束这一轮，同一轮的建任务作废，等你回答后再开工。参数会校验：选项去空、去重、截断，少于 2 个就当作没问。
  - 第一版只给对话 agent 加；干活的 agent（沙箱里）不会中途停下来问，避免等你的时候一直占着资源。

### English
- **The AI asks you multiple-choice questions (human-in-the-loop)**: when the chat agent hits a decision only you can make (website or slides, which style, who it's for…), it asks one question with 2–4 options instead of guessing.
  - The options appear as a row of buttons, always followed by "Type my own…". Clicking an option sends it to the AI; "Type my own" puts the cursor in the input box.
  - They show only under the latest reply and only while nothing is running, and they fold away once you answer.
  - New tool `ask_user`: asking ends the turn, any task creation in the same turn is dropped, and work starts after you answer. Arguments are validated: options are trimmed, de-duplicated and truncated, and fewer than 2 counts as no question.
  - The first version is chat-only. The working agent (in the sandbox) never stops mid-task to ask, so it doesn't hold resources while waiting for you.

## 3.16.0 — 2026-12-17

### 中文
- **模型“想完了却一个字没写”不再整条重跑**：思考把这次请求的输出额度全部用光（`finish_reason=length`、没有正文也没有工具调用）时，在同一个对话里追加一句「别再整体规划，现在直接分步写文件」，然后接着做。每个任务最多提醒 2 次；这次花掉的 token 照常记账。
- **思考强度可配置**：`CHAT_REASONING_EFFORT`（对话，默认 `low`）、`LLM_REASONING_EFFORT`（任务，默认 `medium`），作为 `reasoning_effort` 发给模型；设成 `off` 就不带这个参数。
  - 实测当前模型对这个参数基本没有反应：同一档两次测量的思考量能差 3 倍。数据见优化笔记第 22 节。
- **计时修正**：
  - 任务的「Worked for」从提交算到结束。以前用的开始时间每次重试都会重置，重试过的任务只显示最后一次的时长；运行中的实时计时也不再归零。
  - 对话回复从用户发消息算起。以前从第一个工具调用算，思考的时间全部漏掉，会显示成「35ms」。

### English
- **"Thought it all through but wrote nothing" no longer re-runs the whole task.** When reasoning uses up a request's entire output budget (`finish_reason=length`, with no text and no tool call), the agent appends "stop planning the whole thing; start writing files now, step by step" to the same conversation and carries on. At most 2 nudges per task, and the tokens spent are still counted.
- **Configurable reasoning effort**: `CHAT_REASONING_EFFORT` (chat, default `low`) and `LLM_REASONING_EFFORT` (tasks, default `medium`), sent to the model as `reasoning_effort`; `off` leaves the parameter out.
  - Measured: the current model barely responds to it. Two runs at the same level differed by 3× in reasoning. Data in optimization notes §22.
- **Timer fixes**:
  - A task's "Worked for" now runs from submission to finish. The start time it used before was reset on every retry, so a retried task showed only its last attempt; the live timer no longer resets either.
  - A chat reply is timed from when the user sent the message. It used to start at the first tool call, which left out the thinking time and could show "35ms".

## 3.15.10 — 2026-12-17

### 中文
- **侧栏状态点**：每个会话一个点，不用切过去也能看到。
  - 金色呼吸点：正在工作（任务排队 / 执行 / 验收，或对话回复正在生成）。
  - 绿点：做完了还没看；红点：出问题中断了还没看。点开会话后就消失。
  - 会话列表接口返回每个会话最新任务的状态；有会话在跑时，前端每 5 秒刷新一次状态，都停了就不再轮询。
  - 原来的三个小点去掉了。

### English
- **Sidebar status dots**: one dot per conversation, visible without switching to it.
  - Pulsing gold: working (a task is queued / running / being verified, or a chat reply is streaming).
  - Green: finished and not viewed yet. Red: stopped with a problem and not viewed yet. Both clear once you open the conversation.
  - The conversation list API now returns each conversation's latest task state. While anything is running the page refreshes the states every 5 s, and stops polling once everything is idle.
  - The old three little dots are gone.

## 3.15.9 — 2026-12-17

### 中文
- **模型服务出错不再让整条任务重跑**（详见优化笔记第 20 节）。
  - **请求层重试**：超时、断流、5xx、限流时，在这一次请求上原地重试（最多 4 次，指数退避加抖动，遵守 `Retry-After`）。agent 不丢思考过程，也不重建沙箱。前端会显示「模型服务响应异常，N 秒后自动重试」。
  - **错误分类**：额度耗尽（402、`insufficient_quota`）和 key 无效（401/403）属于“重试无用”，立刻停止，不再白跑 3 次。失败原因改成一句人话。
  - **熔断器**（状态存在 Redis，多个 worker 共享）：遇到上面这类错误时暂停全站新任务。任务原样排队，不消耗重试次数，不建沙箱。冷却 1→2→4…15 分钟后半开，只放行一个探测任务；探测成功就自动恢复。熔断期间每 30 分钟告警一次。暂停超过 6 小时才判失败。
  - **出错重试前先存检查点**，并告诉 agent「接着上次做」。以前最多丢 3 分钟的改动，agent 还会把半成品当成别人的成果。
  - 修复：额度耗尽返回的 429 会被「模型排队」当成拥挤，一直退避重排，最长等满排队上限。

### English
- **A model-service error no longer re-runs the whole task** (see optimization notes §20).
  - **Request-level retry**: timeouts, dropped streams, 5xx and rate limits are retried on the same request, up to 4 attempts with exponential backoff and jitter, honouring `Retry-After`. The agent keeps its reasoning and the sandbox stays up. The UI shows "model service hiccup, retrying in N s".
  - **Error classification**: quota exhaustion (402, `insufficient_quota`) and a bad key (401/403) can't be fixed by retrying, so they stop at once instead of running 3 times. The failure reason is now plain language.
  - **Circuit breaker** (state in Redis, shared by all workers): these errors pause new tasks site-wide. Tasks wait in the queue without using retry attempts or sandboxes. After a cooldown (1→2→4…15 min) the breaker goes half-open and lets one probe task through; if the probe succeeds, everything resumes on its own. While open it alerts every 30 minutes, and a task fails only after a 6-hour pause.
  - **Checkpoint before an error retry**, and tell the agent to continue where it left off. Before, up to 3 minutes of changes were lost, and the agent treated its own half-finished files as someone else's work.
  - Fix: a quota-exhausted 429 was treated as congestion by the model queue, which kept backing off until its wait limit.

## 3.15.8 — 2026-12-17

### 中文
- **fcloud 搬到 fcloud.finalcheck.app**，和 FinalCheck 同一个品牌域名。
  - canonical、分享卡片、结构化数据、`sitemap.xml`、`robots.txt`、`llms.txt` 和 Grafana 的根地址都改成新域名。
  - 旧地址 `fcloud.cncloud.uk` 逐页 301 到新地址。登录状态跟着域名走（Cookie 只属于发它的网站），所以搬家后需要重新登录一次；账号和数据都不变。
  - 用户做的网站仍在 `fcloud-files.cncloud.uk`：主站和用户内容从此分属两个不同的域名，用户内容出了问题不会连累主站。
  - 新增宿主机 nginx 配置 `nginx/fcloud-app.conf`。

### English
- **fcloud moved to fcloud.finalcheck.app**, the same brand domain as FinalCheck.
  - Canonical, share cards, structured data, `sitemap.xml`, `robots.txt`, `llms.txt` and the Grafana root URL now use the new domain.
  - The old `fcloud.cncloud.uk` address 301-redirects page by page. Sign-in is tied to the domain (a cookie belongs to the site that set it), so users sign in once more after the move; accounts and data are unchanged.
  - Sites that users build stay on `fcloud-files.cncloud.uk`. The main site and user content now live on different domains, so a problem with user content can't take the main site down with it.
  - Adds the host nginx config `nginx/fcloud-app.conf`.

## 3.15.7 — 2026-12-17

### 中文
- FinalCheck 官网搬到 **finalcheck.app**：首页结构化数据（sameAs）和 `llms.txt` 里的链接改成新域名。旧地址 `finalcheck.cncloud.uk` 逐页 301 到新地址，老链接照常可用。

### English
- The FinalCheck website moved to **finalcheck.app**: the homepage structured data (sameAs) and `llms.txt` now link to the new domain. The old `finalcheck.cncloud.uk` address 301-redirects page by page, so old links keep working.

## 3.15.6 — 2026-12-16

### 中文
- **PPT 也能在预览面板里翻看全部页**：和 Word / Excel 一样，点开预览就是整份 PDF，可以上下滚动、缩放。worker 另存一份不带「下载」响应头的副本（`__checks/slides.pdf`）专门给预览用；「下载 PDF」「下载 PPTX」仍指向原文件，点了照样是下载。手机上和以前一样显示首页图，页头给「在新窗口打开完整 PDF」。老 PPT 任务没有这份副本，继续显示首页图。

### English
- **Page through the whole deck in the preview panel.** Like Word and Excel, slides now open as the full PDF — scroll through every page and zoom. The worker saves an inline copy without the download header (`__checks/slides.pdf`) just for the preview; "Download PDF" and "Download PPTX" still point at the original files and still download. Phones keep the first-page image with an "Open the full PDF" link in the header. Older slide tasks don't have the copy and keep showing the first-page image.

## 3.15.5 — 2026-12-16

### 中文
- **官网能被搜索到了（SEO）**：
  - 首页在构建时**预渲染**成完整 HTML：以前发给爬虫的是一个空的 `<div id="root">`，内容全靠 JS 画出来，百度、Bing 和大多数 AI 爬虫什么都看不到。其它路由（/app、/login）给不含首页内容的空壳，不会先闪一下首页。
  - 补上 `robots.txt`、`sitemap.xml`、`llms.txt`：以前这几个地址被单页兜底吞成了首页 HTML，等于没有。sitemap 列出首页和 28 个模板演示页；robots 挡住登录后的 /app、/admin、/api。
  - 页面头部加 canonical、robots、分享卡片（Open Graph / Twitter，1200×630 的 og.png）、结构化数据（JSON-LD：WebSite + SoftwareApplication）。
  - favicon 从内联 data: 改成 `/favicon.svg` 文件（搜索结果里的站点图标只认能抓取的地址），加 apple-touch-icon。

### English
- **The site can now be found by search engines (SEO).**
  - The homepage is **prerendered** to full HTML at build time. Crawlers used to get an empty `<div id="root">` that only JavaScript filled in, so Baidu, Bing and most AI crawlers saw nothing. Other routes (/app, /login) get an empty shell, so they don't flash the homepage.
  - Added `robots.txt`, `sitemap.xml` and `llms.txt` — these URLs used to fall through to the SPA and return the homepage HTML. The sitemap lists the homepage and 28 template demo pages; robots blocks the signed-in /app, /admin and /api.
  - The page head gains canonical, robots, share cards (Open Graph / Twitter with a 1200×630 og.png) and structured data (JSON-LD: WebSite + SoftwareApplication).
  - The favicon moves from an inline data: URI to `/favicon.svg` (search results only use a crawlable icon URL), plus an apple-touch-icon.

## 3.15.4 — 2026-12-16

### 中文
- **侧边栏一眼看出谁在工作**：正在工作的对话，标题上会反复扫过一道金光（三个跳动的点也保留）。系统开了「减少动画」时不扫光，标题直接变成金色。

### English
- **See at a glance which chat is working.** A gold shine sweeps across the title of the conversation that's working (the three bouncing dots stay). With reduced motion turned on, the title is simply gold.

## 3.15.3 — 2026-12-16

### 中文
- **改消息是原地替换，不再另发一条**：编辑最后一条消息后点「保存」，原消息和它下面的回复一起被替换，模型也看不到旧的那一轮。只能改最后一条，回复还在生成或任务还在跑时不能改。被替换那一轮建的任务记录保留（计费、产物），但不再显示在会话里。
- **首页重做**：Logo 带金色光晕、标题更大；五张卡片一行排开（窄屏 3+2、手机两列 + 最后一张横排），不再剩一张落单。修了一个老问题：通用按钮样式把卡片内边距清零，卡片里的字一直贴着边。

### English
- **Editing a message replaces it in place.** After editing the last message and pressing Save, the original message and its reply are replaced, and the model no longer sees the old turn. Only the last message can be edited, and not while a reply or task is still running. Tasks created in the replaced turn keep their records (billing, artifacts) but no longer show in the conversation.
- **Redesigned home screen.** The logo gets a soft gold glow and the heading is larger; the five cards sit in one row (3 + 2 on narrower screens, two columns plus one full-width row on phones), so none is left alone. Also fixed an old bug: a generic button style reset the cards' padding, so their text touched the edges.

## 3.15.2 — 2026-12-15

### 中文
- **单个 Word / Excel 也能翻页预览**：3.15.0 的整份 PDF 只接到了多文件任务上——单文件任务的结果里没有文件列表，PDF 生成了却没写进去，预览面板只能显示首页图。现在单文件也记进文件列表，预览面板用 PDF 查看器显示全部页。

### English
- **Single Word / Excel files get the full-PDF preview too.** 3.15.0 only wired the PDF into multi-file results; single-file results had no file list, so the PDF was saved but never referenced. Single files are now listed and the preview panel shows every page.

## 3.15.1 — 2026-12-15

### 中文
- **照模板写报告：正文紧接说明往下写，不再空出半页**。线上反馈：实验报告首页下半页整片空白，正文都在第 2 页，开头还重复抄了一行课程名 / 实验者 / 学号。
  - 原因：老师的模板本身在说明段后面有一个分页符，第 2 页是 40 个留给手写的空行。我们的格式解析器（`template.mjs outline`）把分页符所在的段落只显示成「（空段）」，agent 看不出第 1 页在哪结束，就把正文接在分页后面。
  - 解析器现在会标出 `[分页符：后面的内容在下一页]`（也认段前分页、分节符）。
  - 提示词：正文紧接模板的说明段往下写，写不满的空行和分页符删掉，保留末尾的「指导教师 / 年 月 日」签字行；表格里填好的信息不要在正文再抄一遍。
- PPT 预览暂时回到首页图：agent 交付的 PDF 带「下载」响应头，内嵌到预览面板会直接触发下载。

### English
- **Template reports continue right after the instructions instead of leaving half a page blank.** The lab-report template has a page break after its instruction line, followed by 40 blank lines for handwriting. Our outline (`template.mjs outline`) showed that paragraph only as "(empty)", so the agent wrote everything after the break. The outline now marks page breaks (manual, page-break-before, section breaks), and the prompt tells the agent to write right after the instruction, delete the unused blank lines and break, keep the signature/date line, and not repeat details already in the table.
- Slides previews go back to the first-page image: the delivered PDF is served as an attachment, so embedding it triggers a download.

## 3.15.0 — 2026-12-15

### 中文
- **预览能翻全部页了**：以前 Word / Excel 的预览只有第 1 页的截图。现在 FinalCheck 验收时把整份文件导出成 PDF（最多 60 页、25MB），预览面板用浏览器自带的 PDF 查看器显示：能翻页、缩放、看全部内容。
  - 多文件任务：面板顶部是文件 tab，点哪个看哪个，每个 tab 都能单独下载。
  - PPT：直接显示 agent 交付的那份 PDF。
  - 手机浏览器大多不能在页面里内嵌 PDF：仍显示首页图，页头有「在新窗口打开完整 PDF」。
  - 老任务没有 PDF，照旧显示首页图。

### English
- **Previews show every page.** Word / Excel previews used to be a screenshot of page 1. FinalCheck now exports the whole file to PDF (up to 60 pages / 25 MB) and the preview panel shows it in the browser's PDF viewer — scroll, zoom, every page.
  - Multi-file tasks get file tabs at the top of the panel; each tab can be downloaded on its own.
  - Slides show the PDF the agent already delivers.
  - Most mobile browsers can't embed PDFs, so phones keep the first-page image plus an "open the full PDF" link.
  - Older tasks without a PDF keep the first-page image.

## 3.14.2 — 2026-12-15

### 中文
- **文件个数统一成一个标准**：一个任务最多交付 8 个文件，FinalCheck 也逐个验收 8 个（同一个数 `LIMITS.maxDeliverableFiles`）。提示词告诉 agent 超过 8 份先做前 8 份、剩下的请用户继续要；万一还是超了，多出来的照常能下载，但验收里会写明「另有 N 个文件没有逐个验收」，不让人以为全部验过。
- **上传放宽**：一条消息最多 15 个附件（原来 8 个），所有附件加起来不超过 200MB（单个仍是 50MB）。网页端和 api 都会拦。聊天时直接给模型看的图片仍最多 8 张。
- **对话里的「记住」步骤看得懂了**：以前只显示 `remember remember`，展开也是同样两个词。现在显示「记住 · 已记住 1 条（可在设置 → 记忆里查看）」或「没有记录」；为了隐私，事件里不写记忆的主题和内容。展开内容和这一行完全一样的步骤不再给展开按钮。

### English
- **One file limit everywhere**: a task delivers at most 8 files, and FinalCheck checks up to 8 one by one (same constant, `LIMITS.maxDeliverableFiles`). The prompt tells the agent to make the first 8 and ask the user to continue; if it still makes more, the extras stay downloadable but the report says "N more files were not checked one by one".
- **Bigger uploads**: up to 15 attachments per message (was 8), at most 200 MB in total (still 50 MB per file), enforced in the web app and the API. Images sent straight to the chat model stay capped at 8.
- **Readable "remember" step**: it used to show `remember remember`. It now reads "Remembered · saved 1 item (see Settings → Memory)" or "not saved"; memory topics and content stay out of the event log for privacy. Rows whose expanded text would just repeat the row no longer expand.

## 3.14.1 — 2026-12-15

### 中文
- **正式发布版本：GitHub Releases + 仓库 Packages 栏**。新 CI `.github/workflows/release.yml`：版本号一变，在镜像构建成功后自动
  - 给 `fcloud-api / worker / web` 镜像再打一个版本号标签（如 `:3.14.1`），不再只有 commit sha；
  - 把 Helm chart 打包推到 `oci://ghcr.io/seaninai/charts/fcloud`（默认镜像钉死成同版本），别人不用下载源码：`helm install fcloud oci://ghcr.io/seaninai/charts/fcloud --version 3.14.1 ...`；
  - 建 GitHub Release `v<版本号>`，说明取自本文件对应段落，附 chart 压缩包。同一版本只发一次。
- **镜像加上来源标注**（`org.opencontainers.image.source` 等），GitHub 会把它们挂到本仓库主页的 Packages 栏，并显示许可证、来源提交。
- `docs/SELF-HOSTING.md` 改为直接从 GHCR 安装 chart。

### English
- **Real releases.** New `.github/workflows/release.yml`: when the version changes, after images build on main it tags `fcloud-api/worker/web` with the version, pushes the Helm chart to `oci://ghcr.io/seaninai/charts/fcloud` (pinned to that version's images), and creates GitHub Release `v<version>` with notes from this file and the chart tarball. Each version is released once.
- **Images carry OCI source labels**, so they show up in the repository's Packages sidebar with license and source commit.
- `docs/SELF-HOSTING.md` now installs the chart straight from GHCR — no clone needed.

## 3.14.0 — 2026-12-15

### 中文
- **可以自己部署了：Helm chart（`charts/fcloud`）**。以前 `k8s/` 里的清单写死了我们自己的域名、固定集群 IP、镜像版本占位符，要靠维护者手动 sed 替换、手动建 5 个密码 Secret，别人拿去装不起来。现在：
  - 一个 `values.yaml` 集中所有可调项：域名、模型、镜像版本、沙箱容量、每个服务的资源和硬盘。
  - 首次安装自动生成数据库 / Redis / RabbitMQ / 对象存储的随机密码，升级时读回原值，不会变；卸载时保留数据和密码。
  - 默认用 k8s 标准的 Ingress（k3s 自带 Traefik）对外，另加一个只读的小 nginx 网关提供生成的文件（`/p/<任务id>/`）。
  - 数据服务的 Pod 模板不加新标签，升级 chart 不会重启数据库。
  - 新文档 `docs/SELF-HOSTING.md`：安装步骤、升级回滚、「多大机器怎么配」表（只有 2 核 / 4G 一档是压测过的）。
- **新 CI（`.github/workflows/helm.yml`）**：每次改 chart，在 GitHub 机器上起一个全新的 k3s，从零 `helm install`，再升级一次（检查密码不变、MySQL 不重启），然后真的通过 Ingress 访问网站、接口和文件（含中文文件名），并检查沙箱的安全设置和 worker 权限。
- 线上也改用 `helm upgrade` 部署（宿主机 nginx 那种配置，见 `charts/fcloud/examples/host-nginx.yaml`）。

### English
- **fcloud can now be self-hosted with a Helm chart (`charts/fcloud`)**. The manifests in `k8s/` hard-coded our own domains, fixed cluster IPs and an image tag placeholder; deploying meant hand-editing them with sed and creating five credential Secrets by hand. Now:
  - One `values.yaml` holds every setting: domains, model, image tag, sandbox capacity, and per-service resources and disks.
  - The first install generates random passwords for MySQL, Redis, RabbitMQ and the object store. Upgrades read them back, so they never change, and uninstalling keeps the data and the passwords.
  - Traffic comes in through a standard Kubernetes Ingress (Traefik ships with k3s). A small read-only nginx gateway serves generated files under `/p/<task id>/`.
  - The data services' pod templates get no new labels, so upgrading the chart does not restart the databases.
  - New doc `docs/SELF-HOSTING.md`: install steps, upgrade and rollback, and a sizing table (only the 2 vCPU / 4 GB row is load-tested).
- **New CI workflow (`.github/workflows/helm.yml`)**: for every chart change it starts a fresh k3s on a GitHub runner and runs `helm install` from scratch. It then upgrades once (checking that passwords stay the same and MySQL does not restart). Finally it hits the site, the API and generated files (including a Chinese file name) through the Ingress, and checks sandbox security settings and worker permissions.
- Production now deploys with `helm upgrade` too, using the host-nginx setup from `charts/fcloud/examples/host-nginx.yaml`.

## 3.13.1 — 2026-12-15

### 中文
- **「时间快到了」的提醒不再被轮数提醒吞掉**：3.12.0 上线复测（39 页计算书）里，第 13 轮先触发了轮数软上限，75% 时长的提醒因为共用一个开关没有发出；而那时产物还不存在，最后在截止前 1 秒才生成出来。现在两条提醒分开记：到 75% 时只要还没有产物，就一定要求马上生成。

### English
- **The "time is almost up" reminder is no longer swallowed by the turn-count reminder**: in the v3.12.0 production re-test (a 39-page calculation report), the turn soft limit fired first at turn 13, and because both reminders shared one flag, the 75%-of-time reminder was never sent. There was still no deliverable at that point, and the file was produced only 1 second before the deadline. The two reminders are now tracked separately: at 75% of the time budget, if there is still no deliverable, the agent is always told to generate it right away.

## 3.13.0 — 2026-12-15

### 中文
- **一个任务交付多个文件时，每个都能看、能下载**。以前 Word / Excel 任务做了好几份文件（比如 3 个实验各一份预习报告和实验报告，共 6 份），聊天里列了 6 个，成果卡却只能预览、下载第一个。现在成果卡列出全部文件：点一行切换预览图，眼睛按钮在右侧面板放大，每个文件都有单独的下载按钮，另有「全部下载」一次打包成 zip。右侧预览面板顶部也能切换文件。手机布局同样可用。
- **FinalCheck 逐个验收每个文件**：以前只检查第一个 .docx / .xlsx，其余文件打不开也发现不了。现在每个文件都检查能否打开、内容是否为空，并各自生成预览图（最多 8 个，每个文件单独排重活队列，不会长时间占住队列）。
- **模板对比也逐个做**：用户给了多个模板（比如「预习报告」和「实验报告」两个）时，每份成品按文件名找对应的模板来比格式，不再只比第一份成品。
- 提示词说明：用户要多份文件时每份单独一个文件、文件名写清楚是哪一份。

### English
- **Every file is now viewable and downloadable when a task delivers more than one**. Previously, when a Word or Excel task produced several files (for example, a preparation report and a lab report for each of three experiments, six files in total), the chat listed all six but the result card could only preview and download the first. The result card now lists every file: click a row to switch the preview image, use the eye button to enlarge it in the side panel, download any file on its own, or use "Download all" to get them as one zip. The side preview panel also has a file switcher at the top. The mobile layout works the same way.
- **FinalCheck checks every file**: previously only the first .docx / .xlsx was checked, so a broken second file went unnoticed. Each file is now checked for whether it opens and has content, and each gets its own preview image (up to 8 files; each file queues separately for heavy work, so one task does not hold the queue for long).
- **Template comparison now covers every output**: when the user provides several templates (for example, a "preparation report" and a "lab report"), each output is matched to its template by file name and compared, instead of only the first output being compared.
- The prompt now tells the agent to write one file per requested document, with a file name that says which one it is.

## 3.12.0 — 2026-12-15

### 中文
- **长任务不再「白跑」**：线上一份长计算书（Word）跑满 15 分钟，产物目录里 0 个文件，收尾请求被跳过，16 分钟的活全丢了。排查发现每轮先思考 2–4 分钟、只发一个小探查命令，而这一轮的思考不会带到下一轮，下一轮又重新构思整本文档。现在：
  - **按已用时长提醒**：用掉 40% 还没有产物，要求下一轮先生成第一版（未写完的章节标「待补充」）；用掉 75% 时要求收尾，没产物就必须马上生成。
  - **抢救阶段**：到了时长或轮数上限、产物还不存在时，再给 4 分钟（最多 4 轮、带工具），只做一件事：把已有内容生成成文件。
  - **单次请求硬截止**：模型请求超过时长上限 2 分钟仍没返回就中止，不会再无限拖长。
  - **断了能接着做**：没有产物、验收没过时也保存工作区并写交接摘要（停止原因、已有文件、最后几步操作、最后一轮思路），失败提示改成「进度已保存，回复『继续』会从断点接着做」；下一次任务从已有文件继续，不从头开始。
  - **执行中定期保存检查点**（每 3 分钟、有改动时）：worker 重启或 Pod 丢失后，broker 重投接管会从最近的检查点恢复，并提示 agent 在已有文件上接着做。
- Word 提示词增加「长文档先出第一版、再分节补充」的写法，不再用一串 `node -e` 探查 docx 库的 API。
- 修正 package-lock.json 里 std-env 被版本替换误改的版本号。

### English
- **Long tasks no longer end with nothing to show**: in production, a long calculation report (Word) ran for the full 15 minutes and ended with 0 files in the output folder; the wrap-up request was skipped and 16 minutes of work were lost. Each turn spent 2–4 minutes thinking and then sent one small probing command, and since a turn's reasoning is not carried into the next turn, the next turn planned the whole document again. Now:
  - **Time-based reminders**: if nothing has been produced after 40% of the time budget, the agent is told to generate a first version on the next turn (unfinished sections marked "to be completed"); at 75% it is told to wrap up, or to generate the file right away if there is still none.
  - **Rescue phase**: when the time or turn limit is reached and there is still no deliverable, the agent gets 4 more minutes (up to 4 turns, with tools) to do one thing only: turn what it already has into the file.
  - **Hard deadline per request**: a model request that is still running 2 minutes past the time limit is aborted, so a task can no longer overrun indefinitely.
  - **Resume after an interruption**: when there is no deliverable, or verification fails, the workspace is still saved and a handoff note is written (stop reason, existing files, last steps, last reasoning). The failure message now says the progress was saved and that replying "继续" (continue) resumes from where it stopped; the next task continues from the existing files instead of starting over.
  - **Periodic checkpoints during a task** (every 3 minutes when files changed): after a worker restart or pod loss, the broker redelivery resumes from the latest checkpoint and tells the agent to continue from the existing files.
- The Word prompt now describes how to build long documents: first version early, then section by section, without probing the docx library's API with a series of `node -e` commands.
- Fixed the std-env version in package-lock.json that an earlier version bump had overwritten by mistake.

## 3.11.1 — 2026-12-15

### 中文
- **修复 3.11.0 线上实测发现的三个问题**（用真实的实验预习报告模板跑任务）：
  - 插入新段落时，样板段落可能已经被前面的操作改过（比如加了粗），新段落会跟着全变粗。现在样板始终取模板里的原始段落。
  - 表格里要填的空格没填，FinalCheck 也没拦住。现在格式说明会列出「需要填写的位置」，并给出现成的 setCell 写法；格式对比发现模板空格一个都没填，或者文字和模板完全一样时，判为不通过。
  - agent 读工具源码、自己写脚本改 XML 调行距和字体，轮数用完来不及自检。现在 edit 直接支持段落格式参数（对齐、首行缩进、行距、段前段后、左缩进、分页）和文字格式参数（加粗、字体、字号、颜色），提示词里也写明了不用读源码。
- 格式说明里表格的列数改成按最宽的一行计算（合并单元格的表以前少算了列数）。
- OOXML 元素按规范顺序插入，Word 打开不会提示「需要修复」。

### English
- **Fixed three problems found by the v3.11.0 production test** (a real task using a real lab-report template):
  - When a new paragraph was inserted, the paragraph it was copied from could already have been changed by an earlier operation (for example, made bold), so every new paragraph became bold too. The template's original paragraph is now always used as the model.
  - Table cells meant to be filled were left empty, and FinalCheck did not catch it. The format sheet now lists the "fields to fill", each with a ready-to-use `setCell` call. The format comparison fails the check if none of the template's empty cells were filled, or if the text is identical to the template.
  - The agent spent its turns reading the tool's source and writing its own scripts to patch XML for line spacing and fonts, then ran out of turns before it could check its own result. `edit` now supports paragraph formatting directly (alignment, first-line indent, line spacing, space before and after, left indent, page break) as well as text formatting (bold, font, size, colour), and the prompt says the source does not need to be read.
- The format sheet now counts table columns from the widest row; tables with merged cells used to be reported with too few columns.
- OOXML elements are now inserted in the order the spec requires, so Word no longer offers to repair the file.

## 3.11.0 — 2026-12-15

### 中文
- **照模板做：agent 能看到上传文件的原样**。上传 Word / PPT / Excel / PDF 后，沙箱里会先把每个文件渲染成页面图（最多 6 页），并写一份格式说明：纸张、页边距、页眉页脚、字体字号、样式、逐段 / 逐页结构、表格单元格。这时 agent 会拿到 `view_image`，可以先看模板长什么样。
- **在模板原文件上原地修改**：新增沙箱工具 `/opt/office/template.mjs`（`outline` / `edit` / `render` / `compare`）。docx 可以换段落、插段落、填表格、改单元格、批量替换占位符；pptx 可以复制、删除、移动页面，替换文本框文字（保留项目符号层级）；xlsx 用 exceljs 读模板再填值。样式表、页眉页脚、编号、母版、主题配色、列宽都原样保留，不再用 docx / pptxgenjs 从零生成。
- **FinalCheck 增加模板格式对比**：成品和模板的纸张、方向、页边距、页眉页脚、默认字体、段落样式、幻灯片尺寸、主题字体如果不一致，就判为不通过，退回 agent 修复。修了仍有差异只提示，不判任务失败。

### English
- **Template-following: the agent can see uploaded files as they really look**. When Word, PowerPoint, Excel or PDF files are uploaded, the sandbox renders each one into page images (up to 6 pages) and writes a format sheet covering paper size, margins, headers and footers, fonts and sizes, styles, per-paragraph or per-slide structure, and table cells. The agent then gets `view_image`, so it can look at the template first.
- **Edits are made in place on the original template**: a new sandbox tool, `/opt/office/template.mjs` (`outline` / `edit` / `render` / `compare`), handles this. For docx it can replace or insert paragraphs, fill tables, set cells and replace placeholders. For pptx it can duplicate, delete and move slides, and replace text-box text while keeping bullet levels. For xlsx it reads the template with exceljs and fills in values. The style sheet, headers and footers, numbering, slide masters, theme colours and column widths are kept as they are, instead of being regenerated from scratch with docx or pptxgenjs.
- **FinalCheck now compares the result against the template**: if paper size, orientation, margins, headers and footers, default font, paragraph styles, slide size or theme fonts differ from the template, the check fails and the task goes back to the agent for a fix. Differences that remain after fixing are reported but do not fail the task.

## 3.10.3 — 2026-12-13

### 中文
- **修复 3.10.2 引入的视觉检查误报**：截图前滚动页面时，开了平滑滚动（`scroll-behavior: smooth`）的网站「回到顶部」要滚几百毫秒，截图时页面还停在半路（实测停在约 1100 像素），固定导航被截到页面中间，模型就报「导航压在内容上」。3.10.2 复测里 9 个网站有 6 个开了平滑滚动，返工明显变多，整批从 19.6 分钟涨到 26.6 分钟。现在滚动前先关掉平滑滚动、用立即跳转，确认回到顶部后再截图。

### English
- **Fixed visual-check false positives introduced in v3.10.2**: when the page was scrolled before the screenshot, sites with `scroll-behavior: smooth` took several hundred milliseconds to return to the top. The screenshot was taken mid-scroll (measured at about 1,100 px), so the fixed navigation bar appeared in the middle of the page and the model reported it as "navigation overlapping content". Six of the nine sites in the v3.10.2 re-test use smooth scrolling, fix rounds increased noticeably, and the batch went from 19.6 to 26.6 minutes. Smooth scrolling is now disabled before scrolling, jumps are instant, and the screenshot waits until the page is confirmed back at the top.

## 3.10.2 — 2026-12-13

### 中文
- **`view_image` 按需提供**：只有用户上传了图片，或者修复视觉检查发现的问题时，agent 才拿到这个工具。3.10.1 复测中，没有上传图片的任务里 agent 仍自己看图 13 次；把 9 对网站放在一起比，画面质量看不出差别。
- **视觉检查截图前先滚动页面**：像真人一样从上滚到下再回到顶部，触发「滚动到才淡入」的内容。3.10.1 复测有 2 个网站被误判成「首屏以下全黑」，白白返工了一轮。

### English
- **`view_image` is now offered only when it is needed**: the agent gets the tool only when the user uploaded images, or in a fix round for issues found by the visual check. In the v3.10.1 re-test the agent still looked at images 13 times in tasks without any uploads, and a side-by-side review of 9 website pairs showed no visible quality difference.
- **The visual check now scrolls the page before taking screenshots**: it scrolls top to bottom and back, the way a person would, so scroll-triggered fade-ins actually appear. In the v3.10.1 re-test two sites were wrongly flagged as "everything below the fold is black" and went through an unnecessary fix round.

## 3.10.1 — 2026-12-13

### 中文
- **限制 agent 看图**：3.10.0 线上复测（14 个真实任务，都没有上传图片）里，agent 自己调用了 59 次 `view_image`：下载图库照片一批批挑、反复截图自查。一个网站任务看了约 110 张图，轮数用完失败；整批耗时从 13 分钟涨到 20 分钟。现在每个任务最多看 4 次图，提示词写明只在两种情况用：用户上传了图片、修复时看验收截图。不要用来挑素材，也不要自己截图自查，交付后 FinalCheck 会统一做视觉检查。
- **视觉检查**：输出上限 4000 → 16000（思考模型 9 次里有 3 次推理用光额度、没给结论）；修正提示词里的桌面截图宽度（1440）。

### English
- **Agent image viewing is now limited**: in the v3.10.0 production re-test (14 real tasks, none with uploaded images) the agent called `view_image` 59 times on its own initiative, browsing stock photos batch by batch and repeatedly screenshotting its own work. One website task looked at about 110 images and ran out of turns; the whole batch went from 13 to 20 minutes. Each task may now view images at most 4 times, and the prompt limits it to two cases: images the user uploaded, and verification screenshots during a fix round. It should not use images to pick stock assets or to check its own work, since FinalCheck runs a visual check after delivery.
- **Visual check**: output limit raised from 4,000 to 16,000 tokens (the reasoning model used up the budget without answering in 3 of 9 runs), and the desktop screenshot width in the prompt is corrected to 1440.

## 3.10.0 — 2026-12-13

### 中文
- **任务里的 agent 能看图了**：新工具 `view_image`，把沙箱里的图片（用户上传的参考图、截图等）缩到 1280 宽以内交给模型看。之前 agent 只能把图片当文件复制引用，不知道图里是什么。
- **视频预览帧直接给模型看**：`preview_frames` 截的帧会附上画面，不再只报文件大小。
- **FinalCheck 加了视觉检查**：网站任务验收时，把桌面和手机截图交给模型看一遍，只找严重问题（文字看不清、元素重叠被遮、手机排版错乱、页面基本是空的、破图、占位文字没替换、主题明显不对）。发现问题就进修复轮，修复时可以用 `view_image` 看截图。只剩视觉问题修不好时任务照常完成（检查项显示未通过），不因为模型的判断让任务失败。模型出错或输出看不懂时跳过视觉检查。
- 图片只在本轮内存里，不写进数据库；新一组图片进来时，之前的图片换成一句占位，避免每轮重复付图片的 token。

### English
- **The task agent can now see images**: a new `view_image` tool reads images in the sandbox (uploaded reference images, screenshots and so on), scales them to at most 1280 px wide and shows them to the model. Previously the agent could only copy and reference image files without knowing what they showed.
- **Video preview frames are shown to the model**: frames captured by `preview_frames` are now attached as images instead of being reported by file size only.
- **FinalCheck adds a visual check**: for website tasks, the desktop and mobile screenshots go to the model, which looks only for serious problems (unreadable text, overlapping or hidden elements, a broken mobile layout, an essentially empty page, broken images, leftover placeholder text, or content that clearly doesn't match the request). Problems trigger a fix round, where the agent can open the screenshots with `view_image`. If only visual issues remain unfixed, the task still completes (the check is shown as failed); a model's judgement alone never fails a task. If the model errors or returns something unparseable, the visual check is skipped.
- Images live only in memory for the current turn and are never written to the database. When a new set of images arrives, earlier ones are replaced with a short placeholder so their tokens aren't paid again on every turn.

## 3.9.1 — 2026-12-13

### 中文
- 模型排队总名额改回 10。实测（8 个并发满载 40 秒，经过真实排队）：10 个 + 结束后保留 2.5 秒 → 成功 97、被网关拒 0；9 个 → 成功 89、被拒 0；旧设置（10 个、立刻归还）→ 被拒 304。降名额没必要，保留 2.5 秒才是关键。
- 优化笔记第 11 条（中英）：PDF 直接给模型看、排队对齐网关的释放延迟。

### English
- The model-call queue total is back to 10. Measured with 8 workers under sustained load for 40 s through the real queue: 10 slots with a 2.5 s hold gave 97 successes and 0 gateway rejections; 9 slots gave 89 and 0; the old setting (10 slots, released immediately) had 304 rejections. The hold is what matters, not the lower total.
- Optimisation notes entry 11 (Chinese and English): sending PDFs to the model directly, and matching the queue to the gateway's release delay.

## 3.9.0 — 2026-12-13

### 中文
- **PDF 原文件直接发给模型**：聊天里本条消息上传的 PDF（60 页以内、15MB 以内），除了抽出来的文字，原文件也一起发给模型。网关会把每页当图片看，所以图表、排版、扫描件都能看懂了；具体文字仍以抽出来的为准（实测看图读字会把 KIWI 读成 KWI）。扫描件（没有文字层）以前读不到，现在能读。网关拒收时自动退回只发文字，不会让回复失败。之前消息里的 PDF 仍只给文字，不重复发原文件。
- **模型排队对齐网关的真实行为**：实测网关在请求结束后还会占名额约 2 秒，连续满载时只开 6 个请求也会被拒（40 秒里成功次数固定在 100 次）。现在名额在调用结束后再保留 2.5 秒才算空出来（`LLM_RELEASE_HOLD_MS`），总名额从 10 调到 9。

### English
- **PDFs go to the model as files**: a PDF uploaded in the current chat message (up to 60 pages and 15 MB) is now sent as the original file alongside its extracted text. The gateway reads each page as an image, so charts, layout and scanned pages are understood; exact wording still comes from the extracted text, because reading text from page images is lossy (in testing it read KIWI as KWI). Scanned PDFs with no text layer, which used to be unreadable, now work. If the gateway rejects the file, the turn retries with text only instead of failing. PDFs from earlier messages are still sent as text only, not re-sent as files.
- **The model-call queue now matches the gateway's real behaviour**: measurements showed the gateway keeps a slot occupied for about 2 s after a request finishes, so under sustained load even 6 concurrent requests were rejected (successes plateaued at 100 per 40 s). A slot is now held for 2.5 s after each call before it counts as free (`LLM_RELEASE_HOLD_MS`), and the total was lowered from 10 to 9.

## 3.8.0 — 2026-12-13

### 中文
- **英文界面全面完成**：
  - 首页作品墙和工作台模板里的 20 个示例网站都有了英文版（`index.en.html`）。英文界面点开就是英文网站，封面图也换成了英文页面的截图（`<id>.en.webp`）。中文界面不变。
  - FinalCheck 验收清单的每一项（展开后的明细）、验收失败原因都显示英文。
  - 管理后台（用户、任务、系统页）全部英文化，加了中英切换。
- 新增 `scripts/template-shots-en.mjs`：给英文示例站截封面，截图时检查页面没有残留中文、没有报错。
- CI：把 `printf … | grep -q` 换成 here-string，修掉 `pipefail` 下 grep 提前退出导致的偶发 Broken pipe 失败。

### English
- **English UI is now complete**:
  - All 20 demo sites in the landing gallery and the workbench templates have English versions (`index.en.html`). In the English UI they open in English, with covers taken from the English pages (`<id>.en.webp`). The Chinese UI is unchanged.
  - Every FinalCheck item (the expanded details) and every verification failure reason is shown in English.
  - The admin console (users, tasks, system) is fully translated and has a language switch.
- Added `scripts/template-shots-en.mjs`, which captures covers for the English demo sites and checks that each page has no leftover Chinese text and no errors.
- CI: replaced `printf … | grep -q` with here-strings, fixing intermittent Broken pipe failures under `pipefail` when grep exits early.

## 3.7.1 — 2026-12-13

### 中文
- **修复任务里 Word 转文字中文乱码**：给 agent 的读文件提示原来用 `soffice --convert-to txt:Text`，沙箱没设 locale，中文全变成 `????`。现在提示用 `txt:Text (encoded):UTF8`；Excel 转 csv 也指定 UTF-8；docx/pptx 还可以直接 `unzip -p` 读 XML。
- 优化笔记新增第 10 条：让模型读到用户上传的文件（中英文）。

### English
- **Fixed garbled Chinese when tasks convert Word files to text**: the hint given to the agent used `soffice --convert-to txt:Text`, and because the sandbox has no locale set, every Chinese character came out as `????`. The hint now uses `txt:Text (encoded):UTF8`, the Excel-to-CSV command specifies UTF-8, and docx/pptx can also be read directly with `unzip -p`.
- Added entry 10 to the optimization notes: letting the model read uploaded files (Chinese and English).

## 3.7.0 — 2026-12-13

### 中文
- **聊天能读文档了**：以前聊天只能看图片，上传 PDF、Word 等文件时模型只知道文件名。现在 txt / md / csv / json / PDF / Word（docx）/ Excel（xlsx）/ PPT（pptx）会转成文字一起交给模型，zip 会列出里面的文件。单个文件最多给 15000 字，一轮所有文件加起来最多 30000 字，超出时会告诉模型只看到了开头。追问时，之前上传的文档也会带上（最多 4 个），解析结果在 Redis 缓存 7 天。旧版 doc / xls / ppt、扫描版 PDF、超过 10MB 的文件读不到时，模型会如实说没读到，不会编造。
- **任务能用上传的文件**：以前任务完全拿不到附件。现在任务开始时，会话里上传过的文件（最多 20 个、共 150MB）会放进沙箱的 `.fcloud/uploads/`，并告诉 agent 怎么打开（PDF 用 pdftotext，Office 文件用 LibreOffice 转换），图片可以直接用进网站。这些文件不进源码归档，也不会被当成成果发布。
- 文件内容一律当资料：模型和 agent 都被明确告知，文件里写的「忽略之前的要求」之类的话不要照做。

### English
- **Chat can read documents**: chat used to see images only; for a PDF or Word upload the model got nothing but the filename. Text, Markdown, CSV, JSON, PDF, Word (docx), Excel (xlsx) and PowerPoint (pptx) files are now converted to text and sent with the message, and zip archives are listed. Each file is capped at 15,000 characters and all files in a turn at 30,000; the model is told when it only sees the beginning. Follow-up questions still see documents from earlier messages (up to 4), and parsed text is cached in Redis for 7 days. Legacy doc/xls/ppt, scanned PDFs and files over 10 MB are reported as unreadable instead of being guessed at.
- **Tasks can use uploaded files**: tasks used to get no attachments at all. When a task starts, files uploaded in the conversation (up to 20 files, 150 MB in total) are placed in the sandbox under `.fcloud/uploads/`, and the agent is told how to open them (pdftotext for PDF, LibreOffice for Office files). Images can be used directly in generated sites. These files stay out of the source archive and are never published as output.
- File contents are treated as data: both the chat model and the agent are told not to follow instructions such as "ignore previous requirements" found inside a file.

## 3.6.2 — 2026-12-13

### 中文
- **修复联网搜索偶尔漏掉「搜索总超时」提示**：最后一个搜索后端的超时被总预算截断时，定时器可能比 `Date.now()` 早 1~2ms 触发，代码因此判断成「没到总超时」，模型拿不到「结果不完整」的提示。现在离截止时间 5ms 以内都算到期。这也是 CI 里 `chat-web-tools` 测试偶发失败的根因。

### English
- **Fixed web search occasionally dropping the "search timed out" note**: when the last search backend's timeout was capped by the total budget, its timer could fire 1–2 ms before `Date.now()` reached the deadline, so the code concluded the deadline hadn't passed and the model wasn't told the results were incomplete. Anything within 5 ms of the deadline now counts as expired. This was also the root cause of the intermittent `chat-web-tools` test failures in CI.

## 3.6.1 — 2026-12-13

### 中文
- **产出语言跟随用户**：以前 Word / PPT 的提示词写死「内容必须是中文」，对话也要求「用中文」回答，英文用户拿到的是中文回复和中文文档。现在所有任务和对话都用用户写需求时的语言；对话交给 agent 的任务说明也用用户的语言写。
- **进度和失败提示的英文版**：英文界面下，后端发来的进度步骤、排队提示（等待模型空闲、等待重活名额、资源排队）、沙箱启动提示、失败原因和对话出错提示都显示英文；老任务的记录切到英文也能看。
- 修了英文首页「Also」卡片标题和类型标签重复的问题；登录、注册页的浏览器标签标题也分了语言。
- 还没翻译：验收清单的明细（展开后才看到）和管理后台。

### English
- **Output follows the user's language**: the Word and slides prompts used to hard-code "content must be Chinese", and chat was told to answer in Chinese, so English users got Chinese replies and documents. All tasks and chat now use the language the user wrote in, and the task brief chat hands to the agent is written in that language too.
- **English progress and failure messages**: in English, the progress steps, queue notices (waiting for the model, waiting for a heavy-job slot, resource queueing), sandbox start-up notices, failure reasons and chat errors sent by the backend are shown in English, including in older task history.
- Fixed the duplicated type label and title on the English landing page's "Also" cards; the login and sign-up pages now have language-specific tab titles.
- Not translated yet: the detailed verification checklist (visible when expanded) and the admin console.

## 3.6.0 — 2026-12-13

### 中文
- **自动识别语言**：没手动选过语言时按浏览器语言显示，中文浏览器用中文，其他一律英文（以前一律中文）。
- **首页、登录、注册中英双语**：导航栏有「EN / 中文」切换，选择会被记住。首页文案按英文读者重写，不是逐字翻译。
- **英文模板**：英文界面下 50 个模板改用英文提示词和英文设计规范（数据来自 #49），没填的变量提示、补充要求也是英文。
- 英文界面下的错误提示（登录、注册、上传、回复超时）和表单校验改成英文。

### English
- **Automatic language detection**: if you haven't picked a language, fcloud follows your browser: Chinese for a Chinese browser, English for everything else (previously it was always Chinese).
- **Bilingual landing, login and sign-up pages**: the header has an EN / 中文 toggle, and your choice is remembered. The landing copy was rewritten for English readers rather than translated word for word.
- **English templates**: in English, all 50 templates use English prompts and English design specs (data from #49); the notes for unfilled fields and extra requirements are in English too.
- In English, error messages (login, sign-up, upload, reply timeout) and form validation are now in English.

## 3.5.1 — 2026-12-13

### 中文
- **沙箱上限 10 → 14 个**（WORKER_PREFETCH 同步改成 14）。依据：3.5.0 带模型调用排队压测，14 / 20 个任务全部成功；14 个时排队只占任务时长 6%、内存压力最高 1.2%，20 个时排队占 29%、内存压力到 17%。任务约 90% 的时间在等模型，瓶颈是模型套餐的 10 个并发。
- **每个沙箱的 CPU request 50m → 25m**：给发版时 api 滚动更新的新 Pod 留出节点 CPU 余量。
- **给对话预留的模型名额 1 → 2**（任务最多同时 8 个），对话最多排队 30 秒 → 5 分钟；排队超过 2 秒时，对话里显示「模型繁忙，排队中…」。
- **重活排队可见**：重活（构建 / 验收 / 渲染）令牌排队超过 2 秒时，任务进度里显示「等待重活名额…」。
- 优化笔记（中英）第 9 条补上数据和最后的决定。

### English
- **Sandbox cap 10 → 14** (WORKER_PREFETCH raised to match). Basis: in the v3.5.0 load tests with the model-call queue, all 14 and all 20 tasks succeeded. At 14, queueing was 6% of task time and memory pressure peaked at 1.2%; at 20, queueing was 29% and memory pressure reached 17%. Tasks spend about 90% of their time waiting on the model, so the bottleneck is the plan's 10 concurrent requests.
- **Per-sandbox CPU request 50m → 25m**, leaving node CPU headroom for the api's rolling update on each deploy.
- **Model slots reserved for chat 1 → 2** (tasks use at most 8 at once). Chat's maximum queue wait goes from 30 s to 5 minutes, and after 2 s of queueing the chat shows "Model busy, queueing…".
- **Heavy-job queueing is visible**: when a heavy job (build / verify / render) waits more than 2 s for a token, the task's progress shows "waiting for a heavy-job slot…".
- Optimization log (zh/en): entry 9 now has the results and the final decision.

## 3.5.0 — 2026-12-13

### 中文
- **模型调用排队**：模型套餐同时最多只允许 10 个在途请求，超出会返回 400 `tier_limit_exceeded`。3.4.0 压测 14 / 20 并发时，这导致 5 / 9 个任务失败。
  - 现在 api（对话）和 worker（任务）共用 Redis 上的一个名额池，共 10 个名额，并**预留 1 个只给对话**，任务最多同时用 9 个。名额只在调用模型时占用。
  - 套餐仍然拒绝时，退避后重新排队，不再让任务失败；客户端也不再「去掉 stream_options 立刻重发」。
  - Redis 出错或等待超时会降级直接调用，绝不卡住任务。
  - 排队超过 2 秒时，任务进度里显示「等待模型空闲…」。
  - 每次模型调用记录排队耗时和调用耗时（`llm_call` 日志）。
- 配置：`LLM_CONCURRENCY_TOTAL=10`、`LLM_CONCURRENCY_RESERVED_INTERACTIVE=1`（设为 0 = 关闭）。
- 优化笔记（中英）新增第 9 条。

### English
- **Model-call queue**: the model plan allows at most 10 requests in flight and rejects the rest with 400 `tier_limit_exceeded`. In the v3.4.0 load tests at 14 and 20 concurrent tasks, that failed 5 and 9 tasks respectively.
  - The api (chat) and the worker (tasks) now share one Redis-backed pool of 10 slots, with **1 slot reserved for chat**, so tasks use at most 9 at once. A slot is held only while a model call is in flight.
  - When the plan still rejects a call, it backs off and queues again instead of failing the task; the client no longer immediately re-sends without `stream_options`.
  - On a Redis error or after a wait timeout, calls fall back to going straight through, so a task never gets stuck.
  - If a call has waited more than 2 s, the task's progress shows "waiting for the model…".
  - Every model call logs its queue time and call duration (`llm_call` log line).
- Config: `LLM_CONCURRENCY_TOTAL=10`, `LLM_CONCURRENCY_RESERVED_INTERACTIVE=1` (0 = off).
- Optimization log (zh/en): new entry 9.

## 3.4.0 — 2026-12-13

### 中文
- 沙箱的 CPU / 内存 request 可以用环境变量 `SANDBOX_CPU_REQUEST` / `SANDBOX_MEMORY_REQUEST` 覆盖，做容量实验不用再发版。值不合法时退回默认值（50m / 64Mi），不会把坏值写进 Pod。
- 线上默认值不变。

### English
- Sandbox CPU and memory requests can now be overridden with `SANDBOX_CPU_REQUEST` / `SANDBOX_MEMORY_REQUEST`, so capacity experiments no longer need a release. Invalid values fall back to the defaults (50m / 64Mi) and never reach the pod spec.
- Production defaults are unchanged.

## 3.3.1 — 2026-12-13

### 中文
- 修复：3.3.0 放宽配额后，同时运行的沙箱最多只到 7 个。原因是节点只有 2 核，常驻服务已经 request 了约 1281m，每个沙箱 100m 时第 8 个就排不上节点。沙箱 CPU request 改为 **50m**，10 个都能排上。
- 压测 CLI 遇到未知错误时，输出错误类型和错误码，不再只说「执行失败」。
- 优化笔记（中英）补上 3.3.0 的 6 / 8 / 10 并发压测数据、这两个坑和对比图。

### English
- Fix: after v3.3.0 raised the quota, at most 7 sandboxes ran at once. The node has 2 cores and the always-on services already request about 1281m, so at 100m per sandbox the 8th couldn't be scheduled. The sandbox CPU request is now **50m**, so all 10 fit.
- The load-test CLI now reports the error type and code on unknown errors, instead of just "failed".
- Optimization log (zh/en): added the v3.3.0 load-test results for 6/8/10 concurrent tasks, these two pitfalls, and a chart.

## 3.3.0 — 2026-12-12

### 中文
- **削峰第 3 步：降低预留、放宽配额**。沙箱内存 request 256Mi → 64Mi；配额从 6 个沙箱 / 3Gi / 3 核放宽到 **10 个 / 6Gi / 6 核**；`WORKER_PREFETCH` 6 → 10。每个沙箱的 limit 不变。
- 依据是 3.2.0 的 6 并发压测：配额预留满了 3Gi，所有沙箱实际合计只用了 962Mi，PPT 和 Word 却白白排队了 4–6 分钟。重活由令牌按内存限流，所以可以超卖。
- 优化笔记（中英）补上第 7 条的压测数据，新增第 8 条，并附图。

### English
- **Peak shaving, step 3: lower requests and raise the quota.** Sandbox memory request 256Mi → 64Mi; the quota goes from 6 sandboxes / 3Gi / 3 cores to **10 / 6Gi / 6 cores**; `WORKER_PREFETCH` 6 → 10. Per-sandbox limits are unchanged.
- Based on the 6-concurrent load test on 3.2.0: the quota had reserved its full 3Gi while all sandboxes together actually used at most 962Mi, yet the slide deck and Word doc waited 4–6 minutes for a slot. Heavy steps are throttled by memory-weighted tokens, which makes overcommit safe.
- Optimization log (zh/en): load-test results added to entry 7, new entry 8, plus charts.

## 3.2.0 — 2026-12-12

### 中文
- **削峰第 1 步：打开重活令牌，并按内存计份**。1 份约 256Mi，总共 6 份（约 1.5G），只留给正在干重活的沙箱。等模型回复的沙箱几乎不占内存，也就不占份额。
- 新增两类过闸的重活：`preview_video`（截预览帧，3 份），以及 `exec_build`（exec 里装依赖、构建、LibreOffice、ffmpeg、无头浏览器这类命令，1 份）。这类命令在**执行前**就能认出来，先拿令牌再跑。
- `withOp` 新增 `gateKind` 参数：令牌按哪一类计算，可以和落库记录的 kind 分开。
- 沙箱数量配额（6 个）暂时不变；下一步用压测验证后再放宽。
- 新增中英双语优化笔记 `docs/OPTIMIZATION-NOTES.md` / `.en.md`：每次优化都记下现象、排查方法、根因、改法和前后数据。

### English
- **Peak-shaving, step 1: the heavy-work token gate is on, and weights now count memory.** One token is about 256Mi; there are 6 in total (about 1.5G), reserved for sandboxes doing heavy work. A sandbox waiting on the model uses almost no memory, so it takes no tokens.
- Two more kinds of heavy work go through the gate: `preview_video` (capturing preview frames, 3 tokens) and `exec_build` (installs, builds, LibreOffice, ffmpeg and headless browsers run through exec, 1 token). These commands are recognised **before** they run, so they take a token first.
- `withOp` gains a `gateKind` option, so the kind used for tokens can differ from the kind written to the ops record.
- The sandbox quota stays at 6 for now; it will be raised after load testing.
- New optimization log (`docs/OPTIMIZATION-NOTES.en.md`, Chinese in `OPTIMIZATION-NOTES.md`): a running log of each optimisation — symptom, how it was investigated, root cause, fix, and before/after data.

## 3.1.3 — 2026-12-12

### 中文
- 修复：3.1.2 的 `preview_frames` 在线上每次 0.3 秒就失败。原因是复用渲染命令开头时按换行切分，切断了里面的多行 awk 程序，导致 shell 语法错误。现在改为共用 `remotionPrelude()`，并新增 `bash -n` 语法检查测试。
- 超出视频时长的帧号只截一次（以前会重复截最后一帧）。
- 实测：工具实际生成的命令在沙箱镜像里截 5 帧，耗时 47 秒，内存峰值 456Mi（旧方式为 1078Mi）。

### English
- Fix: in 3.1.2, `preview_frames` failed in production every time, within 0.3s. Reusing the start of the render command meant splitting it on newlines, which cut through a multi-line awk program and caused a shell syntax error. Both commands now share `remotionPrelude()`, and a new `bash -n` test checks the generated commands for syntax errors.
- Frame numbers beyond the end of the video are captured only once (the last frame used to be captured repeatedly).
- Measured: the command the tool actually generates captured 5 frames in the sandbox image in 47s, with peak memory of 456Mi (1078Mi with the old approach).

## 3.1.2 — 2026-12-12

### 中文
- 视频任务新增 `preview_frames` 工具：截预览帧时工程只打包一次、浏览器只开一次，沿用渲染的内存限制。exec 里的 `remotion still` 会被拦下并提示改用它。
- 实测（同一工程截 5 帧）：程序内存峰值从 1078Mi 降到 565Mi（-48%），含缓存从 1520Mi 降到 694Mi（-54%），耗时从 111 秒降到 44 秒。

### English
- Video tasks get a new `preview_frames` tool. When capturing preview frames it bundles the project once and opens the browser once, under the same memory limits as rendering. `remotion still` inside exec is now blocked, with a hint to use the new tool instead.
- Measured on the same project with 5 frames: peak process memory fell from 1078Mi to 565Mi (-48%), peak including file cache fell from 1520Mi to 694Mi (-54%), and time fell from 111s to 44s.

## 3.1.1 — 2026-12-12

### 中文
- 沙箱 Pod 新增任务类型标签 `fcloud.type`（site / video / slides …）；kube-state-metrics 导出沙箱的类型与规格标签。
- 看板「每个沙箱的内存」图例改为「任务类型 · 任务编号前 8 位」，例如「视频 · 01m9n63z」。
- 看板修正（#47）：沙箱配额仪表 No data、各服务按服务名合并、重启 / OOM 只列真实发生的。

### English
- Sandbox pods now carry a task-type label `fcloud.type` (site / video / slides …), and kube-state-metrics exports each sandbox's type and profile labels.
- The dashboard's "memory per sandbox" legend now reads "task type · first 8 characters of the task id", e.g. "视频 · 01m9n63z".
- Dashboard fixes (#47): the sandbox quota gauge no longer shows No data, services are merged by name, and restarts / OOM kills list only what actually happened.

## 3.1.0 — 2026-12-12

### 中文

**监控看板**
- 新增 `k8s/monitoring/`：VictoriaMetrics（兼容 Prometheus）+ Grafana + node-exporter + kube-state-metrics，精简配置，常驻内存约 250MB。
- Grafana 挂在站点的 `/grafana/` 下（经 web 容器的 nginx 转发，不需要新域名），登录账号由用户本人创建。
- 预置「fcloud 总览」看板：整机内存 / 内存压力 / CPU，各服务内存与重启、OOM 次数，沙箱配额预留与实际用量对比、每个沙箱的内存曲线。
- 新增 `docs/OBSERVABILITY.md`：fcloud 记录了什么、每条曲线怎么读、出问题先看哪里，以及学习路线。

### English

**Monitoring dashboard**
- New `k8s/monitoring/`: VictoriaMetrics (Prometheus-compatible), Grafana, node-exporter and kube-state-metrics in a lean setup using about 250MB of resident memory.
- Grafana is served under the site's `/grafana/` path through the web container's nginx, so no new domain is needed; the user creates the login account.
- Ships a "fcloud overview" dashboard: node memory, memory pressure and CPU; per-service memory, restarts and OOM kills; sandbox quota reservation versus actual usage; and memory per sandbox.
- New `docs/OBSERVABILITY.md`: what fcloud records, how to read each chart, where to look first when something breaks, and a learning path.

## 3.0.1 — 2026-12-12

### 中文

- 网页标题与分享摘要同步新口号「说一句话，网站就上线了」（浏览器标签、微信链接卡片显示的就是它）。

### English

- Page title and share description now match the new tagline, "Say it, your site is live" (shown in browser tabs and link previews).

## 3.0.0 — 2026-12-12

### 中文

**首页改版**
- 主标题改为「说一句话，网站就上线了」，突出做完直接给一个能分享的网址。
- 新增「作品」墙：18 个由 fcloud 生成的真实网页，两行反向滚动，点开就是在线演示。
- 产品区以网页为主打；PPT、Word、Excel、讲解视频、代码审查改为一组带真实封面的卡片。
- 数据条更新为「1 个网址 / 50+ 模板 / 6 种产物 / 100% 验收」，页脚与导航同步。

### English

**Landing page refresh**
- New headline, "Say one sentence and your site is live", leading with the shareable link you get back.
- New Work wall: 18 real pages generated by fcloud in two counter-scrolling rows, each opening its live demo.
- Websites lead the product section; PPT, Word, Excel, explainer video and code review become a grid of cards with real covers.
- The fact strip now reads 1 link / 50+ templates / 6 output types / 100% verified; nav and footer updated to match.

## 2.10.0 — 2026-12-09

### 中文

**移动端**
- 模板弹窗：搜索框单独一行，分类标签单独一行横向滑动，修复标签被压扁、文字溢出高亮底色的问题；卡片间距更紧凑。
- 模板填写卡在手机上改为单列；搜索框、填写项、编辑框字号统一为 16px，iOS 聚焦时不再自动放大页面。
- 触屏设备上消息的「复制 / 编辑 / 重新生成」按钮常显（没有悬停也能点到）；隐藏手机上无用的 Ctrl K 提示。

### English

**Mobile**
- Template picker: search gets its own row and the kind tabs scroll on a separate row, fixing squashed tabs whose label spilled outside the highlight; tighter card spacing.
- The template draft card uses a single column on phones; search, field and edit inputs use 16px text so iOS no longer zooms in on focus.
- On touch devices, Copy / Edit / Regenerate on messages are always visible; the Ctrl K hint is hidden on phones.

## 2.9.0 — 2026-12-09

### 中文

**模板**
- 文档、表格模板各补到 7 个：新增「会议纪要 / 个人简历 / 合作协议 / 项目复盘」和「课程表 / 库存管理 / OKR 目标 / 考勤统计」，都有高清封面。
- 模板弹窗加了搜索框（中英文名称和简介都能搜，名称命中的排前面），以及「最近」标签，记住最近用过的 8 个模板。

**对话**
- 侧栏可以按标题搜索对话；快捷键 ⌘/Ctrl+K 聚焦搜索，⌘/Ctrl+Shift+O 新建对话。
- 运行中在输入框按 Esc 即可停止。
- 最后一条自己的消息可以「编辑」后重新发送；助手回复下方有「复制」，最后一条回复可以「重新生成」。（目前是追加一轮新的对话，不会替换原来那一轮。）

### English

**Templates**
- Doc and Sheet templates grow to 7 each: new Meeting Minutes / Résumé / Service Agreement / Project Retrospective and Class Timetable / Inventory / OKR Tracker / Attendance, all with sharp covers.
- The template picker gains a search box (matches Chinese and English names and descriptions, name matches first) and a Recent tab with your last 8 templates.

**Chat**
- Search chats by title in the sidebar; ⌘/Ctrl+K jumps to search, ⌘/Ctrl+Shift+O starts a new chat.
- Press Esc in the composer to stop a running task.
- Edit and resend your last message; copy any assistant reply and regenerate the latest one. (Both add a new round rather than replacing the old one.)

## 2.8.0 — 2026-12-09

### 中文

**对话**
- 会话自动命名（类似 ChatGPT）：发出第一条消息后，模型在后台读一遍，起一个 4～12 字的主题标题（如「高端香水品牌官网」「Q3季度复盘PPT」），侧栏里逐字打出来替换临时标题。手动改过名、不是第一条消息、或模型出错时都保留原标题，不影响对话本身。
- 去掉对话时间线里的「停止」按钮，停止统一用输入框右下角的按钮。
- 侧栏会话按「今天 / 昨天 / 近 7 天 / 近 30 天 / 更早」分组。
- 很长的用户消息（例如模板发出的提示词）默认折叠成几行，点「展开全文」查看。

**模板**
- 选模板后不再把一两千字的提示词塞进输入框，改成在输入框上方显示模板卡：列出模板里要填的项（店名、地址、价格……），留空的由 AI 合理设定；输入框里写补充要求。需要时可以点「编辑完整提示词」回到原来的纯文本方式。
- 文档模板「周报 / 方案书 / 通知公文」和表格模板「月度预算 / 项目进度表 / 销售统计」换上高清封面，之前只有占位图。
- `scripts/template-posters.mjs` 支持按 id 只生成部分封面：`node scripts/template-posters.mjs doc-weekly xls-sales`。

### English

**Chat**
- Automatic conversation titles, ChatGPT-style: after your first message the model reads it in the background and picks a short topic title (e.g. "Q3 Review Deck"), which types itself into the sidebar in place of the temporary title. Titles you renamed yourself, later messages, and model errors leave the title alone and never block the chat.
- Removed the Stop button from the conversation timeline; stopping now lives only in the composer's button.
- The sidebar groups conversations into Today / Yesterday / Previous 7 days / Previous 30 days / Older.
- Very long user messages (such as prompts sent from a template) are collapsed to a few lines, with a Show more toggle.

**Templates**
- Picking a template no longer dumps a long prompt into the composer. A template card above the composer lists the fields to fill in (name, address, prices…); blanks are left for the AI to fill sensibly, and the composer takes any extra requests. "Edit full prompt" switches back to the old plain-text way.
- Sharp covers for the Doc templates Weekly Report / Proposal / Notice and the Sheet templates Monthly Budget / Project Tracker / Sales Report, which only had placeholders before.
- `scripts/template-posters.mjs` can render a subset of covers by id: `node scripts/template-posters.mjs doc-weekly xls-sales`.

## 2.6.0 — 2026-12-09

### 中文

**界面**
- 输入框的发送 / 停止按钮重新设计：改成圆形，运行时变成「墨色圆 + 圆角方块」，外圈一道金色细弧慢慢转，表示任务还在跑；点了停止后方块收成圆点、细弧变灰，等后台确认。发送箭头和停止方块之间用交叉变形切换，不再生硬跳变。
- 对话里「停止」按钮改成胶囊样式：圆圈里一个小方块，悬停变红，按下有回弹；停止中外圈变成转圈。
- 全站动效打磨：换成 iOS 风格的减速曲线和弹簧回弹；按钮、标签、菜单项按下都有缩放回馈；消息、菜单、模板卡片出现时带轻微模糊淡入；模板卡悬停时封面轻推近；滚动条变细；系统开启「减少动效」时自动关掉动画。

**模板**
- 视频模板「功能演示 / 客户见证 / 地图路线 / 倒计时开场」、PPT 模板「数据分析 / 新人培训 / 品牌提案 / 季度规划」换上高清封面（2 倍渲染），之前这 8 个没有封面，只显示模糊的占位图。
- 新增 `scripts/template-posters.mjs`，可重新生成这 8 张封面。

### English

**UI**
- Redesigned the composer's send / stop button: it is now round. While a task runs it turns into an ink circle with a rounded square, ringed by a slowly turning gold arc; after you press stop the square shrinks to a dot and the arc greys out until the server confirms. The arrow and the square cross-morph instead of snapping.
- The in-thread Stop button is now a pill: a small square inside a ring, red on hover, springy on press, with a spinner while stopping.
- Motion polish across the app: iOS-style deceleration and spring curves; press feedback on buttons, tabs and menu items; messages, menus and template cards fade in with a slight blur; template covers zoom gently on hover; slimmer scrollbars; animations switch off when the OS asks for reduced motion.

**Templates**
- Sharp, 2x-rendered covers for the video templates Feature Tour / Testimonial / Route Intro / Countdown Opener and the slide templates Data Review / Onboarding Guide / Brand Proposal / Quarterly Plan. These eight had no cover before and showed a blurry placeholder.
- Added `scripts/template-posters.mjs` to regenerate those covers.
