# issue #38 验收证据

`docs/` 下本来就有其它验收留档，这里放 issue #38（管理后台任务页）的截图与动效。
这些是 issue 验收第 4 条要求「PR 里贴图」的原始文件：GitHub 的 API 没有附件上传端点，
只能把图作为仓库内容放进 PR 才能在正文里内联显示。

| 文件 | 内容 | 采集条件 |
|---|---|---|
| `38-1440-firstscreen.jpg` | 任务页首屏（20 条 + 加载更多） | Playwright，1440×900 真视口 |
| `38-1440-panel.jpg` | 展开重活面板（表格下方全宽面板，「重活」列完整可见） | 同上 |
| `38-390-cards.jpg` | 窄屏卡片布局 + 卡片内展开的重活面板 | 390×844 真视口（deviceScaleFactor 2） |
| `38-motion.gif` | 「加载更多」新行淡入 + 面板 grid-rows 展开 | 24 帧，约 3 秒 |

采集脚本不在仓库里（一次性取证用），关键数据记录在 PR 描述中：

- 1440：`docScrollWidth == docClientWidth == 1440`、表格容器 `982 == 982`、
  「重活」列右边缘 1211 ≤ 容器右边缘 1212
- 390：`docScrollWidth == docClientWidth == 390`、卡片宽 350、面板宽 348（在卡片内）
- 展开面板前后 `<th>` 宽度数组完全一致（`[216,89,56,73,89,89,81,73,129,89]`）
- `prefers-reduced-motion: reduce` 下 `transition-duration: 0s`、行动画 `none`
