mod bookmarks;
mod browser;
mod catalog;
mod commands;
mod database;
mod episode_names;
mod extra_names;
mod media;
mod autostart;
mod paths;
mod playback;
mod qbittorrent;
mod rss;
mod scanner;
mod series_config;
mod settings;
mod state;
mod system_audio;
mod system_volume;
mod time;
mod tools;
mod tray;
mod watcher;
mod window;

use anyhow::{Context, Result};
use state::{AppState, MediaState, ScanState};
use tauri::Manager;

use std::sync::atomic::{AtomicBool, Ordering};

const DATA_SUBDIRS: [&str; 4] = ["database", "thumbnails", "logs", "config"];
static REAPPLYING_WINDOW_MODE: AtomicBool = AtomicBool::new(false);

fn initialize(app: &mut tauri::App) -> Result<()> {
    let data = paths::app_data_root(app.handle())?;
    let root = data.path.clone();

    for dir in DATA_SUBDIRS {
        let path = root.join(dir);
        std::fs::create_dir_all(&path)
            .with_context(|| format!("创建目录失败: {}", path.display()))?;
    }

    paths::append_log(
        &root,
        &format!(
            "启动：data_root={} portable={} migrated={}",
            root.display(),
            data.portable,
            data.migrated_from_legacy
        ),
    );

    // 首次运行时生成 settings.json。
    let app_settings = settings::load(&root)?;

    // 发布版启动时把开机启动项修正到当前 exe；调试版不做注册表写入。
    if let Err(error) = autostart::sync(app_settings.auto_start) {
        paths::append_log(
            &root,
            &format!("同步开机启动失败: {error:#}"),
        );
    }

    let db_path = root.join("database").join("library.sqlite");
    let db = database::Database::open(&db_path)?;
    // 上次运行中断的媒体任务回到队列。
    db.reset_media_processing()?;

    if data.migrated_from_legacy {
        match db.reset_thumbnails() {
            Ok(count) => paths::append_log(
                &root,
                &format!("已迁移旧数据库/配置，重置 {count} 个缩略图任务"),
            ),
            Err(error) => paths::append_log(
                &root,
                &format!("迁移后重置缩略图任务失败: {error:#}"),
            ),
        }
    }

    let library_id = match app_settings.library_root.as_deref() {
        Some(path) => Some(
            db.add_library(path, &paths::display_name(path), time::now_ms())?
                .id,
        ),
        None => None,
    };

    app.manage(AppState {
        db,
        scan: ScanState::new(),
        media: MediaState::new(),
        watcher: std::sync::Mutex::new(None),
        player: std::sync::Mutex::new(None),
        video_surface: std::sync::Mutex::new(None),
        data_root: root.clone(),
    });
    app.manage(qbittorrent::QbState::default());
    app.manage(qbittorrent::ManagedQbittorrent::default());

    // 缩略图可能位于安装目录下的自定义数据目录；配置里的 scope 只覆盖默认位置，
    // 这里按实际数据根目录再放行一次。
    if let Err(error) = app
        .asset_protocol_scope()
        .allow_directory(root.join("thumbnails"), true)
    {
        eprintln!("允许访问缩略图目录失败: {error}");
    }

    // 允许前端通过 asset 协议读取番剧文件夹里的封面图片。
    if let Some(library_root) = app_settings.library_root.as_deref()
        && let Err(error) = app
            .asset_protocol_scope()
            .allow_directory(library_root, true)
    {
        eprintln!("允许访问番剧目录失败: {error}");
    }

    if app_settings.auto_watch
        && let (Some(library_id), Some(library_root)) =
            (library_id, app_settings.library_root)
    {
        watcher::start(
            app.handle().clone(),
            library_id,
            std::path::PathBuf::from(library_root),
        );
    }

    // 主窗口在配置里是隐藏创建的，先应用窗口模式再显示，避免启动时闪烁。
    if let Err(error) =
        commands::settings::apply_window_mode(app.handle(), &app_settings.window_mode)
    {
        eprintln!("应用窗口模式失败: {error}");
    }

    if let Some(window) = crate::window::main_window(app.handle()) {
        let _ = window.show();

        // Win 键 / 切换桌面后 Windows 可能把全屏或装饰状态改回去；
        // 重新获得焦点时按配置校正一次，避免“窗口模式设置失效”。
        let focus_handle = app.handle().clone();
        window.on_window_event(move |event| {
            if !matches!(event, tauri::WindowEvent::Focused(true)) {
                return;
            }
            if REAPPLYING_WINDOW_MODE.swap(true, Ordering::SeqCst) {
                return;
            }

            let handle = focus_handle.clone();
            std::thread::spawn(move || {
                let result: Result<()> = (|| {
                    let state = handle.state::<AppState>();
                    let settings = settings::load(&state.data_root)?;
                    let Some(window) = crate::window::main_window(&handle) else {
                        return Ok(());
                    };
                    let desired =
                        settings.window_mode == settings::WINDOW_MODE_BORDERLESS;
                    let actual = window.is_fullscreen().unwrap_or(false)
                        && !window.is_decorated().unwrap_or(true);
                    if desired != actual {
                        commands::settings::apply_window_mode(
                            &handle,
                            &settings.window_mode,
                        )
                        .map_err(|error| anyhow::anyhow!(error))?;
                    }
                    Ok(())
                })();

                if let Err(error) = result {
                    let state = handle.state::<AppState>();
                    paths::append_log(
                        &state.data_root,
                        &format!("恢复窗口模式失败: {error:#}"),
                    );
                }
                REAPPLYING_WINDOW_MODE.store(false, Ordering::SeqCst);
            });
        });
    }

    // 托盘常驻；失败只记日志，不影响主窗口使用。
    if let Err(error) = tray::create(app.handle()) {
        paths::append_log(&root, &format!("创建系统托盘失败: {error:#}"));
    }

    // 内置 qBittorrent 跟随应用启动，资源页只负责连接和展示。
    commands::resources::spawn_qbittorrent_at_startup(app.handle().clone());

    // 进度条悬停预览用的透明置顶窗口，隐藏创建，播放器按需显示。
    if let Err(error) = playback::ensure_preview_window(app.handle()) {
        eprintln!("创建播放器预览窗口失败: {error:#}");
    }

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if let Err(error) = initialize(app) {
                eprintln!("应用初始化失败: {error:#}");
                return Err(error.to_string().into());
            }
            commands::rss::spawn_scheduler(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::library::get_library_stats,
            commands::library::series_name_conflicts,
            commands::library::list_invalid_series,
            commands::library::cleanup_invalid_series,
            commands::library::scan_library,
            commands::library::cancel_scan,
            commands::settings::get_settings,
            commands::settings::set_library_root,
            commands::settings::set_auto_watch,
            commands::settings::set_show_progress_bars,
            commands::settings::set_auto_start,
            commands::settings::set_thumbnail_width,
            commands::settings::set_page_transition,
            commands::settings::set_series_transition,
            commands::settings::set_window_mode,
            commands::settings::minimize_to_tray,
            commands::settings::begin_exit,
            commands::settings::quit_app,
            commands::cache::get_cache_stats,
            commands::cache::clear_thumbnail_cache,
            commands::catalog::list_categories,
            commands::catalog::list_series,
            commands::catalog::get_series,
            commands::catalog::search_series,
            commands::catalog::list_episodes,
            commands::catalog::list_extra_episodes,
            commands::catalog::series_episode_issues,
            commands::history::mark_series_watched,
            commands::history::clear_series_history,
            commands::history::set_series_watch_count,
            commands::series::set_series_rating,
            commands::series::set_series_awards,
            commands::series::get_series_awards,
            commands::series::repair_series_configs,
            commands::series::get_series_config,
            commands::series::list_series_videos,
            commands::series::search_series_options,
            commands::series::check_season_links,
            commands::series::update_series_config,
            commands::media::start_media_processing,
            commands::media::cancel_media_processing,
            commands::media::get_media_stats,
            commands::playback::start_player,
            commands::playback::stop_player,
            commands::playback::resize_player,
            commands::playback::player_set_paused,
            commands::playback::player_seek,
            commands::playback::player_set_volume,
            commands::playback::player_set_muted,
            commands::playback::player_set_speed,
            commands::playback::player_set_subtitle,
            commands::playback::player_set_sub_delay,
            commands::playback::player_set_audio,
            commands::playback::player_set_audio_device,
            commands::playback::list_audio_output_devices,
            commands::playback::set_audio_output_device,
            commands::playback::player_preview_frame,
            commands::playback::get_system_volume,
            commands::playback::set_system_volume,
            commands::playback::set_system_muted,
            commands::playback::show_player_preview,
            commands::playback::move_player_preview,
            commands::playback::hide_player_preview,
            commands::playback::set_player_cursor_visible,
            commands::playback::list_recent,
            commands::rss::rss_list_feeds,
            commands::rss::rss_download_root,
            commands::rss::rss_parse_release_title,
            commands::rss::rss_list_follows,
            commands::rss::rss_list_matches,
            commands::rss::rss_series_badges,
            commands::rss::rss_list_entries,
            commands::rss::rss_add_feed,
            commands::rss::rss_refresh_feed,
            commands::rss::rss_refresh_all,
            commands::rss::rss_delete_feed,
            commands::rss::rss_add_follow,
            commands::rss::rss_update_follow,
            commands::rss::rss_delete_follow,
            commands::rss::rss_download_match,
            commands::resources::browser_open_tab,
            commands::resources::browser_show_tab,
            commands::resources::browser_hide_tab,
            commands::resources::browser_set_tab_bounds,
            commands::resources::browser_navigate_tab,
            commands::resources::browser_go_back,
            commands::resources::browser_request_new_tab,
            commands::resources::browser_save_image,
            commands::resources::browser_create_folder,
            commands::resources::browser_add_follow_from_text,
            commands::resources::browser_reload_tab,
            commands::resources::browser_get_zoom,
            commands::resources::browser_set_zoom,
            commands::resources::browser_close_tab,
            commands::resources::browser_list_tabs,
            commands::resources::browser_close_untracked,
            commands::resources::get_qbittorrent_config,
            commands::resources::set_qbittorrent_advanced,
            commands::resources::set_qbittorrent_config,
            commands::resources::get_qbittorrent_preferences,
            commands::resources::set_qbittorrent_save_path,
            commands::resources::qbittorrent_test,
            commands::resources::qbittorrent_check_update,
            commands::resources::qbittorrent_webui_url,
            commands::resources::qbittorrent_set_torrent_running,
            commands::resources::qbittorrent_list_torrents,
            commands::bookmarks::list_bookmarks,
            commands::bookmarks::add_bookmark,
            commands::bookmarks::update_bookmark,
            commands::bookmarks::remove_bookmark,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        // 预览窗口是常驻的独立顶层窗口：主窗口点叉后事件循环不会自己结束，
        // 进程和内置 qBittorrent 会留在后台。用户关闭主窗口时明确退出整个应用。
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { .. },
            ..
        } if label == "main" => {
            app_handle.exit(0);
        }
        // 退出时结束播放器（mpv）和内置 qBittorrent，避免留下孤儿进程。
        tauri::RunEvent::Exit => {
            playback::stop(app_handle);
            app_handle.state::<qbittorrent::ManagedQbittorrent>().stop();
        }
        _ => {}
    });
}
