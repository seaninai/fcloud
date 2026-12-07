-- 上传文件索引（2026-12-07）。
--
-- 背景：消息里的 `{ type: 'uploads', uploadIds }` 一直只是字符串数组，一直没有真正的上传接口。
-- 现在浏览器经 `POST /api/uploads` 拿到预签名 PUT，文件直传对象存储的 `uploads` 桶，
-- 这里记一行元数据，解决三件事：
--   1. 消息气泡要显示文件名 / 大小 / Content-Type（消息内容里只有 id）；
--   2. 只能给**上传者本人**签 GET URL（桶是私有的，CONTRACTS §8）；
--   3. 任务 / worker 按 uploadIds 能查到对象 key（`<uploadId>/<filename>`），把附件下载进沙箱。
--
-- 只增不改（api/src/migrate.ts 约定），必须能重入：用 CREATE TABLE IF NOT EXISTS。
CREATE TABLE IF NOT EXISTS uploads (
  id            CHAR(26)     NOT NULL PRIMARY KEY,           -- ULID（小写），与 uploadId 一致
  user_id       BIGINT UNSIGNED NOT NULL,                    -- 上传者；查元数据时按它鉴权
  name          VARCHAR(255) NOT NULL,                       -- 原文件名（已清洗掉路径与控制字符）
  size          BIGINT UNSIGNED NOT NULL,                    -- 客户端声明的大小（字节），≤ LIMITS.uploadMaxBytes
  content_type  VARCHAR(150) NOT NULL,                       -- 归一化后的 MIME；未知一律拒收
  object_key    VARCHAR(512) NOT NULL,                       -- uploads 桶里的 key：<uploadId>/<filename>
  created_at    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_uploads_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
