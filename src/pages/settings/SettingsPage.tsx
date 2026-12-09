import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { getVersion } from "@tauri-apps/api/app";
import {
  Activity,
  AppWindow,
  ArrowUpDown,
  Clapperboard,
  Database,
  Download,
  FolderCog,
  FolderOpen,
  HardDrive,
  Image,
  Info,
  Minimize2,
  Power,
  RefreshCw,
  Server,
  Trash2,
  Wrench,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { ask } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { SelectMenu } from "../../components/common/SelectMenu";
import gunKucharLogo from "../../../GunKuchar Present icon.png";
import {
  checkQbittorrentUpdate,
  getQbittorrentConfig,
  setQbittorrentAdvanced,
} from "../../api/resources";
import type { QbittorrentUpdate } from "../../api/resources";
import {
  beginExit,
  cleanupInvalidSeries,
  clearThumbnailCache,
  getCacheStats,
  getLibraryStats,
  listInvalidSeries,
  minimizeToTray,
  quitApp,
  repairSeriesConfigs,
  setAutoStart,
  setAutoWatch,
  setPageTransition,
  setSeriesTransition,
  setShowProgressBars,
  setThumbnailWidth,
  setWindowMode,
  startMediaProcessing,
} from "../../api/library";
import { errorMessage } from "../../lib/errors";
import type {
  AppSettings,
  CacheStats,
  ConfigRepairSummary,
  InvalidSeries,
  InvalidSeriesCleanup,
  LibraryStats,
  PageTransition,
  SeriesTransition,
  WindowMode,
} from "../../types/library";

interface SettingsPageProps {
  settings: AppSettings | null;
  scanning: boolean;
  onChooseRoot: () => void;
  onRescan: () => void;
  onSettingsChange: (settings: AppSettings) => void;
  onCacheCleared: () => void;
  onLibraryChanged: () => void;
}

interface InfoRowProps {
  icon: LucideIcon;
  label: string;
  value: string;
  mono?: boolean;
}

function InfoRow({ icon: Icon, label, value, mono }: InfoRowProps) {
  return (
    <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5 last:border-b-0">
      <Icon size={16} className="shrink-0 text-neutral-500" />
      <div className="w-20 shrink-0 text-xs text-neutral-500">{label}</div>
      <div
        data-selectable
        className={`min-w-0 break-all text-xs text-neutral-300 ${mono ? "font-mono" : ""}`}
      >
        {value}
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

const actionButton =
  "shrink-0 rounded-lg border border-neutral-800 bg-neutral-900 px-2.5 py-1.5 text-[11px] text-neutral-300 transition-colors hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-40";

const THUMBNAIL_WIDTH_OPTIONS = [320, 480, 640, 960].map((width) => ({
  value: width,
  label: `${width} px`,
}));

const PAGE_TRANSITION_OPTIONS: { value: PageTransition; label: string }[] = [
  { value: "fade", label: "淡入滑动" },
  { value: "slide", label: "整体滑动" },
];

const SERIES_TRANSITION_OPTIONS: { value: SeriesTransition; label: string }[] = [
  { value: "rise", label: "淡入上浮" },
  { value: "zoom", label: "缩放淡入" },
  { value: "slide", label: "从右侧滑入" },
  { value: "flip", label: "封面飞入" },
];

const WINDOW_MODE_OPTIONS: { value: WindowMode; label: string }[] = [
  { value: "windowed", label: "窗口" },
  { value: "borderless", label: "全屏" },
];

export function SettingsPage({
  settings,
  scanning,
  onChooseRoot,
  onRescan,
  onSettingsChange,
  onCacheCleared,
  onLibraryChanged,
}: SettingsPageProps) {
  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [cache, setCache] = useState<CacheStats | null>(null);
  const [clearing, setClearing] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [repairResult, setRepairResult] =
    useState<ConfigRepairSummary | null>(null);
  const [invalidSeries, setInvalidSeries] = useState<InvalidSeries[] | null>(
    null,
  );
  const [invalidError, setInvalidError] = useState<string | null>(null);
  const [cleanupResult, setCleanupResult] =
    useState<InvalidSeriesCleanup | null>(null);
  const [cleaningInvalid, setCleaningInvalid] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quitting, setQuitting] = useState(false);
  const [qbAdvanced, setQbAdvanced] = useState(false);
  const [qbBundledVersion, setQbBundledVersion] = useState<string | null>(null);
  const [qbUpdate, setQbUpdate] = useState<QbittorrentUpdate | null>(null);
  const [qbUpdateChecking, setQbUpdateChecking] = useState(false);
  const [qbUpdateError, setQbUpdateError] = useState<string | null>(null);
  // 版本号从 Tauri 配置读取，避免每次发版都要改硬编码字符串。
  const [appVersion, setAppVersion] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    void getVersion()
      .then((version) => {
        if (!disposed) setAppVersion(version);
      })
      .catch(() => {
        // 读取失败时只显示产品名。
      });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    void getQbittorrentConfig()
      .then((config) => {
        if (disposed) return;
        setQbAdvanced(config.advanced);
        setQbBundledVersion(config.bundledVersion);
      })
      .catch(() => {
        // 读取失败时保持隐藏，资源页仍可用默认内置实例。
      });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    let disposed = false;

    Promise.all([getLibraryStats(), getCacheStats()])
      .then(([nextStats, nextCache]) => {
        if (disposed) return;
        setStats(nextStats);
        setCache(nextCache);
      })
      .catch((err: unknown) => {
        if (!disposed) setError(errorMessage(err));
      });

    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    if (settings?.libraryId == null) {
      setInvalidSeries([]);
      setInvalidError(null);
      return;
    }
    if (scanning) return;
    const libraryId = settings.libraryId;
    let disposed = false;
    setInvalidSeries(null);
    setInvalidError(null);
    void listInvalidSeries(libraryId)
      .then((items) => {
        if (!disposed) setInvalidSeries(items);
      })
      .catch((reason) => {
        if (disposed) return;
        setInvalidSeries([]);
        setInvalidError(errorMessage(reason));
      });
    return () => {
      disposed = true;
    };
  }, [settings?.libraryId, scanning]);

  // 退出动画期间页面已不可交互，滚轮也不应该再带动背后的页面。
  useEffect(() => {
    if (!quitting) return;
    const preventWheel = (event: WheelEvent) => event.preventDefault();
    window.addEventListener("wheel", preventWheel, { passive: false });
    return () => window.removeEventListener("wheel", preventWheel);
  }, [quitting]);

  const hasRoot = settings?.libraryRoot != null;

  const toggleAutoWatch = async () => {
    if (!settings) return;
    setError(null);

    try {
      const next = await setAutoWatch(!settings.autoWatch);
      onSettingsChange(next);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const toggleShowProgressBars = async () => {
    if (!settings) return;
    setError(null);

    try {
      const next = await setShowProgressBars(!settings.showProgressBars);
      onSettingsChange(next);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const toggleAutoStart = async () => {
    if (!settings) return;
    setError(null);

    try {
      const next = await setAutoStart(!settings.autoStart);
      onSettingsChange(next);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const toggleQbAdvanced = async () => {
    setError(null);
    try {
      const next = await setQbittorrentAdvanced(!qbAdvanced);
      setQbAdvanced(next.advanced);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const checkQbUpdate = async () => {
    if (qbUpdateChecking) return;
    setQbUpdateChecking(true);
    setQbUpdateError(null);
    setQbUpdate(null);

    try {
      setQbUpdate(await checkQbittorrentUpdate());
    } catch (err) {
      setQbUpdateError(errorMessage(err));
    } finally {
      setQbUpdateChecking(false);
    }
  };

  const openQbDownloadPage = async () => {
    if (!qbUpdate) return;
    try {
      await openUrl(qbUpdate.downloadUrl);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const changeWidth = async (width: number) => {
    setError(null);

    try {
      const next = await setThumbnailWidth(width);
      onSettingsChange(next);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const changePageTransition = async (transition: PageTransition) => {
    setError(null);

    try {
      const next = await setPageTransition(transition);
      onSettingsChange(next);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const changeWindowMode = async (mode: WindowMode) => {
    setError(null);

    try {
      const next = await setWindowMode(mode);
      onSettingsChange(next);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const changeSeriesTransition = async (transition: SeriesTransition) => {
    setError(null);

    try {
      const next = await setSeriesTransition(transition);
      onSettingsChange(next);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleMinimizeToTray = async () => {
    try {
      await minimizeToTray();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleQuit = async () => {
    if (quitting) return;

    setQuitting(true);
    setError(null);

    try {
      // 与退出动画并行，先让内置 qBittorrent 开始优雅关闭。
      await beginExit();
    } catch {
      // 提前关闭失败不影响退出，quit_app 的退出流程还会再请求一次。
    }

    // 让 logo 动画完整播放，也把后台清理的时间藏进动画里。
    await new Promise((resolve) => window.setTimeout(resolve, 1200));

    try {
      await quitApp();
    } catch (err) {
      setQuitting(false);
      setError(errorMessage(err));
    }
  };

  const clearCache = async () => {
    const confirmed = await ask(
      "清理缩略图缓存？\n清理后会立即重新生成所有视频的缩略图和时长。",
      {
        title: "清理缓存",
        kind: "warning",
        okLabel: "清理",
        cancelLabel: "取消",
      },
    );
    if (!confirmed) return;

    setClearing(true);
    setError(null);

    try {
      await clearThumbnailCache();
      const nextCache = await getCacheStats();
      setCache(nextCache);
      onCacheCleared();

      // 清理会重置所有未失效视频的媒体任务（包括以往因缺工具失败的任务），
      // 立即开始重建，不必等下次启动。
      if (settings?.libraryId != null) {
        try {
          await startMediaProcessing(settings.libraryId);
        } catch (err) {
          const message = errorMessage(err);
          if (!message.includes("已在进行中")) throw err;
        }
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setClearing(false);
    }
  };

  const repairConfigs = async () => {
    if (settings?.libraryId == null) return;

    const confirmed = await ask(
      "检查并修复所有番剧的 kanfanos.toml？\n会补齐缺失字段、把与文件夹名相同的显示名称改为留空；修改前会保留 kanfanos.toml.bak。",
      {
        title: "检查并修复配置",
        kind: "info",
        okLabel: "开始检查",
        cancelLabel: "取消",
      },
    );
    if (!confirmed) return;

    setRepairing(true);
    setError(null);
    setRepairResult(null);

    try {
      const result = await repairSeriesConfigs(settings.libraryId);
      setRepairResult(result);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRepairing(false);
    }
  };

  const cleanupInvalid = async () => {
    if (
      settings?.libraryId == null ||
      cleaningInvalid ||
      scanning ||
      invalidSeries == null ||
      invalidSeries.length === 0
    ) {
      return;
    }
    const libraryId = settings.libraryId;
    const totalMissing = invalidSeries.reduce(
      (sum, item) => sum + item.missingVideos,
      0,
    );
    const names = invalidSeries
      .slice(0, 6)
      .map((item) => `· ${item.name}`)
      .join("\n");
    const confirmed = await ask(
      `清理 ${invalidSeries.length} 部失效番剧？\n\n${names}${
        invalidSeries.length > 6 ? "\n· …" : ""
      }\n\n这些番剧目录已经不存在，会删除 ${totalMissing} 条失效视频索引及其观看记录，不可恢复。`,
      {
        title: "清理失效番剧",
        kind: "warning",
        okLabel: "清理",
        cancelLabel: "取消",
      },
    );
    if (!confirmed) return;

    setCleaningInvalid(true);
    setError(null);
    setCleanupResult(null);
    try {
      const result = await cleanupInvalidSeries(libraryId);
      setCleanupResult(result);
      setInvalidSeries(await listInvalidSeries(libraryId));
      onLibraryChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCleaningInvalid(false);
    }
  };

  return (
    <div className="flex flex-1 flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold">设置</h1>
        <p className="mt-1 text-sm text-neutral-400">
          指定番剧根目录，KanFanOS 会按档期和番剧文件夹建立索引。
        </p>
      </header>

      <section className="overflow-hidden rounded-xl border border-neutral-800 bg-neutral-900/50">
        <div className="flex items-center justify-between gap-4 border-b border-neutral-800/70 px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-neutral-500">
              <FolderOpen size={14} />
              番剧目录
            </div>
            <div
              data-selectable
              className="mt-1.5 break-all font-mono text-xs text-neutral-300"
            >
              {settings?.libraryRoot ?? "尚未设置"}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {hasRoot && (
              <button
                type="button"
                onClick={onRescan}
                disabled={scanning}
                className={`${actionButton} flex items-center gap-1.5`}
              >
                <RefreshCw
                  size={13}
                  className={scanning ? "animate-spin" : ""}
                />
                重新扫描
              </button>
            )}
            <button
              type="button"
              onClick={onChooseRoot}
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-medium text-white transition-colors hover:bg-indigo-500"
            >
              选择目录
            </button>
          </div>
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <RefreshCw size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">自动同步</div>
          <div className="min-w-0 flex-1 text-xs text-neutral-300">
            {settings?.autoWatch
              ? "已开启 · 文件变化后自动更新索引"
              : "已关闭 · 需要手动重新扫描"}
          </div>
          <button
            type="button"
            onClick={() => void toggleAutoWatch()}
            disabled={!hasRoot}
            className={actionButton}
          >
            {settings?.autoWatch ? "关闭" : "开启"}
          </button>
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <Activity size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">
            后台进度条
          </div>
          <div className="min-w-0 flex-1 text-xs text-neutral-300">
            {settings?.showProgressBars
              ? "已开启 · 显示扫描、缩略图等后台进度条"
              : "已关闭 · 扫描、缩略图等后台进度条不再显示"}
          </div>
          <button
            type="button"
            onClick={() => void toggleShowProgressBars()}
            disabled={!settings}
            className={actionButton}
          >
            {settings?.showProgressBars ? "关闭" : "开启"}
          </button>
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <Power size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">
            开机自启动
          </div>
          <div className="min-w-0 flex-1 text-xs text-neutral-300">
            {settings?.autoStart
              ? "已开启 · 登录 Windows 后自动启动"
              : "已关闭 · 需要手动启动"}
          </div>
          <button
            type="button"
            onClick={() => void toggleAutoStart()}
            className={actionButton}
          >
            {settings?.autoStart ? "关闭" : "开启"}
          </button>
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <Server size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">
            qBittorrent
          </div>
          <div className="min-w-0 flex-1 text-xs text-neutral-300">
            {qbAdvanced
              ? "高级连接设置已显示 · 可在资源页切换外部 WebUI"
              : "高级连接设置已隐藏 · 普通使用无需配置"}
          </div>
          <button
            type="button"
            onClick={() => void toggleQbAdvanced()}
            className={actionButton}
          >
            {qbAdvanced ? "隐藏" : "显示"}
          </button>
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <Download size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">
            qB 更新
          </div>
          <div
            className={`min-w-0 flex-1 text-[11px] leading-relaxed ${
              qbUpdateError ? "text-amber-300" : "text-neutral-300"
            }`}
          >
            {qbUpdateError
              ? `检查失败：${qbUpdateError}`
              : qbUpdate
                ? qbUpdate.available
                  ? `内置 ${qbUpdate.current} · 发现新版本 ${qbUpdate.latest}`
                  : `内置 ${qbUpdate.current} · 已是最新版本`
                : `内置 ${qbBundledVersion ?? "…"} · 自动更新已关闭，需要时手动检查`}
          </div>
          {qbUpdate?.available && (
            <button
              type="button"
              onClick={() => void openQbDownloadPage()}
              className={actionButton}
            >
              前往下载
            </button>
          )}
          <button
            type="button"
            onClick={() => void checkQbUpdate()}
            disabled={qbUpdateChecking}
            className={actionButton}
          >
            {qbUpdateChecking ? "检查中…" : "检查更新"}
          </button>
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <Image size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">
            缩略图宽度
          </div>
          <SelectMenu
            value={settings?.thumbnailWidth ?? 480}
            options={THUMBNAIL_WIDTH_OPTIONS}
            onChange={(width) => void changeWidth(width)}
            disabled={!hasRoot}
            ariaLabel="缩略图宽度"
          />
          <span className="text-[11px] text-neutral-600">
            仅影响之后生成的缩略图
          </span>
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <ArrowUpDown size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">页面动画</div>
          <SelectMenu
            value={settings?.pageTransition ?? "slide"}
            options={PAGE_TRANSITION_OPTIONS}
            onChange={(transition) => void changePageTransition(transition)}
            ariaLabel="页面动画"
          />
          <span className="text-[11px] text-neutral-600">
            切换左侧页面时的过渡效果
          </span>
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <AppWindow size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">窗口模式</div>
          <SelectMenu
            value={settings?.windowMode ?? "borderless"}
            options={WINDOW_MODE_OPTIONS}
            onChange={(mode) => void changeWindowMode(mode)}
            ariaLabel="窗口模式"
          />
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <Clapperboard size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">选集动画</div>
          <SelectMenu
            value={settings?.seriesTransition ?? "flip"}
            options={SERIES_TRANSITION_OPTIONS}
            onChange={(transition) =>
              void changeSeriesTransition(transition)
            }
            ariaLabel="选集动画"
          />
          <span className="text-[11px] text-neutral-600">
            打开番剧进入选集页时的过渡效果
          </span>
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <HardDrive size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">
            缩略图缓存
          </div>
          <div className="min-w-0 flex-1 text-xs tabular-nums text-neutral-300">
            {cache
              ? `${cache.files.toLocaleString()} 个文件 · ${formatBytes(cache.bytes)}`
              : "统计中…"}
          </div>
          <button
            type="button"
            onClick={() => void clearCache()}
            disabled={clearing || cache == null}
            title="清空缩略图并重新生成所有视频的缩略图和时长"
            className={actionButton}
          >
            {clearing ? "清理中…" : "清理并重建"}
          </button>
        </div>

        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <FolderCog size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">番剧配置</div>
          <div
            className={`min-w-0 flex-1 text-[11px] leading-relaxed ${
              repairResult ? "text-neutral-300" : "text-neutral-500"
            }`}
          >
            {repairResult ? (
              <>
                检查 {repairResult.checked} 部：新建 {repairResult.created}、
                更新 {repairResult.updated}、名称清空{" "}
                {repairResult.namesCleared}
                {repairResult.invalid > 0 &&
                  `、损坏重置 ${repairResult.invalid}`}
                {repairResult.errors > 0 &&
                  `、失败 ${repairResult.errors}`}
              </>
            ) : (
              "检查并补齐旧配置字段；名称与文件夹名相同时改为留空；修改前保留 kanfanos.toml.bak"
            )}
          </div>
          <button
            type="button"
            onClick={() => void repairConfigs()}
            disabled={repairing || settings?.libraryId == null}
            title="检查所有番剧的 kanfanos.toml，补齐缺失字段并修复与文件夹同名的显示名称"
            className={`${actionButton} flex items-center gap-1.5`}
          >
            <Wrench size={12} />
            {repairing ? "检查中…" : "检查并修复"}
          </button>
        </div>
        <div className="flex items-center gap-4 border-b border-neutral-800/70 px-5 py-3.5">
          <Trash2 size={16} className="shrink-0 text-neutral-500" />
          <div className="w-20 shrink-0 text-xs text-neutral-500">失效番剧</div>
          <div
            className={`min-w-0 flex-1 text-[11px] leading-relaxed ${
              invalidSeries && invalidSeries.length > 0
                ? "text-amber-300"
                : "text-neutral-500"
            }`}
            title={
              invalidSeries && invalidSeries.length > 0
                ? invalidSeries
                    .slice(0, 8)
                    .map((item) => `${item.name}\n${item.path}`)
                    .join("\n\n")
                : undefined
            }
          >
            {invalidError
              ? invalidError
              : invalidSeries == null
                ? "检查中…"
                : invalidSeries.length === 0
                  ? cleanupResult
                    ? `已清理 ${cleanupResult.removedSeries} 部、${cleanupResult.removedVideos} 条失效索引`
                    : "没有目录已不存在的失效番剧"
                  : `${invalidSeries.length} 部目录已不存在，${invalidSeries.reduce(
                      (sum, item) => sum + item.missingVideos,
                      0,
                    )} 条失效索引${
                      cleanupResult
                        ? `（刚清理 ${cleanupResult.removedSeries} 部）`
                        : ""
                    }`}
          </div>
          <button
            type="button"
            onClick={() => void cleanupInvalid()}
            disabled={
              cleaningInvalid ||
              scanning ||
              invalidSeries == null ||
              invalidSeries.length === 0
            }
            title="删除目录已不存在的番剧索引及其观看记录"
            className={actionButton}
          >
            {cleaningInvalid ? "清理中…" : "清理"}
          </button>
        </div>
        <InfoRow
          icon={Database}
          label="数据库"
          value={stats?.databasePath ?? "读取中…"}
          mono
        />
        <InfoRow
          icon={Info}
          label="已索引"
          value={
            stats
              ? `${stats.videoCount.toLocaleString()} 个视频`
              : "读取中…"
          }
        />
        <InfoRow
          icon={Info}
          label="版本"
          value={appVersion ? `KanFanOS ${appVersion}` : "KanFanOS"}
        />
      </section>

      {error && (
        <div className="rounded-lg border border-red-900/60 bg-red-950/40 px-4 py-3 text-sm text-red-300">
          操作失败：{error}
        </div>
      )}

      <p className="text-xs leading-relaxed text-neutral-600">
        首次扫描会在每部番剧文件夹内生成 kanfanos.toml，可编辑显示名、搜索别名和封面；
        已存在的文件不会被覆盖。数据库只保存索引，清理缓存不会删除任何原始视频。
      </p>

      <div className="mt-auto flex justify-end gap-2 pt-2">
        <button
          type="button"
          onClick={() => void handleMinimizeToTray()}
          disabled={quitting}
          title="隐藏窗口，应用继续在系统托盘运行"
          className="flex items-center gap-2 rounded-lg border border-neutral-700 bg-neutral-800 px-3.5 py-2 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700"
        >
          <Minimize2 size={14} />
          最小化到托盘
        </button>
        <button
          type="button"
          onClick={() => void handleQuit()}
          disabled={quitting}
          className="flex items-center gap-2 rounded-lg bg-red-600 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-red-500"
        >
          <Power size={14} />
          退出系统
        </button>
      </div>

      {quitting &&
        createPortal(
          // 挂到 body：页面容器带有切换动画的 transform，会把 fixed 定位
          // 限制在页面内容框内，导致退出图标在滚动后偏离视口中心。
          <div className="kf-quit-overlay fixed inset-0 z-[80] bg-neutral-950">
            {/* 图标本身按视口上下居中，文字和进度条固定在它下方。 */}
            <div className="absolute inset-0 flex -translate-y-14 items-center justify-center">
              <img
                src={gunKucharLogo}
                alt="GunKuchar Present"
                className="kf-quit-logo h-24 w-24"
              />
            </div>
            <div className="absolute inset-x-0 top-1/2 mt-4 flex flex-col items-center">
              <div className="kf-quit-brand whitespace-nowrap text-2xl font-semibold tracking-wide text-neutral-100">
                GunKuchar Present
              </div>
              <div className="kf-quit-text mt-6 text-xs tracking-[0.32em] text-neutral-400">
                正在退出
              </div>
              <div className="mt-4 h-[2px] w-36 overflow-hidden rounded-full bg-neutral-800">
                <div className="kf-quit-progress h-full w-full rounded-full bg-sky-500" />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
