// 敏感信息过滤（issue #82 第 4 条）：证件号 / 手机号 / 银行卡 / 密码密钥令牌 / 健康信息
// **不得写进记忆**。这里是第一层（正则）拦截；第二层是系统提示词里同样写清楚不记这些。
//
// 为什么要两层：正则只在应用侧能兜住明显格式；模型仍可能把「我母亲在做化疗」这种
// 没有固定格式的健康信息写进来，所以提示词也要明确禁止。两层都命中时以正则为准（拒绝写入）。
//
// 纯函数、无 IO，便于单测。

/** 命中的敏感类别（写进日志 / 提示，不回显原文）。 */
export type SensitiveKind = 'id-card' | 'phone' | 'bank-card' | 'secret' | 'health';

export interface SensitiveHit {
  kind: SensitiveKind;
  /** 给人看的原因（不含原文）。 */
  reason: string;
}

interface Rule {
  kind: SensitiveKind;
  reason: string;
  pattern: RegExp;
}

/**
 * 规则顺序：先长后短、先具体后泛化。
 * 注意不要把「40 岁」「500 元」这类普通数字误判 —— 每条都要求足够的结构特征。
 */
const RULES: Rule[] = [
  {
    kind: 'id-card',
    reason: '包含身份证号',
    // 18 位（出生年 19xx/20xx + 月日 + 3 位序号 + 校验位，末位可能是 X），
    // 或 15 位老号（出生年只有 2 位）。前后不能再接数字，避免把长串数字截一半。
    pattern:
      /(?<!\d)([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]|[1-9]\d{5}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3})(?!\d)/,
  },
  {
    kind: 'bank-card',
    reason: '包含银行卡号',
    // 16~19 位、连续或有单个空格/短横线分隔；首 4 位必须是常见卡 BIN（4/5/6 开头）
    pattern: /(?<!\d)(?:4[0-9]{3}|5[0-9]{3}|6[0-9]{3})[ -]?[0-9]{4}[ -]?[0-9]{4}[ -]?[0-9]{2,7}(?!\d)/,
  },
  {
    kind: 'phone',
    reason: '包含手机号',
    // 中国大陆手机号：13x-19x 开头共 11 位；允许 138-1234-5678 / 138 1234 5678 这类写法
    pattern: /(?<!\d)1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)/,
  },
  {
    kind: 'secret',
    reason: '包含密码 / 密钥 / 令牌',
    // 显式口令：password:xxx、密码是 xxx、api key 等（JS 正则不支持内联 (?i)，用 i 标志）
    pattern: /(password|passwd|pwd|密码|口令|secret|token|api[ _-]?key|access[ _-]?key|私钥)\s*[:：=是]?\s*[^\s，。；;]{4,}/i,
  },
  {
    kind: 'secret',
    reason: '包含疑似密钥字面量',
    // 常见密钥前缀（只判断形状，不保存原文）
    pattern: /(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/,
  },
  {
    kind: 'health',
    reason: '包含健康 / 医疗信息',
    // 没有固定格式，用词表兜；宁可少记一条，也不要把病史写进长期记忆
    pattern:
      /(确诊|病历|诊断|化疗|放疗|手术|住院|出院|抑郁症|焦虑症|精神病|糖尿病|高血压|乙肝|艾滋|HIV|癌|肿瘤|过敏|孕|怀孕|流产|残疾|精神科|服药|吃药)/,
  },
];

/** 返回命中的敏感类别（命中多条只报第一条），没命中返回 null。 */
export function detectSensitive(text: string): SensitiveHit | null {
  for (const rule of RULES) {
    if (rule.pattern.test(text)) return { kind: rule.kind, reason: rule.reason };
  }
  return null;
}

/** 方便调用方：能写就 null，不能写就给出原因。 */
export const sensitiveReason = (text: string): string | null => detectSensitive(text)?.reason ?? null;
