// 3.6.0 中英双语：英文模式下首页 / 登录 / 注册不残留中文；模板用英文提示词。
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LandingPage } from './pages/Landing.js';
import { LoginPage } from './pages/Login.js';
import { RegisterPage } from './pages/Register.js';
import { LANDING_COPY } from './landing/copy.js';
import { TEMPLATES, fullPrompt } from './workbench/templates.js';
import { applyTemplateFields, templateFields } from './workbench/template-fields.js';
import { describeError, validateLoginForm } from './api.js';

const CJK = /[一-鿿]/;

beforeEach(() => {
  localStorage.clear();
  // 粒子画布会动态 import three；jsdom 下让它直接失败走 CSS 兜底
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const visibleText = (el: HTMLElement): string => {
  const parts = [el.textContent ?? ''];
  for (const node of el.querySelectorAll('[placeholder],[alt],[aria-label]')) {
    for (const attr of ['placeholder', 'alt', 'aria-label']) parts.push(node.getAttribute(attr) ?? '');
  }
  return parts.join(' ');
};

describe('英文模式下页面不残留中文', () => {
  for (const [name, Page] of [['首页', LandingPage], ['登录', LoginPage], ['注册', RegisterPage]] as const) {
    it(name, () => {
      localStorage.setItem('fcloud-lang', 'en');
      const { container } = render(<MemoryRouter><Page /></MemoryRouter>);
      // 切换按钮上的「中文」是有意的（让中文用户认得出来），其余不能有中文
      const text = visibleText(container).replaceAll('切换到中文', '').replaceAll('中文', '');
      expect(text.match(new RegExp(`.{0,20}${CJK.source}.{0,20}`))?.[0] ?? null).toBeNull();
    });
  }

  it('中文模式仍是中文（没手动选过 + 中文浏览器）', () => {
    const { container } = render(<MemoryRouter><LandingPage /></MemoryRouter>);
    expect(container.textContent).toContain('说一句话');
  });

  it('首页中英文案结构一致（作品墙名字两边都有）', () => {
    expect(Object.keys(LANDING_COPY.en.gallery.names)).toEqual(Object.keys(LANDING_COPY.zh.gallery.names));
    expect(LANDING_COPY.en.tries).toHaveLength(LANDING_COPY.zh.tries.length);
  });
});

describe('模板：英文界面用英文提示词', () => {
  it('每个模板的英文完整提示词都不含中文（含设计规范与 PPT 强调色）', () => {
    for (const template of TEMPLATES) {
      const prompt = fullPrompt(template, 'en');
      expect(CJK.test(prompt), template.id).toBe(false);
    }
  });

  it('中文界面不变', () => {
    expect(fullPrompt(TEMPLATES[0]!, 'zh')).toBe(fullPrompt(TEMPLATES[0]!));
    expect(CJK.test(fullPrompt(TEMPLATES[0]!))).toBe(true);
  });

  it('[e.g. …] 识别成示例，没填的变量提示与补充要求都是英文', () => {
    const fields = templateFields('Brand: [Brand]\nScent: [e.g. Amber and iris]');
    expect(fields.find((f) => f.key === 'e.g. Amber and iris')?.example).toBe('Amber and iris');
    const out = applyTemplateFields('Brand: [Brand]', {}, 'make it pink', true, 'en');
    expect(out).toContain('Note: the user left the items in square brackets');
    expect(out).toContain('Additional requirements: make it pink');
    expect(CJK.test(out)).toBe(false);
  });
});

describe('错误提示：英文界面不显示后端的中文 message', () => {
  it('已知错误码用英文，未知码给通用英文', () => {
    expect(describeError('INVALID_CREDENTIALS', '邮箱或密码不正确', 'en')).toBe('Incorrect email or password');
    expect(describeError('SOMETHING', '奇怪的错误', 'en')).toBe('Request failed (SOMETHING). Please try again later');
    expect(describeError('INVALID_CREDENTIALS', '邮箱或密码不正确', 'zh')).toBe('邮箱或密码不正确');
  });
  it('表单校验英文', () => {
    expect(validateLoginForm({ email: '', password: '' }, 'en')).toEqual({ email: 'Enter your email', password: 'Enter your password' });
  });
});
