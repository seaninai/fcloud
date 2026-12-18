// verdict.mjs 的纯函数测试：pass / fail 判定、成品类型推断、关键词归一化、自动继续条件。
//
// 这些函数**不碰网络、不读时钟**，所以断言可以写得很死。
import { describe, expect, it } from 'vitest';
import {
  DELIVERABLE_TYPES,
  deliverableTypeOf,
  keywordHaystack,
  judge,
  missingKeywords,
  normalizeText,
  observedDeliverable,
  shouldAutoContinue,
} from '../lib/verdict.mjs';

describe('deliverableTypeOf：从 URL 推成品类型', () => {
  it('站点 / 视频是目录，Office 是文件', () => {
    expect(deliverableTypeOf('https://files.test/01jf3k8m2q7v9w0x4y5z6a7b8c/')).toBe('site');
    expect(deliverableTypeOf('https://files.test/01jf/report.docx')).toBe('docx');
    expect(deliverableTypeOf('https://files.test/01j/book.xlsx')).toBe('xlsx');
    expect(deliverableTypeOf('https://files.test/01j/deck.pptx')).toBe('pptx');
    expect(deliverableTypeOf('https://files.test/01j/video.mp4')).toBe('video');
  });

  it('大小写、查询串、编码不影响判断', () => {
    expect(deliverableTypeOf('https://files.test/01j/REPORT.DOCX?v=2')).toBe('docx');
    expect(deliverableTypeOf('https://files.test/01j/%E6%8A%A5%E9%A6%86.xlsx')).toBe('xlsx');
  });

  it('推断不出来就是 null（不猜）', () => {
    expect(deliverableTypeOf('')).toBeNull();
    expect(deliverableTypeOf(null)).toBeNull();
    expect(deliverableTypeOf('https://files.test/01j/a.pdf')).toBeNull();
    expect(deliverableTypeOf('https://files.test/01j/logo.png')).toBeNull();
  });

  it('成品类型集合覆盖题库里用到的类型', () => {
    for (const type of ['site', 'docx', 'xlsx', 'pptx', 'video', 'none']) {
      expect(DELIVERABLE_TYPES).toContain(type);
    }
  });
});

describe('observedDeliverable：没建任务是 none', () => {
  it('build=false → none；build=true 才看 URL', () => {
    expect(observedDeliverable({ build: false, url: null })).toBe('none');
    expect(observedDeliverable({ build: true, url: 'https://files.test/01j/x.docx' })).toBe('docx');
    expect(observedDeliverable({ build: true, url: null })).toBe('unknown');
  });
});

describe('normalizeText / 关键词', () => {
  it('全角转半角、统一小写', () => {
    expect(normalizeText('２０４８ ＡＢＣ')).toBe('2048 abc');
    expect(normalizeText('全角空格\u3000测试')).toBe('全角空格 测试');
  });

  it('关键词在回复 / 验收 detail / URL 里任一命中即算有', () => {
    expect(missingKeywords({ reply: '这是 2048 游戏的说明' }, ['2048'])).toEqual([]);
    expect(missingKeywords({ checks: [{ name: 'verify.x', detail: '页面里没有分数' }] }, ['分数'])).toEqual([]);
    expect(missingKeywords({ url: 'https://files.test/01j/%E6%89%8B%E5%86%B2/' }, ['手冲'])).toEqual(['手冲']);
  });

  it('命中不了的词全部列出来（便于看差在哪）', () => {
    expect(missingKeywords({ reply: '只说了 2048' }, ['2048', '分数', '重启'])).toEqual(['分数', '重启']);
  });

  it('全角数字的期望也能命中半角回复', () => {
    expect(missingKeywords({ reply: '答案是 10' }, ['１０'])).toEqual([]);
  });

  it('haystack 合并了回复 / 摘要 / URL / 截图 / 验收', () => {
    const haystack = keywordHaystack({
      reply: 'r', summary: 's', url: 'https://files.test/x/', screenshots: ['shot.png'], checks: [{ name: 'c', detail: 'd' }],
    });
    for (const piece of ['r', 's', 'https://files.test/x/', 'shot.png', 'c d']) {
      expect(haystack).toContain(piece);
    }
  });
});

