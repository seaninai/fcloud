// 3.13：多文件交付。
//
// 线上反馈：docx 任务一次做了 6 份 Word（3 个实验 × 预习报告 + 实验报告），聊天里的总结表列了 6 个，
// 成果卡却只能看 / 下载第一个；FinalCheck 也只验了第一个（findOfficeFile 用的是 files.find）。
//
// 这里收拢「一个任务交付多个文件」需要的纯逻辑（都有单测）：
//   - 列出 dist 里所有可下载的交付文件，按自然顺序排（实验一 < 实验二 < 实验十）；
//   - 多个文件的验收报告合并成一份（每条检查注明是哪个文件）；
//   - 每个成品按文件名配对模板（预习报告 ↔ 预习报告模板）；
//   - 「全部下载」用的 zip（不压缩的 STORE 格式：docx / xlsx 本身已经是压缩包）。
import type { BrowserVerifyReport, VerifyCheck, ViewportReport } from '../verify/report.js';
import { summarize } from '../verify/report.js';
import { LIMITS } from '@fcloud/shared';

/**
 * FinalCheck 最多逐个验收几个文件（每个 3–15 秒，走重活队列）。
 * 3.14.2：和「一个任务最多交付几个文件」统一成同一个数（LIMITS.maxDeliverableFiles）。
 */
export const MAX_VERIFY_FILES = LIMITS.maxDeliverableFiles;

/**
 * 交付文件超过 MAX_VERIFY_FILES 时追加的一条说明（通过项，不判失败）：
 * 多出来的文件照常给用户下载，但要明说「没有逐个验收」，不能让人以为全部验过。
 */
export function unverifiedFilesCheck(all: readonly string[], verified: number): VerifyCheck | undefined {
  const rest = all.slice(verified);
  if (!rest.length) return undefined;
  const names = rest.slice(0, 3).join('、') + (rest.length > 3 ? ` 等 ${rest.length} 个` : '');
  return {
    name: 'verify.files.unverified',
    ok: true,
    detail: `另有 ${rest.length} 个文件没有逐个验收（每个任务最多验收 ${verified} 个）：${names}`,
  };
}
/** 「全部下载」打包的总大小上限：超过就不打包（只给单个下载）。 */
export const MAX_ZIP_BYTES = 200 * 1024 * 1024;
/** 打包文件在产物里的位置（__checks 前缀，避免和 agent 的 dist 文件重名）。 */
export const ZIP_NAME = 'all-files.zip';

/** dist 里算「交付文件」的扩展名（会出现在成果卡的文件列表里）。 */
const DELIVERABLE_EXT = ['docx', 'xlsx', 'pptx', 'pdf', 'csv'] as const;
export type DeliverableKind = (typeof DELIVERABLE_EXT)[number];

const CN_DIGITS: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 把「十二」「二十」「三」这类中文数字换成阿拉伯数字（只处理 0–99，够文件名用）。 */
export function normalizeChineseNumerals(name: string): string {
  return name.replace(/[零〇一二两三四五六七八九十]+/g, (m) => {
    if (!/^[零〇一二两三四五六七八九]?十?[零〇一二两三四五六七八九]?$/.test(m)) return m;
    if (!m.includes('十')) return m.length === 1 ? String(CN_DIGITS[m]) : m;
    const [tens, ones] = m.split('十') as [string, string];
    return String((tens ? CN_DIGITS[tens]! : 1) * 10 + (ones ? CN_DIGITS[ones]! : 0));
  });
}

/** 自然排序：数字按大小（含中文数字），其余按本地化顺序。 */
export function naturalCompare(a: string, b: string): number {
  return normalizeChineseNumerals(a).localeCompare(normalizeChineseNumerals(b), 'zh-CN', { numeric: true });
}

export function deliverableKind(file: string): DeliverableKind | null {
  const ext = file.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  return (DELIVERABLE_EXT as readonly string[]).includes(ext) ? (ext as DeliverableKind) : null;
}

/** Word / Excel 打开文件时留下的锁文件（~$xxx.docx）和隐藏文件不算交付物。 */
function isJunk(file: string): boolean {
  const base = file.split('/').at(-1) ?? file;
  return base.startsWith('~$') || base.startsWith('.') || file.split('/').some((seg) => seg.startsWith('.') || seg === '__checks');
}

/** 某种扩展名的全部文件，自然顺序。 */
export function findFilesOfKind(files: string[], kind: string): string[] {
  return files
    .filter((f) => f.toLowerCase().endsWith(`.${kind}`) && !isJunk(f))
    .sort(naturalCompare);
}

/**
 * 成果卡要列出的全部交付文件：主类型（docx 任务的 .docx）在前，其余（pdf / csv / 别的 Office）在后，
 * 各自按自然顺序。
 */
