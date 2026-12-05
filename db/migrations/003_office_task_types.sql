-- issue #44：新增两种 Office 文档产物类型（docx / xlsx）。
--
-- tasks.type 是 ENUM，加值必须显式 MODIFY（MySQL 不支持 ADD VALUE 之外的写法）。
-- 保留原有全部取值与顺序，只在末尾追加，避免影响既有行的比较语义。
ALTER TABLE tasks
  MODIFY COLUMN type ENUM('site','video','slides','review','docx','xlsx') NOT NULL;

-- artifacts.kind 也是 ENUM：文档产物记为 docx / xlsx（下载类，URL 指向文件本身）。
ALTER TABLE artifacts
  MODIFY COLUMN kind ENUM('site','video','docx','xlsx','report','src','upload','screenshot') NOT NULL;
