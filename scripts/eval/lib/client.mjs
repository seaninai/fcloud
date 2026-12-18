// fcloud 公开 API 的最小客户端（评估脚本用）。
//
// 只做评测需要的那几个端点，而且全部走**和网页前端同一套**公开接口（不直连 MySQL / Redis）：
//   - 建会话 / 删会话 / 读会话详情
//   - 发消息（带 uploadIds 与可选 taskType），拿 202 里的 turn 或 task
//   - 订阅对话回合的 SSE（`/api/turns/:id/events`）与任务的 SSE（`/api/tasks/:id/events`）
//   - 读任务、读单个任务的指标（`/api/tasks/:id/metrics`，本 PR 新增的只读接口）
//   - 上传附件（预签名 PUT：POST /api/uploads → PUT 到 putUrl）
//
// 登录：构造时传 `cookie`。它来自环境变量 EVAL_COOKIE（见 docs/EVAL.md）。
// **任何日志 / 报错都不能带出 cookie 本身** —— `redactCookie` 在这里兜底，
// 401 时只说「cookie 无效或已过期」，不回显它的值。
//
// 这个文件不依赖任何第三方库：用全局 fetch + 手写 SSE 解析（Node 22 自带 fetch / ReadableStream）。

/** cookie 脱敏：只留前 4 个字符，其余用 … 代替。日志里只出现这个。 */
export function redactCookie(cookie) {
  if (typeof cookie !== 'string' || cookie === '') return '(未设置)';
  const value = cookie.trim().replace(/^cookie:\s*/i, '').replace(/^fc_sess=/, '');
  if (value.length <= 4) return '…';
  return `${value.slice(0, 4)}…（已隐藏 ${value.length - 4} 字符）`;
}

/** 把 EVAL_COOKIE 的几种写法统一成发给 api 的 Cookie 头。 */
export function normalizeCookie(raw) {
  const trimmed = String(raw ?? '').trim().replace(/^cookie:\s*/i, '');
  if (trimmed === '') return '';
  // 允许直接粘 token（43 字符 base64url）、粘「fc_sess=xxx」或「Cookie: fc_sess=xxx」。
  return trimmed.startsWith('fc_sess=') ? trimmed : `fc_sess=${trimmed}`;
}

export class ApiError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = opts.status ?? 0;
    this.code = opts.code ?? '';
  }
}

/** 从 `{ error: { code, message } }` 里取人话；401 时**不回显** cookie。 */
function describeError(status, payload) {
  const err = payload?.error;
  if (status === 401) return '登录态无效或已过期（EVAL_COOKIE 需要重新获取）';
  if (err?.message) return `${err.code ?? status}：${err.message}`;
  return `HTTP ${status}`;
}

/**
 * 解析 SSE 数据流：按空行分帧，取 `data:` 行拼成 JSON。
 * 只实现规范里用到的一小部分（event / id / data / 注释心跳），遇到坏帧跳过。
 */
export function parseSseChunks() {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      const frames = [];
      // 帧之间用空行分隔；\r\n 也认（有些代理会改写换行）
      let index;
      while ((index = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const raw = buffer.slice(0, index);
        // 分隔符本身可能 2 字节（\n\n）或 4 字节（\r\n\r\n）：按实际匹配到的长度跳过
        const separator = buffer.slice(index).match(/^\r?\n\r?\n/)?.[0] ?? '\n\n';
        buffer = buffer.slice(index + separator.length);
        const data = raw
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (data.trim() === '') continue;
        try {
          frames.push(JSON.parse(data));
        } catch {
          // 坏帧（半截 JSON / 非 JSON 文本）直接丢弃：评估不该因为一条脏事件整个失败。
        }
      }
      return frames;
    },
    /** 流结束时把剩下的残帧也试一下（服务端可能没有以空行收尾）。 */
    flush() {
      const rest = buffer.trim();
      buffer = '';
      if (rest === '') return [];
      const data = rest
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data.trim() === '') return [];
      try {
        return [JSON.parse(data)];
      } catch {
        return [];
      }
    },
  };
}

/** 读一条 SSE 流直到 `until(event)` 命中或流结束；返回所有事件（供断言）。 */
async function readSse(response, until) {
  if (!response.body) throw new ApiError('SSE 响应没有 body');
  const parser = parseSseChunks();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const event of parser.push(decoder.decode(value, { stream: true }))) {
        events.push(event);
        if (until(event)) return events;
      }
    }
    for (const event of parser.flush()) {
      events.push(event);
      if (until(event)) return events;
    }
    return events;
  } finally {
    // 提前命中时也要把连接放掉，否则并发任务会一直占着 socket。
    reader.cancel().catch(() => undefined);
  }
}

/**
 * 构造一个绑定了 base URL 与 cookie 的客户端。
 *
 * @param {object} opts
 * @param {string} opts.base  例如 http://127.0.0.1:8000
 * @param {string} opts.cookie EVAL_COOKIE 的原值
 * @param {number} [opts.timeoutMs] 单次请求超时（默认 30s）
 * @param {object} [opts.log] `{ info, warn }`，默认静默
 */
