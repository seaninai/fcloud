// FinalCheck 验收清单（`name` 以 `verify` 开头的 tool 事件）的英文文案。
//
// 为什么放前端、不按语言让 worker 出两套字：验收事件会落库、刷新页面时整段回放，
// 老任务的记录切到英文也要能看。服务端继续出中文，这里按整句正则翻。
//
// 规则表与 server-text.ts 的 RULES 同形：`[正则, 英文 | 生成函数]`，正则一律 `^...$`
// 锚定整句，认不出来的原样返回（页面里的第三方报错本来就多半是英文）。
//
// 嵌套：有些句子本身包含另一句（`3 个资源加载失败，例如 /a.png 不存在（404）`、
// `验收没通过：控制台没有报错`、`这次没能完成自动验收（网络请求失败）`）。外层规则
// 用 fragment() 把内层片段再跑一遍同一张表，所以下面每条规则也都能单独当整句命中
// （verify-text.test.ts 里有断言）。
//
/// 改 worker 文案时要同步这里（含行号的清单在 verify-text.test.ts 开头）：
/// worker/src/verify/{report,document,slides,video,browser,script}.ts
import type { Lang } from '../i18n.js';

type Rule = readonly [RegExp, string | ((...groups: string[]) => string)];

/** 单个 / 多个：英文要区分。 */
const one = (n: string, single: string, plural: string): string => (n === '1' ? single : plural);

/**
 * 只跑一遍规则表（不递归），给嵌套片段用。
 *
 * 函数声明提升，下面的规则表函数在调用时才用到它，所以先声明不会循环。
 */
function fragment(text: string): string {
  const trimmed = text.trim();
  for (const [pattern, out] of VERIFY_RULES) {
    const m = pattern.exec(trimmed);
    if (m) return typeof out === 'string' ? out : out(...m.slice(1).map((g) => g ?? ''));
  }
  return trimmed;
}

/** 中文顿号列表 → 英文逗号列表；列表项本身也可能是要翻的短语（如字体里的「未知」）。 */
const list = (text: string): string => text.split('、').map(fragment).join(', ');

/**
 * 验收清单文案 → 英文。
 *
 * 顺序：先具体（带变量的）后笼统，避免长句被短规则截走。整句都锚定了 `^...$`，
 * 所以「共 5 页（上限 6 页）」不会被「共 5 页」抢走。
 */
