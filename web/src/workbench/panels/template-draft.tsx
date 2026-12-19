// 模板填写卡（#36 拆自 panels.tsx）。
import { X } from 'lucide-react';
import { useI18n } from '../../i18n.js';
import { type Template, templateName } from '../templates.js';
import type { TemplateField } from '../template-fields.js';
import { KindIcon, kindText } from './base.js';
import { Thumb } from './template-picker.js';

// ---------- 模板填写卡（2.8.0） ----------
export interface TemplateDraft { template: Template; values: Record<string, string> }

/**
 * 选了模板后在输入框上方显示的卡片：模板名 + 各个 [变量] 的输入项。
 * 留空的变量由模型合理设定；「编辑完整提示词」退回旧的纯文本方式。
 */
export function TemplateDraftCard({ draft, fields, onChange, onRemove, onExpand, firstRef }: {
  draft: TemplateDraft;
  fields: TemplateField[];
  onChange: (key: string, value: string) => void;
  onRemove: () => void;
  onExpand: () => void;
  firstRef: React.RefObject<HTMLInputElement | null>;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  const { template, values } = draft;
  const filled = fields.filter((field) => values[field.key]?.trim()).length;
  return (
    <div className="wb-tdraft" role="group" aria-label={t('tplDraft.aria', { name: templateName(template, lang) })}>
      <div className="wb-tdraft-h">
        <span className="ic"><Thumb template={template} /></span>
        <span className="nm">
          <b>{templateName(template, lang)}</b>
          <small><KindIcon kind={template.kind} size={11} />{kindText(template.kind, lang).label}{fields.length > 0 && <> · {t('tplDraft.progress', { n: filled, total: fields.length })}</>}</small>
        </span>
        <button type="button" className="wb-tdraft-link" onClick={onExpand}>{t('tplDraft.expand')}</button>
        <button type="button" className="icon-btn" aria-label={t('tplDraft.remove')} title={t('tplDraft.remove')} onClick={onRemove}><X size={14} aria-hidden /></button>
      </div>
      {fields.length > 0 && (
        <div className="wb-tdraft-f">
          {fields.map((field, index) => (
            <label key={field.key}>
              <span>{field.label}</span>
              <input
                ref={index === 0 ? firstRef : undefined} type="text" value={values[field.key] ?? ''}
                placeholder={field.example ? t('tplDraft.example', { text: field.example }) : t('tplDraft.blank')}
                onChange={(event) => onChange(field.key, event.target.value)}
                onKeyDown={(event) => {
                  // Enter 跳到下一项；最后一项跳回正文输入框（再按 Enter 发送）
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  const inputs = [...(event.currentTarget.closest('.wb-composer')?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('.wb-tdraft-f input, textarea') ?? [])];
                  inputs[inputs.indexOf(event.currentTarget) + 1]?.focus({ preventScroll: true });
                }}
              />
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
