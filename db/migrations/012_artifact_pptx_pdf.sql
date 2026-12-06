-- slides 任务（2026-12）：交付 .pptx + 验收生成的 .pdf。
--
-- artifacts.kind 是 ENUM：新增两种下载类产物，必须显式 MODIFY（保留原有取值与顺序，
-- 只在末尾追加）。**必须追加在末尾**：ENUM 的存储值是下标，把新值插到中间会让已有行的
-- 下标整体偏移。MODIFY 到同一份定义是幂等的，重复执行安全。
ALTER TABLE artifacts
  MODIFY COLUMN kind ENUM('site','video','docx','xlsx','report','src','upload','screenshot','pptx','pdf') NOT NULL;
