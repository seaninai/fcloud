import { describe, expect, it } from 'vitest';
import { loadConfig, parseAlertConfig } from '../config.js';

const baseEnv = (): NodeJS.ProcessEnv => ({
  LLM_BASE_URL: 'http://127.0.0.1:8799/v1',
  LLM_API_KEY: 'local-dev-key',
  MYSQL_URL: 'mysql://fcloud:fcloud@127.0.0.1:3306/fcloud',
  REDIS_URL: 'redis://127.0.0.1:6379',
  AMQP_URL: 'amqp://fcloud:fcloud@127.0.0.1:5672',
  S3_ENDPOINT: 'http://127.0.0.1:9000',
  S3_ACCESS_KEY: 'fclouddev',
  S3_SECRET_KEY: 'fclouddev-secret',
});

describe('告警配置解析', () => {
  it('URL 未设置 / 空串 / 纯空白 = 功能关闭，且不报错', () => {
    for (const url of [undefined, '', '   ']) {
      const cfg = parseAlertConfig({ ...(url === undefined ? {} : { ALERT_WEBHOOK_URL: url }) });
      expect(cfg.enabled).toBe(false);
      expect(cfg.issue).toBeNull();
      expect(cfg.webhookKind).toBe('generic');
    }
  });

  it('URL 为空时 kind 非法也按关闭处理（不报配置错误）', () => {
    const cfg = parseAlertConfig({ ALERT_WEBHOOK_KIND: 'nonsense' });
    expect(cfg.enabled).toBe(false);
    expect(cfg.issue).toBeNull();
  });

  it('五种 kind 都能识别（大小写 / 空白归一化）', () => {
    for (const kind of ['feishu', 'wecom', 'dingtalk', 'telegram', 'generic']) {
      const cfg = parseAlertConfig({
        ALERT_WEBHOOK_URL: 'http://127.0.0.1/hook',
        ALERT_WEBHOOK_KIND: ` ${kind.toUpperCase()} `,
        ...(kind === 'telegram' ? { ALERT_TELEGRAM_CHAT_ID: '42' } : {}),
      });
      expect(cfg.enabled, kind).toBe(true);
      expect(cfg.webhookKind).toBe(kind);
    }
  });

  it('kind 非法 / URL 非法 / 非 http(s) 都禁用，且 issue 不含 URL', () => {
    const badKind = parseAlertConfig({ ALERT_WEBHOOK_URL: 'http://127.0.0.1/hook', ALERT_WEBHOOK_KIND: 'slack' });
    expect(badKind.enabled).toBe(false);
    expect(badKind.issue).toContain('ALERT_WEBHOOK_KIND');

    const badUrl = parseAlertConfig({ ALERT_WEBHOOK_URL: 'not a url?token=SECRET' });
    expect(badUrl.enabled).toBe(false);
    expect(badUrl.issue).not.toContain('SECRET');

    const badScheme = parseAlertConfig({ ALERT_WEBHOOK_URL: 'ftp://127.0.0.1/hook' });
    expect(badScheme.enabled).toBe(false);
    expect(badScheme.issue).toContain('http(s)');
  });

  it('telegram 缺 chat_id 时禁用；配置 / URL query 两种来源都支持', () => {
    const missing = parseAlertConfig({
      ALERT_WEBHOOK_URL: 'http://127.0.0.1/sendMessage',
      ALERT_WEBHOOK_KIND: 'telegram',
    });
    expect(missing.enabled).toBe(false);
    expect(missing.issue).toContain('ALERT_TELEGRAM_CHAT_ID');

    const fromEnv = parseAlertConfig({
      ALERT_WEBHOOK_URL: 'http://127.0.0.1/sendMessage',
      ALERT_WEBHOOK_KIND: 'telegram',
      ALERT_TELEGRAM_CHAT_ID: '42',
    });
    expect(fromEnv.enabled).toBe(true);
    expect(fromEnv.telegramChatId).toBe('42');

    const fromUrl = parseAlertConfig({
      ALERT_WEBHOOK_URL: 'http://127.0.0.1/sendMessage?chat_id=43',
      ALERT_WEBHOOK_KIND: 'telegram',
    });
    expect(fromUrl.enabled).toBe(true);
    expect(fromUrl.telegramChatId).toBe('43');
  });

  it('loadConfig 带出 alerts（默认关闭），不因告警配置缺失而抛错', () => {
    const cfg = loadConfig(baseEnv());
    expect(cfg.alerts.enabled).toBe(false);
    expect(cfg.alerts.issue).toBeNull();
  });

  it('loadConfig 接受合法告警配置', () => {
    const cfg = loadConfig({
      ...baseEnv(),
      ALERT_WEBHOOK_URL: 'http://127.0.0.1/hook',
      ALERT_WEBHOOK_KIND: 'wecom',
    });
    expect(cfg.alerts).toMatchObject({ enabled: true, webhookKind: 'wecom', issue: null });
  });
});
