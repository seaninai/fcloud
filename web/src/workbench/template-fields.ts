// 模板变量（2.8.0）：选模板后不再把一两千字提示词塞进输入框，
// 而是只露出模板里的 [变量] 让用户逐项填写，发送时再拼成完整提示词。
//
// 变量写法沿用 templates.ts 的约定：`标签：[提示]`、`[例如 …]`、`[功能 1]`。
// 同一个变量在正文里可能出现多次（例如 [产品名]），按变量原文去重、全部替换。

export interface TemplateField {
  /** 变量原文（不含方括号），也是替换时的 key。 */
  key: string;
  /** 表单标签：优先用变量前面的「标签：」，否则用变量原文。 */
  label: string;
  /** 输入框占位：`例如 …` 的变量直接作示例；其它变量提示「留空由 AI 决定」。 */
  example?: string;
  /** 正文里引用同一概念的其它变量（例如前面是 `受众：[例如 …]`，后面正文写 `[受众]`），填一次全部替换。 */
  aliases?: string[];
}

const VAR = /\[([^\]\n]{1,60})\]/g;
// 紧挨在变量前面的「标签：」
const LABEL_BEFORE = /([^，,。；;、：:[\]「」()（）*#\n]{1,16})[：:]\s*$/;
const LIST_MARK = /^\s*(?:[-*•]|\d+[.、)])\s*/;
// 3.6.0：英文模板（#49）的示例写成 [e.g. …]
const EXAMPLE = /^(?:(一句话[，,]\s*)?例如|e\.g\.)/i;

const stripExample = (raw: string): string =>
  raw.replace(/^一句话[，,]\s*/, '').replace(/^例如\s*/, '').replace(/^e\.g\.\s*/i, '').trim();

export function templateFields(prompt: string): TemplateField[] {
  const fields = new Map<string, TemplateField>();
  const byLabel = new Map<string, TemplateField>();
  for (const line of prompt.split('\n')) {
    const matches = [...line.matchAll(VAR)];
    matches.forEach((match, index) => {
      const key = match[1]!;
      if (fields.has(key)) return;
      const isExample = EXAMPLE.test(key);
      // 只看「上一个变量之后 → 这个变量之前」这一段里的标签。
      // 一行多个变量时（价格：[10ml 价格] / [50ml 价格]、[功能 1]、[功能 2]），行首标签是总称，
      // 第一个变量除非是「例如」示例，否则用它自己的原文当标签。
      const prev = matches[index - 1];
      const segment = line.slice(prev ? prev.index + prev[0].length : 0, match.index);
      const segLabel = LABEL_BEFORE.exec(segment)?.[1]?.replace(LIST_MARK, '').trim();
      const label0 = matches.length > 1 && index === 0 && !isExample ? undefined : segLabel;
      // 没有标签的普通变量如果正好是前面某一项的标签，就是在引用那一项
      const owner = !label0 && !isExample ? byLabel.get(key) : undefined;
      if (owner) {
        owner.aliases = [...(owner.aliases ?? []), key];
        fields.set(key, owner);
        return;
      }
      const label = label0 || (isExample ? stripExample(key) : key);
      const field: TemplateField = { key, label, ...(isExample ? { example: stripExample(key) } : {}) };
      fields.set(key, field);
      if (!byLabel.has(label)) byLabel.set(label, field);
    });
  }
  return [...new Set(fields.values())];
}

/**
 * 把用户填的值代回提示词。没填的变量原样保留方括号，并在末尾提示模型合理设定；
 * 用户在输入框里写的补充要求附在最后。
 */
export function applyTemplateFields(prompt: string, values: Record<string, string>, extra = '', noteUnfilled = true, lang: 'zh' | 'en' = 'zh'): string {
  // 别名变量取它所属那一项的值
  const lookup = new Map<string, string>();
  for (const field of templateFields(prompt)) {
    const value = values[field.key]?.trim();
    if (!value) continue;
    lookup.set(field.key, value);
    for (const alias of field.aliases ?? []) lookup.set(alias, value);
  }
  let unfilled = false;
  const filled = prompt.replace(VAR, (whole, key: string) => {
    const value = lookup.get(key);
    if (value) return value;
    unfilled = true;
    return whole;
  });
  const parts = [filled.trim()];
  if (unfilled && noteUnfilled) {
    parts.push(lang === 'en'
      ? 'Note: the user left the items in square brackets [ ] blank. Fill them in sensibly from context (they can be invented, but keep them consistent and realistic).'
      : '注：方括号 [ ] 里的内容用户没有填写，请结合上下文合理设定（可以虚构，但要自洽、像真的）。');
  }
  const note = extra.trim();
  if (note) parts.push(lang === 'en' ? `Additional requirements: ${note}` : `补充要求：${note}`);
  return parts.join('\n\n');
}