export const VERIFY_RULES: Array<[RegExp, string | ((...m: string[]) => string)]> = [
  // ---------- worker/src/verify/report.ts：checksForViewport（视口） ----------
  [/^手机宽度（(\d+)px）页面打开正常$/, (w) => `Page opens normally at mobile width (${w}px)`],
  [/^桌面宽度（(\d+)px）页面打开正常$/, (w) => `Page opens normally at desktop width (${w}px)`],
  [/^控制台没有报错$/, 'No console errors'],
  // 3.14.2 交付文件超过逐个验收上限（worker/src/queue/deliverables.ts unverifiedFilesCheck）
  [/^另有 (\d+) 个文件没有逐个验收（每个任务最多验收 (\d+) 个）：([\s\S]*)$/, (n, max, names) => `${n} more file(s) were not checked one by one (at most ${max} per task): ${names}`],
  // 3.10.0 视觉检查（问题描述由模型按用户需求的语言写，这里只翻前缀）
  [/^视觉检查通过：截图里没有看到严重的显示问题$/, 'Visual check passed: no serious display problems in the screenshots'],
  [/^视觉检查发现：([\s\S]+)$/, (issues) => `Visual check found: ${issues}`],
  [/^控制台有 (\d+) 条报错：([\s\S]*)$/, (n, raw) => `${n} ${one(n, 'console error', 'console errors')}: ${raw.trim()}`],
  [/^所有资源都加载成功$/, 'All resources loaded'],
  [/^(\d+) 个资源加载失败，例如 ([\s\S]*)$/, (n, what) => `${n} ${one(n, 'resource', 'resources')} failed to load, e.g. ${fragment(what)}`],
  [/^没有横向溢出$/, 'No horizontal overflow'],
  [/^手机宽度（(\d+)px）下页面横向溢出 (\d+)px（用户要左右拖动才能看全）$/, (w, px) => `Page overflows horizontally by ${px}px at mobile width (${w}px) (users have to scroll sideways)`],
  [/^桌面宽度（(\d+)px）下页面横向溢出 (\d+)px（用户要左右拖动才能看全）$/, (w, px) => `Page overflows horizontally by ${px}px at desktop width (${w}px) (users have to scroll sideways)`],

  // ---------- report.ts：checksForLinks（断链） ----------
  [/^检查了 (\d+) 个站内链接，都能打开$/, (n) => `Checked ${n} internal ${one(n, 'link', 'links')}, all open`],
  [/^(\d+) 个站内链接打不开，例如 ([\s\S]*)$/, (n, what) => `${n} internal ${one(n, 'link is', 'links are')} broken, e.g. ${fragment(what)}`],

  // ---------- report.ts：checksForMedia（视频时长） ----------
  [/^视频可以正常播放（([\d.]+) 秒）$/, (s) => `Video plays fine (${s}s)`],
  [/^视频可以正常播放（时长正常）$/, 'Video plays fine (duration OK)'],

  // ---------- report.ts：describeFailedRequest（嵌套在「例如 …」里的片段） ----------
  // 路径可能是 `/a.png`，也可能是加载失败时脚本给的 `request 1234`（含空格），所以用 [\s\S]+。
  [/^([\s\S]+) 不存在（404）$/, (p) => `${p} is missing (404)`],
  [/^([\s\S]+) 没有访问权限（403）$/, (p) => `${p} is not accessible (403)`],
  [/^([\s\S]+) 服务端出错（(\d+)）$/, (p, code) => `${p} returned a server error (${code})`],
  [/^([\s\S]+) 加载失败（([\s\S]+)）$/, (p, why) => `${p} failed to load (${why})`],
  [/^([\s\S]+) 返回 (\d+)$/, (p, code) => `${p} returned ${code}`],
  [/^([\s\S]+) 加载失败$/, (p) => `${p} failed to load`],

  // ---------- report.ts：summarize / infraFailureReport（给用户的一句话） ----------
  [/^FinalCheck 验收通过：PPTX 能正常打开，页数符合要求，每页都有内容，中文字体正常，已生成 PDF 与预览图。$/, 'FinalCheck passed: the PPTX opens, page count checks out, every slide has content, Chinese text renders, PDF and preview generated'],
  [/^FinalCheck 验收通过：文件能正常打开，内容非空，已生成预览图。$/, 'FinalCheck passed: the file opens, content is not empty, preview generated'],
  [/^FinalCheck 验收通过：页面在桌面和手机上都能正常打开，没有报错。$/, 'FinalCheck passed: the page opens on desktop and mobile with no errors'],
  [/^验收没通过：([\s\S]*?)（还有 (\d+) 项问题）$/, (detail, rest) => `Verification failed: ${fragment(detail)} (plus ${rest} more ${one(rest, 'issue', 'issues')})`],
  [/^验收没通过：([\s\S]*)$/, (detail) => `Verification failed: ${fragment(detail)}`],
  [/^这次没能完成自动验收（([\s\S]*)）$/, (why) => `Automatic verification could not run (${fragment(why)})`],

  // ---------- report.ts：humanizeError 的人话（会嵌进上面那句，也会单独出现） ----------
  // 与 server-text.ts 的 REASONS 是同一批文案；放这里是为了让嵌套句也能整句变成英文。
  [/^网络请求失败$/, 'Network request failed'],
  [/^步骤超时，已停止$/, 'A step timed out and was stopped'],
  [/^验收用的浏览器没能启动$/, 'The browser used for verification could not start'],
  [/^视频文件无法解码$/, 'The video file could not be decoded'],
  [/^没有权限访问需要的文件$/, 'No permission to access a required file'],
  [/^缺少需要的文件$/, 'A required file is missing'],
  [/^沙箱执行出错$/, 'The sandbox hit an error'],
  [/^恢复上一轮的源码失败$/, "Could not restore the previous round's source"],
  [/^运行环境准备超时，请稍后重试$/, 'Setting up the environment timed out. Please try again later'],
  [/^未知错误$/, 'Unknown error'],
  [/^未知$/, 'unknown'],

  // ---------- worker/src/verify/document.ts：docx / xlsx ----------
  [/^文件不存在或为空$/, 'File is missing or empty'],
  [/^不是有效的 docx（缺少 word\/document\.xml）$/, 'Not a valid docx (word/document.xml is missing)'],
  [/^不是有效的 xlsx（缺少 xl\/workbook\.xml）$/, 'Not a valid xlsx (xl/workbook.xml is missing)'],
  [/^解析脚本没有输出$/, 'The parse script printed nothing'],
  [/^解析结果不是合法 JSON$/, 'The parse output is not valid JSON'],
  [/^解析脚本执行失败（exit (\d+)）$/, (code) => `Parse script failed (exit ${code})`],
  [/^产物文件名含不支持的字符：([\s\S]*)$/, (name) => `File name has unsupported characters: ${name}`],
  [/^路径越界：([\s\S]+) 不在 \/workspace 内$/, (p) => `Path escapes the workspace: ${p} is outside /workspace`],
  [/^Word 文件打不开：([\s\S]*)$/, (why) => `Word document won't open: ${fragment(why)}`],
  [/^Word 文件可以正常打开（(\d+) 个段落、(\d+) 个表格）$/, (p, t) => `Word document opens (${p} paragraphs, ${t} tables)`],
  [/^Word 文件可以正常打开（(\d+) 个段落）$/, (p) => `Word document opens (${one(p, '1 paragraph', `${p} paragraphs`)})`],
  [/^Word 文件里没有任何段落，可能是空文档$/, 'The Word document has no paragraphs; it may be empty'],
  [/^Excel 文件打不开：([\s\S]*)$/, (why) => `Excel workbook won't open: ${fragment(why)}`],
  [/^Excel 文件里没有工作表$/, 'The Excel workbook has no sheets'],
  [/^工作表「([\s\S]+)」是空的$/, (name) => `Sheet "${name}" is empty`],
  [/^Excel 文件可以正常打开（(\d+) 个工作表：([\s\S]*)）$/, (n, sheets) => `Excel workbook opens (${n} ${one(n, 'sheet', 'sheets')}: ${list(sheets)})`],
  [/^没有公式错误值$/, 'No formula errors'],
  [/^表格里有错误值：([\s\S]*)$/, (errors) => `Spreadsheet has error values: ${list(errors)}`],
  [/^公式计算后没有错误值$/, 'No errors after recalculating formulas'],
  [/^表格里有计算后的错误值：([\s\S]*)$/, (errors) => `Spreadsheet has errors after recalculation: ${list(errors)}`],
  [/^已生成首屏预览图$/, 'Generated a first-page preview'],
  [/^这次没能生成预览图（([\s\S]*)），文档本身可以正常打开$/, (why) => `Could not generate a preview (${fragment(why)}); the document itself opens fine`],
  [/^LibreOffice 或 PDF 工具无法导出预览$/, 'LibreOffice or the PDF tools could not export a preview'],
  [/^没有生成有效的 PNG 预览图$/, 'No valid PNG preview was produced'],
  [/^预览图尺寸不正确$/, 'Preview image size is wrong'],
  [/^沙箱未能完成预览图导出$/, 'The sandbox could not export a preview'],

  // ---------- worker/src/verify/slides.ts：pptx ----------
  [/^PowerPoint 可以正常打开（(\d+) 页）$/, (n) => `PowerPoint opens (${n} ${one(n, 'slide', 'slides')})`],
  [/^PowerPoint 打不开：没有找到任何幻灯片$/, 'PowerPoint won\'t open: no slides found'],
  [/^PowerPoint 打不开：不是合法的 \.pptx 或没有任何幻灯片$/, "PowerPoint won't open: not a valid .pptx or it has no slides"],
  [/^PPTX 文件名不合法：产物文件名含不支持的字符：([\s\S]*)$/, (name) => `Invalid PPTX file name (unsupported characters): ${name}`],
  [/^PPTX 文件名不合法：([\s\S]*)$/, (why) => `Invalid PPTX file name: ${fragment(why)}`],
  [/^LibreOffice 没能把 PPTX 转成 PDF$/, 'LibreOffice could not convert the PPTX to PDF'],
  [/^PPTX 内部 (\d+) 页，PDF 却是 (\d+) 页$/, (a, b) => `The PPTX has ${a} slides but the PDF has ${b} pages`],
  [/^共 (\d+) 页（上限 (\d+) 页）$/, (n, max) => `${n} ${one(n, 'slide', 'slides')} (limit ${max})`],
  [/^共 (\d+) 页（要求约 (\d+) 页，允许 ±1）$/, (n, want) => `${n} ${one(n, 'slide', 'slides')} (about ${want} requested, ±1 allowed)`],
  [/^共 (\d+) 页$/, (n) => `${n} ${one(n, 'slide', 'slides')}`],
  [/^没有生成 PDF，无法检查空白页$/, "No PDF was generated, so blank slides can't be checked"],
  [/^每一页都有内容，没有空白页$/, 'Every slide has content, no blank pages'],
  [/^第 ([\d、]+) 页是空白页$/, (pages) => `Blank ${one(String(pages.split('、').length), 'slide', 'slides')}: ${list(pages)}`],
  [/^中文字体已设置为 Noto Sans CJK SC，PDF 中文字体正常$/, 'Chinese font is set to Noto Sans CJK SC; the PDF font looks right'],
  [/^PDF 没有嵌入中文字体（字体：([\s\S]*)），中文可能显示成方框$/, (fonts) => `The PDF has no embedded Chinese font (fonts: ${list(fonts)}); Chinese text may show as boxes`],
  [/^PPTX 里没有设置 Noto Sans CJK SC，中文可能显示成方框$/, 'The PPTX does not set Noto Sans CJK SC; Chinese text may show as boxes'],
  [/^版式是 16:9$/, 'Layout is 16:9'],
  [/^读不到幻灯片尺寸$/, "Can't read the slide size"],
  [/^版式不是 16:9（宽高比 ([\d.]+)）$/, (ratio) => `Layout is not 16:9 (aspect ratio ${ratio})`],
  [/^已生成可下载的 PDF$/, 'PDF generated for download'],
  [/^PDF 没有生成，用户无法下载 PDF$/, 'No PDF was generated, so there is nothing to download'],
  [/^已生成首页预览图$/, 'Generated a first-slide preview'],
  [/^没有生成首页预览图$/, 'No first-slide preview was generated'],
  [/^验收镜像缺少 LibreOffice Impress \/ poppler 工具$/, 'The verification image lacks LibreOffice Impress / poppler'],

  // ---------- worker/src/verify/video.ts ----------
  [/^FinalCheck 验收通过：视频能正常播放，抽查画面有变化，已生成封面。$/, 'FinalCheck passed: the video plays, sampled frames change, poster generated'],
  [/^四个抽查时点都有清晰的画面内容$/, 'All four sampled frames have clear content'],
  [/^视频在 ([\s\S]+) 处接近纯色，请补充画面内容后重新渲染视频。首尾抽查中 ([\s\S]+) 处接近纯色，允许淡入或淡出$/,
    (mid, edges) => `Video is nearly blank at ${list(mid)} (near-blank at ${list(edges)} is fine as fade in/out); add visible content and re-render`],
  [/^视频在 ([\s\S]+) 处接近纯色，请补充画面内容后重新渲染视频$/, (at) => `Video is nearly blank at ${list(at)}; add visible content and re-render`],
  [/^视频中段抽查画面有清晰内容。首尾抽查中 ([\s\S]+) 处接近纯色，允许淡入或淡出$/, (edges) => `The mid-point sampled frames have clear content (near-blank at ${list(edges)} is fine as fade in/out)`],
  [/^视频中段抽查画面有清晰内容$/, 'The mid-point sampled frames have clear content'],
  [/^四张抽帧几乎相同，请添加可见的动画或镜头变化后重新渲染视频$/, 'All four sampled frames look the same; add visible motion and re-render'],
  [/^抽查时点之间有可见的画面变化$/, 'Sampled frames show visible changes'],
  [/^MP4 里没有视频画面，请重新渲染$/, 'The MP4 has no video track; please re-render'],
  [/^视频文件无法解码（可能没有正确封装成 mp4）$/, 'Video file could not be decoded (it may not be properly packaged as MP4)'],
  [/^视频时长为 0，可能是空文件$/, 'Video duration is 0; the file may be empty'],
  [/^视频在 (\d+)% 的位置无法解码出画面，请重新渲染视频$/, (at) => `No frame could be decoded at ${at}% of the video; please re-render`],
  [/^视频无法解码出画面，请重新渲染视频$/, 'No frame could be decoded from the video; please re-render'],
  [/^视频文件不在产物目录内$/, 'The video file is outside the output directory'],
  [/^无法清理上次生成的视频封面$/, 'Could not clear the previous video poster'],
  [/^视频验收工具不可用或已超时$/, 'The video verification tools are unavailable or timed out'],
  [/^抽帧工具未能生成视频封面$/, 'Frame sampling could not produce a video poster'],
  [/^无法读取视频抽帧统计$/, 'Could not read the frame sampling stats'],

  // ---------- worker/src/verify/browser.ts / script.ts：验收工具本身出错 ----------
  [/^通过$/, 'passed'],
  [/^未通过$/, 'failed'],
  [/^验收脚本执行失败（exit (\d+)）：([\s\S]*)$/, (code, tail) => `Verification script failed (exit ${code}): ${tail}`],
  [/^验收脚本没有输出结果$/, 'The verification script printed no result'],
  [/^验收结果解析失败：([\s\S]*)$/, (why) => `Could not parse the verification result: ${why}`],
  [/^CDP 超时：([\s\S]*)$/, (method) => `CDP timeout: ${method}`],
  [/^CDP 连接超时$/, 'CDP connection timed out'],
  [/^CDP 连接失败$/, 'CDP connection failed'],
  [/^chromium 没能启动：([\s\S]*)$/, (detail) => `chromium failed to start: ${detail}`],
];

/** 中文界面原样返回；英文界面认不出来的原样返回。 */
export function localizeVerifyText(text: string, lang: Lang): string {
  if (lang !== 'en' || !text) return text;
  const trimmed = text.trim();
  for (const [pattern, out] of VERIFY_RULES) {
    const m = pattern.exec(trimmed);
    if (!m) continue;
    return typeof out === 'string' ? out : out(...m.slice(1).map((g) => g ?? ''));
  }
  return text;
}
