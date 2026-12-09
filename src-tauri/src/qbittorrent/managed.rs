//! 随应用分发的 qBittorrent 实例。
//!
//! 应用首次连接时启动 `qbittorrent.exe`，使用独立 profile（`data_root/qbittorrent`）
//! 和随机空闲端口，只监听 127.0.0.1。退出应用时通过 WebUI 的 shutdown 接口
//! 关闭实例，超时再强制结束进程。
//!
//! qBittorrent 的 WebUI 即使允许 localhost 免登录，也必须配置非空的密码哈希
//! 才会启动，所以这里每次启动都会重写一份托管配置（端口和随机密码哈希）。

use std::{
    net::{SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};

use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use pbkdf2::pbkdf2_hmac;
use rand::RngCore;
use sha2::Sha512;
use tokio::sync::Mutex;

/// 托管实例的 WebUI 用户名；密码每次生成后只写入哈希。
const WEBUI_USERNAME: &str = "admin";
const START_TIMEOUT: Duration = Duration::from_secs(20);

/// 随安装包分发的 qBittorrent 版本，需与 `scripts/fetch-sidecars.mjs`
/// 的 `QBT_VERSION` 保持一致。
pub const BUNDLED_VERSION: &str = "5.3.0";

/// 内置实例的默认队列配置。qBittorrent 默认是 3/3/5，这里改成 10 个
/// 同时下载、5 个同时上传；总活动数必须不小于两者之和，否则会先被
/// `MaxActiveTorrents` 卡住。
const DEFAULT_QUEUE_SETTINGS: &[(&str, &str)] = &[
    ("Session\\QueueingSystemEnabled", "true"),
    ("Session\\MaxActiveDownloads", "10"),
    ("Session\\MaxActiveUploads", "5"),
    ("Session\\MaxActiveTorrents", "15"),
];
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Default)]
pub struct ManagedQbittorrent {
    inner: Mutex<Option<Running>>,
}

struct Running {
    child: Child,
    port: u16,
}

impl Running {
    fn base(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }
}

impl ManagedQbittorrent {
    /// 确保内置实例在运行，返回 WebUI 根地址。
    ///
    /// `save_path` 只在新启动时应用；已经运行的实例由用户改目录时走 API。
    pub async fn ensure_started(
        &self,
        data_root: &Path,
        save_path: Option<&str>,
    ) -> Result<String> {
        let mut guard = self.inner.lock().await;

        if let Some(running) = guard.as_mut() {
            match running.child.try_wait() {
                Ok(None) => return Ok(running.base()),
                // 进程已经退出（崩溃或手动结束），重启一份。
                _ => *guard = None,
            }
        }

        let running = start(data_root, save_path).await?;
        let base = running.base();
        *guard = Some(running);
        Ok(base)
    }

    /// 内置实例是否正在运行。锁被占用时保守返回 true。
    pub fn is_running(&self) -> bool {
        let Ok(mut guard) = self.inner.try_lock() else {
            return true;
        };

        match guard.as_mut() {
            Some(running) => matches!(running.child.try_wait(), Ok(None)),
            None => false,
        }
    }

    /// 内置实例正在运行时返回 WebUI 根地址；不会启动新实例。
    ///
    /// 文件监听器用它查询下载进度，不能因为一次自动扫描就把 qBittorrent
    /// 拉起来。
    pub fn base_if_running(&self) -> Option<String> {
        let mut guard = self.inner.try_lock().ok()?;
        let running = guard.as_mut()?;
        matches!(running.child.try_wait(), Ok(None)).then(|| running.base())
    }

    /// 提前请求内置实例关闭，但不等待进程退出。
    ///
    /// 退出动画播放期间调用，和界面动画并行，真正 `stop` 时通常已经关得差不多了。
    pub fn request_stop(&self) {
        if let Ok(guard) = self.inner.try_lock()
            && let Some(running) = guard.as_ref()
        {
            request_shutdown(running.port);
        }
    }

