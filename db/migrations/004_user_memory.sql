-- issue #82：用户长期记忆（照 ChatGPT saved memories + Claude 按主题保存的做法）
--
-- user_memories：一个人的记忆是一组**主题条目**，不是会话摘要（Claude 的做法）。
--   - topic 是自由文本（如 工作 / 偏好 / 风格 / 常做），前端按它分组显示
--   - content ≤ 200 字（应用层校验；这里给足够宽度，超长写不进来）
--   - source_conversation_id 记来源，便于「这条是哪次对话记下的」；删对话**不**删记忆
--     （与 ChatGPT / Claude 一致：记忆独立存储）
--   - 每人最多 50 条（应用层 enforce，见 api/src/memory.ts）
-- users：两个开关（ChatGPT 的 saved memories / reference chat history 两个开关；
--   Claude 的「生成记忆」与「搜索过去对话」）。默认都开。
-- conversations：incognito（无痕）—— 不读记忆、不写记忆、不被别的会话搜到。

CREATE TABLE IF NOT EXISTS user_memories (
  id                     BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id                BIGINT UNSIGNED NOT NULL,
  topic                  VARCHAR(40) NOT NULL DEFAULT '其他',
  content                VARCHAR(400) NOT NULL,
  source_conversation_id  CHAR(26) NULL,
  created_at             DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at             DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_mem_user (user_id, updated_at),
  -- 同一用户同一主题下按内容查重（remember 更新而不是新增的中文场景走应用层的相似度判断，
  -- 这个索引只兜完全相同的内容）
  KEY idx_mem_user_topic (user_id, topic)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE users
  ADD COLUMN memory_enabled TINYINT(1) NOT NULL DEFAULT 1 AFTER role,
  ADD COLUMN chat_search_enabled TINYINT(1) NOT NULL DEFAULT 1 AFTER memory_enabled;

ALTER TABLE conversations
  ADD COLUMN incognito TINYINT(1) NOT NULL DEFAULT 0 AFTER title;
