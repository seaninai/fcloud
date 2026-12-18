/** 告警类 = 去重粒度。需求里的 5 条规则各对应一类；规则 c 的 OOM / 建沙箱失败合并成同一类。 */
export const ALERT_KINDS = ['failure_rate', 'queue_stuck', 'sandbox', 'backup', 'disk', 'llm', 'heavy'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export const WEBHOOK_KINDS = ['feishu', 'wecom', 'dingtalk', 'telegram', 'generic'] as const;
export type WebhookKind = (typeof WEBHOOK_KINDS)[number];

/** 一条待发送的告警（text 已经是一行中文，engine 还会做最终截断）。 */
export interface AlertMessage {
  kind: AlertKind;
  text: string;
}

/**
 * 告警配置。
 *
 * `enabled=false` 时整个功能关闭：不装定时器、不建 K8s 客户端、不查库、不发 HTTP、不写 Redis。
 * `issue` 非空表示配置有问题（URL 非法 / kind 非法 / telegram 缺 chat_id），
 * 由启动层打一条 warn 后禁用——**不因为告警配错让 worker 退出**。
 */
export interface AlertConfig {
  enabled: boolean;
  webhookUrl: string;
  webhookKind: WebhookKind;
  telegramChatId: string;
  issue: string | null;
}

export interface AlertLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
