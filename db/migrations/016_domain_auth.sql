-- 016：授权网站安全体检的「授权记录 + 审计留痕」（2026-12-19，调研报告模块 4.5）。
--
-- 合法性是这一块的核心：没有真实所有权校验就扫 = 无授权。所以只有「平台侧自己解析 / 抓取通过」的
-- 校验才建授权记录，用户勾选「我拥有这个域」不算数（报告 4.7 第 4 条）。表结构照 ACME DNS-01 /
-- HTTP-01 与 IndexNow 的 ownership-proof 语义。
--
-- domain_verifications：一次授权 = 一行
--   user_id / domain     谁授权了哪个域；同一个域可以被不同用户各自验证（互不顶替），
--                        所以索引是 (user_id, domain)，查询授权永远带上 user_id。
--   method               'dns_txt'   = 在 _fcloud-verify.<domain> 放 TXT 记录
--                        'well_known'= 在 https://<domain>/.well-known/fcloud-verify.txt 放 token
--   token                `fcloud-verify=<32 位 hex>` 明文：用户必须能看见自己该放什么内容，
--                        存哈希会让「重新显示待验证令牌」变成不可能。本表不放任何凭据/密钥。
--   verified_at          NULL = 待验证；非 NULL = 平台侧复核通过的时刻（后续每轮扫描都要重查）。
--   expires_at           verified_at + 7 天；过期即视为未授权（报告 4.5「7 天有效期」）。
--   created_at           行创建时刻。
--
-- security_audit_logs：一轮体检 = 一行，谁扫了什么、扫了哪些项、结果如何，留档可申诉。
--   task_id              关联 tasks.id（CHAR(26) ULID，与 007 的 task_ops 同口径）；NULL 允许：
--                        维护者手工触发 / 尚未落任务时也能留痕，不能被 tasks 外键挡住。
--   checks_json          JSON 数组，每项 {id, severity, title} 摘要；完整证据放对象存储私有前缀。
--                        用 JSON 而不是 TEXT：MySQL 8 会校验合法性，读回即对象，不用二次解析防御。
--   status               'passed' | 'findings' | 'failed' | 'blocked'
--                        blocked = 授权无效/已过期，扫描没发出去（这类必须留痕，是滥用排查的关键）。
--
-- 只增不改（api/src/migrate.ts 约定），必须能重入：两张表都用 CREATE TABLE IF NOT EXISTS。
-- 不写中文 COMMENT —— 迁移是客户端逐行发送的，某些连接编码下中文 COMMENT 会报 1064（见 009）。

CREATE TABLE IF NOT EXISTS domain_verifications (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT UNSIGNED NOT NULL,
  domain      VARCHAR(253)    NOT NULL,            -- 小写 punycode，最长 253 字符（DNS 上限）
  method      ENUM('dns_txt','well_known') NOT NULL,
  token       VARCHAR(64)     NOT NULL,            -- fcloud-verify=<32 hex>，18 + 32 位
  verified_at DATETIME(3)     NULL,
  expires_at  DATETIME(3)     NULL,
  created_at  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  -- 授权查询永远带 user_id：按用户查自己的域列表，也是 (user_id, domain) 的唯一性来源
  KEY idx_domain_verif_user_domain (user_id, domain),
  -- 每轮扫描前按「域 + 未过期」重查授权
  KEY idx_domain_verif_domain_expiry (domain, expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS security_audit_logs (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT UNSIGNED NOT NULL,
  domain      VARCHAR(253)    NOT NULL,
  task_id     CHAR(26)        NULL,
  checks_json JSON            NULL,                 -- 发现摘要数组；NULL = 没产出结果（如 blocked）
  status      ENUM('passed','findings','failed','blocked') NOT NULL,
  created_at  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_sec_audit_user_time (user_id, created_at),
  -- 按域回溯历史（用户申诉、滥用排查都要「这个域谁什么时候扫过」）
  KEY idx_sec_audit_domain_time (domain, created_at),
  KEY idx_sec_audit_task (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