export function listDeliverables(files: string[], primary: DeliverableKind): Array<{ file: string; kind: DeliverableKind }> {
  const out: Array<{ file: string; kind: DeliverableKind }> = [];
  for (const f of files) {
    const kind = deliverableKind(f);
    if (kind && !isJunk(f)) out.push({ file: f, kind });
  }
  return out.sort((a, b) => {
    const pa = a.kind === primary ? 0 : 1;
    const pb = b.kind === primary ? 0 : 1;
    return pa - pb || naturalCompare(a.file, b.file);
  });
}

/** 带文件名的视口：合并后的报告里每张预览图都知道自己属于哪个文件。 */
export type FileViewport = ViewportReport & { file?: string };

/**
 * 多个文件的验收报告合并成一份。
 *   - 只有一个文件：原样返回（单文件任务的文案、行为都不变）；
 *   - 多个：每条检查的 detail 前加「文件名：」，预览图标上文件名；
 *   - 有文件真有问题（非 verify.infra 的失败）→ ok=false，喂回 agent 修；
 *   - 只有「验收工具没能渲染」→ 与单文件一致按 infra 处理（任务照常完成）。
 */
export function mergeDocumentReports(entries: Array<{ file: string; report: BrowserVerifyReport }>): Omit<BrowserVerifyReport, 'viewports'> & { viewports: FileViewport[] } {
  if (entries.length === 0) return { ok: false, checks: [], viewports: [], summary: '没有可验收的文件' };
  if (entries.length === 1) {
    const { file, report } = entries[0]!;
    return { ...report, viewports: report.viewports.map((v) => ({ ...v, file })) };
  }
  const checks: VerifyCheck[] = [];
  const viewports: FileViewport[] = [];
  for (const { file, report } of entries) {
    const label = file.split('/').at(-1) ?? file;
    for (const c of report.checks) checks.push({ ...c, detail: `${label}：${c.detail ?? c.name}` });
    for (const v of report.viewports) viewports.push({ ...v, file });
  }
  const hard = checks.filter((c) => !c.ok && c.name !== 'verify.infra');
  const anyInfra = entries.some((e) => e.report.infra);
  if (hard.length) {
    return { ok: false, checks, viewports, summary: summarize(checks.filter((c) => c.name !== 'verify.infra')).summary };
  }
  const summary = `FinalCheck 验收通过：${entries.length} 个文件都能正常打开，内容非空${anyInfra ? '' : '，已生成预览图'}。`;
  return { ok: true, checks, viewports, summary, ...(anyInfra ? { infra: true } : {}) };
}

// ---------- 模板配对 ----------

/** 文件名里不区分「模板 / 成品」的通用词，配对时去掉。 */
const GENERIC_WORDS = /模板|模版|空白|样例|范例|示例|副本|template|blank|sample|copy|final|最终版?|填写版?|完成版?/gi;

function stem(path: string): string {
  const base = (path.split('/').at(-1) ?? path).replace(/\.[a-z0-9]+$/i, '');
  return normalizeChineseNumerals(base).replace(GENERIC_WORDS, '').replace(/[\s_\-()（）【】[\].]+/g, '').toLowerCase();
}

/** 最长公共子串长度（文件名很短，O(n·m) 足够）。 */
function longestCommon(a: string, b: string): number {
  let best = 0;
  const prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = prev[j]!;
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : 0;
      if (prev[j]! > best) best = prev[j]!;
      diag = tmp;
    }
  }
  return best;
}

/**
 * 按文件名给成品挑最像的模板（例如「实验一_预习报告.docx」↔「预习报告模板.docx」）。
 * 公共子串至少 2 个字才算像；并列取第一个。都不像返回 null。
 */
export function matchTemplateByName(output: string, templates: string[]): string | null {
  const o = stem(output);
  let best: string | null = null;
  let bestScore = 1;
  for (const t of templates) {
    const score = longestCommon(o, stem(t));
    if (score > bestScore) {
      best = t;
      bestScore = score;
    }
  }
  return best;
}

// ---------- zip（STORE，不压缩） ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 把若干文件打成一个 zip（STORE，UTF-8 文件名）。docx / xlsx / pptx 本身已经压缩过，
 * 再 deflate 几乎不省空间，STORE 省 CPU 也最简单。总大小 < 4 GiB（调用方有 MAX_ZIP_BYTES 上限）。
 */
export function buildZip(entries: Array<{ name: string; data: Uint8Array }>, date = new Date()): Uint8Array {
  const enc = new TextEncoder();
  const dosTime = ((date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)) & 0xffff;
  const dosDate = (((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xffff;
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const crc = crc32(e.data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // bit 11：文件名是 UTF-8（中文名在 Windows / macOS 解压不乱码）
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, e.data.length, true);
    lv.setUint32(22, e.data.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, e.data.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);

    locals.push(local, e.data);
    centrals.push(central);
    offset += local.length + e.data.length;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + end.length);
  let pos = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}
