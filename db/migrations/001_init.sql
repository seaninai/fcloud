-- fcloud 初始表结构（MySQL 8.4，utf8mb4）
-- 只增不改：要修改表结构请新建 002_xxx.sql

CREATE TABLE IF NOT EXISTS users (
  id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  email          VARCHAR(255) NOT NULL,
  password_hash  VARCHAR(255) NOT NULL,
  role           ENUM('user','admin') NOT NULL DEFAULT 'user',
  invite_code_id BIGINT UNSIGNED NULL,
  created_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_login_at  DATETIME(3) NULL,
  UNIQUE KEY uk_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS invite_codes (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  code        VARCHAR(32) NOT NULL,
  created_by  BIGINT UNSIGNED NULL,
  max_uses    INT UNSIGNED NOT NULL DEFAULT 1,
  used_count  INT UNSIGNED NOT NULL DEFAULT 0,
  expires_at  DATETIME(3) NULL,
  created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_invite_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS conversations (
  id          CHAR(26) NOT NULL PRIMARY KEY,
  user_id     BIGINT UNSIGNED NOT NULL,
  title       VARCHAR(200) NOT NULL DEFAULT '',
  created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at  DATETIME(3) NULL,
  KEY idx_conv_user (user_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS tasks (
  id              CHAR(26) NOT NULL PRIMARY KEY,
  conversation_id CHAR(26) NOT NULL,
  user_id         BIGINT UNSIGNED NOT NULL,
  type            ENUM('site','video','slides','review') NOT NULL,
  status          ENUM('queued','running','verifying','done','failed','canceled') NOT NULL DEFAULT 'queued',
  prompt          MEDIUMTEXT NOT NULL,
  url             VARCHAR(500) NULL,
  error           TEXT NULL,
  attempt         INT UNSIGNED NOT NULL DEFAULT 0,
  tokens_in       INT UNSIGNED NOT NULL DEFAULT 0,
  tokens_out      INT UNSIGNED NOT NULL DEFAULT 0,
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  started_at      DATETIME(3) NULL,
  finished_at     DATETIME(3) NULL,
  updated_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_tasks_conv (conversation_id, created_at),
  KEY idx_tasks_user (user_id, created_at),
  KEY idx_tasks_status (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS messages (
  id              BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  conversation_id CHAR(26) NOT NULL,
  task_id         CHAR(26) NULL,
  role            ENUM('user','assistant','tool','system') NOT NULL,
  content         JSON NOT NULL,
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_msg_conv (conversation_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS artifacts (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  task_id      CHAR(26) NOT NULL,
  kind         ENUM('site','video','report','src','upload','screenshot') NOT NULL,
  bucket       VARCHAR(63) NOT NULL,
  object_key   VARCHAR(1024) NOT NULL,
  size         BIGINT UNSIGNED NOT NULL DEFAULT 0,
  content_type VARCHAR(255) NULL,
  created_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_art_task (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS schema_migrations (
  name       VARCHAR(255) NOT NULL PRIMARY KEY,
  applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
