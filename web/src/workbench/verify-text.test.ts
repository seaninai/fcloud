// FinalCheck 验收清单英文文案（verify-text.ts）的回归测试。
//
// 下面 SAMPLES 里每一条都是 worker/src/verify/* 会发给前端的原话（变量填了具体值）。
// **worker 改了验收文案就要在这里加/改一行**，否则英文界面会漏回中文。
//
// 来源（行号为写这份清单时的 worker 代码）：
//   worker/src/verify/report.ts
//     :73  手机宽度（${width}px）/ 桌面宽度（${width}px）
//     :80  ${label}页面打开正常
//     :87  控制台没有报错
//     :88  控制台有 ${n} 条报错：${第一条报错}
//     :95  所有资源都加载成功
//     :96  ${n} 个资源加载失败，例如 ${describeFailedRequest(...)}
//     :103 没有横向溢出
//     :104 ${label}下页面横向溢出 ${px}px（用户要左右拖动才能看全）
//     :118 检查了 ${n} 个站内链接，都能打开
//     :119 ${n} 个站内链接打不开，例如 ${describeFailedRequest(...)}
//     :131 视频可以正常播放（${秒} 秒）/ 视频可以正常播放（时长正常）
//     :132 视频文件无法解码（media.detail 兜底）
//     :140-145 describeFailedRequest：不存在（404）/ 没有访问权限（403）/ 服务端出错（N）/
//             加载失败（reason）/ 返回 N / 加载失败
//     :188 这次没能完成自动验收（${reason}）（infraFailureReport）
//     :208 FinalCheck 验收通过：PPTX 能正常打开，页数符合要求，每页都有内容，中文字体正常，已生成 PDF 与预览图。
//     :210 FinalCheck 验收通过：文件能正常打开，内容非空，已生成预览图。
//     :211 FinalCheck 验收通过：页面在桌面和手机上都能正常打开，没有报错。
//     :225 验收没通过：${最严重的一条}（还有 ${n} 项问题）
//     :278-288 humanizeError 的人话（网络请求失败 … 未知错误），会嵌进上面那两句里单独出现
//   worker/src/verify/document.ts
//     :79/:95 文件不存在或为空（沙箱脚本里的 error 字段）
//     :80 不是有效的 docx（缺少 word/document.xml）
//     :96 不是有效的 xlsx（缺少 xl/workbook.xml）
//     :147 解析脚本没有输出
//     :163 解析结果不是合法 JSON
//     :170 Word 文件打不开：${error}
//     :179 Word 文件可以正常打开（${段落} 个段落[、${表格} 个表格]）
//     :180 Word 文件里没有任何段落，可能是空文档
//     :188 Excel 文件打不开：${error}
//     :199 Excel 文件里没有工作表
//     :201 工作表「${sheet}」是空的
//     :202 Excel 文件可以正常打开（${n} 个工作表：${a、b、c…}）
//     :207 没有公式错误值 / 表格里有错误值：${#REF!、#DIV/0!}
//     :244 LibreOffice 或 PDF 工具无法导出预览
//     :249 没有生成有效的 PNG 预览图
//     :253 预览图尺寸不正确
//     :264 沙箱未能完成预览图导出
//     :297 解析脚本执行失败（exit ${code}）
//     :317 这次没能生成预览图（${error}），文档本身可以正常打开
//     :339 已生成首屏预览图
//     :358 公式计算后没有错误值
//     :359 表格里有计算后的错误值：${…}
//     :49  产物文件名含不支持的字符：${JSON.stringify(name)}
//   worker/src/verify/slides.ts
//     :182 PowerPoint 可以正常打开（${n} 页）/ PowerPoint 打不开：没有找到任何幻灯片
//     :191 PPTX 内部 ${a} 页，PDF 却是 ${b} 页
//     :193 共 ${n} 页（上限 ${max} 页）
//     :195 共 ${n} 页
//     :196 共 ${n} 页（要求约 ${want} 页，允许 ±1）
//     :203 没有生成 PDF，无法检查空白页
//     :205 每一页都有内容，没有空白页
//     :206 第 ${页码} 页是空白页
//     :215 中文字体已设置为 Noto Sans CJK SC，PDF 中文字体正常
//     :217 PDF 没有嵌入中文字体（字体：${…}），中文可能显示成方框
//     :218 PPTX 里没有设置 Noto Sans CJK SC，中文可能显示成方框
//     :226 版式是 16:9
//     :227 读不到幻灯片尺寸 / 版式不是 16:9（宽高比 ${x}）
//     :233 已生成可下载的 PDF / PDF 没有生成，用户无法下载 PDF
//     :239 已生成首页预览图 / 没有生成首页预览图
//     :271 PPTX 文件名不合法：${error.message}
//     :291 验收镜像缺少 LibreOffice Impress / poppler 工具
//     :304-306 PowerPoint 打不开：不是合法的 .pptx 或没有任何幻灯片
//   worker/src/verify/video.ts
//     :92  视频在 ${10%、35%…} 处接近纯色，请补充画面内容后重新渲染视频
//     :93  视频中段抽查画面有清晰内容
//     :95  。首尾抽查中 ${10%、90%} 处接近纯色，允许淡入或淡出（拼在 :92/:93 后面）
//     :102 四个抽查时点都有清晰的画面内容
//     :108 四张抽帧几乎相同，请添加可见的动画或镜头变化后重新渲染视频
//     :109 抽查时点之间有可见的画面变化
//     :147 MP4 里没有视频画面，请重新渲染
//     :153/:190 视频文件无法解码（可能没有正确封装成 mp4）
//     :157 视频时长为 0，可能是空文件
//     :169 视频文件不在产物目录内
//     :188 无法清理上次生成的视频封面
//     :189 视频验收工具不可用或已超时
//     :201 视频在 ${n}% 的位置无法解码出画面，请重新渲染视频 / 视频无法解码出画面，请重新渲染视频
//     :203 抽帧工具未能生成视频封面
//     :205 无法读取视频抽帧统计
//     :211 FinalCheck 验收通过：视频能正常播放，抽查画面有变化，已生成封面。
//   worker/src/verify/browser.ts
//     :101 验收脚本执行失败（exit ${code}）：${stderr 尾部}
//     :110 验收脚本没有输出结果
//     :116 验收结果解析失败：${error.message}
//     :155 通过 / 未通过（check 没有 detail 时的兜底）
//   worker/src/verify/script.ts（沙箱脚本里拼出来、经 browser.ts 冒出来的）
//     :142 CDP 超时：${method}
//     :189 chromium 没能启动：${stderr}
//     :193 CDP 连接超时
//     :195 CDP 连接失败
//   worker/src/sandbox/paths.ts（document.ts / slides.ts 校验文件名时会抛，会拼进上面两条）
//     :16  路径越界：${path} 不在 /workspace 内
//   worker/src/queue/lifecycle.ts（把验收 summary 原话嵌进日志）
//     :625 这次没能自动验收（${summary}），任务照常完成
//     :632 验收没通过，让 agent 修（第 ${n}/${max} 轮）：${summary}
import { describe, expect, it } from 'vitest';
import { localizeServerText } from './server-text.js';
import { VERIFY_RULES, localizeVerifyText } from './verify-text.js';

