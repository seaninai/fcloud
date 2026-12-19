// 空态首页（#36 拆自 panels.tsx）。
import { useI18n } from '../../i18n.js';
import { KindIcon, LogoMark, kindText } from './base.js';
import { KIND_META, type TemplateKind } from '../templates.js';

// ---------- 空态 ----------
export function EmptyState({ onPick }: { onPick: (kind: TemplateKind) => void }): React.JSX.Element {
  const { lang, t } = useI18n();
  return (
    <div className="wb-empty msg-in">
      {/* 3.15.3：首页重做——Logo 带金色光晕，五张卡一行排开（窄屏 3+2 / 两列），不再剩一张落单 */}
      <div className="wb-empty-mark"><LogoMark size={56} /></div>
      <h2>{t('empty.title')}</h2>
      <p>{t('empty.desc')}</p>
      <div className="wb-caps">
        {(Object.keys(KIND_META) as TemplateKind[]).map((kind) => {
          const meta = kindText(kind, lang);
          return (
            <button key={kind} type="button" className="wb-cap glass-row" data-kind={kind} onClick={() => onPick(kind)}>
              <span className="ci"><KindIcon kind={kind} size={18} /></span>
              <b>{meta.action}</b>
              <small>{meta.hint}</small>
            </button>
          );
        })}
      </div>
      <p className="wb-caps-note">{t('empty.pickNote')}</p>
    </div>
  );
}
