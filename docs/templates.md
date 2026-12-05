# 模板演示与缩略图

网页和 PPT 模板的场景、设计规范分别来自 `web/src/workbench/templates.ts` 和 `web/src/workbench/styles.ts`。

1. 在 `web/public/templates/<id>/index.html` 实现完整演示。用虚构的中文内容与手绘 CSS、SVG 或 Canvas 图形。本地资源用相对路径，字体使用系统字体栈。
2. 生成与注册项 `image` 对应的 `web/public/templates/<id>.webp` 后，将 ID 加入 `web/src/workbench/template-demos.ts`。工作台用此列表显示独立的「看演示」链接。
3. 检查桌面 1440 和手机 390、375 下的效果和操作。验证无控制台错误、横向溢出和外部网络请求。PPT 还需验证点击、方向键、空格、滑动翻页和 URL 页码恢复。

## 重新截图

首次安装依赖和浏览器内核后，从仓库根目录执行以下命令。

```sh
npm ci
npx playwright install chromium
node scripts/template-shots.mjs
```

脚本用无头 Chromium 访问静态页面，截取 1440×900 首屏，缩为 1200×750、质量 80 的 WebP。单张上限 150 KB，演示源文件合计上限 1.5 MB。可通过 `--ids` 传入用逗号分隔的 ID 只重截一组模板。

用 `--evidence <目录>` 保留桌面、手机和 PPT 各页截图，用 `--collage <文件.png>` 生成四列拼图。加上 `--collage-only` 可以直接拼接已有的 WebP。已有受支持的 Chrome 或 Edge 时，可以设置 `PLAYWRIGHT_CHANNEL=chrome` 或 `PLAYWRIGHT_CHANNEL=msedge`。

从仓库根目录执行以下命令，可用已提交的 16 张缩略图重建验收拼图。

```sh
node scripts/template-shots.mjs --collage-only --collage docs/template-previews/templates-4x4.png
```

PPT 演示使用 `../_deck/navigation.js` 处理翻页。将所有带 `data-slide` 的页面放进 `data-stage` 画布，除首张外加 `hidden`。用 `data-prev` 和 `data-next` 标记两个按钮，用 `data-count` 标记页码。画布保持 16:9，并设 `touch-action: pan-y` 以支持左右滑动。
