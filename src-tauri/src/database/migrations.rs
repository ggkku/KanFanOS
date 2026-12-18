//! 版本化迁移脚本。
//!
//! 数组下标 + 1 即数据库版本号，记录在 `PRAGMA user_version` 中。
//! 新增迁移时只能在末尾追加，不能修改已发布的脚本。

pub const MIGRATIONS: &[&str] = &[
    include_str!("../../migrations/001_initial.sql"),
    include_str!("../../migrations/002_video_library.sql"),
    include_str!("../../migrations/003_series.sql"),
    include_str!("../../migrations/004_categories.sql"),
    include_str!("../../migrations/005_media.sql"),
    include_str!("../../migrations/006_series_meta.sql"),
    include_str!("../../migrations/007_series_actions.sql"),
    include_str!("../../migrations/008_series_rating.sql"),
    include_str!("../../migrations/009_rss.sql"),
    include_str!("../../migrations/010_rss_save_path.sql"),
    include_str!("../../migrations/011_rss_preferred_groups.sql"),
    include_str!("../../migrations/012_rss_subtitle_packaging.sql"),
    include_str!("../../migrations/013_rss_auto_downloaded.sql"),
    include_str!("../../migrations/014_fix_watch_completion.sql"),
    include_str!("../../migrations/015_fix_watch_completion_98.sql"),
    include_str!("../../migrations/016_rss_baseline_at.sql"),
];