const CJK = /[一-鿿]/;

/** 全部验收清单原话（变量填具体值；嵌套句也在里面）。 */
const SAMPLES: readonly string[] = [
  '另有 2 个文件没有逐个验收（每个任务最多验收 8 个）：report-9.docx、report-10.docx',
  // report.ts：视口
  '手机宽度（390px）页面打开正常',
  '桌面宽度（1440px）页面打开正常',
  '控制台没有报错',
  // worker/src/verify/visual.ts（3.10.0）
  '视觉检查通过：截图里没有看到严重的显示问题',
  // 问题描述由模型按需求的语言写：英文需求 → 英文描述
  '视觉检查发现：On mobile the heading is covered by the hero image',
  '控制台有 1 条报错：Uncaught TypeError: x is not a function',
  '控制台有 3 条报错：Failed to load resource: the server responded with a status of 404',
  '所有资源都加载成功',
  '1 个资源加载失败，例如 /assets/main.js 不存在（404）',
  '3 个资源加载失败，例如 request 1234 加载失败（net::ERR_CONNECTION_REFUSED）',
  '没有横向溢出',
  '手机宽度（390px）下页面横向溢出 120px（用户要左右拖动才能看全）',
  '桌面宽度（1440px）下页面横向溢出 48px（用户要左右拖动才能看全）',
  // report.ts：断链
  '检查了 1 个站内链接，都能打开',
  '检查了 12 个站内链接，都能打开',
  '2 个站内链接打不开，例如 /about 返回 500',
  // report.ts：视频时长
  '视频可以正常播放（12.5 秒）',
  '视频可以正常播放（时长正常）',
  // report.ts：describeFailedRequest 的六种片段
  '/a.png 不存在（404）',
  '/b.html 没有访问权限（403）',
  '/c.js 服务端出错（503）',
  'request 77 加载失败（net::ERR_NAME_NOT_RESOLVED）',
  '/e.png 返回 418',
  '/f.css 加载失败',
  // report.ts：summarize / infraFailureReport
  '这次没能完成自动验收（网络请求失败）',
  '这次没能完成自动验收（验收用的浏览器没能启动）',
  'FinalCheck 验收通过：页面在桌面和手机上都能正常打开，没有报错。',
  'FinalCheck 验收通过：文件能正常打开，内容非空，已生成预览图。',
  'FinalCheck 验收通过：PPTX 能正常打开，页数符合要求，每页都有内容，中文字体正常，已生成 PDF 与预览图。',
  '验收没通过：控制台有 1 条报错：Uncaught TypeError',
  '验收没通过：手机宽度（390px）下页面横向溢出 32px（用户要左右拖动才能看全）（还有 1 项问题）',
  // lifecycle.ts 把验收 summary 嵌进日志原话（:625 / :632），一并走 localizeServerText
  '这次没能自动验收（FinalCheck 验收通过：页面在桌面和手机上都能正常打开，没有报错。），任务照常完成',
  '验收没通过，让 agent 修（第 1/2 轮）：验收没通过：控制台有 1 条报错：Uncaught TypeError',
  // report.ts：humanizeError 的人话
  '网络请求失败',
  '步骤超时，已停止',
  '验收用的浏览器没能启动',
  '视频文件无法解码',
  '没有权限访问需要的文件',
  '缺少需要的文件',
  '沙箱执行出错',
  '恢复上一轮的源码失败',
  '运行环境准备超时，请稍后重试',
  '未知错误',
  '未知',

  // document.ts：docx / xlsx
  '文件不存在或为空',
  '不是有效的 docx（缺少 word/document.xml）',
  '不是有效的 xlsx（缺少 xl/workbook.xml）',
  '解析脚本没有输出',
  '解析结果不是合法 JSON',
  '解析脚本执行失败（exit 1）',
  '产物文件名含不支持的字符："a|b.docx"',
  '路径越界：/etc/passwd 不在 /workspace 内',
  'Word 文件打不开：解析结果不是合法 JSON',
  'Word 文件打不开：不是有效的 docx（缺少 word/document.xml）',
  'Word 文件可以正常打开（12 个段落、3 个表格）',
  'Word 文件可以正常打开（1 个段落）',
  'Word 文件里没有任何段落，可能是空文档',
  'Excel 文件打不开：不是有效的 xlsx（缺少 xl/workbook.xml）',
  'Excel 文件里没有工作表',
  '工作表「Sheet1」是空的',
  'Excel 文件可以正常打开（1 个工作表：Sheet1）',
  'Excel 文件可以正常打开（4 个工作表：Q1、Q2、Q3…）',
  '没有公式错误值',
  '表格里有错误值：#REF!、#DIV/0!',
  '公式计算后没有错误值',
  '表格里有计算后的错误值：#VALUE!、#N/A',
  '已生成首屏预览图',
  'LibreOffice 或 PDF 工具无法导出预览',
  '没有生成有效的 PNG 预览图',
  '预览图尺寸不正确',
  '沙箱未能完成预览图导出',
  '这次没能生成预览图（LibreOffice 或 PDF 工具无法导出预览），文档本身可以正常打开',
  '这次没能生成预览图（没有生成有效的 PNG 预览图），文档本身可以正常打开',
  '这次没能生成预览图（预览图尺寸不正确），文档本身可以正常打开',
  '这次没能生成预览图（沙箱未能完成预览图导出），文档本身可以正常打开',

  // slides.ts：pptx
  'PowerPoint 可以正常打开（5 页）',
  'PowerPoint 可以正常打开（1 页）',
  'PowerPoint 打不开：没有找到任何幻灯片',
  'PowerPoint 打不开：不是合法的 .pptx 或没有任何幻灯片',
  'PPTX 文件名不合法：产物文件名含不支持的字符："a/b.pptx"',
  'PPTX 文件名不合法：路径越界：/etc/passwd 不在 /workspace 内',
  'LibreOffice 没能把 PPTX 转成 PDF',
  'PPTX 内部 5 页，PDF 却是 6 页',
  '共 6 页（上限 6 页）',
  '共 1 页（上限 10 页）',
  '共 1 页（要求约 1 页，允许 ±1）',
  '共 3 页（要求约 10 页，允许 ±1）',
  '共 5 页',
  '没有生成 PDF，无法检查空白页',
  '每一页都有内容，没有空白页',
  '第 3 页是空白页',
  '第 2、5 页是空白页',
  '中文字体已设置为 Noto Sans CJK SC，PDF 中文字体正常',
  'PDF 没有嵌入中文字体（字体：Arial、Helvetica），中文可能显示成方框',
  'PDF 没有嵌入中文字体（字体：未知），中文可能显示成方框',
  'PPTX 里没有设置 Noto Sans CJK SC，中文可能显示成方框',
  '版式是 16:9',
  '读不到幻灯片尺寸',
  '版式不是 16:9（宽高比 1.333）',
  '已生成可下载的 PDF',
  'PDF 没有生成，用户无法下载 PDF',
  '已生成首页预览图',
  '没有生成首页预览图',
  '验收镜像缺少 LibreOffice Impress / poppler 工具',
  '验收没通过：PowerPoint 打不开：不是合法的 .pptx 或没有任何幻灯片',
  '这次没能完成自动验收（验收镜像缺少 LibreOffice Impress / poppler 工具）',

  // video.ts
  '视频在 10%、35%、65%、90% 处接近纯色，请补充画面内容后重新渲染视频',
  '视频在 35%、65% 处接近纯色，请补充画面内容后重新渲染视频。首尾抽查中 10%、90% 处接近纯色，允许淡入或淡出',
  '视频中段抽查画面有清晰内容。首尾抽查中 10% 处接近纯色，允许淡入或淡出',
  '视频中段抽查画面有清晰内容',
  '四个抽查时点都有清晰的画面内容',
  '四张抽帧几乎相同，请添加可见的动画或镜头变化后重新渲染视频',
  '抽查时点之间有可见的画面变化',
  'MP4 里没有视频画面，请重新渲染',
  '视频文件无法解码（可能没有正确封装成 mp4）',
  '视频时长为 0，可能是空文件',
  '视频在 65% 的位置无法解码出画面，请重新渲染视频',
  '视频无法解码出画面，请重新渲染视频',
  '视频文件不在产物目录内',
  '无法清理上次生成的视频封面',
  '视频验收工具不可用或已超时',
  '抽帧工具未能生成视频封面',
  '无法读取视频抽帧统计',
  'FinalCheck 验收通过：视频能正常播放，抽查画面有变化，已生成封面。',
  '这次没能完成自动验收（无法读取视频抽帧统计）',

  // browser.ts / script.ts：验收工具本身出错
  '验收脚本执行失败（exit 1）：VERIFY_ERROR: TypeError: document is not defined',
  '验收脚本没有输出结果',
  '验收结果解析失败：Unexpected token < in JSON at position 0',
  '通过',
  '未通过',
  'CDP 超时：Runtime.evaluate',
  'chromium 没能启动：stderr is empty',
  'CDP 连接超时',
  'CDP 连接失败',
];