    /// 应用退出时调用：先请求 WebUI 关闭，超时再强制结束。
    pub fn stop(&self) {
        let mut guard = self.inner.blocking_lock();
        let Some(mut running) = guard.take() else {
            return;
        };

        request_shutdown(running.port);

        // 退出动画开始时就已发过关闭请求，这里只需等待它收尾；
        // 超时上限保留 2 秒，避免界面长时间停在被冻结的窗口上。
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            match running.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                _ => break,
            }
        }

        let _ = running.child.kill();
        let _ = running.child.wait();
    }
}

async fn start(data_root: &Path, save_path: Option<&str>) -> Result<Running> {
    let executable = executable()?;
    let profile_root = data_root.join("qbittorrent");
    let base_dir = profile_root.join("qBittorrent");
    let config_dir = base_dir.join("config");
    let download_dir = base_dir.join("downloads");
    // qBittorrent 只在真正添加种子时创建下载目录；提前建好，界面上的提示才准确。
    for dir in [&config_dir, &download_dir] {
        std::fs::create_dir_all(dir)
            .with_context(|| format!("创建 qBittorrent 目录失败：{}", dir.display()))?;
    }

    let port = free_port()?;
    // 只在首次启动时写托管配置。之后保留 qBittorrent 自己的配置，
    // 让用户在 WebUI 里改的代理、限速等设置能持久化。
    let config_file = config_dir.join("qBittorrent.ini");
    if !config_file.exists() {
        write_config(&config_file, port)?;
    }
    // 内置实例只需要 WebUI，不需要主窗口。qBittorrent 支持最小化启动，
    // 先让 Qt 从最小化状态创建窗口，再由 hide 线程隐藏，避免启动闪窗。
    // 同时在这里补齐托管默认值（关闭自动更新检查、队列并发数）。
    if let Err(error) = ensure_managed_preferences(&config_file) {
        crate::paths::append_log(
            data_root,
            &format!("写入 qBittorrent 托管设置失败：{error:#}"),
        );
    }

    crate::paths::append_log(
        data_root,
        &format!(
            "启动内置 qBittorrent：{}（127.0.0.1:{port}，profile={}）",
            executable.display(),
            profile_root.display()
        ),
    );

    let mut command = Command::new(&executable);
    command
        .arg(format!("--profile={}", profile_root.display()))
        .arg(format!("--webui-port={port}"))
        .arg("--no-splash")
        // 首次运行时跳过法律声明弹窗，避免原生窗口卡住启动。
        .arg("--confirm-legal-notice")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = command
        .spawn()
        .with_context(|| format!("无法启动 qBittorrent：{}", executable.display()))?;

    // qBittorrent 是 GUI 程序，没有无界面模式。窗口可能一启动就出现，
    // 所以从 spawn 开始就高频隐藏，而不是等 WebUI 就绪后再隐藏，
    // 否则首次启动会看到 qBittorrent 窗口闪一下。
    let hide_pid = child.id();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        while started.elapsed() < Duration::from_secs(20) {
            hide_process_windows(hide_pid);
            let delay = if started.elapsed() < Duration::from_secs(3) {
                Duration::from_millis(10)
            } else {
                Duration::from_millis(100)
            };
            std::thread::sleep(delay);
        }
    });

    if let Err(error) = wait_ready(&mut child, port).await {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }

    // 配置里选过下载目录时，启动后同步给 qBittorrent；失败只记日志，
    // 不影响下载（会退回 qBittorrent 的默认目录）。
    if let Some(path) = save_path.filter(|path| !path.trim().is_empty())
        && let Err(error) =
            super::apply_save_path(&format!("http://127.0.0.1:{port}"), path).await
    {
        crate::paths::append_log(
            data_root,
            &format!("设置 qBittorrent 下载目录失败：{error:#}"),
        );
    }

    // qBittorrent 是 GUI 程序，没有无界面模式：主窗口出现后隐藏它。
    // 隐藏线程已经在 spawn 后立即启动，这里不再重复启动。

    Ok(Running { child, port })
}

