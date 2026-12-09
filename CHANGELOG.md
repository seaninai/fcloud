# 更新日志 / Changelog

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