describe('FinalCheck 验收清单的英文版', () => {
  it('中文界面原样返回', () => {
    for (const text of SAMPLES) expect(localizeServerText(text, 'zh')).toBe(text);
  });

  it('每一条验收文案在英文界面下都不含中文', () => {
    for (const text of SAMPLES) {
      const out = localizeServerText(text, 'en');
      expect(CJK.test(out), `${text} → ${out}`).toBe(false);
    }
  });

  it('带变量的几条断言具体英文（不是空翻）', () => {
    expect(localizeServerText('手机宽度（390px）页面打开正常', 'en'))
      .toBe('Page opens normally at mobile width (390px)');
    expect(localizeServerText('1 个资源加载失败，例如 /assets/main.js 不存在（404）', 'en'))
      .toBe('1 resource failed to load, e.g. /assets/main.js is missing (404)');
    expect(localizeServerText('共 3 页（要求约 10 页，允许 ±1）', 'en'))
      .toBe('3 slides (about 10 requested, ±1 allowed)');
    // 嵌套：外层句子套着内层验收项原话
    expect(localizeServerText('验收没通过：手机宽度（390px）下页面横向溢出 32px（用户要左右拖动才能看全）（还有 1 项问题）', 'en'))
      .toBe('Verification failed: Page overflows horizontally by 32px at mobile width (390px) (users have to scroll sideways) (plus 1 more issue)');
    expect(localizeServerText('这次没能完成自动验收（验收用的浏览器没能启动）', 'en'))
      .toBe('Automatic verification could not run (The browser used for verification could not start)');
    expect(localizeServerText('第 2、5 页是空白页', 'en')).toBe('Blank slides: 2, 5');
    // lifecycle.ts 的日志原话：嵌套的验收 summary 也要翻掉
    expect(localizeServerText('验收没通过，让 agent 修（第 1/2 轮）：验收没通过：控制台有 1 条报错：Uncaught TypeError', 'en'))
      .toBe('Verification failed; asking the agent to fix it (round 1/2): Verification failed: 1 console error: Uncaught TypeError');
    expect(localizeServerText('这次没能自动验收（FinalCheck 验收通过：页面在桌面和手机上都能正常打开，没有报错。），任务照常完成', 'en'))
      .toBe('Automatic verification could not run (FinalCheck passed: the page opens on desktop and mobile with no errors); the task completed anyway');
    expect(localizeServerText('框外的一句无关中文', 'en')).toBe('框外的一句无关中文');
  });

  it('VERIFY_RULES 里的每条正则都能命中样例（防止收集到了但规则写歪）', () => {
    for (const [pattern] of VERIFY_RULES) {
      const hit = SAMPLES.some((text) => pattern.test(text.trim()));
      expect(hit, `没有样例命中这条规则：${pattern}`).toBe(true);
    }
  });

  it('localizeServerText 已经接上 VERIFY_RULES（面板走的就是这条路径）', () => {
    const sample = '控制台没有报错';
    expect(localizeServerText(sample, 'en')).toBe('No console errors');
    expect(localizeVerifyText(sample, 'en')).toBe('No console errors');
  });
});
