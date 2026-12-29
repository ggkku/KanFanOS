import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import {
  AudioLines,
  Captions,
  CaptionsOff,
  Check,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Speaker,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import {
  getSystemVolume,
  hidePlayerPreview,
  listAudioOutputDevices,
  movePlayerPreview,
  onPlayerClosed,
  onPlayerClick,
  onPlayerError,
  onPlayerMouseActivity,
  onPlayerState,
  playerPreviewFrame,
  playerSeek,
  playerSetAudio,
  playerSetPaused,
  playerSetSpeed,
  playerSetSubDelay,
  playerSetSubtitle,
  resizePlayer,
  setAudioOutputDevice,
  setPlayerCursorVisible,
  setSystemMuted,
  setSystemVolume,
  showPlayerPreview,
  startPlayer,
  stopPlayer,
} from "../../api/library";
import { errorMessage } from "../../lib/errors";
import { thumbnailUrl } from "../../lib/thumbnails";
import type {
  AudioTrack,
  EpisodeSummary,
  PlayerState,
  SeriesSummary,
  SubtitleTrack,
  SystemAudioDevice,
} from "../../types/library";

interface PlayerDrawerProps {
  series: SeriesSummary;
  episodes: EpisodeSummary[];
  episode: EpisodeSummary;
  dataRoot: string | null;
  onClose: () => void;
  onSelectEpisode: (episode: EpisodeSummary) => void;
}

function formatTime(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

const iconButton =
  "flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-neutral-300 transition-colors hover:bg-neutral-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-30";

/** 控制栏收起动画时长；点击画面隐藏后，鼠标在这段时间内不会唤出控制栏。 */
const CONTROLS_HIDE_DURATION_MS = 300;

/** 控制栏收起后，只有光标移到画面高度的这个比例以下才会重新唤出。 */
const CONTROLS_REVEAL_BOTTOM_RATIO = 0.9;

/** 自动连播是应用级偏好，不随番剧/集数重置。 */
const AUTO_PLAY_NEXT_STORAGE_KEY = "kanfanos.player.autoPlayNext";
const AUDIO_TRACK_STORAGE_KEY = "kanfanos.player.audioTrack";
const SUBTITLE_PREFERENCE_STORAGE_KEY = "kanfanos.player.subtitle";
const SPEED_STORAGE_KEY = "kanfanos.player.speed";
const SUBTITLE_DELAY_STORAGE_KEY = "kanfanos.player.subtitleDelay";
const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function readAutoPlayNextPreference(): boolean {
  try {
    return window.localStorage.getItem(AUTO_PLAY_NEXT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

let autoPlayNextPreference = readAutoPlayNextPreference();

function readStoredNumber(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw == null) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  } catch {
    return fallback;
  }
}

function saveStoredValue(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // localStorage 不可用时只保留本次运行内的偏好。
  }
}

let speedPreference = readStoredNumber(SPEED_STORAGE_KEY, 1, 0.5, 2);
if (!SPEED_OPTIONS.includes(speedPreference)) speedPreference = 1;
let subtitleDelayPreference = readStoredNumber(
  SUBTITLE_DELAY_STORAGE_KEY,
  0,
  -60_000,
  60_000,
);

interface AudioTrackPreference {
  id: number;
  title: string;
  lang: string;
}

function readAudioTrackPreference(): AudioTrackPreference | null {
  try {
    const raw = window.localStorage.getItem(AUDIO_TRACK_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AudioTrackPreference>;
    return {
      id: typeof parsed.id === "number" ? parsed.id : 0,
      title: typeof parsed.title === "string" ? parsed.title : "",
      lang: typeof parsed.lang === "string" ? parsed.lang : "",
    };
  } catch {
    return null;
  }
}

function saveAudioTrackPreference(preference: AudioTrackPreference) {
  saveStoredValue(AUDIO_TRACK_STORAGE_KEY, JSON.stringify(preference));
}

let audioTrackPreference = readAudioTrackPreference();

interface SubtitlePreference {
  off: boolean;
  id: number;
  title: string;
  lang: string;
}

function readSubtitlePreference(): SubtitlePreference | null {
  try {
    const raw = window.localStorage.getItem(SUBTITLE_PREFERENCE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SubtitlePreference>;
    if (typeof parsed.off !== "boolean") return null;
    return {
      off: parsed.off,
      id: typeof parsed.id === "number" ? parsed.id : 0,
      title: typeof parsed.title === "string" ? parsed.title : "",
      lang: typeof parsed.lang === "string" ? parsed.lang : "",
    };
  } catch {
    return null;
  }
}

function saveSubtitlePreference(preference: SubtitlePreference) {
  try {
    window.localStorage.setItem(
      SUBTITLE_PREFERENCE_STORAGE_KEY,
      JSON.stringify(preference),
    );
  } catch {
    // localStorage 不可用时只保留本次运行内的偏好。
  }
}

let subtitlePreference = readSubtitlePreference();

function subtitleMatchKey(value: string): string {
  return value.trim().toLowerCase();
}

function findSubtitleTrack(
  tracks: SubtitleTrack[],
  preference: SubtitlePreference,
): SubtitleTrack | null {
  const title = subtitleMatchKey(preference.title);
  const lang = subtitleMatchKey(preference.lang);
  if (title || lang) {
    const exact = tracks.find(
      (track) =>
        subtitleMatchKey(track.title) === title &&
        subtitleMatchKey(track.lang) === lang,
    );
    if (exact) return exact;
  }
  if (title) {
    const byTitle = tracks.find(
      (track) => subtitleMatchKey(track.title) === title,
    );
    if (byTitle) return byTitle;
  }
  const byId = tracks.find((track) => track.id === preference.id);
  if (byId) return byId;
  if (lang) {
    const byLang = tracks.filter(
      (track) => subtitleMatchKey(track.lang) === lang,
    );
    if (byLang.length === 1) return byLang[0];
  }
  return null;
}

function findAudioTrack(
  tracks: AudioTrack[],
  preference: AudioTrackPreference,
): AudioTrack | null {
  const title = subtitleMatchKey(preference.title);
  const lang = subtitleMatchKey(preference.lang);
  if (title || lang) {
    const exact = tracks.find(
      (track) =>
        subtitleMatchKey(track.title) === title &&
        subtitleMatchKey(track.lang) === lang,
    );
    if (exact) return exact;
  }
  if (title) {
    const byTitle = tracks.find(
      (track) => subtitleMatchKey(track.title) === title,
    );
    if (byTitle) return byTitle;
  }
  const byId = tracks.find((track) => track.id === preference.id);
  if (byId) return byId;
  if (lang) {
    const byLang = tracks.filter(
      (track) => subtitleMatchKey(track.lang) === lang,
    );
    if (byLang.length === 1) return byLang[0];
  }
  return null;
}

/// 把视频区域矩形按视频宽高比居中收缩，得到实际画面窗口。
/// 这样原生窗口始终与视频同比例，宽高永远一起变化。
function fitToAspect(
  rect: { x: number; y: number; width: number; height: number },
  aspect: number,
) {
  let width = rect.width;
  let height = width / aspect;

  if (height > rect.height) {
    height = rect.height;
    width = height * aspect;
  }

  return {
    x: rect.x + (rect.width - width) / 2,
    y: rect.y + (rect.height - height) / 2,
    width,
    height,
  };
}

function TrackChip({
  label,
  selected,
  onClick,
}: {
  label: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex max-w-56 items-center gap-1 rounded-full px-3 py-1 text-xs transition-colors ${
        selected
          ? "bg-indigo-600 text-white"
          : "bg-neutral-800 text-neutral-300 hover:bg-neutral-700"
      }`}
    >
      {selected ? <Check size={12} className="shrink-0" /> : null}
      <span className="truncate">{label}</span>
    </button>
  );
}

function audioTrackLabel(track: AudioTrack): string {
  return track.title || track.lang || `音轨 ${track.id}`;
}

export function PlayerDrawer({
  series,
  episodes,
  episode,
  dataRoot,
  onClose,
  onSelectEpisode,
}: PlayerDrawerProps) {
  const [open, setOpen] = useState(false);
  // 抽屉滑入动画结束、布局稳定之前不启动 mpv，否则按动画中的坐标定位原生窗口会错位。
  const [entered, setEntered] = useState(false);
  const [closing, setClosing] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [starting, setStarting] = useState(true);
  const [playerState, setPlayerState] = useState<PlayerState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [seekPreview, setSeekPreview] = useState<number | null>(null);
  const [seekPreviewHover, setSeekPreviewHover] = useState<{
    key: string;
    left: number;
    screenX: number;
    screenY: number;
    barTop: number;
    timeRatio: number;
    position: number;
    image: string | null;
    loading: boolean;
  } | null>(null);
  const [nativePreviewReady, setNativePreviewReady] = useState(true);
  // 松手后先保持目标位置，等播放器回报接近目标后再跟随实时进度。
  const [seekTarget, setSeekTarget] = useState<number | null>(null);
  const [volumePreview, setVolumePreview] = useState<number | null>(null);
  const [systemVolume, setSystemVolumeState] = useState(100);
  const [systemMuted, setSystemMutedState] = useState(false);
  const [subtitleMenuOpen, setSubtitleMenuOpen] = useState(false);
  const [audioMenuOpen, setAudioMenuOpen] = useState(false);
  const [audioOutputMenuOpen, setAudioOutputMenuOpen] = useState(false);
  // Windows 系统播放设备；音频输出菜单直接切换系统默认设备。
  const [outputDevices, setOutputDevices] = useState<SystemAudioDevice[]>([]);
  // 字幕整体时间偏移；正数延后、负数提前。作为播放器偏好跨集保留。
  const [subtitleDelayMs, setSubtitleDelayMs] = useState(
    subtitleDelayPreference,
  );
  // 全屏时控制栏自动隐藏，鼠标移动时重新出现。
  const [controlsVisible, setControlsVisible] = useState(true);
  // 供鼠标回调同步读取，避免为了拿到最新值反复重新订阅事件。
  const controlsVisibleRef = useRef(controlsVisible);
  // 全屏时鼠标指针跟随鼠标活动显示，静止 2.5 秒后隐藏（控制栏不一定出现）。
  const [cursorVisible, setCursorVisible] = useState(true);
  // 光标是否停留在画面底部 10% 区域；控制栏的自动收起只看这个状态。
  const [bottomZoneActive, setBottomZoneActive] = useState(false);
  // 鼠标停留在控制栏上时暂停自动隐藏，离开后重新开始计时。
  const [controlsHovered, setControlsHovered] = useState(false);
  const [activityTick, setActivityTick] = useState(0);
  const [autoPlayNext, setAutoPlayNextState] = useState(autoPlayNextPreference);

  const setAutoPlayNext = (enabled: boolean) => {
    autoPlayNextPreference = enabled;
    try {
      window.localStorage.setItem(
        AUTO_PLAY_NEXT_STORAGE_KEY,
        enabled ? "1" : "0",
      );
    } catch {
      // localStorage 不可用时只保留本次运行内的全局值。
    }
    setAutoPlayNextState(enabled);
  };

  const videoRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  // 视频区域上一次的布局矩形，以及正在运行的 FLIP 动画。
  const videoRectRef = useRef<DOMRect | null>(null);
  const flipAnimRef = useRef<Animation | null>(null);
  const flipFrameRef = useRef<number | null>(null);
  const lastFullscreenRef = useRef(fullscreen);
  const subtitleDelayRef = useRef(subtitleDelayPreference);
  // 点击画面收起控制栏后的鼠标冷却截止时间。
  const controlsCooldownUntilRef = useRef(0);
  // 自动连播切集时短暂屏蔽鼠标唤出控制栏。
  const suppressControlsUntilRef = useRef(0);
  // 防止同一集的 ended 状态重复触发自动下一集。
  const autoAdvancedRef = useRef(false);
  // 播放位置长时间不动时做一次 seek 自恢复，处理 mpv 启动/精确 seek 卡住。
  const stallRef = useRef({
    position: -1,
    since: 0,
    attempts: 0,
  });
  const appliedPlaybackPrefsRef = useRef<number | null>(null);
  const playbackPrefsProgressRef = useRef<{
    episodeId: number;
    position: number;
  } | null>(null);
  const appliedAudioTrackRef = useRef<number | null>(null);
  const audioTrackProgressRef = useRef<{
    episodeId: number;
    position: number;
  } | null>(null);
  const appliedSubtitleDelayRef = useRef<number | null>(null);
  const appliedSubtitleRef = useRef<number | null>(null);
  const subtitleProgressRef = useRef<{
    episodeId: number;
    position: number;
  } | null>(null);
  const volumePreviewRef = useRef<number | null>(null);
  const latestVolumeRef = useRef(100);
  const volumeSendTimerRef = useRef<number | undefined>(undefined);
  const previewTimerRef = useRef<number | undefined>(undefined);
  // 正在抓取的预览帧 key；一次只抓一帧，抓完自动补抓鼠标当前所在的分桶。
  const previewFetchingRef = useRef<string | null>(null);
  const previewRequestRef = useRef(0);
  const previewCacheRef = useRef<Map<string, string>>(new Map());
  const nativePreviewKeyRef = useRef<string | null>(null);
  // 原生预览窗口当前显示的那张图；换桶但图没变时只移动窗口，不重设 img.src。
  const nativePreviewImageRef = useRef<string | null>(null);
  // 换图防抖：鼠标在分桶边界抖动时，新图要持续停留一小段时间才真正切换。
  const pendingNativeImageRef = useRef<{ image: string; key: string } | null>(
    null,
  );
  const nativePreviewSwitchTimerRef = useRef<number | undefined>(undefined);
  const previewHoverRef = useRef<{
    key: string;
    bucket: number;
    screenX: number;
    screenY: number;
    position: number;
  } | null>(null);

  const hideControls = useCallback(() => {
    controlsCooldownUntilRef.current =
      performance.now() + CONTROLS_HIDE_DURATION_MS;
    setSubtitleMenuOpen(false);
    setAudioMenuOpen(false);
    setAudioOutputMenuOpen(false);
    setControlsVisible(false);
    // 主动收起（单击画面）时光标也立刻隐藏；之后动鼠标会再次显示。
    setCursorVisible(false);
  }, []);
  const refreshOutputDevices = useCallback(async () => {
    try {
      setOutputDevices(await listAudioOutputDevices());
    } catch {
      // 系统音频接口不可用时保留当前列表。
    }
  }, []);

  useEffect(() => {
    void refreshOutputDevices();
  }, [refreshOutputDevices]);

  useEffect(
    () => () => {
      void hidePlayerPreview().catch(() => {});
    },
    [],
  );

  // 音量直接控制 Windows 默认播放设备的主音量；播放器打开期间轮询一次，
  // 让用户用系统音量键/托盘改音量时界面也能同步。
  useEffect(() => {
    let disposed = false;
    const refresh = async () => {
      try {
        const value = await getSystemVolume();
        if (disposed || volumePreviewRef.current !== null) return;
        latestVolumeRef.current = value.level;
        setSystemVolumeState(value.level);
        setSystemMutedState(value.muted);
      } catch {
        // 系统音频接口不可用时保留当前界面值。
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 1500);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, []);

  // 控制栏：全屏切换时逐帧跟随视频矩形。
  const controlsRef = useRef<HTMLDivElement>(null);

  // 用视频自身的宽高比，而不是容器宽高比，避免原生窗口在变化过程中
  // 被拉成不同比例，导致画面宽度滞后于高度。
  const videoAspect =
    episode.width != null && episode.height != null && episode.height > 0
      ? episode.width / episode.height
      : 16 / 9;

  const syncVideoRect = useCallback(() => {
    const element = videoRef.current;
    if (!element) return;

    const rect = element.getBoundingClientRect();
    void resizePlayer(fitToAspect(rect, videoAspect)).catch(() => {
      // 播放器尚未启动时忽略。
    });
  }, [videoAspect]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => setOpen(true));
    // 系统关闭动画时 transitionend 不会触发，用超时兜底。
    const fallback = window.setTimeout(() => setEntered(true), 450);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(fallback);
    };
  }, []);

  // 启动或切换剧集。首次打开必须等抽屉滑入动画结束，否则取到的是动画中的坐标。
  useEffect(() => {
    if (!entered) return;

    let disposed = false;
    let alignTimer: number | undefined;

    setStarting(true);
    setPlayerState(null);
    setError(null);
    setSeekPreview(null);
    setSeekTarget(null);
    volumePreviewRef.current = null;
    setVolumePreview(null);
    setSubtitleMenuOpen(false);
    setAudioMenuOpen(false);
    setAudioOutputMenuOpen(false);

    const timer = window.setTimeout(async () => {
      const element = videoRef.current;
      if (!element) {
        if (!disposed) {
          setError("找不到视频区域");
          setStarting(false);
        }
        return;
      }

      const rect = element.getBoundingClientRect();

      try {
        await startPlayer(episode.id, {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        });
        if (!disposed) {
          setStarting(false);
          // 启动后布局仍可能有一两像素的抖动，再对齐一次原生视频窗口。
          alignTimer = window.setTimeout(syncVideoRect, 120);
        }
      } catch (err) {
        if (!disposed) {
          setError(errorMessage(err));
          setStarting(false);
        }
      }
    }, 0);

    return () => {
      disposed = true;
      window.clearTimeout(timer);
      if (alignTimer) window.clearTimeout(alignTimer);
    };
  }, [episode.id, entered, syncVideoRect]);

  useEffect(() => {
    subtitleDelayRef.current = subtitleDelayPreference;
    setSubtitleDelayMs(subtitleDelayPreference);
    appliedPlaybackPrefsRef.current = null;
    appliedAudioTrackRef.current = null;
    appliedSubtitleDelayRef.current = null;
    playbackPrefsProgressRef.current = null;
    audioTrackProgressRef.current = null;
    setSeekPreviewHover(null);
    previewHoverRef.current = null;
    previewFetchingRef.current = null;
    nativePreviewKeyRef.current = null;
    nativePreviewImageRef.current = null;
    pendingNativeImageRef.current = null;
    if (nativePreviewSwitchTimerRef.current !== undefined) {
      window.clearTimeout(nativePreviewSwitchTimerRef.current);
      nativePreviewSwitchTimerRef.current = undefined;
    }
    // 换集时如果鼠标还停在进度条上，原生预览窗口不会收到 pointerleave，
    // 必须主动隐藏，否则置顶预览会一直停在画面上。
    void hidePlayerPreview().catch(() => {});
    previewRequestRef.current += 1;
    if (previewTimerRef.current !== undefined) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = undefined;
    }
  }, [episode.id]);
  useEffect(() => {
    stallRef.current = { position: -1, since: 0, attempts: 0 };
  }, [episode.id]);

  // mpv 偶尔会卡在启动时的 --start 精确 seek（time-pos 不动、paused=false）。
  // 位置连续 4 秒不前进时向当前位置后 750ms 再发一次 seek；最多重试两次。
  useEffect(() => {
    if (!playerState || playerState.episodeId !== episode.id) return;
    if (playerState.paused || playerState.ended) {
      stallRef.current = { position: -1, since: 0, attempts: 0 };
      return;
    }
    const now = performance.now();
    const stall = stallRef.current;
    if (
      stall.position < 0 ||
      Math.abs(playerState.positionMs - stall.position) > 300
    ) {
      stallRef.current = {
        position: playerState.positionMs,
        since: now,
        attempts: 0,
      };
      return;
    }
    if (stall.attempts >= 2 || now - stall.since < 4000) return;
    stall.attempts += 1;
    stall.since = now;
    void playerSeek(playerState.positionMs + 750);
  }, [playerState, episode.id]);

  // 订阅播放状态。
  useEffect(() => {
    let disposed = false;
    let unlistenState: UnlistenFn | undefined;
    let unlistenClosed: UnlistenFn | undefined;
    let unlistenError: UnlistenFn | undefined;

    onPlayerState((state) => {
      if (disposed || state.episodeId !== episode.id) return;
      setPlayerState(state);
      setStarting(false);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenState = fn;
    });

    onPlayerClosed((closedId) => {
      if (disposed || closedId !== episode.id) return;
      setStarting(false);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenClosed = fn;
    });

    onPlayerError((payload) => {
      if (disposed || payload.episodeId !== episode.id) return;
      setError(payload.message);
      setStarting(false);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenError = fn;
    });

    return () => {
      disposed = true;
      unlistenState?.();
      unlistenClosed?.();
      unlistenError?.();
    };
  }, [episode.id]);

  useEffect(() => {
    appliedSubtitleRef.current = null;
    subtitleProgressRef.current = null;
  }, [episode.id]);

  // 记住用户选过的字幕轨道；新一集用标题/语言重新匹配，不依赖会变化的 sid。
  useEffect(() => {
    if (!playerState || playerState.episodeId !== episode.id) return;
    if (!subtitlePreference) return;
    if (appliedSubtitleRef.current === episode.id) return;
    if (playerState.subtitles.length === 0) return;

    const previous = subtitleProgressRef.current;
    if (
      !previous ||
      previous.episodeId !== episode.id ||
      Math.abs(playerState.positionMs - previous.position) < 250
    ) {
      subtitleProgressRef.current = {
        episodeId: episode.id,
        position: playerState.positionMs,
      };
      return;
    }
    subtitleProgressRef.current = {
      episodeId: episode.id,
      position: playerState.positionMs,
    };

    if (subtitlePreference.off) {
      appliedSubtitleRef.current = episode.id;
      void playerSetSubtitle(null).catch(() => {});
      return;
    }
    const track = findSubtitleTrack(
      playerState.subtitles,
      subtitlePreference,
    );
    if (!track) return;
    appliedSubtitleRef.current = episode.id;
    void playerSetSubtitle(track.id).catch(() => {});
  }, [episode.id, playerState]);

  // 倍速是全局偏好；等播放进度启动后再应用。音量/静音由系统负责。
  useEffect(() => {
    if (!playerState || playerState.episodeId !== episode.id) return;
    if (appliedPlaybackPrefsRef.current === episode.id) return;
    const previous = playbackPrefsProgressRef.current;
    if (
      !previous ||
      previous.episodeId !== episode.id ||
      Math.abs(playerState.positionMs - previous.position) < 250
    ) {
      playbackPrefsProgressRef.current = {
        episodeId: episode.id,
        position: playerState.positionMs,
      };
      return;
    }
    playbackPrefsProgressRef.current = {
      episodeId: episode.id,
      position: playerState.positionMs,
    };
    appliedPlaybackPrefsRef.current = episode.id;
    void playerSetSpeed(speedPreference).catch(() => {});
  }, [episode.id, playerState]);

  // 记住音轨；新一集按标题/语言重新匹配，找不到就用 mpv 默认音轨。
  useEffect(() => {
    if (!playerState || playerState.episodeId !== episode.id) return;
    if (!audioTrackPreference) return;
    if (appliedAudioTrackRef.current === episode.id) return;
    if (playerState.audioTracks.length === 0) return;
    const previous = audioTrackProgressRef.current;
    if (
      !previous ||
      previous.episodeId !== episode.id ||
      Math.abs(playerState.positionMs - previous.position) < 250
    ) {
      audioTrackProgressRef.current = {
        episodeId: episode.id,
        position: playerState.positionMs,
      };
      return;
    }
    audioTrackProgressRef.current = {
      episodeId: episode.id,
      position: playerState.positionMs,
    };
    appliedAudioTrackRef.current = episode.id;
    const track = findAudioTrack(playerState.audioTracks, audioTrackPreference);
    if (track) void playerSetAudio(track.id).catch(() => {});
  }, [episode.id, playerState]);

  useEffect(() => {
    if (!playerState || playerState.episodeId !== episode.id) return;
    if (appliedSubtitleDelayRef.current === episode.id) return;
    appliedSubtitleDelayRef.current = episode.id;
    if (subtitleDelayPreference !== 0) {
      void playerSetSubDelay(subtitleDelayPreference / 1000).catch(() => {});
    }
  }, [episode.id, playerState]);

  useEffect(() => {
    controlsVisibleRef.current = controlsVisible;
  }, [controlsVisible]);
  const videoAspectRef = useRef(videoAspect);
  useEffect(() => {
    videoAspectRef.current = videoAspect;
  }, [videoAspect]);

  // 鼠标活动：后端轮询系统光标，视频画面上方的移动也能收到。
  // 事件携带相对原生画面窗口的物理坐标；换算到网页坐标后只认播放区域内的
  // 移动，在其他显示器或画面上方动鼠标都不会唤出控制栏。
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;

    onPlayerMouseActivity((activity) => {
      if (disposed) return;
      // 自动连播切集时不让新播放器启动阶段的鼠标移动把控制栏顶出来。
      if (performance.now() < suppressControlsUntilRef.current) return;
      // 点击画面收起控制栏后，留出和收起动画相同的冷却时间，
      // 避免鼠标刚移动就立刻把控制栏弹回来。
      if (performance.now() < controlsCooldownUntilRef.current) return;

      const element = videoRef.current;
      if (!element) return;
      const container = element.getBoundingClientRect();
      const picture = fitToAspect(
        {
          x: container.left,
          y: container.top,
          width: container.width,
          height: container.height,
        },
        videoAspectRef.current,
      );
      if (picture.width <= 0 || activity.width <= 0) return;

      // 物理像素 / CSS 像素 的换算比例；播放区域包含画面四周的黑边。
      const scale = activity.width / picture.width;
      const clientX = picture.x + activity.x / scale;
      const clientY = picture.y + activity.y / scale;
      const inPlayer =
        clientX >= container.left &&
        clientX <= container.right &&
        clientY >= container.top &&
        clientY <= container.bottom;
      const inBottomZone =
        inPlayer &&
        clientY >=
          container.top + container.height * CONTROLS_REVEAL_BOTTOM_RATIO;
      // 控制栏的自动收起只看光标有没有离开底部区域，与鼠标是否静止无关。
      setBottomZoneActive(inBottomZone);
      if (!inPlayer) return;

      // 画面内移动就恢复光标、重置静止隐藏计时。
      setCursorVisible(true);
      setActivityTick((tick) => tick + 1);

      // 控制栏已收起时，只有移动到播放区域底部才重新唤出。
      // 只有鼠标移动才主动唤出控制栏；空格播放/暂停不应唤出。
      if (inBottomZone && !controlsVisibleRef.current) {
        setControlsVisible(true);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // 原生视频窗口上的单击由后端轮询鼠标发出；和下方黑边一样只收起控制栏。
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;

    onPlayerClick(() => {
      if (!disposed && fullscreen) hideControls();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [hideControls, fullscreen]);

  // 光标：画面内移动后静止 2.5 秒隐藏；控制栏是否收起与鼠标静止无关。
  // 鼠标停留在控制栏上（或展开着菜单）时不隐藏，离开后再重新计时。
  useEffect(() => {
    if (!fullscreen || !cursorVisible) return;
    if (controlsHovered) return;
    if (subtitleMenuOpen || audioMenuOpen || audioOutputMenuOpen) return;

    const timer = window.setTimeout(() => setCursorVisible(false), 2500);

    return () => window.clearTimeout(timer);
  }, [
    fullscreen,
    cursorVisible,
    activityTick,
    controlsHovered,
    subtitleMenuOpen,
    audioMenuOpen,
    audioOutputMenuOpen,
  ]);

  // 控制栏：光标离开画面底部 10% 区域后 2.5 秒自动收起。
  // 停在底部区域或控制栏上、菜单展开时不收起；与鼠标是否移动无关。
  useEffect(() => {
    if (!fullscreen || !controlsVisible) return;
    if (bottomZoneActive || controlsHovered) return;
    if (subtitleMenuOpen || audioMenuOpen || audioOutputMenuOpen) return;

    const timer = window.setTimeout(() => setControlsVisible(false), 2500);

    return () => window.clearTimeout(timer);
  }, [
    fullscreen,
    controlsVisible,
    bottomZoneActive,
    controlsHovered,
    subtitleMenuOpen,
    audioMenuOpen,
    audioOutputMenuOpen,
  ]);

  // 控制栏可见或退出全屏时，鼠标指针必须可见。
  useEffect(() => {
    if (!fullscreen || controlsVisible) setCursorVisible(true);
  }, [fullscreen, controlsVisible]);

  // 把光标状态同步到系统：光标在原生视频窗口上时由 mpv 的自动隐藏计时负责，
  // WebView 区域（控制栏、黑边）则靠这里的 ShowCursor。
  useEffect(() => {
    void setPlayerCursorVisible(cursorVisible).catch(() => {});

    return () => {
      if (!cursorVisible) {
        void setPlayerCursorVisible(true).catch(() => {});
      }
    };
  }, [cursorVisible]);

  // 窗口尺寸变化时同步原生视频窗口的位置。
  useEffect(() => {
    const element = videoRef.current;
    if (!element) return;

    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        // JS 驱动的原生窗口动画自己负责同步，避免这里用终态矩形覆盖它。
        if (flipFrameRef.current) return;

        syncVideoRect();
        // 没有 FLIP 动画时更新基准矩形；动画中由 FLIP 自己维护。
        if (!flipAnimRef.current) {
          videoRectRef.current = element.getBoundingClientRect();
        }
      });
    });

    observer.observe(element);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [syncVideoRect]);

  // 窗口（尤其全屏切换）改变视口尺寸时，元素可能只是位置变化、尺寸不变，
  // ResizeObserver 不会触发，所以再监听一次 window.resize。
  useEffect(() => {
    let frame: number | undefined;
    const handler = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (flipFrameRef.current) return;

        syncVideoRect();
        if (!flipAnimRef.current && videoRef.current) {
          videoRectRef.current = videoRef.current.getBoundingClientRect();
        }
      });
    };

    window.addEventListener("resize", handler);
    return () => {
      window.removeEventListener("resize", handler);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [syncVideoRect]);

  // 组件卸载时停止播放。
  useEffect(() => {
    return () => {
      void stopPlayer();
    };
  }, []);

  const handleClose = () => {
    if (closing) return;
    setClosing(true);
    void stopPlayer();

    setOpen(false);
    window.setTimeout(onClose, 280);
  };

  const toggleFullscreen = () => {
    const next = !fullscreen;
    // 退出全屏时控制栏必须可见。和 fullscreen 放在同一批更新里，
    // 避免自动隐藏逻辑之后再次更新状态，触发第二次 FLIP 并打断退出动画。
    if (!next) setControlsVisible(true);

    setFullscreen(next);
  };

  const paused = playerState?.paused ?? false;
  const ended = playerState?.ended ?? false;
  const durationMs = playerState?.durationMs || episode.durationMs || 0;
  const positionMs =
    seekPreview ?? seekTarget ?? playerState?.positionMs ?? 0;
  const volume = volumePreview ?? systemVolume;
  const muted = systemMuted;

  const subtitleTracks = playerState?.subtitles ?? [];
  const subtitleId = playerState?.subtitleId ?? null;
  const currentSubtitle =
    subtitleTracks.find((track) => track.id === subtitleId) ?? null;
  const subtitleOn =
    subtitleId != null && (playerState?.subtitlesVisible ?? true);
  const subtitleLabel =
    currentSubtitle?.title ||
    currentSubtitle?.lang ||
    (currentSubtitle ? `字幕 ${currentSubtitle.id}` : null);
  const hasSubtitles = subtitleTracks.length > 0;
  const subtitleDelayLabel = `${
    subtitleDelayMs > 0 ? "+" : ""
  }${(subtitleDelayMs / 1000).toFixed(1)}s`;

  const audioTracks = playerState?.audioTracks ?? [];
  const audioId = playerState?.audioId ?? null;
  const currentAudio =
    audioTracks.find((track) => track.id === audioId) ?? null;
  const audioLabel = currentAudio ? audioTrackLabel(currentAudio) : null;
  const hasAudio = audioTracks.length > 0;
  const currentOutputDevice =
    outputDevices.find((device) => device.isDefault) ?? null;
  const audioOutputLabel = currentOutputDevice?.name ?? "系统默认";

  const currentIndex = episodes.findIndex((item) => item.id === episode.id);
  const previous = currentIndex > 0 ? episodes[currentIndex - 1] : null;
  const next =
    currentIndex >= 0 && currentIndex < episodes.length - 1
      ? episodes[currentIndex + 1]
      : null;

  // 换集后重新允许自动连播；旧集的 ended 状态可能还会短暂停留，
  // 用 episodeId 过滤，避免连续跳过两集。
  useEffect(() => {
    autoAdvancedRef.current = false;
  }, [episode.id]);

  useEffect(() => {
    if (!ended || !autoPlayNext || !next || autoAdvancedRef.current) return;
    if (playerState?.episodeId !== episode.id) return;
    autoAdvancedRef.current = true;
    if (fullscreen) {
      // 自动连播切到下一集时保持全屏沉浸，不让控制栏在启动阶段弹出来。
      suppressControlsUntilRef.current = performance.now() + 2500;
      hideControls();
    }
    onSelectEpisode(next);
  }, [
    ended,
    autoPlayNext,
    next,
    episode.id,
    playerState?.episodeId,
    fullscreen,
    hideControls,
    onSelectEpisode,
  ]);

  const seekTo = (position: number) => {
    const target = Math.max(0, Math.round(position));
    setSeekTarget(target);
    void playerSeek(target);
  };

  const togglePlay = () => {
    if (!playerState) return;

    if (ended) {
      seekTo(0);
      void playerSetPaused(false);
      return;
    }

    void playerSetPaused(!playerState.paused);
  };

  const commitSeek = () => {
    if (seekPreview == null) return;
    const target = seekPreview;
    setSeekPreview(null);
    seekTo(target);
  };

  const showNativeSeekPreview = (
    image: string,
    screenX: number,
    screenY: number,
    key: string,
    immediate = false,
  ) => {
    const show = (source: string, x: number, y: number) => {
      nativePreviewImageRef.current = source;
      void showPlayerPreview(
        source,
        x,
        y,
        window.innerWidth,
        window.innerHeight,
      )
        .then(() => setNativePreviewReady(true))
        .catch(() => {
          nativePreviewImageRef.current = null;
          nativePreviewKeyRef.current = null;
          setNativePreviewReady(false);
        });
    };
    if (immediate) {
      // 抓帧结果直接显示在当前鼠标位置：拖动过程中鼠标通常已经滑到下一个
      // 分桶，不能因为 key 对不上就丢掉这一帧，否则缩略图会一直停在旧画面。
      pendingNativeImageRef.current = null;
      if (nativePreviewSwitchTimerRef.current !== undefined) {
        window.clearTimeout(nativePreviewSwitchTimerRef.current);
        nativePreviewSwitchTimerRef.current = undefined;
      }
      nativePreviewKeyRef.current = key;
      show(image, screenX, screenY);
      return;
    }
    const switchImage = (pending: { image: string; key: string }) => {
      const hover = previewHoverRef.current;
      if (!hover || hover.key !== pending.key) return;
      nativePreviewKeyRef.current = pending.key;
      show(pending.image, hover.screenX, hover.screenY);
    };
    // 按图片内容而不是分桶 key 判断要不要换图：鼠标在 5 秒分桶边界附近
    // 轻微抖动时会在两个相邻桶之间高频来回切换，如果每次都 show_preview
    // 重设 img.src，缩略图就会一直闪。图没变时只移动窗口；图变了也要等
    // 新图持续一小段时间才切换，避免边界抖动时在两帧之间来回跳。
    if (nativePreviewImageRef.current !== image) {
      pendingNativeImageRef.current = { image, key };
      if (nativePreviewImageRef.current === null) {
        // 还没显示预览，直接显示，不引入额外延迟。
        if (nativePreviewSwitchTimerRef.current !== undefined) {
          window.clearTimeout(nativePreviewSwitchTimerRef.current);
          nativePreviewSwitchTimerRef.current = undefined;
        }
        const pending = pendingNativeImageRef.current;
        pendingNativeImageRef.current = null;
        if (pending) switchImage(pending);
        return;
      }
      if (nativePreviewSwitchTimerRef.current === undefined) {
        nativePreviewSwitchTimerRef.current = window.setTimeout(() => {
          nativePreviewSwitchTimerRef.current = undefined;
          const pending = pendingNativeImageRef.current;
          pendingNativeImageRef.current = null;
          if (pending) switchImage(pending);
        }, 120);
      }
      // 已经显示着旧图时继续跟着鼠标走，不要先隐藏再重显。
      void movePlayerPreview(
        screenX,
        screenY,
        window.innerWidth,
        window.innerHeight,
      ).catch(() => {});
      return;
    }
    pendingNativeImageRef.current = null;
    if (nativePreviewSwitchTimerRef.current !== undefined) {
      window.clearTimeout(nativePreviewSwitchTimerRef.current);
      nativePreviewSwitchTimerRef.current = undefined;
    }
    nativePreviewKeyRef.current = key;
    void movePlayerPreview(
      screenX,
      screenY,
      window.innerWidth,
      window.innerHeight,
    ).catch(() => {});
  };

  const hideNativeSeekPreview = () => {
    const hasPending = pendingNativeImageRef.current !== null;
    pendingNativeImageRef.current = null;
    if (nativePreviewSwitchTimerRef.current !== undefined) {
      window.clearTimeout(nativePreviewSwitchTimerRef.current);
      nativePreviewSwitchTimerRef.current = undefined;
    }
    if (nativePreviewKeyRef.current === null && !hasPending) return;
    nativePreviewKeyRef.current = null;
    // 窗口隐藏后重新显示需要重新下发图片。
    nativePreviewImageRef.current = null;
    void hidePlayerPreview().catch(() => {});
  };

  const requestPreviewFrame = (key: string, bucket: number) => {
    if (previewFetchingRef.current !== null) return;
    if (previewCacheRef.current.has(key)) return;
    previewFetchingRef.current = key;
    const request = ++previewRequestRef.current;
    void playerPreviewFrame(episode.id, bucket)
      .then((image) => {
        if (request !== previewRequestRef.current) return;
        const cache = previewCacheRef.current;
        cache.set(key, image);
        if (cache.size > 120) {
          const first = cache.keys().next().value;
          if (first) cache.delete(first);
        }
        setSeekPreviewHover((current) =>
          current?.key === key
            ? { ...current, image, loading: false }
            : current,
        );
        const hover = previewHoverRef.current;
        if (
          hover &&
          (hover.key === key || !previewCacheRef.current.has(hover.key))
        ) {
          // 鼠标还停在进度条上：直接显示到当前悬停位置；如果鼠标已滑到另一个
          // 已缓存分桶，交给常规的防抖切换，不强行显示这帧旧位置画面。
          showNativeSeekPreview(
            image,
            hover.screenX,
            hover.screenY,
            hover.key,
            true,
          );
        }
      })
      .catch(() => {
        if (request !== previewRequestRef.current) return;
        setSeekPreviewHover((current) =>
          current?.key === key
            ? { ...current, image: null, loading: false }
            : current,
        );
        if (previewHoverRef.current?.key === key) {
          hideNativeSeekPreview();
        }
      })
      .finally(() => {
        if (request !== previewRequestRef.current) {
          if (previewFetchingRef.current === key) {
            previewFetchingRef.current = null;
          }
          return;
        }
        previewFetchingRef.current = null;
        // 抓帧期间鼠标滑到了另一个未缓存的分桶：立刻补抓当前位置，
        // 拖动时缩略图也能持续跟上，而不是停在第一帧。
        const hover = previewHoverRef.current;
        if (
          hover &&
          hover.key !== key &&
          !previewCacheRef.current.has(hover.key)
        ) {
          requestPreviewFrame(hover.key, hover.bucket);
        }
      });
  };

  const showSeekPreview = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (durationMs <= 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left) / rect.width),
    );
    const position = Math.round(ratio * durationMs);
    const bucket = Math.floor(position / 5000) * 5000;
    const key = `${episode.id}:${bucket}`;
    const cached = previewCacheRef.current.get(key);
    const left = Math.min(
      window.innerWidth - 140,
      Math.max(8, event.clientX - 72),
    );
    const screenX = event.clientX - 80;
    const screenY = Math.max(8, rect.top - 132);
    const timeRatio = Math.min(0.94, Math.max(0.06, ratio));
    previewHoverRef.current = { key, bucket, screenX, screenY, position };
    setSeekPreviewHover({
      key,
      left,
      screenX,
      screenY,
      barTop: rect.top,
      timeRatio,
      position,
      image: cached ?? null,
      loading: cached == null,
    });
    if (cached) {
      if (previewTimerRef.current !== undefined) {
        window.clearTimeout(previewTimerRef.current);
        previewTimerRef.current = undefined;
      }
      if (nativePreviewReady) {
        showNativeSeekPreview(cached, screenX, screenY, key);
      }
      return;
    }
    if (nativePreviewReady && nativePreviewKeyRef.current !== null) {
      // 已经显示着上一条预览时不要先隐藏再重显（跨 5 秒分桶抓帧期间会闪），
      // 让旧画面先跟着鼠标走，新帧抓完再原地换图。
      void movePlayerPreview(
        screenX,
        screenY,
        window.innerWidth,
        window.innerHeight,
      ).catch(() => {});
    }
    // 抓帧计时不在每次 pointermove 上重置：连续拖动时也能过 120ms 就抓
    // 当前所在分桶；抓完一帧后由 requestPreviewFrame 自动补抓最新位置。
    // 传入分桶 key 去重，避免鼠标停在边界抖动时反复触发抓帧。
    if (previewTimerRef.current === undefined) {
      previewTimerRef.current = window.setTimeout(() => {
        previewTimerRef.current = undefined;
        const hover = previewHoverRef.current;
        if (!hover) return;
        if (previewCacheRef.current.has(hover.key)) return;
        requestPreviewFrame(hover.key, hover.bucket);
      }, 120);
    }
  };

  const hideSeekPreview = () => {
    if (previewTimerRef.current !== undefined) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = undefined;
    }
    previewRequestRef.current += 1;
    previewFetchingRef.current = null;
    previewHoverRef.current = null;
    hideNativeSeekPreview();
    setSeekPreviewHover(null);
  };

  // 窗口失焦、隐藏或尺寸/分辨率变化时，鼠标可能不会再触发 pointerleave，
  // 主动收起预览，避免置顶预览窗口残留或被留在旧坐标上。
  useEffect(() => {
    const hide = () => hideSeekPreview();
    const handleVisibility = () => {
      if (document.hidden) hide();
    };
    window.addEventListener("blur", hide);
    window.addEventListener("resize", hide);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("blur", hide);
      window.removeEventListener("resize", hide);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
    // hideSeekPreview 只读写 ref 和 setState，闭包不会过期。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const closeMenus = () => {
    setSubtitleMenuOpen(false);
    setAudioMenuOpen(false);
    setAudioOutputMenuOpen(false);
  };

  const selectSubtitle = (id: number | null) => {
    // 切换轨道后保留字幕面板，方便继续调时间或换另一条字幕。
    if (id == null) {
      subtitlePreference = { off: true, id: 0, title: "", lang: "" };
    } else {
      const track = subtitleTracks.find((item) => item.id === id);
      if (!track) return;
      subtitlePreference = {
        off: false,
        id: track.id,
        title: track.title,
        lang: track.lang,
      };
    }
    saveSubtitlePreference(subtitlePreference);
    appliedSubtitleRef.current = episode.id;
    setAudioMenuOpen(false);
    setAudioOutputMenuOpen(false);
    void playerSetSubtitle(id);
  };

  const selectAudio = (id: number) => {
    const track = audioTracks.find((item) => item.id === id);
    if (!track) return;
    audioTrackPreference = {
      id: track.id,
      title: track.title,
      lang: track.lang,
    };
    saveAudioTrackPreference(audioTrackPreference);
    appliedAudioTrackRef.current = episode.id;
    closeMenus();
    void playerSetAudio(id);
  };

  // 选择音频输出 = 切换 Windows 默认播放设备；音量条随后刷新为新设备的音量。
  const selectAudioDevice = (deviceId: string) => {
    closeMenus();
    void setAudioOutputDevice(deviceId)
      .then(async () => {
        await refreshOutputDevices();
        // 默认设备已切换，立即读取新设备的主音量。
        try {
          const value = await getSystemVolume();
          if (volumePreviewRef.current !== null) return;
          latestVolumeRef.current = value.level;
          setSystemVolumeState(value.level);
          setSystemMutedState(value.muted);
        } catch {
          // 忽略；后台轮询会继续同步。
        }
      })
      .catch((err) => setError(errorMessage(err)));
  };

  const commitSystemVolume = () => {
    if (volumeSendTimerRef.current !== undefined) {
      window.clearTimeout(volumeSendTimerRef.current);
      volumeSendTimerRef.current = undefined;
    }
    volumePreviewRef.current = null;
    setVolumePreview(null);
    const target = latestVolumeRef.current;
    void setSystemVolume(target)
      .then(async () => {
        const value = await getSystemVolume();
        setSystemVolumeState(value.level);
        setSystemMutedState(value.muted);
      })
      .catch(() => {});
  };

  const changeVolume = (value: number) => {
    const next = Math.min(100, Math.max(0, Math.round(value)));
    latestVolumeRef.current = next;
    volumePreviewRef.current = next;
    setVolumePreview(next);
    if (systemMuted) {
      setSystemMutedState(false);
      void setSystemMuted(false).catch(() => {});
    }
    // 拖动时合并系统音量写入，避免每移动一像素都走一次 COM。
    if (volumeSendTimerRef.current === undefined) {
      volumeSendTimerRef.current = window.setTimeout(() => {
        volumeSendTimerRef.current = undefined;
        void setSystemVolume(latestVolumeRef.current).catch(() => {});
      }, 40);
    }
  };

  const toggleMute = () => {
    const next = !systemMuted;
    setSystemMutedState(next);
    void setSystemMuted(next).catch(() => {
      setSystemMutedState((current) => !current);
    });
  };

  const changeSpeed = (value: number) => {
    if (!SPEED_OPTIONS.includes(value)) return;
    speedPreference = value;
    saveStoredValue(SPEED_STORAGE_KEY, String(value));
    void playerSetSpeed(value);
  };

  const adjustSubtitleDelay = (deltaMs: number) => {
    const next = Math.max(
      -60_000,
      Math.min(60_000, subtitleDelayRef.current + deltaMs),
    );
    subtitleDelayRef.current = next;
    subtitleDelayPreference = next;
    setSubtitleDelayMs(next);
    saveStoredValue(SUBTITLE_DELAY_STORAGE_KEY, String(next));
    void playerSetSubDelay(next / 1000);
  };

  const resetSubtitleDelay = () => {
    subtitleDelayRef.current = 0;
    subtitleDelayPreference = 0;
    setSubtitleDelayMs(0);
    saveStoredValue(SUBTITLE_DELAY_STORAGE_KEY, "0");
    void playerSetSubDelay(0);
  };

  // 字幕选项直接展开在控制栏内部，和进度条一样是普通网页控件，
  // 不会覆盖原生视频窗口，也不需要任何截图。
  const toggleSubtitleMenu = () => {
    if (!playerState) return;
    setAudioMenuOpen(false);
    setAudioOutputMenuOpen(false);
    setSubtitleMenuOpen((open) => !open);
  };

  // 音轨切换沿用字幕的交互：按钮在控制栏内，展开后显示轨道 chip。
  const toggleAudioMenu = () => {
    if (!playerState || !hasAudio) return;
    setSubtitleMenuOpen(false);
    setAudioOutputMenuOpen(false);
    setAudioMenuOpen((open) => !open);
  };

  const toggleAudioOutputMenu = () => {
    if (!playerState || outputDevices.length === 0) return;
    setSubtitleMenuOpen(false);
    setAudioMenuOpen(false);
    setAudioOutputMenuOpen((open) => {
      const next = !open;
      // 展开时重新枚举，系统里插拔/切换过的设备能及时反映出来。
      if (next) void refreshOutputDevices();
      return next;
    });
  };

  // 播放器回报的位置接近目标后，进度条才恢复跟随实时进度。
  useEffect(() => {
    if (seekTarget == null) return;
    if (
      playerState &&
      Math.abs(playerState.positionMs - seekTarget) < 1000
    ) {
      setSeekTarget(null);
    }
  }, [playerState, seekTarget]);

  // 兜底：即使没有收到接近目标的位置，也不要一直停留在目标值。
  useEffect(() => {
    if (seekTarget == null) return;
    const timer = window.setTimeout(() => setSeekTarget(null), 1200);
    return () => window.clearTimeout(timer);
  }, [seekTarget]);

  // 抽屉滑入结束后记录视频的基准矩形（滑入使用 transform，不会触发 ResizeObserver）。
  useLayoutEffect(() => {
    if (!entered) return;
    const video = videoRef.current;
    if (video && !flipAnimRef.current) {
      videoRectRef.current = video.getBoundingClientRect();
    }
  }, [entered]);

  // 播放器内所有改变视频区域布局的操作（全屏、控制栏、字幕面板）都用 FLIP：
  // 记录变化前后的矩形，用一次 translate + scale 过渡，原生窗口逐帧跟随。
  useLayoutEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const next = video.getBoundingClientRect();
    const prev = videoRectRef.current;
    videoRectRef.current = next;

    if (!prev) return;

    const same =
      Math.abs(prev.left - next.left) < 0.5 &&
      Math.abs(prev.top - next.top) < 0.5 &&
      Math.abs(prev.width - next.width) < 0.5 &&
      Math.abs(prev.height - next.height) < 0.5;
    if (same) return;

    const fullscreenChanged = lastFullscreenRef.current !== fullscreen;
    lastFullscreenRef.current = fullscreen;

    if (fullscreenChanged) {
      // 全屏切换：范围大，用 CSS transform + expo-out，逐帧采样同步。
      flipAnimRef.current?.cancel();

      // 控制栏每帧直接跟随视频区域矩形：宽度、左位置、上位置都从
      // 视频区域算出来，保证控制栏始终和抽屉里的视频区域同宽，并且和
      // 原生窗口使用同一帧的采样值。
      const controls = controlsRef.current;
      const controlsTo = controls?.getBoundingClientRect() ?? null;

      // 在第一次绘制前就把控制栏放到视频的起始矩形上，
      // 否则第一帧会先显示终态布局，下一帧才跳回起点，看起来像慢一拍。
      if (controls && controlsTo) {
        // 控制栏始终和视频区域同宽。窗口模式下视频区域可能比画面宽
        // （左右留黑边），此时不能按画面适配框收窄，否则退出全屏会先
        // 缩到未加宽的宽度，动画结束再跳回抽屉宽度。
        controls.style.width = `${prev.width}px`;
        controls.style.transform = `translate(${
          prev.left - controlsTo.left
        }px, ${prev.bottom - controlsTo.top}px)`;
      }

      const dx = prev.left - next.left;
      const dy = prev.top - next.top;
      const scaleX = prev.width / next.width;
      const scaleY = prev.height / next.height;

      video.style.transformOrigin = "top left";
      const animation = video.animate(
        [
          {
            transform: `translate(${dx}px, ${dy}px) scale(${scaleX}, ${scaleY})`,
          },
          { transform: "translate(0, 0) scale(1, 1)" },
        ],
        { duration: 300, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
      );
      flipAnimRef.current = animation;

      let frameId = 0;

      // 动画结束的同一时刻恢复控制栏最终布局并同步原生窗口，
      // 不再等下一帧或额外保留内联样式。
      const finalize = () => {
        if (flipAnimRef.current === animation) {
          flipAnimRef.current = null;
          video.style.transformOrigin = "";
        }
        if (controls) {
          controls.style.width = "";
          controls.style.transform = "";
        }
        syncVideoRect();
        // 原生窗口可能还有一帧的处理延迟，再补一次终态同步。
        window.setTimeout(syncVideoRect, 80);
      };

      animation.onfinish = finalize;
      animation.oncancel = finalize;

      const tick = () => {
        if (animation.playState === "finished") return;

        syncVideoRect();

        if (controls && controlsTo) {
          const rect = video.getBoundingClientRect();

          let progress = 1;
          const totalWidth = next.width - prev.width;
          const totalLeft = next.left - prev.left;
          const totalHeight = next.height - prev.height;
          const totalTop = next.top - prev.top;

          if (Math.abs(totalWidth) > 1) {
            progress = (rect.width - prev.width) / totalWidth;
          } else if (Math.abs(totalLeft) > 1) {
            progress = (rect.left - prev.left) / totalLeft;
          } else if (Math.abs(totalHeight) > 1) {
            progress = (rect.height - prev.height) / totalHeight;
          } else if (Math.abs(totalTop) > 1) {
            progress = (rect.top - prev.top) / totalTop;
          }

          progress = Math.min(1, Math.max(0, progress));

          // 控制栏跟随视频区域（而不是按宽高比收缩后的画面），
          // 这样退出全屏时抽屉加宽后的宽度也是动画终点，不会在
          // 动画结束的瞬间闪一下。原生视频窗口仍按画面适配框同步。
          const area = {
            x: prev.left + (next.left - prev.left) * progress,
            y: prev.top + (next.top - prev.top) * progress,
            width: prev.width + (next.width - prev.width) * progress,
            height: prev.height + (next.height - prev.height) * progress,
          };

          controls.style.width = `${area.width}px`;
          controls.style.transform = `translate(${
            area.x - controlsTo.left
          }px, ${area.y + area.height - controlsTo.top}px)`;
        }

        frameId = requestAnimationFrame(tick);
      };

      frameId = requestAnimationFrame(tick);

      return () => {
        animation.cancel();
        finalize();
        cancelAnimationFrame(frameId);
      };
    }

    // 控制栏/字幕面板：变化范围小，原生窗口采样 CSS 合成动画会落后几帧。
    // 这里由 JS 用同一个缓动直接计算每帧矩形并同步原生窗口，避免维度和
    // 终点不同步，结束时再强制对齐一次。
    flipAnimRef.current?.cancel();
    video.style.transformOrigin = "";
    if (flipFrameRef.current) cancelAnimationFrame(flipFrameRef.current);

    const duration = 250;
    const started = performance.now();

    const step = (now: number) => {
      const t = Math.min(1, (now - started) / duration);
      const progress = 1 - Math.pow(1 - t, 3);

      const area = {
        x: prev.left + (next.left - prev.left) * progress,
        y: prev.top + (next.top - prev.top) * progress,
        width: prev.width + (next.width - prev.width) * progress,
        height: prev.height + (next.height - prev.height) * progress,
      };
      void resizePlayer(fitToAspect(area, videoAspect)).catch(() => {});

      if (t < 1) {
        flipFrameRef.current = requestAnimationFrame(step);
      } else {
        flipFrameRef.current = null;
        syncVideoRect();
        // 最后再补一次，确保宽度和高度都落到终态。
        window.setTimeout(syncVideoRect, 80);
      }
    };

    flipFrameRef.current = requestAnimationFrame(step);

    return () => {
      if (flipFrameRef.current) {
        cancelAnimationFrame(flipFrameRef.current);
        flipFrameRef.current = null;
      }
    };
  }, [
    fullscreen,
    controlsVisible,
    subtitleMenuOpen,
    audioMenuOpen,
    audioOutputMenuOpen,
  ]);

  // 键盘快捷键
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      // 进度条是 range input：点击/拖动后即使还保留焦点，空格也应该
      // 继续作为播放/暂停快捷键，而不是被输入控件过滤掉。
      const isSeekInput =
        target instanceof HTMLInputElement &&
        target.type === "range" &&
        target.dataset.playerSeek === "true";
      if (
        (tag === "INPUT" && !isSeekInput) ||
        tag === "SELECT" ||
        tag === "TEXTAREA"
      ) {
        return;
      }

      if (
        event.key === "Escape" &&
        (subtitleMenuOpen || audioMenuOpen || audioOutputMenuOpen)
      ) {
        event.preventDefault();
        closeMenus();
      } else if (event.key === "Escape") {
        if (fullscreen) {
          void toggleFullscreen();
        } else {
          handleClose();
        }
      } else if (event.key === " ") {
        event.preventDefault();
        togglePlay();
        // 空格播放/暂停后立即收起控制栏和光标；鼠标移动会把光标重新唤出。
        if (fullscreen) {
          setSubtitleMenuOpen(false);
          setAudioMenuOpen(false);
          setAudioOutputMenuOpen(false);
          setControlsVisible(false);
          setCursorVisible(false);
        }
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        seekTo(Math.max(0, positionMs - 5000));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        seekTo(positionMs + 5000);
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });

  return (
    <>
      {!fullscreen && (
        <div
          className={`fixed inset-0 z-40 bg-black/60 transition-opacity duration-300 ${
            open && !closing ? "opacity-100" : "opacity-0"
          }`}
          onClick={handleClose}
        />
      )}

      <aside
        ref={drawerRef}
        onTransitionEnd={(event) => {
          // Tailwind v4 的 translate-x-* 走的是独立的 translate 属性。
          if (
            event.target === drawerRef.current &&
            (event.propertyName === "translate" ||
              event.propertyName === "transform")
          ) {
            setEntered(true);
          }
        }}
        className={`fixed right-0 top-0 z-50 flex h-full max-w-full flex-col bg-neutral-950 shadow-2xl transition-[translate,transform] duration-300 ease-out ${
          fullscreen
            ? "w-screen border-l-0"
            : // 窗口模式抽屉宽度跟随画面：80vh 宽正好让 16:9 视频高度为 45vh，
              // 视频满宽显示、没有左右黑边，同时给下方剧集列表留出空间。
              // 矮窗口下不再压缩抽屉：下限 640px 保证控制栏整行放得下，
              // 多出来的宽度由视频区域留黑边（画面居中）吸收。
              "w-[min(880px,76vw,max(640px,80vh))] border-l border-neutral-800"
        } ${open && !closing ? "translate-x-0" : "translate-x-full"}`}
      >
        <div
          className={`grid shrink-0 ${
            fullscreen ? "grid-rows-[0fr]" : "grid-rows-[1fr]"
          }`}
        >
          <div
            className={`overflow-hidden ${
              fullscreen ? "pointer-events-none" : ""
            }`}
          >
            <header className="flex items-center justify-between gap-4 border-b border-neutral-800 px-5 py-3">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-neutral-100">
                  {series.name}
                </div>
                <div className="truncate text-[11px] text-neutral-500">
                  {episode.filename}
                </div>
              </div>
              <button
                type="button"
                onClick={handleClose}
                className={iconButton}
                title="关闭播放器"
              >
                <X size={16} />
              </button>
            </header>
          </div>
        </div>

        <div
          ref={videoRef}
          onClick={() => {
            if (fullscreen) hideControls();
          }}
          className={`relative w-full bg-black ${
            fullscreen
              ? "min-h-0 flex-1"
              : // 窗口模式视频区域固定 45vh 高、宽度跟满抽屉。
                // 抽屉宽度不足 80vh 对应的 16:9 宽度时，原生窗口
                // 由 fitToAspect 居中收缩，左右留黑边，控制栏不再被挤压。
                "h-[45vh] shrink-0"
          }`}
        >
          {!error && (!playerState || starting) && (
            <div className="absolute bottom-2 right-3 flex items-center gap-2 rounded bg-black/60 px-2 py-1 text-[11px] text-neutral-400">
              <Loader2 size={12} className="animate-spin" />
              正在启动播放器…
            </div>
          )}
        </div>

        {error && (
          <div className="shrink-0 border-b border-red-900/60 bg-red-950/40 px-4 py-2 text-xs text-red-300">
            {error}
          </div>
        )}

        <div
          ref={controlsRef}
          onPointerEnter={() => setControlsHovered(true)}
          onPointerLeave={() => setControlsHovered(false)}
          className={`player-controls grid shrink-0 transition-[grid-template-rows] ease-out ${
            !controlsVisible ? "grid-rows-[0fr]" : "grid-rows-[1fr]"
          }`}
          style={{ transitionDuration: `${CONTROLS_HIDE_DURATION_MS}ms` }}
        >
          <div
            className={`overflow-hidden ${
              !controlsVisible ? "pointer-events-none" : ""
            }`}
          >
            <div
              className={`border-b border-neutral-800 bg-neutral-900/60 px-4 pb-3 pt-4 transition-opacity ease-out ${
                !controlsVisible ? "opacity-0" : "opacity-100"
              }`}
              style={{ transitionDuration: `${CONTROLS_HIDE_DURATION_MS}ms` }}
            >
              <div
                className={`grid ${
                  subtitleMenuOpen || audioMenuOpen || audioOutputMenuOpen
                    ? "grid-rows-[1fr]"
                    : "grid-rows-[0fr]"
                }`}
              >
                <div className="overflow-hidden">
                  {subtitleMenuOpen && (
                    <div className="mb-3 flex flex-wrap items-center gap-2 border-b border-neutral-800 pb-3">
                      <span className="mr-1 text-[10px] uppercase tracking-widest text-neutral-500">
                        字幕
                      </span>

                      {subtitleTracks.length === 0 ? (
                        <span className="text-xs text-neutral-500">
                          该视频没有字幕
                        </span>
                      ) : (
                        <>
                          <TrackChip
                            label="关闭字幕"
                            selected={!subtitleOn}
                            onClick={() => selectSubtitle(null)}
                          />

                          {subtitleTracks.map((track) => (
                            <TrackChip
                              key={track.id}
                              label={
                                track.title ||
                                track.lang ||
                                `字幕 ${track.id}`
                              }
                              selected={subtitleOn && track.id === subtitleId}
                              onClick={() => selectSubtitle(track.id)}
                            />
                          ))}
                        </>
                      )}

                      <button
                        type="button"
                        onClick={closeMenus}
                        className="ml-auto text-[11px] text-neutral-400 transition-colors hover:text-neutral-200"
                      >
                        收起
                      </button>

                      {hasSubtitles && (
                        <div className="mt-2 flex w-full flex-wrap items-center gap-2 border-t border-neutral-800 pt-2">
                          <span className="text-[10px] uppercase tracking-widest text-neutral-500">
                            字幕时间
                          </span>
                          <button
                            type="button"
                            title="字幕提前 0.1 秒"
                            aria-label="字幕提前 0.1 秒"
                            onClick={() => adjustSubtitleDelay(-100)}
                            className="flex w-7 items-center justify-center rounded bg-neutral-800 px-2 py-1 text-sm leading-none text-neutral-300 transition-colors hover:bg-neutral-700"
                          >
                            -
                          </button>
                          <span className="min-w-12 text-center text-xs tabular-nums text-neutral-200">
                            {subtitleDelayLabel}
                          </span>
                          <button
                            type="button"
                            title="字幕延后 0.1 秒"
                            aria-label="字幕延后 0.1 秒"
                            onClick={() => adjustSubtitleDelay(100)}
                            className="flex w-7 items-center justify-center rounded bg-neutral-800 px-2 py-1 text-sm leading-none text-neutral-300 transition-colors hover:bg-neutral-700"
                          >
                            +
                          </button>
                          <button
                            type="button"
                            onClick={resetSubtitleDelay}
                            className="text-[11px] text-neutral-400 transition-colors hover:text-neutral-200"
                          >
                            复位
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {audioMenuOpen && (
                    <div className="mb-3 flex flex-wrap items-center gap-2 border-b border-neutral-800 pb-3">
                      <span className="mr-1 text-[10px] uppercase tracking-widest text-neutral-500">
                        音轨
                      </span>

                      {audioTracks.length === 0 ? (
                        <span className="text-xs text-neutral-500">
                          该视频没有可切换的音轨
                        </span>
                      ) : (
                        audioTracks.map((track) => (
                          <TrackChip
                            key={track.id}
                            label={audioTrackLabel(track)}
                            selected={track.id === audioId}
                            onClick={() => selectAudio(track.id)}
                          />
                        ))
                      )}

                      <button
                        type="button"
                        onClick={closeMenus}
                        className="ml-auto text-[11px] text-neutral-400 transition-colors hover:text-neutral-200"
                      >
                        收起
                      </button>
                    </div>
                  )}

                  {audioOutputMenuOpen && (
                    <div className="mb-3 flex flex-wrap items-center gap-2 border-b border-neutral-800 pb-3">
                      <span className="mr-1 text-[10px] uppercase tracking-widest text-neutral-500">
                        音频输出
                      </span>

                      {outputDevices.length === 0 ? (
                        <span className="text-xs text-neutral-500">
                          没有检测到可用的音频输出设备
                        </span>
                      ) : (
                        outputDevices.map((device) => (
                          <TrackChip
                            key={device.id}
                            label={device.name}
                            selected={device.isDefault}
                            onClick={() => selectAudioDevice(device.id)}
                          />
                        ))
                      )}

                      <button
                        type="button"
                        onClick={closeMenus}
                        className="ml-auto text-[11px] text-neutral-400 transition-colors hover:text-neutral-200"
                      >
                        收起
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-3">
                <span className="w-14 text-right text-[11px] tabular-nums text-neutral-400">
                  {formatTime(positionMs)}
                </span>
                {/* flex 消除 input 的行盒（line-height 会把这一行撑高）。 */}
                <div
                  className="relative flex flex-1 items-center"
                  onPointerMove={showSeekPreview}
                  onPointerLeave={hideSeekPreview}
                >
                  {seekPreviewHover && (
                    <div
                      className="pointer-events-none absolute z-20 -translate-x-1/2 rounded bg-black/80 px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-white shadow-lg"
                      style={{
                        left: `${seekPreviewHover.timeRatio * 100}%`,
                        bottom: "calc(100% + 2px)",
                      }}
                    >
                      {formatTime(seekPreviewHover.position)}
                    </div>
                  )}
                  <input
                    type="range"
                    data-player-seek="true"
                    min={0}
                    max={Math.max(1, durationMs)}
                    value={Math.min(positionMs, Math.max(1, durationMs))}
                    onChange={(event) =>
                      setSeekPreview(Number(event.target.value))
                    }
                    onPointerUp={(event) => {
                      commitSeek();
                      // 点击/拖动后把焦点还给播放器，避免空格键在进度条上
                      // 留下焦点框，也避免焦点继续被 range input 吃掉。
                      event.currentTarget.blur();
                    }}
                    onPointerCancel={(event) => event.currentTarget.blur()}
                    onKeyUp={commitSeek}
                    disabled={!playerState || durationMs <= 0}
                    className="h-1 w-full cursor-pointer accent-indigo-500 disabled:cursor-not-allowed"
                  />
                </div>
                <span className="w-14 text-[11px] tabular-nums text-neutral-500">
                  {formatTime(durationMs)}
                </span>
              </div>

              <div className="mt-3 flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => previous && onSelectEpisode(previous)}
                  disabled={!previous}
                  className={iconButton}
                  title="上一集"
                >
                  <SkipBack size={16} />
                </button>

                <button
                  type="button"
                  onClick={togglePlay}
                  disabled={!playerState}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
                  title={paused ? "播放" : "暂停"}
                >
                  {paused ? (
                    <Play size={18} fill="currentColor" />
                  ) : (
                    <Pause size={18} fill="currentColor" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => next && onSelectEpisode(next)}
                  disabled={!next}
                  className={iconButton}
                  title="下一集"
                >
                  <SkipForward size={16} />
                </button>

                <label
                  title="当前集播放结束后自动播放下一集；最后一集播放完会停止"
                  className="ml-1 flex shrink-0 cursor-pointer select-none items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 py-1 text-[11px] text-neutral-400 transition-colors hover:bg-neutral-800 hover:text-neutral-200"
                >
                  <input
                    type="checkbox"
                    checked={autoPlayNext}
                    onChange={(event) => setAutoPlayNext(event.target.checked)}
                    className="h-3.5 w-3.5 accent-indigo-500"
                    aria-label="自动连播"
                  />
                  自动连播
                </label>

                <div className="mx-2 h-5 w-px bg-neutral-800" />

                <button
                  type="button"
                  onClick={toggleMute}
                  disabled={!playerState}
                  className={iconButton}
                  title={muted ? "取消静音" : "静音"}
                >
                  {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
                </button>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={muted ? 0 : Math.round(volume)}
                  onChange={(event) =>
                    changeVolume(Number(event.target.value))
                  }
                  onPointerUp={commitSystemVolume}
                  onPointerCancel={commitSystemVolume}
                  onKeyUp={commitSystemVolume}
                  disabled={!playerState}
                  className="h-1 w-20 cursor-pointer accent-indigo-500 disabled:cursor-not-allowed"
                  title="系统音量"
                />
                <span className="w-8 text-[11px] tabular-nums text-neutral-500">
                  {Math.round(muted ? 0 : volume)}
                </span>

                <div className="ml-auto flex items-center gap-1.5">
                  <select
                    value={playerState?.speed ?? 1}
                    onChange={(event) =>
                      changeSpeed(Number(event.target.value))
                    }
                    disabled={!playerState}
                    className="rounded-md border border-neutral-800 bg-neutral-950 px-1.5 py-1 text-[11px] text-neutral-300 focus:border-indigo-500/60 focus:outline-none disabled:opacity-40"
                    title="播放速度"
                  >
                    {SPEED_OPTIONS.map((speed) => (
                      <option key={speed} value={speed}>
                        {speed}×
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    onClick={toggleAudioMenu}
                    disabled={!playerState || !hasAudio}
                    className={`${iconButton} ${
                      audioMenuOpen
                        ? "bg-neutral-800 text-white"
                        : ""
                    }`}
                    title={
                      hasAudio
                        ? `音轨（当前：${audioLabel ?? "未知"}）`
                        : "音轨"
                    }
                  >
                    <AudioLines size={16} />
                  </button>

                  <button
                    type="button"
                    onClick={toggleAudioOutputMenu}
                    disabled={!playerState || outputDevices.length === 0}
                    className={`${iconButton} ${
                      audioOutputMenuOpen
                        ? "bg-neutral-800 text-white"
                        : ""
                    }`}
                    title={
                      outputDevices.length > 0
                        ? `系统音频输出（当前：${audioOutputLabel}）`
                        : "系统音频输出"
                    }
                  >
                    <Speaker size={16} />
                  </button>

                  <button
                    type="button"
                    onClick={toggleSubtitleMenu}
                    disabled={!playerState}
                    className={`${iconButton} ${
                      subtitleMenuOpen
                        ? "bg-neutral-800 text-white"
                        : subtitleOn
                          ? "text-indigo-400 hover:text-indigo-300"
                          : ""
                    }`}
                    title={
                      hasSubtitles
                        ? `字幕（当前：${subtitleOn ? subtitleLabel ?? "开启" : "关闭"}）`
                        : "字幕"
                    }
                  >
                    {subtitleOn ? <Captions size={16} /> : <CaptionsOff size={16} />}
                  </button>

                  <button
                    type="button"
                    onClick={() => void toggleFullscreen()}
                    className={iconButton}
                    title={fullscreen ? "退出全屏" : "全屏"}
                  >
                    {fullscreen ? (
                      <Minimize2 size={16} />
                    ) : (
                      <Maximize2 size={16} />
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        {!fullscreen && (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="px-4 pb-1 pt-3 text-[10px] uppercase tracking-widest text-neutral-600">
              剧集 · {episodes.length}
            </div>

            {episodes.map((item, index) => {
            const active = item.id === episode.id;
            const url = thumbnailUrl(dataRoot, item.thumbnailKey);

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectEpisode(item)}
                className={`flex w-full items-center gap-3 border-b border-neutral-900 px-4 py-2 text-left transition-colors ${
                  active
                    ? "bg-indigo-500/10 text-neutral-100"
                    : "text-neutral-400 hover:bg-neutral-900 hover:text-neutral-200"
                }`}
              >
                <span className="w-7 shrink-0 text-right text-[11px] tabular-nums text-neutral-600">
                  {index + 1}
                </span>

                <div className="h-9 w-16 shrink-0 overflow-hidden rounded bg-neutral-800">
                  {url ? (
                    <img
                      src={url}
                      alt=""
                      loading="lazy"
                      className="h-full w-full object-cover"
                    />
                  ) : null}
                </div>

                <span className="min-w-0 flex-1 truncate text-xs">
                  {item.filename}
                </span>

                <span className="shrink-0 text-[11px] tabular-nums text-neutral-600">
                  {formatTime(item.durationMs ?? 0)}
                </span>
              </button>
            );
            })}
          </div>
        )}
      </aside>
      {!nativePreviewReady &&
        seekPreviewHover &&
        createPortal(
          <div
            className="pointer-events-none fixed z-[90] w-32"
            style={{
              left: seekPreviewHover.left,
              // 原生预览窗口不可用时的兜底：同样放在进度条上方，
              // 卡片高 72px（w-32 + aspect-video），底边留 8px 间距。
              top: Math.max(8, seekPreviewHover.barTop - 80),
            }}
          >
            <div className="flex aspect-video w-full items-center justify-center overflow-hidden rounded-lg border border-neutral-700 bg-neutral-950 shadow-2xl">
              {seekPreviewHover.image ? (
                <img
                  src={seekPreviewHover.image}
                  alt=""
                  className="h-full w-full object-cover"
                />
              ) : seekPreviewHover.loading ? (
                <Loader2 size={16} className="animate-spin text-neutral-500" />
              ) : (
                <span className="text-[10px] text-neutral-500">无法预览</span>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
