-- 追番基线时间：只把基线之后发布的更新当作新集/补发集，基线之前的历史条目视为订阅前的旧集。
ALTER TABLE rss_follows ADD COLUMN baseline_at INTEGER NOT NULL DEFAULT 0;
UPDATE rss_follows SET baseline_at = created_at;
