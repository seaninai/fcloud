// 模板选择器与缩略图（#36 拆自 panels.tsx）。
import { useEffect, useState } from 'react';
import { History, Search, X } from 'lucide-react';
import { KindIcon, kindText } from './base.js';
import { KIND_META, recentTemplates, searchTemplates, templateDesc, templateName, templatesOf, type Template, type TemplateKind } from '../templates.js';
import { TEMPLATE_DEMOS, TEMPLATE_VIDEO_DEMOS, videoDemoSrc } from '../template-demos.js';
import { localizedCover, localizedDemoUrl } from '../template-demos-en.js';
import { useI18n } from '../../i18n.js';

/** 有真实封面就显示；没有封面或加载失败时，用配色和版式示意。 */
export function Thumb({ template }: { template: Template }): React.JSX.Element {
  const { lang } = useI18n();
  const [broken, setBroken] = useState(false);
  if (template.image && !broken) {
    return (
      <div className={`wb-tthumb shot${template.aspect === 'portrait' ? ' portrait' : ''}`} style={{ background: template.palette[0] }} aria-hidden>
        <img src={localizedCover(template.image, lang)} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />
      </div>
    );
  }
  return <DrawnThumb template={template} />;
}

function DrawnThumb({ template }: { template: Template }): React.JSX.Element {
  const [bg, panel, accent, ink] = template.palette;
  const bar = (w: string, o = 0.8, h = 4): React.JSX.Element => <i style={{ width: w, height: h, background: ink, opacity: o }} />;
  return (
    <div className={`wb-tthumb l-${template.layout}`} style={{ background: bg, color: ink }} aria-hidden>
      {template.layout === 'sheet' ? (
        <div className="sheet">{Array.from({ length: 20 }, (_, i) => <i key={i} style={{ background: i < 4 ? accent : panel, opacity: i < 4 ? 0.85 : 1, borderColor: `${ink}22` }} />)}</div>
      ) : template.layout === 'doc' ? (
        <div className="doc" style={{ background: panel }}>{bar('46%', 0.9, 6)}<i style={{ width: '22%', height: 3, background: accent }} />{bar('92%', 0.25)}{bar('84%', 0.25)}{bar('88%', 0.25)}{bar('60%', 0.25)}</div>
      ) : template.layout === 'dash' ? (
        <div className="dash"><span style={{ background: panel }} /><div>{[0, 1, 2].map((i) => <span key={i} style={{ background: panel }}><i style={{ background: accent, width: `${40 + i * 15}%` }} /></span>)}<span className="wide" style={{ background: panel }}><svg viewBox="0 0 60 20" preserveAspectRatio="none"><path d="M0 16 L12 12 L24 14 L36 6 L48 9 L60 3" fill="none" stroke={accent} strokeWidth="2" /></svg></span></div></div>
      ) : template.layout === 'deck' ? (
        <div className="deck" style={{ background: panel }}>{bar('54%', 0.9, 7)}{bar('34%', 0.35)}<span style={{ background: accent }} /></div>
      ) : template.layout === 'grid' ? (
        <div className="grid">{bar('40%', 0.9, 6)}<div>{[0, 1, 2, 3, 4, 5].map((i) => <span key={i} style={{ background: i === 1 ? accent : panel, opacity: i === 1 ? 0.8 : 1 }} />)}</div></div>
      ) : template.layout === 'list' ? (
        <div className="list">{bar('60%', 0.9, 7)}{[0, 1, 2].map((i) => <div key={i}><span style={{ background: accent }} />{bar('70%', 0.3)}</div>)}</div>
      ) : template.layout === 'film' ? (
        // 视频模板的兜底示意（真封面加载失败时）：一帧画面 + 播放键
        <div className="film" style={{ background: panel }}>
          <span className="play" style={{ background: accent }}><i style={{ background: bg }} /></span>
          {bar('64%', 0.85, 6)}{bar('38%', 0.3)}
        </div>
      ) : (
        <div className={template.layout}>
          <div>{bar('70%', 0.92, 7)}{bar('50%', 0.35)}<span className="btn" style={{ background: accent }} /></div>
          <span className="art" style={{ background: panel }}><i style={{ background: accent }} /></span>
        </div>
      )}
    </div>
  );
}

