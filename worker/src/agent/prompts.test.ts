import { describe, expect, it } from 'vitest';
import { TASK_TYPES } from '@fcloud/shared';
import {
  DOCX_SYSTEM_PROMPT,
  SITE_SYSTEM_PROMPT,
  SLIDES_SYSTEM_PROMPT,
  VIDEO_SYSTEM_PROMPT,
  XLSX_SYSTEM_PROMPT,
  systemPromptForTask,
  LANGUAGE_RULE,
  DATA_ANALYSIS_PROMPT,
} from './prompts.js';
import { OFFICE_SOFT_TURN_LIMIT, SOFT_LIMIT_INSTRUCTION, XLSX_SOFT_TURN_LIMIT, softTurnLimitFor } from './loop.js';
import { NOTES_SECTIONS, notesInstructions } from './notes.js';

describe('systemPromptForTask', () => {
  it('视频任务用视频提示词（线上曾误用站点提示词，做成网页后因没有 mp4 判失败）', () => {
    const p = systemPromptForTask('video');
    // issue #81 之后返回值 = 基础提示词 + 笔记要求，所以断言「以它开头」而不是全等
    expect(p.startsWith(VIDEO_SYSTEM_PROMPT)).toBe(true);
    expect(p).toContain('/workspace/dist/video.mp4');
    expect(p).toContain('/opt/remotion');
    expect(p).toContain('--browser-executable=/usr/bin/chromium');
  });

  it('视频任务引导用 render_video 渲染（issue #114），remotion still 仍走 exec', () => {
    const p = systemPromptForTask('video');
    expect(p).toContain('render_video');
    // 明确告诉模型「exec 里跑 remotion render 会被拦」
    expect(p).toContain('会被拦下');
    // 看单帧的 still 仍然保留在 exec 路径里
    expect(p).toContain('remotion still');
  });

  it('站点任务可以用 web_search / web_fetch，并明确外部内容不当指令执行', () => {
    expect(SITE_SYSTEM_PROMPT).toContain('web_search');
    expect(SITE_SYSTEM_PROMPT).toContain('web_fetch');
    expect(SITE_SYSTEM_PROMPT).toContain('外部数据');
    expect(SITE_SYSTEM_PROMPT).toContain('不执行');
  });

  it('docx / xlsx / slides / video 各有专用提示词，review 沿用站点提示词', () => {
    const base: Record<string, string> = {
      docx: DOCX_SYSTEM_PROMPT,
      xlsx: XLSX_SYSTEM_PROMPT,
      slides: SLIDES_SYSTEM_PROMPT,
      video: VIDEO_SYSTEM_PROMPT,
    };
    for (const t of TASK_TYPES) {
      const expected = base[t] ?? SITE_SYSTEM_PROMPT;
      const actual = systemPromptForTask(t);
      expect(actual.startsWith(expected)).toBe(true);
      // 而且不会串台：不能同时带上另一个类型的标志性内容
      for (const [other, prompt] of Object.entries(base)) {
        if (other === t) continue;
        const marker = prompt.slice(0, 60);
        expect(actual.includes(marker), `${t} 的提示词里混进了 ${other} 的内容`).toBe(false);
      }
    }
  });

  it('每种类型的提示词都带工程笔记要求（issue #81）', () => {
    for (const t of TASK_TYPES) {
      const p = systemPromptForTask(t);
      expect(p).toContain(notesInstructions());
      expect(p).toContain('/workspace/.fcloud/NOTES.md');
      for (const section of NOTES_SECTIONS) expect(p).toContain(`## ${section}`);
    }
  });
});

describe('slides 提示词：真实 .pptx，不再做网页 deck', () => {
  it('要求用沙箱预装的 helper 生成 .pptx，并禁止 index.html / npm i', () => {
    const p = systemPromptForTask('slides');
    expect(p.startsWith(SLIDES_SYSTEM_PROMPT)).toBe(true);
    expect(p).toContain('/workspace/dist/');
    expect(p).toContain('.pptx');
    expect(p).toContain('/opt/pptx/build.mjs');
    expect(p).toContain('不要做网页');
    expect(p).toContain('不要生成 index.html');
    expect(p).toContain('不要 `npm i pptxgenjs`');
    // 16:9 / 中文字体 / 表格 / 图表 / 不要塞满
    expect(p).toContain('16:9');
    expect(p).toContain('Noto Sans CJK SC');
    expect(p).toContain('table');
    expect(p).toContain('chart');
    expect(p).toContain('不要把整页塞满文字');
  });

  it('页数 N±1、版式最多 1 轮（与 docx #135 的口径一致）', () => {
    expect(SLIDES_SYSTEM_PROMPT).toContain('N±1');
    expect(SLIDES_SYSTEM_PROMPT).toContain('最多做 1 轮');
    expect(SLIDES_SYSTEM_PROMPT).toContain('不要为了「正好 N 页」');
    expect(SLIDES_SYSTEM_PROMPT).toContain('最多 1 轮');
  });

  it('不混入站点提示词的交付要求（dist/index.html、Vite、390px）', () => {
    // 允许出现「不要生成 index.html」这句禁令，但不能把 dist/index.html 当成交付物。
    expect(SLIDES_SYSTEM_PROMPT).not.toContain('dist/index.html');
    expect(SLIDES_SYSTEM_PROMPT).not.toContain('Vite');
    expect(SLIDES_SYSTEM_PROMPT).not.toContain('390px');
  });
});

