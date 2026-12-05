import { describe, expect, it } from 'vitest';
import {
  ApiRequestError,
  describeError,
  isValidEmail,
  request,
  validateLoginForm,
  validateRegisterForm,
  PASSWORD_MIN_LENGTH,
} from './api.js';

/** 造一个 Response 的最小替身（测试里不需要真的走网络）。 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('describeError：错误码 → 中文提示', () => {
  it('邀请码无效（后端自带中文，以它为准）', () => {
    expect(describeError('INVALID_INVITE', '邀请码无效或已不可用')).toBe('邀请码无效或已不可用');
  });

  it('邀请码无效但没有 message → 用本地映射', () => {
    expect(describeError('INVALID_INVITE')).toBe('邀请码无效或已被用完');
  });

  it('重复注册（api 实际用 EMAIL_EXISTS）', () => {
    expect(describeError('EMAIL_EXISTS', '邮箱已注册')).toBe('邮箱已注册');
    expect(describeError('EMAIL_EXISTS')).toBe('这个邮箱已经注册过了');
  });

  it('密码错误', () => {
    expect(describeError('INVALID_CREDENTIALS', '邮箱或密码错误')).toBe('邮箱或密码错误');
    expect(describeError('INVALID_CREDENTIALS')).toBe('邮箱或密码不正确');
  });

  it('请求太频繁', () => {
    expect(describeError('RATE_LIMITED')).toBe('请求太频繁，请稍后再试');
  });

  it('未知码但后端给了中文 → 直接用后端文案', () => {
    expect(describeError('SOMETHING_NEW', '这个操作不允许')).toBe('这个操作不允许');
  });

  it('未知码且后端是英文 → 回落英文原文（至少不是空白）', () => {
    expect(describeError('SOMETHING_NEW', 'internal boom')).toBe('internal boom');
  });

  it('未知码且没有 message → 通用中文', () => {
    expect(describeError('SOMETHING_NEW')).toBe('请求失败，请稍后再试');
  });
});

describe('request：把后端 {error:{code,message}} 转成 ApiRequestError', () => {
  it('401 未登录 → UNAUTHORIZED 中文', async () => {
    const err = await request('/api/me', {
      fetchImpl: async () => jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: 'login required' } }),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect((err as ApiRequestError).status).toBe(401);
    expect((err as ApiRequestError).code).toBe('UNAUTHORIZED');
    expect((err as ApiRequestError).message).toBe('登录已过期，请重新登录');
  });

  it('409 邮箱已注册 → 中文提示', async () => {
    const err = await request('/api/auth/register', {
      method: 'POST',
      body: {},
      fetchImpl: async () => jsonResponse(409, { error: { code: 'EMAIL_TAKEN', message: 'duplicate email' } }),
    }).catch((e: unknown) => e);
    expect((err as ApiRequestError).message).toBe('这个邮箱已经注册过了');
  });

  it('没有 error 体的 500 → HTTP_500，仍有中文可显示', async () => {
    const err = await request('/api/x', { fetchImpl: async () => new Response('oops', { status: 500 }) }).catch(
      (e: unknown) => e,
    );
    expect((err as ApiRequestError).code).toBe('HTTP_500');
    expect((err as ApiRequestError).message).toBeTruthy();
  });

  it('204 返回 undefined（logout 用）', async () => {
    const res = await request('/api/auth/logout', {
      method: 'POST',
      fetchImpl: async () => new Response(null, { status: 204 }),
    });
    expect(res).toBeUndefined();
  });

  it('网络异常 → NETWORK + 中文提示', async () => {
    const err = await request('/api/me', {
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    }).catch((e: unknown) => e);
    expect((err as ApiRequestError).code).toBe('NETWORK');
    expect((err as ApiRequestError).message).toBe('无法连接服务器，请检查网络后重试');
  });

  it('总是带 credentials: include（登录态是 HttpOnly Cookie）', async () => {
    let seen: RequestInit | undefined;
    await request('/api/me', {
      fetchImpl: async (_url, init) => {
        seen = init;
        return jsonResponse(200, { user: {} });
      },
    });
    expect(seen?.credentials).toBe('include');
  });

  it('POST 带 JSON body 与 content-type', async () => {
    let seen: RequestInit | undefined;
    await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'a@b.c', password: 'x' },
      fetchImpl: async (_url, init) => {
        seen = init;
        return jsonResponse(200, {});
      },
    });
    expect(seen?.method).toBe('POST');
    expect(seen?.body).toBe(JSON.stringify({ email: 'a@b.c', password: 'x' }));
    expect((seen?.headers as Record<string, string>)['content-type']).toBe('application/json');
  });
});

describe('isValidEmail', () => {
  it('接受常见格式', () => {
    expect(isValidEmail('a@b.cc')).toBe(true);
    expect(isValidEmail('first.last+tag@example.com')).toBe(true);
    expect(isValidEmail('  padded@example.com  ')).toBe(true);
  });

  it('拒绝缺 @ / 缺域名 / 含空白的输入', () => {
    expect(isValidEmail('noatsign')).toBe(false);
    expect(isValidEmail('a@b')).toBe(false);
    expect(isValidEmail('a b@c.d')).toBe(false);
    expect(isValidEmail('')).toBe(false);
  });
});

describe('validateRegisterForm：邮箱格式 / 密码 ≥ 8 位 / 两次一致', () => {
  const valid = { inviteCode: 'INV-1', email: 'a@b.cc', password: 'abcdefgh', confirmPassword: 'abcdefgh' };

  it('全部合法 → 没有错误', () => {
    expect(validateRegisterForm(valid)).toEqual({});
  });

  it('邀请码为空', () => {
    expect(validateRegisterForm({ ...valid, inviteCode: '  ' }).inviteCode).toBe('请填写邀请码');
  });

  it('邮箱格式不正确', () => {
    expect(validateRegisterForm({ ...valid, email: 'not-an-email' }).email).toBe('邮箱格式不正确');
  });

  it('密码太短', () => {
    const tooShort = 'abc'.repeat(2); // 6 位
    expect(tooShort.length).toBeLessThan(PASSWORD_MIN_LENGTH);
    expect(validateRegisterForm({ ...valid, password: tooShort, confirmPassword: tooShort }).password).toBe(
      `密码至少 ${PASSWORD_MIN_LENGTH} 位`,
    );
  });

  it('两次输入不一致', () => {
    expect(validateRegisterForm({ ...valid, confirmPassword: 'different' }).confirmPassword).toBe('两次输入的密码不一致');
  });

  it('一次能报多个字段的错误（不是只报第一个）', () => {
    const errors = validateRegisterForm({ inviteCode: '', email: 'x', password: '1', confirmPassword: '' });
    expect(Object.keys(errors).sort()).toEqual(['confirmPassword', 'email', 'inviteCode', 'password']);
  });
});

describe('validateLoginForm', () => {
  it('合法输入通过', () => {
    expect(validateLoginForm({ email: 'a@b.cc', password: 'x' })).toEqual({});
  });

  it('邮箱格式与空密码都要报', () => {
    const errors = validateLoginForm({ email: 'bad', password: '' });
    expect(errors.email).toBe('邮箱格式不正确');
    expect(errors.password).toBe('请填写密码');
  });
});