export function createClient({ base, cookie, timeoutMs = 30_000, streamTimeoutMs = 25 * 60 * 1000, log = null }) {
  const origin = String(base).replace(/\/+$/, '');
  const header = normalizeCookie(cookie);
  if (header === '') throw new ApiError('EVAL_COOKIE 为空：先在浏览器登录后复制 fc_sess');

  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
          cookie: header,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
        // 评估脚本不跟随重定向：后端地址固定，跳走通常意味着打到了错的域名。
        redirect: 'error',
      });
      if (response.status === 204) return { status: 204, payload: undefined };
      const text = await response.text();
      let payload;
      try {
        payload = text ? JSON.parse(text) : undefined;
      } catch {
        payload = undefined;
      }
      if (!response.ok) {
        throw new ApiError(describeError(response.status, payload), {
          status: response.status,
          code: payload?.error?.code ?? '',
        });
      }
      return { status: response.status, payload };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error?.name === 'AbortError') throw new ApiError(`请求超时（${timeoutMs}ms）：${method} ${path}`);
      throw new ApiError(`网络错误：${method} ${path} — ${error?.message ?? error}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestSse(path, until, overrideTimeoutMs) {
    // SSE 要长时间挂着：这里的上限是**整条流**的寿命（默认 25 分钟，与 run.mjs 的任务等待上限一致），
    // 不是建连超时。用 request 那个 30 秒的 deadline 会把几分钟的建站任务直接掐断。
    const effectiveTimeoutMs = overrideTimeoutMs ?? streamTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    try {
      const response = await fetch(`${origin}${path}`, {
        headers: { cookie: header, accept: 'text/event-stream' },
        signal: controller.signal,
        redirect: 'error',
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        let payload;
        try {
          payload = text ? JSON.parse(text) : undefined;
        } catch {
          payload = undefined;
        }
        throw new ApiError(describeError(response.status, payload), { status: response.status });
      }
      return await readSse(response, until);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error?.name === 'AbortError') throw new ApiError(`订阅超过 ${Math.round(effectiveTimeoutMs / 1000)} 秒仍未结束：${path}`);
      throw new ApiError(`订阅失败：${path} — ${error?.message ?? error}`);
    } finally {
      clearTimeout(timer);
    }
  }

  const api = {
    origin,
    /** 已登录用户的 id 与邮箱（用来在报告里标清「这是谁的账号跑的」）。 */
    async me() {
      const { payload } = await request('/api/me');
      return payload.user;
    },

    async createConversation(title) {
      const { payload } = await request('/api/conversations', { method: 'POST', body: { title } });
      return payload.conversation;
    },

    async deleteConversation(id) {
      await request(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    async conversation(id) {
      const { payload } = await request(`/api/conversations/${encodeURIComponent(id)}`);
      return payload;
    },

    /**
     * 发一条消息。
     * 不传 taskType → 对话回合（202 里带 turn）；传了 → 直接建任务（202 里带 task）。
     */
    async sendMessage(conversationId, { text, uploadIds = [], taskType }) {
      const { payload } = await request(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
        method: 'POST',
        body: { text, ...(uploadIds.length ? { uploadIds } : {}), ...(taskType ? { taskType } : {}) },
      });
      return payload;
    },

    /** 订阅对话回合，直到 `done`。返回事件数组。 */
    async waitTurn(turnId, conversationId, timeoutMs) {
      return requestSse(
        `/api/turns/${encodeURIComponent(turnId)}/events?conversationId=${encodeURIComponent(conversationId)}`,
        (event) => event?.kind === 'done',
        timeoutMs,
      );
    },

    /** 订阅任务进度，直到 `done`。返回事件数组。 */
    async waitTask(taskId, timeoutMs) {
      return requestSse(`/api/tasks/${encodeURIComponent(taskId)}/events`, (event) => event?.kind === 'done', timeoutMs);
    },

    async task(id) {
      const { payload } = await request(`/api/tasks/${encodeURIComponent(id)}`);
      return payload.task;
    },

    /** 单个任务的评测指标（轮数 / 工具调用 / token / 耗时 / 验收）。读不到时返回 null。 */
    async taskMetrics(id) {
      try {
        const { payload } = await request(`/api/tasks/${encodeURIComponent(id)}/metrics`);
        return payload.metrics;
      } catch (error) {
        // 老环境还没有这个接口（404）：降级成「拿不到」，不要让整道题判失败。
        if (error instanceof ApiError && error.status === 404) {
          log?.warn?.('这个环境的 api 还没有 /api/tasks/:id/metrics，轮数与工具调用次数记为未知');
          return null;
        }
        throw error;
      }
    },

    /**
     * 上传一个本地文件：先要预签名 PUT，再 PUT 字节。
     * 返回 uploadId（发消息时放进 uploadIds）。
     */
    async upload(file) {
      const { payload } = await request('/api/uploads', {
        method: 'POST',
        body: { filename: file.name, size: file.size, contentType: file.contentType },
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const put = await fetch(payload.putUrl, {
          method: 'PUT',
          headers: { 'content-type': file.contentType },
          body: file.body,
          signal: controller.signal,
          redirect: 'error',
        });
        if (!put.ok) throw new ApiError(`附件上传失败：HTTP ${put.status}（预签名 URL 可能已过期）`, { status: put.status });
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(`附件上传失败：${error?.message ?? error}（PUT 到对象存储，常是时钟偏差或网络不可达）`);
      } finally {
        clearTimeout(timer);
      }
      return payload.uploadId;
    },
  };

  return api;
}

/**
 * 提交速率闸（令牌桶，按分钟窗口）。
 *
 * 为什么要它：api 的 `submitsPerMinute` 默认 6（`LIMITS`），且**对话回合与建任务共用**这个窗口。
 * 12 题 × repeat 3 = 36 次提交，不限速会大面积 429 —— 那不是被测模型的错。
 */
export function createThrottle({ perMinute = 6, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const stamps = [];
  return {
    /** 等到下一个可提交的时点（多退少补地 sleep）。 */
    async acquire() {
      for (;;) {
        const t = now();
        while (stamps.length && t - stamps[0] >= 60_000) stamps.shift();
        if (stamps.length < perMinute) {
          stamps.push(t);
          return;
        }
        const wait = 60_000 - (t - stamps[0]);
        await sleep(Math.max(1, wait));
      }
    },
  };
}