describe('judge：四类判定', () => {
  const OK_SITE = { build: true, taskStatus: 'done', url: 'https://files.test/01j/x/', deliverableType: 'site', reply: '做好了' };

  it('该建任务、done、类型对、关键词有 → pass', () => {
    expect(judge(OK_SITE, { mustBuild: true, deliverableType: 'site', keywords: ['做好'] })).toEqual({ pass: true, reasons: [] });
  });

  it('该建任务但没建 → fail', () => {
    const verdict = judge({ build: false }, { mustBuild: true, deliverableType: 'site' });
    expect(verdict.pass).toBe(false);
    expect(verdict.reasons).toContain('期望建任务，但没有建');
  });

  it('不该建任务却建了 → fail（反例题）', () => {
    const verdict = judge({ build: true, taskStatus: 'done' }, { mustBuild: false });
    expect(verdict.pass).toBe(false);
    expect(verdict.reasons.join()).toContain('期望只聊天');
  });

  it('不该建任务、只在聊天里答对 → pass', () => {
    expect(judge({ build: false, reply: '面积增加 10 平方厘米' }, { mustBuild: false, keywords: ['10'] })).toEqual({ pass: true, reasons: [] });
  });

  it('终态不是 done → fail，原因带实际状态', () => {
    const verdict = judge({ ...OK_SITE, taskStatus: 'failed' }, { mustBuild: true, deliverableType: 'site' });
    expect(verdict.reasons).toContain('任务终态是 failed（期望 done）');
  });

  it('终态缺失（unknown）也算不通过', () => {
    expect(judge({ build: true, taskStatus: null }, { mustBuild: true, deliverableType: 'site' }).pass).toBe(false);
  });

  it('成品类型不对 → fail，原因写清实际类型', () => {
    const verdict = judge({ ...OK_SITE, url: 'https://files.test/01j/x.docx' }, { mustBuild: true, deliverableType: 'site' });
    expect(verdict.reasons).toContain('成品类型是 docx（期望 site）');
  });

  it('关键词缺失 → fail，列出缺的', () => {
    const verdict = judge({ ...OK_SITE, reply: '', url: null }, { mustBuild: true, deliverableType: 'site', keywords: ['手冲', '闷蒸'] });
    expect(verdict.reasons.join()).toContain('缺少关键词：手冲、闷蒸');
  });

  it('多条失败原因一次性给全（不是只给第一条）', () => {
    const verdict = judge({ build: true, taskStatus: 'failed', url: null, reply: '' }, {
      mustBuild: true, deliverableType: 'docx', keywords: ['风险'],
    });
    expect(verdict.reasons).toHaveLength(3);
  });

  it('脚本层面出错（error）→ fail，且只报这条', () => {
    const verdict = judge({ error: '[429] RATE_LIMITED：发送消息过于频繁' }, { mustBuild: true });
    expect(verdict.pass).toBe(false);
    expect(verdict.reasons).toEqual(['执行出错：[429] RATE_LIMITED：发送消息过于频繁']);
  });

  it('空 expect 只要求不报错', () => {
    expect(judge({ build: false }, {}).pass).toBe(true);
    expect(judge({ build: false }, undefined).pass).toBe(true);
  });

  it('firstMustBuild=false 时首轮建任务判失败，首轮未建仅追问建任务判通过', () => {
    const base = { build: true, taskStatus: 'done', url: 'https://files.example.com/p/1/' };
    const fail = judge({ ...base, firstBuild: true }, { mustBuild: true, firstMustBuild: false, deliverableType: 'site' });
    expect(fail.pass).toBe(false);
    expect(fail.reasons.some((r) => r.includes('首轮'))).toBe(true);

    const ok = judge({ ...base, firstBuild: false }, { mustBuild: true, firstMustBuild: false, deliverableType: 'site' });
    expect(ok.pass).toBe(true);
  });
});

describe('shouldAutoContinue：什么时候才值得补一句「继续」', () => {
  it('没开开关就不补', () => {
    expect(shouldAutoContinue({ build: false }, { mustBuild: true }, false)).toBe(false);
  });

  it('反例题（mustBuild=false）永远不补', () => {
    expect(shouldAutoContinue({ build: false }, { mustBuild: false }, true)).toBe(false);
  });

  it('已经 done 的不补（白烧 token）', () => {
    expect(shouldAutoContinue({ build: true, taskStatus: 'done' }, { mustBuild: true }, true)).toBe(false);
  });

  it('失败 / 没建 / 终态未知 都补', () => {
    expect(shouldAutoContinue({ build: true, taskStatus: 'failed' }, { mustBuild: true }, true)).toBe(true);
    expect(shouldAutoContinue({ build: true, taskStatus: 'canceled' }, { mustBuild: true }, true)).toBe(true);
    expect(shouldAutoContinue({ build: false }, { mustBuild: true }, true)).toBe(true);
    expect(shouldAutoContinue({ build: true, taskStatus: null }, { mustBuild: true }, true)).toBe(true);
  });

  it('脚本层面出错时不再补（继续也是白跑）', () => {
    expect(shouldAutoContinue({ error: '网络错误', build: false }, { mustBuild: true }, true)).toBe(false);
  });
});