export function TemplatePicker({ kind, onKind, onChoose, onClose }: {
  kind: TemplateKind;
  onKind: (kind: TemplateKind) => void;
  onChoose: (template: Template) => void;
  onClose: () => void;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  const ready = KIND_META[kind].ready;
  // issue #79：视频模板的演示片就地播放（<video controls>），不开新窗口、不嵌 iframe。
  const [watching, setWatching] = useState<Template | null>(null);
  // 2.9.0：搜索（跨全部类型）+「最近」标签（localStorage，只在有记录时出现）
  const [query, setQuery] = useState('');
  const [recent] = useState(recentTemplates);
  const [showRecent, setShowRecent] = useState(false);
  const searching = query.trim() !== '';
  const list = searching ? searchTemplates(query) : showRecent ? recent : templatesOf(kind);
  // 换标签就收起播放器，免得停在一个跟当前标签无关的片子上
  useEffect(() => { setWatching(null); }, [kind, showRecent]);
  return (
    <div className="wb-picker glass-pop" role="dialog" aria-label={t('templates.dialog')}>
      <div className="wb-picker-h">
        <div role="tablist" aria-label={t('templates.kindsAria')}>
          {recent.length > 0 && (
            <button type="button" role="tab" aria-selected={!searching && showRecent} onClick={() => { setQuery(''); setShowRecent(true); }}>
              <History size={14} strokeWidth={1.8} aria-hidden />{t('templates.recent')}
            </button>
          )}
          {(Object.keys(KIND_META) as TemplateKind[]).map((item) => (
            <button key={item} type="button" role="tab" aria-selected={!searching && !showRecent && item === kind} onClick={() => { setQuery(''); setShowRecent(false); onKind(item); }}>
              <KindIcon kind={item} size={14} />{kindText(item, lang).label}
            </button>
          ))}
        </div>
        <label className="wb-tsearch">
          <Search size={14} strokeWidth={1.9} aria-hidden />
          <input
            type="search" value={query} placeholder={t('templates.search')} aria-label={t('templates.search')}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery(''); } }}
          />
        </label>
        <button type="button" className="icon-btn" aria-label={t('templates.close')} onClick={onClose}><X size={15} aria-hidden /></button>
      </div>
      {!ready && <p className="wb-picker-note">{t('templates.soon', { label: kindText(kind, lang).label })}</p>}
      {watching ? (
        <div className="wb-tvideo">
          <video
            key={watching.id} controls autoPlay loop playsInline muted preload="metadata"
            poster={watching.image} src={videoDemoSrc(watching.id)}
            aria-label={t('templates.videoAria', { name: templateName(watching, lang) })}
          />
          <div className="wb-tvideo-f">
            <b>{templateName(watching, lang)}</b>
            <button type="button" className="wb-tback" onClick={() => setWatching(null)}>{t('templates.back')}</button>
          </div>
        </div>
      ) : (
        <div className="wb-picker-grid" role="tabpanel">
          {searching && list.length === 0 && <p className="wb-picker-empty">{t('templates.noMatch', { q: query.trim() })}</p>}
          {list.map((template) => (
            <div key={template.id} className="wb-tile">
              <button type="button" className="wb-tcard" onClick={() => onChoose(template)} disabled={!ready} aria-label={t('templates.useAria', { name: templateName(template, lang) })}>
                <Thumb template={template} />
                <b>{templateName(template, lang)}</b>
                <small>{templateDesc(template, lang)}</small>
              </button>
              {template.demoUrl ? (
                <a className="wb-tdemo" href={localizedDemoUrl(template.demoUrl, lang)} target="_blank" rel="noopener noreferrer" aria-label={t('templates.demoNew', { name: templateName(template, lang) })}>
                  {t('templates.demo')} <span aria-hidden>↗</span>
                </a>
              ) : TEMPLATE_VIDEO_DEMOS.has(template.id) ? (
                <button type="button" className="wb-tdemo" onClick={() => setWatching(template)} aria-label={t('templates.demoVideo', { name: templateName(template, lang) })}>
                  {t('templates.demo')} <span aria-hidden>▶</span>
                </button>
              ) : TEMPLATE_DEMOS.has(template.id) && (
                <a className="wb-tdemo" href={localizedDemoUrl(`/templates/${template.id}/`, lang)} target="_blank" rel="noopener noreferrer" aria-label={t('templates.demoNew', { name: templateName(template, lang) })}>
                  {t('templates.demo')} <span aria-hidden>↗</span>
                </a>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
