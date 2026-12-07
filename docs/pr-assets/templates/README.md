# 模板库置顶 8 个模板的验收截图

两张都是模板选择器（网页标签）的真实浏览器截图，没有真实用户数据、邮箱、主机名或内网地址。

| 文件 | 尺寸 | 说明 |
|---|---|---|
| `desktop-1440.webp` | 1440px 宽 | 前两行正好是 8 个置顶模板；每张预览图都是我们自己演示站的真实截图，「看演示」指向 S3 上的演示站 |
| `mobile-375.webp` | 375px 宽 | 两列布局，8 个模板连续排列；卡片、描述、演示链接均未溢出 |

演示站是我们自己实现的单文件静态页，上传到对象存储 `sites` bucket 的 `tpl-<id>/`，通过 `https://fcloud-files.cncloud.uk/p/tpl-<id>/` 展示。模板版式参考 VibeFather 的免费模板（CC BY-NC 4.0），提示词已中文重写、素材改为纯 CSS/SVG/Canvas；商用需另行取得 VibeFather Pro 授权，详见 `docs/THIRD_PARTY.md`。