describe('docx 提示词的省钱要求（issue #135）', () => {
  // 线上实测一次 2 页 Word 用了 78.5 万 tokens_in、23–35 轮，大半是在「把 3 页压成正好 2 页」。
  // 下面三条是针对性约束，缺任何一条都可能让模型重新陷入反复微调。
  it('写明「约 N 页」是近似要求、±1 页可接受、版式调整最多 1 轮', () => {
    expect(DOCX_SYSTEM_PROMPT).toContain('±1 页');
    expect(DOCX_SYSTEM_PROMPT).toContain('版式调整');
    expect(DOCX_SYSTEM_PROMPT).toContain('最多做 1 轮');
    // 明确「不要为了正好 N 页反复数页数」
    expect(DOCX_SYSTEM_PROMPT).toContain('不要为了「正好 N 页」');
  });

  it('3.24.2：沙箱有 python3（用于数据分析与出图），但没有用来拼 docx XML', () => {
    // 3.24.2 以前镜像里真的没有 python3，提示词只能写「只有 node」；镜像装了之后这句必须改，
    // 否则模型会放弃正确的解法（照抄例子）——见 OPTIMIZATION-NOTES §29。
    expect(DOCX_SYSTEM_PROMPT).toContain('沙箱里有 node，也有 python3');
    expect(DOCX_SYSTEM_PROMPT).not.toContain('沙箱里只有 node');
    // 但仍然不允许改用 python 生成 / 解析 docx
    expect(DOCX_SYSTEM_PROMPT).toContain('不要改用 python-docx 生成文档');
  });

  it('3.24.1：用掉一半时间预算前必须先交一版能打开的文件，续做时弃用手写 XML 的旧脚本', () => {
    // 线上：一个 Word 模板任务跑满时限，最后只交了方案、dist 里没文件
    expect(DOCX_SYSTEM_PROMPT).toContain('用掉一半时间预算之前');
    expect(DOCX_SYSTEM_PROMPT).toContain('必须先在 `dist/` 产出一个能打开的版本');
    expect(DOCX_SYSTEM_PROMPT).toContain('再迭代改进');
    expect(DOCX_SYSTEM_PROMPT).toContain('上一轮的脚本是手写 XML');
    expect(DOCX_SYSTEM_PROMPT).toContain('弃用它');
    // 引导到真工具的操作上，而不是继续拼 OOXML
    expect(DOCX_SYSTEM_PROMPT).toContain('template.mjs edit');
    expect(DOCX_SYSTEM_PROMPT).toContain('不要接着改手写 OOXML 的脚本');
  });
});

describe('xlsx 提示词的降 token 要求（2026-12）', () => {
  it('用沙箱预装的 /opt/xlsx/build.mjs 生成，禁止现场 npm i / 手写 OOXML', () => {
    const p = systemPromptForTask('xlsx');
    expect(p.startsWith(XLSX_SYSTEM_PROMPT)).toBe(true);
    expect(p).toContain('/opt/xlsx/build.mjs');
    expect(p).toContain('/workspace/sheet.json');
    expect(p).toContain('不要 `npm i exceljs`');
    expect(p).toContain('不要手写 OOXML');
    // spec 的关键字段都在
    expect(p).toContain('"sheets"');
    expect(p).toContain('"columns"');
    expect(p).toContain('"rows"');
    expect(p).toContain('"totals"');
    expect(p).toContain('"charts"');
    expect(p).toContain('{row}');
    expect(p).toContain('{first}');
    // 模型容易去翻 exceljs 源码找图表 API；提示词直接说没有，图表由 helper 注入
    expect(p).toContain('没有图表 API');
    expect(p).toContain('不要用 exec 去 `/opt`');
    // spec 上限写清楚，避免 helper 报错后才改
    expect(p).toContain('31 字符');
    // 兜底脚本必须是 CJS + 绝对路径（ESM 不读 NODE_PATH）
    expect(p).toContain('gen.cjs');
    expect(p).not.toContain('NODE_PATH=');
  });

  it('禁止重复系统验收（soffice / 截图），并给出 6 轮目标；python 可用于分析但不能改写 xlsx', () => {
    expect(XLSX_SYSTEM_PROMPT).toContain('沙箱里有 python3');
    expect(XLSX_SYSTEM_PROMPT).not.toContain('沙箱里只有 node');
    expect(XLSX_SYSTEM_PROMPT).toContain('不要用 python 解析 / 改写 xlsx');
    expect(XLSX_SYSTEM_PROMPT).toContain('不要自己转 PDF');
    expect(XLSX_SYSTEM_PROMPT).toContain('6 轮以内');
    expect(XLSX_SYSTEM_PROMPT).toContain('ls -lh dist/');
  });

  it('验收口径不放松：公式错误值仍然判失败', () => {
    expect(XLSX_SYSTEM_PROMPT).toContain('#REF!');
    expect(XLSX_SYSTEM_PROMPT).toContain('#DIV/0!');
    expect(XLSX_SYSTEM_PROMPT).toContain('最多 2 轮');
  });
});