fn executable() -> Result<PathBuf> {
    let resolved = crate::tools::resolve("qbittorrent");
    if resolved.is_file() {
        return Ok(resolved);
    }

    // 直接 `cargo run` / `cargo build` 时 Tauri CLI 不会复制 sidecar，
    // 开发构建回退到仓库里的 binaries 目录。
    #[cfg(debug_assertions)]
    {
        let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join("qbittorrent-x86_64-pc-windows-msvc.exe");
        if dev.is_file() {
            return Ok(dev);
        }
    }

    bail!("找不到内置 qBittorrent，请先运行 pnpm sidecars")
}

fn free_port() -> Result<u16> {
    let listener =
        TcpListener::bind(("127.0.0.1", 0)).context("无法分配 qBittorrent WebUI 端口")?;
    Ok(listener.local_addr()?.port())
}

async fn wait_ready(child: &mut Child, port: u16) -> Result<()> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(1))
        .build()?;
    let url = format!("http://127.0.0.1:{port}/api/v2/app/version");
    let deadline = tokio::time::Instant::now() + START_TIMEOUT;

    loop {
        if let Ok(response) = client.get(&url).send().await
            && response.status().is_success()
        {
            return Ok(());
        }

        if let Some(status) = child.try_wait()? {
            bail!("qBittorrent 启动后立即退出：{status}");
        }

        if tokio::time::Instant::now() >= deadline {
            bail!("qBittorrent WebUI 启动超时（端口 {port}）");
        }

        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// 每次启动前补齐托管配置。
///
/// 以下两项是 KanFanOS 的托管行为，始终覆盖：
/// - `StartMinimized=true`：隐藏 qBittorrent 主窗口。
/// - `Advanced\updateCheck=false`：关闭 qBittorrent 自带的程序更新检查。
///   它只会在 GUI 里弹确认框，窗口被隐藏时用户无法操作；手动入口放在
///   KanFanOS 设置页。
///
/// 队列并发数只在用户没有显式设置时补默认值，保证升级安装能拿到新的
/// 10/5 默认值，又不会覆盖用户在 WebUI 里改过的配置。
fn ensure_managed_preferences(path: &Path) -> Result<()> {
    let content = std::fs::read_to_string(path)
        .with_context(|| format!("读取 qBittorrent 配置失败：{}", path.display()))?;
    let mut lines: Vec<String> = content.lines().map(str::to_string).collect();

    set_ini_value(&mut lines, "Preferences", "StartMinimized", "true", true);
    set_ini_value(
        &mut lines,
        "Preferences",
        "Advanced\\updateCheck",
        "false",
        true,
    );

    for &(key, value) in DEFAULT_QUEUE_SETTINGS {
        set_ini_value(&mut lines, "BitTorrent", key, value, false);
    }

    let mut output = lines.join("\n");
    output.push('\n');
    std::fs::write(path, output)
        .with_context(|| format!("写入 qBittorrent 配置失败：{}", path.display()))
}

/// 在指定 INI 段里设置一个键。段或键不存在时追加；`overwrite` 为 false
/// 时保留已有值，只补缺失项。
fn set_ini_value(
    lines: &mut Vec<String>,
    section: &str,
    key: &str,
    value: &str,
    overwrite: bool,
) {
    let header = format!("[{section}]");
    let Some(index) = lines
        .iter()
        .position(|line| line.trim().eq_ignore_ascii_case(&header))
    else {
        lines.push(header);
        lines.push(format!("{key}={value}"));
        return;
    };

    let section_end = lines[index + 1..]
        .iter()
        .position(|line| line.trim_start().starts_with('['))
        .map(|offset| index + 1 + offset)
        .unwrap_or(lines.len());

    let existing = (index + 1..section_end).find(|line_index| {
        lines[*line_index]
            .split_once('=')
            .map(|(candidate, _)| candidate.trim().eq_ignore_ascii_case(key))
            .unwrap_or(false)
    });

    match existing {
        Some(line_index) => {
            if overwrite {
                lines[line_index] = format!("{key}={value}");
            }
        }
        None => lines.insert(index + 1, format!("{key}={value}")),
    }
}

fn write_config(path: &Path, port: u16) -> Result<()> {
    let password_hash = password_hash(&random_password());
    let queue_settings = DEFAULT_QUEUE_SETTINGS
        .iter()
        .map(|(key, value)| format!("{key}={value}\n"))
        .collect::<String>();
    let content = format!(
        "[LegalNotice]\n\
         Accepted=true\n\
         \n\
         [Preferences]\n\
         StartMinimized=true\n\
         Advanced\\updateCheck=false\n\
         \n\
         [BitTorrent]\n\
         {queue_settings}\
         \n\
         [WebUI]\n\
         Enabled=true\n\
         Address=127.0.0.1\n\
         Port={port}\n\
         Username={WEBUI_USERNAME}\n\
         Password_PBKDF2={password_hash}\n\
         LocalHostAuth=false\n"
    );

    std::fs::write(path, content)
        .with_context(|| format!("写入 qBittorrent 配置失败：{}", path.display()))
}

fn random_password() -> String {
    let mut bytes = [0u8; 18];
    rand::rng().fill_bytes(&mut bytes);
    BASE64.encode(bytes)
}

/// qBittorrent 的密码格式：`base64(salt):base64(PBKDF2-HMAC-SHA512(...))`。
fn password_hash(password: &str) -> String {
    let mut salt = [0u8; 16];
    rand::rng().fill_bytes(&mut salt);
    hash_with_salt(password, &salt)
}

fn hash_with_salt(password: &str, salt: &[u8; 16]) -> String {
    let mut key = [0u8; 64];
    pbkdf2_hmac::<Sha512>(password.as_bytes(), salt, 100_000, &mut key);
    format!("{}:{}", BASE64.encode(salt), BASE64.encode(key))
}

fn request_shutdown(port: u16) {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_secs(1)) else {
        return;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
    let request = format!(
        "POST /api/v2/app/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    use std::io::Write;
    let _ = stream.write_all(request.as_bytes());
}

#[cfg(windows)]
fn hide_process_windows(pid: u32) {
    use windows::{
        core::BOOL,
        Win32::{
            Foundation::{HWND, LPARAM},
            UI::WindowsAndMessaging::{
                EnumWindows, GetWindowThreadProcessId, IsWindowVisible, ShowWindow, SW_HIDE,
            },
        },
    };

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let pid = lparam.0 as u32;
        let mut window_pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut window_pid));
            if window_pid == pid && IsWindowVisible(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
        }
        BOOL(1)
    }

    unsafe {
        let _ = EnumWindows(Some(callback), LPARAM(pid as isize));
    }
}

