# 更新日志 / Changelog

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