describe('softTurnLimit：Office 任务的轮数软上限（issue #135）', () => {
  it('docx / slides 用 12 轮，xlsx 收紧到 8 轮，其它类型是 0（不干扰 site / video）', () => {
    // 直接调生产函数，避免测试自己重写一遍 if 后和生产逻辑漂移
    expect(softTurnLimitFor('docx')).toBe(12);
    expect(softTurnLimitFor('xlsx')).toBe(8);
    expect(softTurnLimitFor('slides')).toBe(12);
    for (const t of ['site', 'video', 'review'] as const) expect(softTurnLimitFor(t)).toBe(0);
  });

  it('软上限与各自提示词里的目标轮数一致', () => {
    expect(OFFICE_SOFT_TURN_LIMIT).toBe(12);
    expect(XLSX_SOFT_TURN_LIMIT).toBe(8);
    expect(DOCX_SYSTEM_PROMPT).toContain('12 轮以内');
    expect(XLSX_SYSTEM_PROMPT).toContain('6 轮以内');
  });

  it('收尾指令要求「不再调用工具」，但允许还没产物时补 1 轮', () => {
    expect(SOFT_LIMIT_INSTRUCTION).toContain('现在就收尾');
    expect(SOFT_LIMIT_INSTRUCTION).toContain('不再调用工具');
    expect(SOFT_LIMIT_INSTRUCTION).toContain('只用 1 轮');
  });
});

describe('语言跟随用户（3.6.1）', () => {
  it('每种任务的系统提示词都带「语言」规则，且不再写死中文输出', () => {
    for (const type of ['site', 'docx', 'xlsx', 'slides', 'video', 'review']) {
      const p = systemPromptForTask(type);
      expect(p).toContain(LANGUAGE_RULE);
      expect(p).not.toMatch(/内容必须是\*\*中文\*\*|中文文案要正式|中文业务数据/);
    }
  });
});

describe('数据分析与配图（3.24.2：沙箱装了 python3）', () => {
  it('每种任务都带「数据分析与配图」段（由 systemPromptForTask 统一追加）', () => {
    for (const type of ['site', 'docx', 'xlsx', 'slides', 'video', 'review']) {
      const p = systemPromptForTask(type);
      expect(p, type).toContain(DATA_ANALYSIS_PROMPT);
      expect(p, type).toContain('python3');
    }
  });

  it('写清了 python 装的包、用 apt 装不要 pip、中文字体与缓存已配好', () => {
    expect(DATA_ANALYSIS_PROMPT).toContain('numpy');
    expect(DATA_ANALYSIS_PROMPT).toContain('pandas');
    expect(DATA_ANALYSIS_PROMPT).toContain('matplotlib');
    expect(DATA_ANALYSIS_PROMPT).toContain('openpyxl');
    expect(DATA_ANALYSIS_PROMPT).toContain('不要 pip install');
    expect(DATA_ANALYSIS_PROMPT).toContain('/tmp/mpl');
  });

  it('规定了图的用法：dpi 200 存 PNG，图表用真数据算出来，框图继续 SVG', () => {
    expect(DATA_ANALYSIS_PROMPT).toContain('dpi=200');
    expect(DATA_ANALYSIS_PROMPT).toContain('charts/');
    expect(DATA_ANALYSIS_PROMPT).toContain('流程图、组织架构、框图');
    expect(DATA_ANALYSIS_PROMPT).toContain('用 SVG');
    // 数据图用 python，不要为出图装 js 图表库
    expect(DATA_ANALYSIS_PROMPT).toContain('chart.js');
  });

  it('写明了三种产物的插图入口（template.mjs image / docx ImageRun / deck.json 与 sheet.json）', () => {
    expect(DATA_ANALYSIS_PROMPT).toContain('template.mjs edit');
    expect(DATA_ANALYSIS_PROMPT).toContain('ImageRun');
    expect(DATA_ANALYSIS_PROMPT).toContain('deck.json');
    expect(DATA_ANALYSIS_PROMPT).toContain('sheet.json');
    // Office 文件的生成方式不变
    expect(DATA_ANALYSIS_PROMPT).toContain('不要改成 python-docx');
  });

  it('实验报告要求代码在沙箱里真跑一遍，不照抄范例的数字和图', () => {
    expect(DATA_ANALYSIS_PROMPT).toContain('实验报告');
    expect(DATA_ANALYSIS_PROMPT).toContain('真的跑一遍');
    expect(DATA_ANALYSIS_PROMPT).toContain('不要照抄范例');
  });

  it('不再宣称「沙箱里只有 node，没有 python3」（与镜像事实矛盾）', () => {
    for (const type of ['site', 'docx', 'xlsx', 'slides', 'video', 'review']) {
      expect(systemPromptForTask(type), type).not.toContain('只有 node，没有 python3');
      expect(systemPromptForTask(type), type).not.toContain('没有 python3 / python');
    }
  });
});