#[cfg(not(windows))]
fn hide_process_windows(_pid: u32) {}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::{
        ensure_managed_preferences, hash_with_salt, write_config,
        ManagedQbittorrent,
    };

    fn temp_config(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "kanfanos-qbt-{name}-{}.ini",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        path
    }

    /// 固定 salt 的期望值由 Node.js crypto.pbkdf2Sync 生成，确保和 qBittorrent
    /// 的 PBKDF2-HMAC-SHA512（100000 轮、64 字节）完全一致。
    #[test]
    fn password_hash_matches_qbittorrent_format() {
        let salt: [u8; 16] = core::array::from_fn(|index| index as u8);
        assert_eq!(
            hash_with_salt("kanfanos", &salt),
            "AAECAwQFBgcICQoLDA0ODw==:/m1wQxz5+YVyj3WLJHB/HLIloNKpRPPXJzzwVudakaC/p3S/YSWKJfhDN+KEZ5yq0Fz87Dig7K8erUUl+EIRDw=="
        );
    }

    #[test]
    fn fresh_config_disables_updates_and_sets_queue_defaults() {
        let path = temp_config("fresh");
        write_config(&path, 12345).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();

        assert!(text.contains("Advanced\\updateCheck=false"));
        assert!(text.contains("Session\\QueueingSystemEnabled=true"));
        assert!(text.contains("Session\\MaxActiveDownloads=10"));
        assert!(text.contains("Session\\MaxActiveUploads=5"));
        assert!(text.contains("Session\\MaxActiveTorrents=15"));

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn managed_preferences_keep_user_queue_values() {
        let path = temp_config("user-values");
        std::fs::write(
            &path,
            "[Preferences]\nStartMinimized=false\n\n\
             [BitTorrent]\nSession\\MaxActiveDownloads=4\n",
        )
        .unwrap();

        ensure_managed_preferences(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();

        // 托管行为始终覆盖。
        assert!(text.contains("StartMinimized=true"));
        assert!(text.contains("Advanced\\updateCheck=false"));
        // 用户显式设置过的值保留，缺失的默认值补齐。
        assert!(text.contains("Session\\MaxActiveDownloads=4"));
        assert!(!text.contains("Session\\MaxActiveDownloads=10"));
        assert!(text.contains("Session\\MaxActiveUploads=5"));
        assert!(text.contains("Session\\MaxActiveTorrents=15"));
        assert!(text.contains("Session\\QueueingSystemEnabled=true"));

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn managed_preferences_do_not_duplicate_keys() {
        let path = temp_config("duplicates");
        std::fs::write(&path, "[Preferences]\n\n[BitTorrent]\n").unwrap();

        ensure_managed_preferences(&path).unwrap();
        ensure_managed_preferences(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();

        assert_eq!(text.matches("Advanced\\updateCheck=").count(), 1);
        assert_eq!(text.matches("Session\\MaxActiveDownloads=").count(), 1);
        assert_eq!(text.matches("Session\\MaxActiveUploads=").count(), 1);
        assert_eq!(text.matches("Session\\MaxActiveTorrents=").count(), 1);
        assert_eq!(text.matches("StartMinimized=").count(), 1);

        let _ = std::fs::remove_file(path);
    }

    /// 真实启动一次 sidecar，验证配置生成、端口分配和退出清理。
    /// 需要 `src-tauri/binaries/qbittorrent-*.exe`，默认忽略：
    ///   cargo test --manifest-path src-tauri/Cargo.toml starts_and_stops -- --ignored
    #[tokio::test]
    #[ignore = "starts a real qBittorrent process"]
    async fn starts_and_stops_managed_instance() {
        let root = std::env::temp_dir().join(format!(
            "kanfanos-qbt-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        let save_dir = root.join("custom-downloads");
        std::fs::create_dir_all(&save_dir).unwrap();

        let manager = ManagedQbittorrent::default();
        let base = manager
            .ensure_started(&root, save_dir.to_str())
            .await
            .unwrap();
        assert!(manager.is_running());

        assert!(
            root.join("qbittorrent")
                .join("qBittorrent")
                .join("downloads")
                .is_dir()
        );

        let client = reqwest::Client::new();
        let response = client
            .get(format!("{base}/api/v2/app/version"))
            .send()
            .await
            .unwrap();
        assert!(response.status().is_success());

        // 启动时应该把配置里的下载目录写入 qBittorrent。
        let preferences: serde_json::Value = client
            .get(format!("{base}/api/v2/app/preferences"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            preferences["save_path"].as_str(),
            save_dir.to_str()
        );

        // 内置实例的默认队列并发数来自托管配置。
        assert_eq!(preferences["max_active_downloads"].as_i64(), Some(10));
        assert_eq!(preferences["max_active_uploads"].as_i64(), Some(5));
        assert_eq!(preferences["max_active_torrents"].as_i64(), Some(15));

        tokio::task::spawn_blocking(move || manager.stop())
            .await
            .unwrap();

        let _ = std::fs::remove_dir_all(&root);
    }
}
