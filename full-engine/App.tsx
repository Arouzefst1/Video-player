import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import type { Update } from '@tauri-apps/plugin-updater';
import { Upload, FileVideo, AlertCircle, Library, FolderPlus, ChevronRight, RefreshCw, Share2, Settings } from 'lucide-react';
import { isTypingTarget } from './utils';
import VideoPlayer from './components/VideoPlayer';
import VideoLibrary from './components/VideoLibrary';
import ShareModal from './components/ShareModal';
import DownloadsPanel from './components/DownloadsPanel';
import SettingsModal from './components/SettingsModal';
import { useSettings } from './settings';
import { mpvStop, getMpvState } from './mpv';
import {
  srtToVtt,
  extractVideoThumbnail,
  getVideoDuration,
  videoStore,
  VideoMeta,
  videoOrderStore,
  loadVideoProgress,
  saveVideoProgress,
} from './utils';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VIDEO_EXT_LIST = ['mp4','webm','mkv','avi','mov','wmv','flv','ogv','ogg','m4v','3gp','3g2','ts','mts','m2ts','vob','mpg','mpeg'];
const AUDIO_EXT_LIST = ['mp3','m4a','aac','wav','flac','opus','oga','weba','wma','mka','aiff','aif'];
const MEDIA_EXT_LIST = [...VIDEO_EXT_LIST, ...AUDIO_EXT_LIST];

// Accepts both video and audio (the <video> element plays audio files too).
const MEDIA_EXTENSIONS = new Set(MEDIA_EXT_LIST.map(e => '.' + e));

function isVideoPath(p: string): boolean {
  const ext = '.' + p.split('.').pop()?.toLowerCase();
  return MEDIA_EXTENSIONS.has(ext);
}

function isAudioPath(p: string): boolean {
  const ext = p.split('.').pop()?.toLowerCase() ?? '';
  return AUDIO_EXT_LIST.includes(ext);
}

function typeFromPath(p: string): string {
  const ext = p.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska',
    avi: 'video/x-msvideo', mov: 'video/quicktime', wmv: 'video/x-ms-wmv',
    flv: 'video/x-flv', ogv: 'video/ogg', ogg: 'video/ogg',
    m4v: 'video/mp4', '3gp': 'video/3gpp', '3g2': 'video/3gpp2',
    ts: 'video/mp2t', mts: 'video/mp2t', m2ts: 'video/mp2t',
    vob: 'video/mpeg', mpg: 'video/mpeg', mpeg: 'video/mpeg',
    // Audio
    mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
    flac: 'audio/flac', opus: 'audio/opus', oga: 'audio/ogg', weba: 'audio/webm',
    wma: 'audio/x-ms-wma', mka: 'audio/x-matroska', aiff: 'audio/aiff', aif: 'audio/aiff',
  };
  return map[ext] ?? 'video/mp4';
}

/** Convert a native file-system path to a URL playable by the <video> element via Tauri's asset protocol. */
async function toPlaybackUrl(filePath: string): Promise<string> {
  const { convertFileSrc } = await import('@tauri-apps/api/core');
  return convertFileSrc(filePath);
}

const genId = () => Math.random().toString(36).substr(2, 9);

interface PlaylistItem {
  id: string;
  src: string;
  /** Native path OR a stream URL — the mpv engine loads this directly. */
  path: string;
  name: string;
  subtitleSrc?: string;
  thumbnail?: string;
}

/** Downloads survive a page reload — the transfers themselves live in the backend. */
const STORAGE_DOWNLOADS = 'prevplayer_downloads_v1';

interface DlItem {
  id: string;        // download id (Rust control key)
  libId: string;     // stable library id (for hand-off / resume)
  name: string;
  url: string;
  dest: string;
  bytes: number;
  total: number;
  speed: number;     // bytes/sec, live
  status: 'downloading' | 'paused' | 'done' | 'error';
  group?: string;    // folder-share group id
}

const STORAGE_LAST_VIDEO = 'prevplayer_last_video';

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

function App() {
  const [playlist, setPlaylist] = useState<PlaylistItem[]>([]);
  const [currentIndex, setCurrentIndex] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [videoLibrary, setVideoLibrary] = useState<VideoMeta[]>([]);
  const [showLibrary, setShowLibrary] = useState(false);
  const [lastVideo, setLastVideo] = useState<VideoMeta | null>(null);
  const [shouldAutoPlay, setShouldAutoPlay] = useState(true);
  const [isPlaylistLooping, setIsPlaylistLooping] = useState(false);
  // Live mirrors of the queue state. playNext/playPrev/jumpTo are invoked from a
  // ref held inside the player, so they can't rely on render-time closures.
  const playlistRef = useRef<PlaylistItem[]>([]);
  const currentIndexRef = useRef(0);
  const isPlaylistLoopingRef = useRef(false);
  const [updateBanner, setUpdateBanner] = useState<{ version: string; notes?: string } | null>(null);
  const [updateStatus, setUpdateStatus] = useState<'idle' | 'downloading' | 'installing' | 'error'>('idle');
  const [updateProgress, setUpdateProgress] = useState(0); // 0–100, –1 = indeterminate
  const [appVersion, setAppVersion] = useState('');
  const [manualCheck, setManualCheck] = useState<'idle' | 'checking' | 'uptodate' | 'error'>('idle');
  const updateRef = useRef<Update | null>(null);
  const isFullscreenRef = useRef(false);
  const playerWrapperRef = useRef<HTMLDivElement>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);

  // --- Settings ---
  const [settings, updateSettings] = useSettings();
  const [showSettings, setShowSettings] = useState(false);
  // Ref mirror so callbacks read the latest settings without being in their deps.
  const settingsRef = useRef(settings);
  useEffect(() => { settingsRef.current = settings; }, [settings]);

  // Ref mirror of the library so add-handlers can reorder from the freshest list
  // without depending on (and re-creating themselves for) every library change.
  const videoLibraryRef = useRef<VideoMeta[]>([]);
  useEffect(() => { videoLibraryRef.current = videoLibrary; }, [videoLibrary]);

  // Merge freshly-added metas into the library and float every "touched" id
  // (newly added OR re-selected existing) to the very top — #1 first-selected.
  // Also persists the new order so the library panel shows the same top-first order.
  const promoteToTop = useCallback((newMetas: VideoMeta[], touchedIds: string[]) => {
    const base = videoLibraryRef.current;
    const merged = [...newMetas, ...base.filter(v => !newMetas.some(n => n.id === v.id))];
    const touched = new Set(touchedIds);
    const promoted = touchedIds
      .map(id => merged.find(v => v.id === id))
      .filter((v): v is VideoMeta => !!v);
    const rest = merged.filter(v => !touched.has(v.id));
    const next = [...promoted, ...rest];
    videoLibraryRef.current = next;
    setVideoLibrary(next);
    videoOrderStore.setOrder(next.map(v => v.id));
  }, []);

  // Id of the currently-playing clip — so we can persist its resume position from
  // outside the player (e.g. when leaving to the home screen or on a reload).
  const currentVideoIdRef = useRef<string | null>(null);
  useEffect(() => { currentVideoIdRef.current = playlist[currentIndex]?.id ?? null; }, [playlist, currentIndex]);

  // Stop the native mpv engine — but SAVE the resume position first (reading it
  // straight from the live engine state), so leaving the player never loses your
  // place. `stop` unloads the file, which would otherwise reset the position to 0.
  const stopEngine = useCallback(() => {
    const s = getMpvState();
    const id = currentVideoIdRef.current;
    if (id && s.currentTime > 0 && s.duration > 0) {
      saveVideoProgress(id, s.currentTime, s.duration);
    }
    mpvStop().catch(() => {});
  }, []);

  // Keep the most recently *watched* video at the top of the library (most-recent
  // first), the same way newly-added ones bubble up. Fires whenever the current
  // clip changes; skips transient stream items that aren't in the library.
  const lastPromotedIdRef = useRef<string | null>(null);
  useEffect(() => {
    const id = playlist[currentIndex]?.id;
    if (!id || id === lastPromotedIdRef.current) return;
    if (!videoLibraryRef.current.some(v => v.id === id)) return;
    lastPromotedIdRef.current = id;
    promoteToTop([], [id]);
  }, [playlist, currentIndex, promoteToTop]);

  // --- Sharing ---
  const [shareOpen, setShareOpen] = useState(false);
  const [shareTarget, setShareTarget] = useState<{ path: string; name: string } | null>(null);
  const [folderTarget, setFolderTarget] = useState<{ files: { path: string; name: string }[]; name: string } | null>(null);
  const [shareInitialLink, setShareInitialLink] = useState<string | null>(null);
  // App-level PARALLEL download manager. Every received file downloads at once and
  // is tracked here so a persistent panel can show it anywhere (home/library/player)
  // and it survives navigating away. Each item has its own speed sampler.
  // Restored from storage so the panel survives a page reload — a stray Ctrl+R used
  // to wipe every transfer from view while it carried on in the backend. Anything
  // that was mid-flight comes back as PAUSED: if its Rust task is still running, the
  // next progress event flips it back to downloading by itself; if the app was
  // actually restarted, the item is one click from resuming (the backend picks up
  // from the partial file over HTTP Range).
  const [downloads, setDownloads] = useState<DlItem[]>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_DOWNLOADS);
      if (!raw) return [];
      const saved = JSON.parse(raw) as DlItem[];
      if (!Array.isArray(saved)) return [];
      return saved.map(d => (d.status === 'downloading' ? { ...d, status: 'paused' as const, speed: 0 } : d));
    } catch { return []; }
  });
  const downloadsRef = useRef<DlItem[]>([]);
  useEffect(() => { downloadsRef.current = downloads; }, [downloads]);
  useEffect(() => {
    try { localStorage.setItem(STORAGE_DOWNLOADS, JSON.stringify(downloads)); } catch {}
  }, [downloads]);
  const dlSpeedRef = useRef<Map<string, { t: number; b: number }>>(new Map());
  // Folder-share groups awaiting an "import as folder?" prompt once all parts finish.
  const dlGroupsRef = useRef<Map<string, { name: string; libIds: string[]; total: number }>>(new Map());
  const [toast, setToast] = useState<{ msg: string; action?: { label: string; run: () => void } } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = useCallback((msg: string, action?: { label: string; run: () => void }) => {
    setToast({ msg, action });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), action ? 6000 : 2500);
  }, []);
  const openReceive = useCallback(() => { setShareTarget(null); setFolderTarget(null); setShareInitialLink(null); setShareOpen(true); }, []);
  const shareVideo = useCallback((v: VideoMeta) => { setFolderTarget(null); setShareTarget({ path: v.path, name: v.name }); setShareOpen(true); }, []);
  const hasInLibrary = useCallback((name: string) => videoLibrary.some(v => v.name === name), [videoLibrary]);

  // Auto-expire old GitHub shares on launch so nothing lingers in the cloud.
  useEffect(() => { import('./share').then(m => m.cleanupExpiredShares().catch(() => {})); }, []);

  // ---------------------------------------------------------------------------
  // Silent updates
  //
  // Fixes shouldn't cost the user a dialog: an update found by the launch check is
  // downloaded and installed in the background, then the app restarts into it. The
  // one hard rule is that it must never interrupt playback — so it only runs while
  // nothing is loaded (the home screen, which is also where you are at launch). If
  // a video is open the install waits for the app to go idle, and failing that the
  // next launch picks it up again. A manual check still shows the dialog, since
  // that one the user asked for.
  const pendingSilentUpdateRef = useRef(false);
  const silentInstallRef = useRef(false);

  const installUpdateSilently = useCallback(async () => {
    const update = updateRef.current;
    if (!update || silentInstallRef.current) return;
    silentInstallRef.current = true;
    try {
      console.info(`[updater] installing v${update.version} in the background`);
      showToast(`Updating to v${update.version} — restarting…`);
      await update.downloadAndInstall();
      const { relaunch } = await import('@tauri-apps/plugin-process');
      await relaunch();
    } catch (e) {
      // Don't let a failed silent install swallow the update — fall back to the
      // dialog so it can still be applied by hand.
      console.warn('[updater] background install failed:', e);
      silentInstallRef.current = false;
      setUpdateBanner({ version: update.version, notes: update.body });
    }
  }, [showToast]);

  // Ask the Tauri updater whether a newer (signed) release exists; show the dialog if so.
  // Shared by the startup auto-check and the manual "Check for updates" button — so a user
  // who clicked "Later" can re-trigger it anytime. The updater fetches latest.json from the
  // GitHub endpoint and verifies its signature against the bundled public key. When found,
  // the dialog's "Update Now" downloads + installs + relaunches (no manual installer).
  const runUpdateCheck = useCallback(async (manual: boolean): Promise<'found' | 'none' | 'failed'> => {
    if (manual) setManualCheck('checking');
    try {
      const { check } = await import('@tauri-apps/plugin-updater');
      const update = await check();
      if (update) {
        console.info(`[updater] update available: v${update.version}`);
        updateRef.current = update;
        setUpdateStatus('idle');
        setUpdateProgress(0);
        if (manual) {
          setUpdateBanner({ version: update.version, notes: update.body });
          setManualCheck('idle');
          // The update dialog sits below the settings modal, so get out of its way.
          setShowSettings(false);
        } else if (playlistRef.current.length === 0) {
          installUpdateSilently();
        } else {
          // Mid-video: hold it until the player is idle again.
          pendingSilentUpdateRef.current = true;
        }
        return 'found';
      }
      console.info('[updater] already on the latest version');
      if (manual) {
        setManualCheck('uptodate');
        setTimeout(() => setManualCheck('idle'), 3000);
      }
      return 'none';
    } catch (e) {
      // Offline, manifest not published yet, or running in a plain browser. Logged
      // rather than swallowed — a silent catch is why a broken check looked identical
      // to "no update available".
      console.warn('[updater] check failed:', e);
      if (manual) {
        setManualCheck('error');
        setTimeout(() => setManualCheck('idle'), 3000);
      }
      return 'failed';
    }
  }, [installUpdateSilently]);

  // An update held back because a video was open — apply it the moment the player
  // goes idle (closing the video / going home), not while something is playing.
  useEffect(() => {
    if (playlist.length > 0 || !pendingSilentUpdateRef.current) return;
    pendingSilentUpdateRef.current = false;
    installUpdateSilently();
  }, [playlist.length, installUpdateSilently]);

  useEffect(() => {
    // Grab the running version for display, then auto-check shortly after launch.
    (async () => {
      try {
        const { getVersion } = await import('@tauri-apps/api/app');
        setAppVersion(await getVersion());
      } catch {}
    })();

    // Only auto-check at launch when the user hasn't turned it off.
    if (!settingsRef.current.autoCheckUpdates) return;

    // The first attempt lands 4s in, when the network stack may still be coming up
    // after a cold boot — and a single silent attempt is indistinguishable from the
    // feature being dead. Retry with a backoff, and stop the moment one lands.
    const delays = [4000, 20000, 60000];
    let attempt = 0;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (cancelled) return;
      const result = await runUpdateCheck(false);
      if (cancelled || result !== 'failed') return;
      attempt += 1;
      if (attempt < delays.length) timer = setTimeout(tick, delays[attempt]);
      else console.warn('[updater] giving up on the launch check for this session');
    };
    timer = setTimeout(tick, delays[0]);
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [runUpdateCheck]);

  // ---------------------------------------------------------------------------
  // Boot: load library from IndexedDB, handle initial files from CLI args
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const boot = async () => {
      // Load persisted library
      let metas: VideoMeta[] = [];
      try {
        metas = await videoStore.getAllMeta();
        setVideoLibrary(metas);
      } catch {}

      // Backfill real file sizes for older entries saved with size 0. `stat` reads
      // only the file's metadata (the size), so this never copies the file or uses
      // extra storage. Runs in the background and updates the UI as it resolves.
      const needSize = metas.filter(m => !m.size);
      if (needSize.length > 0) {
        (async () => {
          try {
            const { stat } = await import('@tauri-apps/plugin-fs');
            for (const m of needSize) {
              try {
                const size = (await stat(m.path)).size;
                if (size && size !== m.size) {
                  await videoStore.updateMeta(m.id, { size });
                  setVideoLibrary(prev => prev.map(v => (v.id === m.id ? { ...v, size } : v)));
                }
              } catch {}
            }
          } catch {}
        })();
      }

      // Restore last-played video reference
      const lastRaw = localStorage.getItem(STORAGE_LAST_VIDEO);
      if (lastRaw) {
        try {
          const last: VideoMeta = JSON.parse(lastRaw);
          if (metas.some(v => v.id === last.id)) setLastVideo(last);
          else localStorage.removeItem(STORAGE_LAST_VIDEO);
        } catch { localStorage.removeItem(STORAGE_LAST_VIDEO); }
      }

      // Check for files passed on the command line (file-association double-click)
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const paths = await invoke<string[]>('get_initial_files');
        if (paths.length > 0) handleFilePaths(paths);
      } catch {}

      // Listen for files forwarded from a second-instance launch
      try {
        const { listen } = await import('@tauri-apps/api/event');
        listen<string[]>('open-files', event => {
          if (event.payload?.length) handleFilePaths(event.payload);
        });
      } catch {}

      // Tauri window-level drag-drop: provides native file paths (unlike HTML drop which gives no path)
      try {
        const { getCurrentWebview } = await import('@tauri-apps/api/webview');
        getCurrentWebview().onDragDropEvent(event => {
          const p = event.payload as any;
          if (p.type === 'enter' || p.type === 'over') {
            setIsDragging(true);
          } else if (p.type === 'drop') {
            setIsDragging(false);
            const dropped: string[] = p.paths ?? [];
            const videos = dropped.filter(isVideoPath);
            if (videos.length) handleFilePaths(videos);
          } else {
            // 'leave' / cancelled
            setIsDragging(false);
          }
        });
      } catch {}
    };

    boot();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Disable the WebView's default browser context menu app-wide so right-click
  // never shows browser options (gives a native-app feel) — except inside text
  // fields, where the native menu is kept so right-click copy/paste still works.
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const el = (e.target as HTMLElement | null)?.closest('input, textarea, [contenteditable]') as HTMLElement | null;
      const isTextField =
        !!el &&
        (el.tagName === 'TEXTAREA' ||
          el.isContentEditable ||
          (el.tagName === 'INPUT' && (el as HTMLInputElement).type !== 'range'));
      if (!isTextField) e.preventDefault();
    };
    document.addEventListener('contextmenu', onContextMenu);
    return () => document.removeEventListener('contextmenu', onContextMenu);
  }, []);

  // Save last-played video whenever the current playlist item changes
  useEffect(() => {
    if (playlist.length > 0 && playlist[currentIndex]) {
      const libraryEntry = videoLibrary.find(v => v.id === playlist[currentIndex].id);
      if (libraryEntry) {
        setLastVideo(libraryEntry);
        localStorage.setItem(STORAGE_LAST_VIDEO, JSON.stringify(libraryEntry));
      }
    }
  }, [playlist, currentIndex, videoLibrary]);

  // ---------------------------------------------------------------------------
  // Background metadata extraction (thumbnail + duration)
  // Runs sequentially off the critical path; thumbnails fill in after playback starts.
  // ---------------------------------------------------------------------------
  const metaQueueRef = useRef<Promise<void>>(Promise.resolve());

  const enqueueMetaExtraction = useCallback((items: { path: string; id: string }[]) => {
    if (items.length === 0) return;
    metaQueueRef.current = metaQueueRef.current.then(async () => {
      const { convertFileSrc } = await import('@tauri-apps/api/core');
      const { stat } = await import('@tauri-apps/plugin-fs');
      for (const { path, id } of items) {
        const fileUrl = convertFileSrc(path);
        let thumbnail: string | undefined;
        let duration: number | undefined;
        let size: number | undefined;
        try { thumbnail = await extractVideoThumbnail(fileUrl); } catch {}
        try { duration = await getVideoDuration(fileUrl); } catch {}
        // Real file size straight from the file-system metadata — reads the size
        // only, never the bytes, so it does NOT copy the file / use extra storage.
        try { size = (await stat(path)).size; } catch {}
        const patch = {
          ...(thumbnail ? { thumbnail } : {}),
          ...(duration !== undefined ? { duration } : {}),
          ...(size !== undefined ? { size } : {}),
        };
        if (Object.keys(patch).length > 0) {
          try { await videoStore.updateMeta(id, patch); } catch {}
          setVideoLibrary(prev => prev.map(v => (v.id === id ? { ...v, ...patch } : v)));
        }
      }
    });
  }, []);

  // ---------------------------------------------------------------------------
  // Core: add file paths to the library and build a playlist for immediate playback
  // ---------------------------------------------------------------------------
  const handleFilePaths = useCallback(async (paths: string[]) => {
    // A prevplayer:// deep-link (from clicking a share link) arrives here as an
    // "argument" — route it to the receive flow instead of treating it as a file.
    const link = paths.find(p => typeof p === 'string' && p.trim().toLowerCase().startsWith('prevplayer://'));
    if (link) { setShareTarget(null); setFolderTarget(null); setShareInitialLink(link.trim()); setShareOpen(true); return; }

    const videoPaths = paths.filter(isVideoPath);
    if (videoPaths.length === 0) { setError('No playable video files found.'); return; }
    setError(null);

    const { convertFileSrc } = await import('@tauri-apps/api/core');

    // Deduplicate against existing library (by path)
    const allMetas = await videoStore.getAllMeta();
    const byPath = new Map(allMetas.map(m => [m.path, m]));
    const seenInBatch = new Map<string, string>(); // path -> id

    const playlistItems: PlaylistItem[] = [];
    const newMetas: VideoMeta[] = [];

    for (const p of videoPaths) {
      const existing = byPath.get(p);
      if (existing) {
        playlistItems.push({ id: existing.id, src: convertFileSrc(p), path: p, name: existing.name, thumbnail: existing.thumbnail });
        continue;
      }
      // Dedupe within this batch
      let id = seenInBatch.get(p);
      if (!id) { id = genId(); seenInBatch.set(p, id); }
      const name = p.replace(/\\/g, '/').split('/').pop() ?? p;
      const meta: VideoMeta = { id, name, path: p, size: 0, addedAt: Date.now(), type: typeFromPath(p) };
      newMetas.push(meta);
      playlistItems.push({ id, src: convertFileSrc(p), path: p, name });
    }

    // Instant playback — no waiting on any storage. Close the library so the
    // player is visible (this flow can be triggered from inside the library via
    // "Play videos when added").
    setPlaylist(playlistItems);
    setCurrentIndex(0);
    setShouldAutoPlay(true);
    setShowLibrary(false);

    // Selected several files at once → play them in order + offer to save as a folder.
    if (playlistItems.length > 1) {
      const batchIds = playlistItems.map(pi => pi.id);
      showToast(`Playing ${playlistItems.length} videos in order`, {
        label: 'Save as folder',
        run: () => saveIdsAsFolderRef.current(batchIds),
      });
    }

    if (newMetas.length > 0) {
      // Persist metadata (path only — no blob) to IndexedDB
      for (const meta of newMetas) {
        try {
          await videoStore.save({ id: meta.id, name: meta.name, path: meta.path, size: 0, addedAt: meta.addedAt, type: meta.type });
        } catch {}
      }
      // Background: extract thumbnail + duration
      enqueueMetaExtraction(newMetas.map(m => ({ path: m.path, id: m.id })));
    }

    // Show new videos AND bubble every selected file (new or already-owned) to the
    // top of the library, so opening from Explorer always lands it at #1.
    const touchedIds = Array.from(new Set(playlistItems.map(pi => pi.id)));
    promoteToTop(newMetas, touchedIds);
  }, [enqueueMetaExtraction, showToast, promoteToTop]);

  // Add paths to library only (no auto-play), used from the library panel
  const handleAddToLibraryOnly = useCallback(async (paths: string[]): Promise<string[]> => {
    const videoPaths = paths.filter(isVideoPath);
    if (videoPaths.length === 0) return [];

    const allMetas = await videoStore.getAllMeta();
    const byPath = new Map(allMetas.map(m => [m.path, m]));
    const newMetas: VideoMeta[] = [];
    const touchedIds: string[] = []; // existing + new, in selection order

    for (const p of videoPaths) {
      const existing = byPath.get(p);
      if (existing) { touchedIds.push(existing.id); continue; }
      const id = genId();
      const name = p.replace(/\\/g, '/').split('/').pop() ?? p;
      newMetas.push({ id, name, path: p, size: 0, addedAt: Date.now(), type: typeFromPath(p) });
      touchedIds.push(id);
    }

    if (newMetas.length > 0) {
      for (const m of newMetas) {
        try { await videoStore.save({ ...m }); } catch {}
      }
      enqueueMetaExtraction(newMetas.map(m => ({ path: m.path, id: m.id })));
    }

    // New videos appear — and re-selected ones bubble up — at the top of the library.
    promoteToTop(newMetas, Array.from(new Set(touchedIds)));
    return touchedIds;
  }, [enqueueMetaExtraction, promoteToTop]);

  // Import a whole folder: use Tauri's native folder dialog + FS to list video files
  const handleAddFolderFromPC = useCallback(async () => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const folderPath = await open({ directory: true, multiple: false, title: 'Select Folder to Import' });
    if (!folderPath || typeof folderPath !== 'string') return;

    let entries: any[] = [];
    try {
      const { readDir } = await import('@tauri-apps/plugin-fs');
      entries = await readDir(folderPath);
    } catch {
      setError('Could not read folder contents.');
      return;
    }

    const sep = folderPath.includes('/') ? '/' : '\\';
    const videoPaths = entries
      .filter((e: any) => !e.isDirectory && e.name && isVideoPath(e.name))
      .map((e: any) => e.path ?? `${folderPath}${sep}${e.name}`)
      .sort((a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

    if (videoPaths.length === 0) { setError('No playable video files found in this folder.'); return; }
    setError(null);

    const folderName = folderPath.replace(/\\/g, '/').split('/').pop() ?? 'Imported Folder';

    await handleAddToLibraryOnly(videoPaths);

    // Create a folder entry in the library with the real folder name
    const { folderStore } = await import('./utils');
    const allMetas = await videoStore.getAllMeta();
    const byPath = new Map(allMetas.map(m => [m.path, m]));
    const videoIds = videoPaths.map(p => byPath.get(p)?.id).filter(Boolean) as string[];
    if (videoIds.length) {
      folderStore.save({ id: genId(), name: folderName, videoIds, createdAt: Date.now() });
    }

    setVideoLibrary(prev => [...prev]);
  }, [handleAddToLibraryOnly]);

  // Open native file-picker and add selected videos to library (no auto-play)
  const handleAddFilesViaDialog = useCallback(async () => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const result = await open({
      multiple: true,
      filters: [
        { name: 'Media Files', extensions: MEDIA_EXT_LIST },
        { name: 'Video Files', extensions: VIDEO_EXT_LIST },
        { name: 'Audio Files', extensions: AUDIO_EXT_LIST },
      ],
      title: 'Add Media Files',
    });
    if (!result) return;
    const paths = Array.isArray(result) ? result : [result];
    // "Play videos when added" setting: hand off to the play flow (adds + plays),
    // otherwise just add them to the library (still floated to the top).
    if (settingsRef.current.playOnAdd) {
      await handleFilePaths(paths as string[]);
    } else {
      await handleAddToLibraryOnly(paths as string[]);
    }
  }, [handleAddToLibraryOnly, handleFilePaths]);

  // Open native file-picker, play selected files immediately
  const handleOpenFilesViaDialog = useCallback(async () => {
    const wasFullscreen = !!document.fullscreenElement;
    if (wasFullscreen) { try { await document.exitFullscreen(); } catch {} }

    const { open } = await import('@tauri-apps/plugin-dialog');
    const result = await open({
      multiple: true,
      filters: [
        { name: 'Media Files', extensions: MEDIA_EXT_LIST },
        { name: 'Video Files', extensions: VIDEO_EXT_LIST },
        { name: 'Audio Files', extensions: AUDIO_EXT_LIST },
      ],
      title: 'Open Media Files',
    });

    if (result) {
      const paths = Array.isArray(result) ? result : [result];
      await handleFilePaths(paths as string[]);
    }

    // Restore fullscreen after dialog closes
    if (wasFullscreen && playerWrapperRef.current && !document.fullscreenElement) {
      setTimeout(() => playerWrapperRef.current?.requestFullscreen().catch(() => {}), 100);
    }
  }, [handleFilePaths]);

  // Add files to a specific folder via dialog
  const handleAddToFolder = useCallback(async (folderId: string) => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const result = await open({
      multiple: true,
      filters: [
        { name: 'Media Files', extensions: MEDIA_EXT_LIST },
        { name: 'Video Files', extensions: VIDEO_EXT_LIST },
        { name: 'Audio Files', extensions: AUDIO_EXT_LIST },
      ],
      title: 'Add Media to Folder',
    });
    if (!result) return;
    const paths = Array.isArray(result) ? result : [result];
    await handleAddToLibraryOnly(paths as string[]);

    // Link the newly-added videos to the folder
    const allMetas = await videoStore.getAllMeta();
    const byPath = new Map(allMetas.map(m => [m.path, m]));
    const { folderStore } = await import('./utils');
    (paths as string[]).filter(isVideoPath).forEach(p => {
      const meta = byPath.get(p);
      if (meta) folderStore.addVideo(folderId, meta.id);
    });

    setVideoLibrary(prev => [...prev]);
  }, [handleAddToLibraryOnly]);

  // ---------------------------------------------------------------------------
  // Play from library
  // ---------------------------------------------------------------------------
  const playFromLibrary = useCallback(async (video: VideoMeta) => {
    const { convertFileSrc } = await import('@tauri-apps/api/core');
    const src = convertFileSrc(video.path);
    setPlaylist([{ id: video.id, src, path: video.path, name: video.name, thumbnail: video.thumbnail }]);
    setCurrentIndex(0);
    setShowLibrary(false);
    setShouldAutoPlay(true);
  }, []);

  // Watch received shares by streaming their CDN URLs directly (no download).
  const watchUrls = useCallback((items: { url: string; name: string }[], startIndex: number) => {
    if (items.length === 0) return;
    const pl: PlaylistItem[] = items.map((it, i) => ({ id: `stream-${i}-${genId()}`, src: it.url, path: it.url, name: it.name }));
    setPlaylist(pl);
    setCurrentIndex(Math.min(startIndex, pl.length - 1));
    setShowLibrary(false);
    setShouldAutoPlay(true);
  }, []);

  // Open an already-owned library video by file name (used when a received share
  // is already present locally — no need to re-download).
  const openByName = useCallback((name: string) => {
    const v = videoLibrary.find(x => x.name === name);
    if (v) playFromLibrary(v);
  }, [videoLibrary, playFromLibrary]);

  // A received file finished downloading → sync it into the library, then play it.
  const importDownloaded = useCallback(async (localPath: string, name: string) => {
    let meta = videoLibrary.find(v => v.name === name);
    if (!meta) {
      const id = genId();
      meta = { id, name, path: localPath, size: 0, addedAt: Date.now(), type: typeFromPath(name) };
      try { await videoStore.save({ id, name, path: localPath, size: 0, addedAt: Date.now(), type: meta.type }); } catch {}
      const created = meta;
      setVideoLibrary(prev => [created, ...prev.filter(v => v.id !== id)]);
      // Backfill real file size + thumbnail + duration (was showing 0 MB / no thumb).
      enqueueMetaExtraction([{ path: localPath, id }]);
    }
    // Tell the user where it landed.
    const folder = localPath.replace(/[\\/][^\\/]+$/, '');
    showToast(`Saved to ${folder}`, { label: 'Open folder', run: async () => {
      try { const { revealItemInDir } = await import('@tauri-apps/plugin-opener'); await revealItemInDir(localPath); } catch {}
    }});
    await playFromLibrary(meta);
  }, [videoLibrary, playFromLibrary, enqueueMetaExtraction, showToast]);

  // Kick off a set of downloads IN PARALLEL. `group` (with a folder name) makes them
  // offer an "import as folder?" prompt once every part finishes.
  const startDownloads = useCallback(async (
    items: { url: string; name: string; size?: number }[],
    dir: string,
    group?: { id: string; name: string },
  ) => {
    const { invoke } = await import('@tauri-apps/api/core');
    const { join } = await import('@tauri-apps/api/path');
    const fresh = items.filter(it => !videoLibrary.some(v => v.name === it.name));
    if (fresh.length === 0) { showToast('Already in your library'); return; }
    if (group) dlGroupsRef.current.set(group.id, { name: group.name, libIds: [], total: fresh.length });

    const newItems: DlItem[] = [];
    for (const it of fresh) {
      const id = 'dl-' + genId();
      const libId = genId();
      const dest = await join(dir, it.name);
      dlSpeedRef.current.set(id, { t: Date.now(), b: 0 });
      newItems.push({ id, libId, name: it.name, url: it.url, dest, bytes: 0, total: it.size || 0, speed: 0, status: 'downloading', group: group?.id });
      // Fire the transfer — all at once, no awaiting between them (parallel).
      invoke('download_file', { url: it.url, dest, id }).catch(() => {
        setDownloads(prev => prev.map(d => (d.id === id ? { ...d, status: 'error' } : d)));
      });
    }
    setDownloads(prev => [...newItems, ...prev]);
  }, [videoLibrary, showToast]);

  /** Point the player at a set of remote URLs. Nothing is written to disk. */
  const playStreams = useCallback((items: { url: string; name: string; size?: number }[]) => {
    setPlaylist(items.map(it => ({ id: genId(), src: it.url, path: it.url, name: it.name })));
    setCurrentIndex(0); setShowLibrary(false); setShouldAutoPlay(true);
  }, []);

  // "Watch online": stream it, that's all. Keeping a copy is a separate, explicit
  // choice — the download button in the player's control bar, which doesn't
  // interrupt what's playing.
  const watchOnline = useCallback((items: { url: string; name: string; size?: number }[]) => {
    if (items.length === 0) return;
    playStreams(items);
  }, [playStreams]);

  // "Download": stream the first item immediately, download ALL in parallel. When
  // the watched item's download finishes we swap it to the local file at the same
  // second (same libId → the resume-progress restore seeks back).
  const watchAndDownload = useCallback(async (items: { url: string; name: string; size?: number }[], dir: string, group?: { id: string; name: string }) => {
    if (items.length === 0) return;
    playStreams(items);
    await startDownloads(items, dir, group);
  }, [playStreams, startDownloads]);

  /** Where downloads go: the folder from Settings, or ask (defaulting to Downloads). */
  const resolveDownloadDir = useCallback(async (): Promise<string | null> => {
    const custom = settingsRef.current.downloadPath;
    if (custom && custom.trim()) return custom;
    const { shareDownloadDir } = await import('./share');
    const def = await shareDownloadDir();
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({ directory: true, multiple: false, title: 'Save video to…', defaultPath: def });
      if (picked === null) return null; // cancelled
      return typeof picked === 'string' ? picked : def;
    } catch {
      return def;
    }
  }, []);

  /** Keep the video that's streaming right now: asks where, then downloads in the
   *  background. Playback is untouched — it swaps to the local file when it lands. */
  const downloadCurrentStream = useCallback(async () => {
    const cur = playlistRef.current[currentIndexRef.current];
    if (!cur || !/^https?:/i.test(cur.path)) return;
    const dir = await resolveDownloadDir();
    if (!dir) return;
    await startDownloads([{ url: cur.path, name: cur.name }], dir);
  }, [resolveDownloadDir, startDownloads]);

  /** Play a download from the panel — the finished file, or its stream while it runs. */
  const playDownload = useCallback(async (d: DlItem) => {
    const { convertFileSrc } = await import('@tauri-apps/api/core');
    const item: PlaylistItem = d.status === 'done'
      ? { id: d.libId, src: convertFileSrc(d.dest), path: d.dest, name: d.name }
      // Still transferring: the partial file isn't playable, but the source is —
      // and streaming it keeps the hand-off (matched on the URL) intact.
      : { id: d.libId, src: d.url, path: d.url, name: d.name };
    setPlaylist([item]);
    setCurrentIndex(0);
    currentIndexRef.current = 0;
    setShowLibrary(false);
    setShouldAutoPlay(true);
  }, []);

  // Single global listener drives EVERY parallel download: live bytes + speed, and
  // on completion → library import, folder-group prompt, and stream→local hand-off.
  useEffect(() => {
    let un = () => {};
    (async () => {
      const { listen } = await import('@tauri-apps/api/event');
      const { convertFileSrc } = await import('@tauri-apps/api/core');
      un = await listen<{ id: string; transferred: number; total: number; done: boolean }>('share-progress', async (e) => {
        const item = downloadsRef.current.find(d => d.id === e.payload.id);
        if (!item) return;

        if (!e.payload.done) {
          // Per-item speed sample (~2/sec) — real throughput, not a constant.
          const s = dlSpeedRef.current.get(item.id) ?? { t: Date.now(), b: 0 };
          const now = Date.now();
          const dt = (now - s.t) / 1000;
          let speed = item.speed;
          if (dt >= 0.5) { speed = Math.max(0, (e.payload.transferred - s.b) / dt); dlSpeedRef.current.set(item.id, { t: now, b: e.payload.transferred }); }
          setDownloads(prev => prev.map(d => (d.id === item.id ? { ...d, bytes: e.payload.transferred, total: e.payload.total || d.total, speed, status: 'downloading' } : d)));
          return;
        }

        // Completed → add to library (thumbnail + size), mark done, hand off if watching.
        const meta: VideoMeta = { id: item.libId, name: item.name, path: item.dest, size: 0, addedAt: Date.now(), type: typeFromPath(item.name) };
        try { await videoStore.save({ ...meta }); } catch {}
        setVideoLibrary(prev => prev.some(v => v.name === item.name) ? prev : [meta, ...prev]);
        enqueueMetaExtraction([{ path: item.dest, id: item.libId }]);
        dlSpeedRef.current.delete(item.id);
        setDownloads(prev => prev.map(d => (d.id === item.id ? { ...d, bytes: d.total || d.bytes, status: 'done' } : d)));
        // Hand off a currently-streaming copy to the finished local file.
        setPlaylist(prev => prev.map(it => (it.path === item.url ? { ...it, src: convertFileSrc(item.dest), path: item.dest, id: item.libId } : it)));

        // Folder group: once every part is in, offer to import them as a folder.
        if (item.group) {
          const g = dlGroupsRef.current.get(item.group);
          if (g) {
            g.libIds.push(item.libId);
            if (g.libIds.length >= g.total) {
              const ids = [...g.libIds]; const gname = g.name;
              dlGroupsRef.current.delete(item.group);
              showToast(`Downloaded “${gname}” (${ids.length} files)`, {
                label: 'Import as folder',
                run: async () => {
                  const { folderStore } = await import('./utils');
                  folderStore.save({ id: genId(), name: gname, videoIds: ids, createdAt: Date.now() });
                  setVideoLibrary(prev => [...prev]);
                  showToast(`Imported folder “${gname}”`);
                },
              });
            }
          }
        } else {
          showToast(`Downloaded “${item.name}”`);
        }
      });
    })();
    return () => un();
  }, [enqueueMetaExtraction, showToast]);

  // Download controls (per item).
  const pauseDownload = useCallback(async (id: string) => {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('download_control', { id, action: 'pause' }).catch(() => {});
    setDownloads(prev => prev.map(d => (d.id === id ? { ...d, status: 'paused', speed: 0 } : d)));
  }, []);
  const resumeDownload = useCallback(async (id: string) => {
    const item = downloadsRef.current.find(d => d.id === id);
    if (!item) return;
    const { invoke } = await import('@tauri-apps/api/core');
    dlSpeedRef.current.set(id, { t: Date.now(), b: item.bytes });
    setDownloads(prev => prev.map(d => (d.id === id ? { ...d, status: 'downloading' } : d)));
    invoke('download_file', { url: item.url, dest: item.dest, id }).catch(() => {
      setDownloads(prev => prev.map(d => (d.id === id ? { ...d, status: 'error' } : d)));
    });
  }, []);
  const cancelDownload = useCallback(async (id: string) => {
    const item = downloadsRef.current.find(d => d.id === id);
    const { invoke } = await import('@tauri-apps/api/core');
    if (item && item.status === 'downloading') await invoke('download_control', { id, action: 'cancel' }).catch(() => {});
    dlSpeedRef.current.delete(id);
    setDownloads(prev => prev.filter(d => d.id !== id));
  }, []);
  const dismissDownload = useCallback((id: string) => {
    setDownloads(prev => prev.filter(d => d.id !== id));
  }, []);

  // Share a whole folder (its videos) via the share modal.
  const handleShareFolder = useCallback((videoIds: string[], name: string) => {
    const files = videoIds
      .map(id => videoLibrary.find(v => v.id === id))
      .filter((v): v is VideoMeta => !!v)
      .map(v => ({ path: v.path, name: v.name }));
    if (files.length === 0) return;
    setShareTarget(null); setShareInitialLink(null);
    setFolderTarget({ files, name });
    setShareOpen(true);
  }, [videoLibrary]);

  // Append a video to the play queue without interrupting what's playing.
  const addToQueue = useCallback(async (video: VideoMeta) => {
    const { convertFileSrc } = await import('@tauri-apps/api/core');
    const item: PlaylistItem = { id: video.id, src: convertFileSrc(video.path), path: video.path, name: video.name, thumbnail: video.thumbnail };
    // Decide from the live queue and then apply. React may invoke a state updater
    // more than once, so setCurrentIndex/showToast must not live inside one —
    // appending must never disturb the position you're already playing from.
    const prev = playlistRef.current;
    if (prev.some(p => p.id === video.id)) { showToast('Already in queue'); return; }
    if (prev.length === 0) {
      playlistRef.current = [item];
      currentIndexRef.current = 0;
      setPlaylist([item]);
      setCurrentIndex(0);
      setShouldAutoPlay(true);
      showToast(`Playing “${video.name}”`);
      return;
    }
    const next = [...prev, item];
    playlistRef.current = next;
    setPlaylist(next);
    showToast(`Added to queue (${next.length})`);
  }, [showToast]);

  // Save an explicit set of video IDs as a named folder (WebView2 lacks
  // window.prompt, so we use a default name the user can rename in Folders).
  const saveIdsAsFolder = useCallback(async (ids: string[]) => {
    if (ids.length === 0) return;
    const { folderStore } = await import('./utils');
    const name = `Queue ${new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
    folderStore.save({ id: genId(), name, videoIds: ids, createdAt: Date.now() });
    setVideoLibrary(prev => [...prev]); // nudge folders re-render
    showToast(`Saved “${name}” — rename it in Folders`);
  }, [showToast]);
  const saveIdsAsFolderRef = useRef(saveIdsAsFolder);
  useEffect(() => { saveIdsAsFolderRef.current = saveIdsAsFolder; }, [saveIdsAsFolder]);

  // Bookmark the queue straight from the queue panel, under a name the user typed.
  // We remember WHICH videos were saved (membership, not order) so the panel stops
  // offering to save the same queue over and over — adding or removing one brings
  // the offer back, reordering doesn't.
  const [savedQueueSig, setSavedQueueSig] = useState<string | null>(null);
  // Set when the queue was launched straight from a library folder; while the
  // queue still matches it, there is nothing worth bookmarking.
  const [queueOriginSig, setQueueOriginSig] = useState<string | null>(null);
  const queueSignature = useMemo(
    () => playlist.map(p => p.id).sort().join('|'),
    [playlist],
  );
  const queueSaved = savedQueueSig !== null && savedQueueSig === queueSignature;
  const queueIsUntouchedFolder = queueOriginSig !== null && queueOriginSig === queueSignature;

  const saveQueueAsFolder = useCallback(async (name: string) => {
    const ids = playlist.map(p => p.id);
    if (ids.length === 0) return;
    const { folderStore } = await import('./utils');
    const folderName = name.trim() || 'Untitled queue';
    folderStore.save({ id: genId(), name: folderName, videoIds: ids, createdAt: Date.now() });
    setVideoLibrary(prev => [...prev]); // nudge folders re-render
    setSavedQueueSig([...ids].sort().join('|'));
    showToast(`Saved “${folderName}” to Folders`, {
      label: 'Open',
      run: () => { setShowLibrary(true); },
    });
  }, [playlist, showToast]);

  // Play an entire folder/playlist, optionally starting at a specific index
  const playFolder = useCallback(async (videoIds: string[], shuffle: boolean, loop: boolean, startIndex = 0) => {
    if (videoIds.length === 0) return;
    setIsPlaylistLooping(loop);
    // This queue IS a library folder — there's nothing to bookmark until the
    // user adds something to it. (Membership, so shuffling doesn't count.)
    setQueueOriginSig([...videoIds].sort().join('|'));

    let ids = [...videoIds];
    if (shuffle) {
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
    }

    const { convertFileSrc } = await import('@tauri-apps/api/core');
    const items: PlaylistItem[] = [];
    for (const id of ids) {
      const meta = videoLibrary.find(v => v.id === id);
      if (meta?.path) {
        items.push({ id, src: convertFileSrc(meta.path), path: meta.path, name: meta.name, thumbnail: meta.thumbnail });
      }
    }
    if (items.length > 0) {
      setPlaylist(items);
      // On shuffle the start position is meaningless; otherwise honour the requested index
      setCurrentIndex(shuffle ? 0 : Math.min(startIndex, items.length - 1));
      setShouldAutoPlay(true);
      setShowLibrary(false);
    }
  }, [videoLibrary]);

  const deleteFromLibrary = useCallback(async (id: string) => {
    await videoStore.delete(id);
    setVideoLibrary(prev => prev.filter(v => v.id !== id));
  }, []);

  // ---------------------------------------------------------------------------
  // Library open/close (pause/resume video)
  // ---------------------------------------------------------------------------
  // Whether closing the library should start playback again. Kept in its own ref
  // because the flag this used to read (`shouldAutoPlay`) also mirrors every live
  // play-state change — mpv's echo of the pause below overwrote it within a tick, so
  // the resume decision ended up reading "it was paused" every single time.
  const resumeAfterLibraryRef = useRef(false);

  const openLibrary = useCallback(() => {
    const el = videoElRef.current;
    if (el) {
      resumeAfterLibraryRef.current = !el.paused;
      // Pause unconditionally. `el.paused` reports mpv's last echoed state, which
      // lags a beat behind a just-issued play/pause — gating the pause on it let the
      // video (and its audio) keep running behind the library.
      el.pause();
    }
    setShowLibrary(true);
  }, []);

  const closeLibrary = useCallback(() => {
    setShowLibrary(false);
    const el = videoElRef.current;
    if (el && resumeAfterLibraryRef.current) el.play().catch(() => {});
    resumeAfterLibraryRef.current = false;
  }, []);

  // ---------------------------------------------------------------------------
  // Playlist navigation
  // ---------------------------------------------------------------------------
  useEffect(() => {
    playlistRef.current = playlist;
    currentIndexRef.current = currentIndex;
    isPlaylistLoopingRef.current = isPlaylistLooping;
  });

  // Safety net: never leave the index pointing past the end of the queue (a
  // removal, or any future advance bug, would otherwise render an undefined item).
  useEffect(() => {
    if (playlist.length > 0 && currentIndex > playlist.length - 1) {
      setCurrentIndex(playlist.length - 1);
    }
  }, [playlist.length, currentIndex]);

  // These are driven from the player's end-of-file callback, which holds them in
  // a ref — so they must never depend on values captured at render time. Reading
  // the queue and position from refs (and writing the position back immediately)
  // means two calls in the same tick can't both pass a stale bounds check and
  // advance twice, and the index can never run past the end of the queue.
  const playNext = useCallback(() => {
    isFullscreenRef.current = !!document.fullscreenElement;
    const len = playlistRef.current.length;
    const cur = currentIndexRef.current;
    let next: number | null = null;
    if (cur < len - 1) next = cur + 1;
    else if (isPlaylistLoopingRef.current && len > 0) next = 0;
    if (next === null) return;
    currentIndexRef.current = next;
    setCurrentIndex(next);
    setShouldAutoPlay(true);
  }, []);

  const playPrev = useCallback(() => {
    isFullscreenRef.current = !!document.fullscreenElement;
    const cur = currentIndexRef.current;
    if (cur <= 0) return;
    currentIndexRef.current = cur - 1;
    setCurrentIndex(cur - 1);
    setShouldAutoPlay(true);
  }, []);

  const jumpTo = useCallback((index: number) => {
    isFullscreenRef.current = !!document.fullscreenElement;
    if (index < 0 || index >= playlistRef.current.length) return;
    currentIndexRef.current = index;
    setCurrentIndex(index);
    setShouldAutoPlay(true);
  }, []);

  const handleReorderPlaylist = useCallback((reordered: { id: string; name: string; thumbnail?: string }[]) => {
    const currentId = playlist[currentIndex]?.id;
    const newPlaylist = reordered
      .map(item => playlist.find(p => p.id === item.id))
      .filter((p): p is PlaylistItem => !!p?.src);
    setPlaylist(newPlaylist);
    const newIdx = newPlaylist.findIndex(p => p.id === currentId);
    if (newIdx >= 0) setCurrentIndex(newIdx);
  }, [playlist, currentIndex]);

  const handleReorderVideos = useCallback((orderedIds: string[]) => {
    videoOrderStore.setOrder(orderedIds);
  }, []);

  const handleVideoRef = useCallback((el: HTMLVideoElement | null) => {
    videoElRef.current = el;
  }, []);

  const handleGoHome = useCallback(() => {
    // Stop the native mpv engine (saving resume position first) — otherwise the file
    // keeps playing audibly after the player UI is gone, since mpv is a separate
    // process behind the WebView.
    stopEngine();
    setPlaylist([]);
    setCurrentIndex(0);
    setShowLibrary(false);
    setError(null);
  }, [stopEngine]);

  // A hard refresh (F5 / Ctrl+R / Ctrl+Shift+R) reloads the WebView and resets the
  // UI to the home screen, but the native mpv process survives and keeps playing —
  // you hear audio with no visible player. Intercept those shortcuts and do a clean
  // in-app reset (save position + stop mpv + go home) instead of a raw reload.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const isRefresh =
        e.key === 'F5' ||
        ((e.ctrlKey || e.metaKey) && (e.key === 'r' || e.key === 'R'));
      if (!isRefresh) return;
      e.preventDefault();
      handleGoHome();
    };
    // Capture phase so we run before the player's own key handlers.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleGoHome]);

  // ---------------------------------------------------------------------------
  // Fullscreen escape hatch for the home screen.
  //
  // f / Esc / double-click all live inside VideoPlayer, so going home while
  // fullscreen unmounts every way out and traps the window — there's no title
  // bar to reach either. These handlers take over exactly when the player isn't
  // mounted, so they can never double-toggle against the player's own.
  // ---------------------------------------------------------------------------
  const setWindowFullscreen = useCallback(async (next: boolean | 'toggle') => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      const isFs = await win.isFullscreen();
      const target = next === 'toggle' ? !isFs : next;
      if (target !== isFs) await win.setFullscreen(target);
      isFullscreenRef.current = target;
    } catch {}
  }, []);

  useEffect(() => {
    if (playlist.length > 0) return; // the player owns these keys while mounted
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      if (e.key === 'Escape') {
        setWindowFullscreen(false);
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        setWindowFullscreen('toggle');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playlist.length, setWindowFullscreen]);

  // Double-click anywhere on the home screen toggles fullscreen, matching the
  // player. WebView2 reports e.detail as 1 even on the second click, so the two
  // clicks are timed rather than counted (same approach as VideoPlayer).
  const lastHomeClickRef = useRef(0);
  const handleHomeClick = useCallback((e: React.MouseEvent) => {
    if (playlist.length > 0) return;
    // Only empty space toggles — double-clicking a button, card or field should
    // do what that control does, not resize the window out from under it.
    const el = e.target as HTMLElement | null;
    if (el?.closest('button, a, input, select, textarea, label, [role="button"]')) return;
    const now = Date.now();
    if (now - lastHomeClickRef.current < 300) {
      lastHomeClickRef.current = 0;
      setWindowFullscreen('toggle');
    } else {
      lastHomeClickRef.current = now;
    }
  }, [playlist.length, setWindowFullscreen]);

  // Fallback: if the WebView reloads for any other reason, save the position and
  // dispatch a stop to the (still-running) mpv process on the way out so audio
  // never outlives the page.
  useEffect(() => {
    window.addEventListener('beforeunload', stopEngine);
    window.addEventListener('pagehide', stopEngine);
    return () => {
      window.removeEventListener('beforeunload', stopEngine);
      window.removeEventListener('pagehide', stopEngine);
    };
  }, [stopEngine]);

  // How far into the resume video the user got — drives the home-card progress bar.
  const resumePercent = lastVideo && lastVideo.duration
    ? Math.min(100, Math.max(0, ((loadVideoProgress(lastVideo.id) ?? 0) / lastVideo.duration) * 100))
    : 0;

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  // Download + install the pending update, then relaunch into the new version.
  const handleInstallUpdate = async () => {
    const update = updateRef.current;
    if (!update || updateStatus === 'downloading' || updateStatus === 'installing') return;
    try {
      setUpdateStatus('downloading');
      setUpdateProgress(0);
      let downloaded = 0;
      let total = 0;
      await update.downloadAndInstall((event) => {
        switch (event.event) {
          case 'Started':
            total = event.data.contentLength ?? 0;
            setUpdateProgress(total > 0 ? 0 : -1); // -1 => indeterminate (no length header)
            break;
          case 'Progress':
            downloaded += event.data.chunkLength ?? 0;
            if (total > 0) setUpdateProgress(Math.min(100, Math.round((downloaded / total) * 100)));
            break;
          case 'Finished':
            setUpdateProgress(100);
            setUpdateStatus('installing');
            break;
        }
      });
      // Installer ran successfully — restart so the user lands on the new build.
      const { relaunch } = await import('@tauri-apps/plugin-process');
      await relaunch();
    } catch (e) {
      console.error('Update failed:', e);
      setUpdateStatus('error');
    }
  };

  const dismissUpdate = () => {
    setUpdateBanner(null);
    setUpdateStatus('idle');
    setUpdateProgress(0);
  };

  const isUpdating = updateStatus === 'downloading' || updateStatus === 'installing';

  return (
    <div
      className={`w-screen h-screen ${playlist.length > 0 ? 'bg-transparent' : 'bg-neutral-900'} text-white overflow-hidden flex flex-col font-sans`}
      onClick={handleHomeClick}
    >
      {/* Update dialog — modal, shown once when a newer version is found */}
      {updateBanner && (
        <div className="fixed inset-0 z-[300] bg-black/70 backdrop-blur-sm flex items-center justify-center p-6 animate-[fadeIn_0.2s_ease]">
          <div
            className="border border-neutral-700/60 rounded-2xl p-6 w-full max-w-sm shadow-2xl shadow-black/60 animate-[fadeIn_0.25s_ease]"
            style={{ background: 'rgb(24,24,27)' }}
          >
            <div className="flex items-center gap-3 mb-4">
              <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-red-500 to-purple-600 flex items-center justify-center shadow-lg shadow-red-500/20 flex-shrink-0">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 19V5M5 12l7-7 7 7"/>
                </svg>
              </div>
              <div>
                <h3 className="font-bold text-white text-base">Update Available</h3>
                <p className="text-sm text-neutral-400">PREV Player v{updateBanner.version}</p>
              </div>
            </div>
            <p className={`text-sm leading-relaxed mb-6 ${updateStatus === 'error' ? 'text-red-400' : 'text-neutral-300'}`}>
              {updateStatus === 'error'
                ? "Couldn't install the update. Check your internet connection and try again."
                : 'A new version of PREV Player is ready. Update now to get the latest features and improvements.'}
            </p>

            {isUpdating ? (
              <div className="mb-1">
                <div className="h-2 w-full bg-neutral-700 rounded-full overflow-hidden">
                  <div
                    className={`h-full bg-gradient-to-r from-red-500 to-purple-500 transition-all duration-200 ${updateProgress < 0 ? 'animate-pulse w-1/3' : ''}`}
                    style={updateProgress >= 0 ? { width: `${updateProgress}%` } : undefined}
                  />
                </div>
                <p className="text-xs text-neutral-400 mt-2 text-center">
                  {updateStatus === 'installing'
                    ? 'Installing… the app will restart automatically'
                    : updateProgress < 0
                      ? 'Downloading…'
                      : `Downloading… ${updateProgress}%`}
                </p>
              </div>
            ) : (
              <div className="flex gap-3">
                <button
                  onClick={dismissUpdate}
                  className="flex-1 px-4 py-2.5 rounded-xl bg-neutral-700 hover:bg-neutral-600 text-sm font-medium text-neutral-200 transition-colors active:scale-[0.97]"
                >
                  Later
                </button>
                <button
                  onClick={handleInstallUpdate}
                  className="flex-1 px-4 py-2.5 rounded-xl bg-gradient-to-r from-red-600 to-purple-600 hover:from-red-500 hover:to-purple-500 text-sm font-bold text-white transition-all shadow-lg shadow-red-600/20 active:scale-[0.97]"
                >
                  {updateStatus === 'error' ? 'Retry' : 'Update Now'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {playlist.length > 0 ? (
        <div ref={playerWrapperRef} className="relative w-full h-full flex bg-transparent">
          <div className="relative flex-1 h-full bg-transparent">
            <VideoPlayer
              videoId={playlist[currentIndex].id}
              src={playlist[currentIndex].src}
              path={playlist[currentIndex].path}
              downloadProgress={(() => {
                const cur = playlist[currentIndex];
                const d = cur && downloads.find(x => x.status !== 'done' && (x.url === cur.path || x.libId === cur.id));
                return d ? { bytes: d.bytes, total: d.total } : null;
              })()}
              subtitlesSrc={playlist[currentIndex].subtitleSrc}
              autoPlay={shouldAutoPlay}
              isAudio={isAudioPath(playlist[currentIndex].name)}
              resumeEnabled={settings.resumePlayback}
              defaultVolume={settings.defaultVolume}
              defaultSpeed={settings.defaultSpeed}
              pipAutoplayQueue={settings.pipAutoplayQueue}
              playlistLooping={isPlaylistLooping}
              onPlaylistLoopChange={setIsPlaylistLooping}
              onSaveQueue={queueIsUntouchedFolder ? undefined : saveQueueAsFolder}
              queueSaved={queueSaved}
              inputSuspended={showLibrary || showSettings}
              // Offered only for a video that's streaming and isn't already being
              // saved — "Watch online" doesn't keep a copy, this is how you keep one.
              onDownloadCurrent={(() => {
                const cur = playlist[currentIndex];
                if (!cur || !/^https?:/i.test(cur.path)) return undefined;
                if (downloads.some(d => d.url === cur.path && d.status !== 'error')) return undefined;
                return downloadCurrentStream;
              })()}
              onEnded={settings.autoplayNext ? playNext : undefined}
              onChangeVideo={openLibrary}
              onFileSelect={handleOpenFilesViaDialog}
              onPlayStateChange={playing => setShouldAutoPlay(playing)}
              onNext={playNext}
              onPrev={playPrev}
              hasNext={currentIndex < playlist.length - 1 || isPlaylistLooping}
              hasPrev={currentIndex > 0}
              playlist={playlist.map(p => ({ id: p.id, name: p.name, thumbnail: p.thumbnail }))}
              currentIndex={currentIndex}
              onJumpTo={jumpTo}
              onReorderPlaylist={handleReorderPlaylist}
              startFullscreen={isFullscreenRef.current}
              onOpenLibrary={() => { showLibrary ? closeLibrary() : openLibrary(); }}
              showLibraryButton={!showLibrary}
              fullscreenContainerRef={playerWrapperRef}
              onVideoRef={handleVideoRef}
              onGoHome={handleGoHome}
            />
          </div>

          {showLibrary && (
            <VideoLibrary
              videos={videoLibrary}
              onPlayVideo={playFromLibrary}
              onDeleteVideo={deleteFromLibrary}
              onShareVideo={shareVideo}
              onShareFolder={handleShareFolder}
              onAddToQueue={addToQueue}
              onGoHome={handleGoHome}
              onClose={closeLibrary}
              onAddVideos={handleAddFilesViaDialog}
              onReorderVideos={handleReorderVideos}
              onPlayFolder={playFolder}
              onAddToFolder={handleAddToFolder}
              onAddFolderFromPC={handleAddFolderFromPC}
              defaultView={settings.defaultView}
              onOpenSettings={() => setShowSettings(true)}
            />
          )}
        </div>
      ) : (
        /* Home Screen */
        <div className="relative flex-1 flex flex-col items-center justify-center p-4 sm:p-6 bg-neutral-900 overflow-y-auto custom-scrollbar">
          {/* Settings */}
          <button
            onClick={() => setShowSettings(true)}
            className="absolute top-4 right-4 z-20 p-2.5 rounded-full bg-neutral-800/70 hover:bg-neutral-700 text-neutral-400 hover:text-white ring-1 ring-white/5 transition-all active:scale-95"
            title="Settings"
          >
            <Settings size={20} />
          </button>
          <div className="w-full max-w-md py-8">
            {/* Logo & Title */}
            <div className="text-center mb-8 sm:mb-10">
              <div className="relative w-16 h-16 sm:w-20 sm:h-20 mx-auto mb-5">
                <div className="absolute inset-0 rounded-2xl bg-gradient-to-br from-red-500 to-purple-600 blur-xl opacity-40" />
                <div className="relative w-full h-full rounded-2xl bg-gradient-to-br from-red-500 to-purple-600 flex items-center justify-center shadow-xl shadow-red-500/20">
                  <FileVideo size={34} className="sm:w-10 sm:h-10 text-white" strokeWidth={1.8} />
                </div>
              </div>
              <h1 className="text-4xl sm:text-5xl font-bold tracking-tight bg-gradient-to-r from-red-500 via-pink-500 to-purple-500 bg-clip-text text-transparent">
                PREV Player
              </h1>
              <p className="text-neutral-500 text-sm sm:text-base mt-2">Your personal video player</p>
            </div>

            {/* Resume Watching */}
            {settings.rememberLastVideo && lastVideo && (
              <div className="mb-6">
                <p className="flex items-center gap-1.5 text-[11px] font-semibold text-neutral-500 uppercase tracking-[0.15em] mb-2.5">
                  <span className="w-1 h-1 rounded-full bg-red-500" /> Resume Watching
                </p>
                <button
                  onClick={() => playFromLibrary(lastVideo)}
                  className="w-full group flex items-center gap-4 p-3 rounded-2xl bg-neutral-800/60 ring-1 ring-white/5 hover:bg-neutral-800 hover:ring-red-500/30 transition-all duration-300"
                >
                  <div className="relative w-28 h-[68px] flex-shrink-0 rounded-xl overflow-hidden bg-neutral-700">
                    {lastVideo.thumbnail ? (
                      <img src={lastVideo.thumbnail} alt={lastVideo.name} className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center bg-neutral-800">
                        <FileVideo size={18} className="text-neutral-600" />
                      </div>
                    )}
                    <div className="absolute inset-0 flex items-center justify-center bg-black/20 group-hover:bg-black/40 transition-colors">
                      <div className="w-9 h-9 rounded-full bg-white/95 flex items-center justify-center shadow-lg transition-transform group-hover:scale-110">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="#dc2626"><polygon points="6,4 20,12 6,20" /></svg>
                      </div>
                    </div>
                    {resumePercent > 0 && (
                      <div className="absolute bottom-0 left-0 right-0 h-1 bg-black/50">
                        <div className="h-full bg-red-500" style={{ width: `${resumePercent}%` }} />
                      </div>
                    )}
                  </div>
                  <div className="flex-1 min-w-0 text-left">
                    <h3 className="text-sm sm:text-base font-semibold text-white truncate group-hover:text-red-400 transition-colors">
                      {lastVideo.name}
                    </h3>
                    <p className="text-xs text-neutral-500 mt-1">
                      {resumePercent > 0 ? `${Math.round(resumePercent)}% watched · tap to continue` : 'Tap to continue'}
                    </p>
                  </div>
                  <ChevronRight size={20} className="text-neutral-600 group-hover:text-red-400 group-hover:translate-x-0.5 transition-all flex-shrink-0" />
                </button>
              </div>
            )}

            {/* Primary action */}
            <button
              onClick={handleOpenFilesViaDialog}
              className="flex items-center justify-center gap-2.5 w-full px-6 py-4 rounded-2xl font-semibold text-sm sm:text-base text-white bg-red-600 hover:bg-red-500 shadow-lg shadow-red-600/25 hover:shadow-red-500/40 transition-all active:scale-[0.98]"
            >
              <Upload size={20} />
              <span>Open Videos</span>
            </button>

            {/* Secondary actions */}
            <div className={`grid gap-3 mt-3 ${videoLibrary.length > 0 ? 'grid-cols-2' : 'grid-cols-1'}`}>
              <button
                onClick={handleAddFolderFromPC}
                className="flex items-center justify-center gap-2 px-4 py-3.5 rounded-2xl font-medium text-sm text-neutral-200 bg-neutral-800/80 hover:bg-neutral-700 ring-1 ring-white/5 transition-all active:scale-[0.98]"
              >
                <FolderPlus size={18} />
                <span>Import Folder</span>
              </button>

              {videoLibrary.length > 0 && (
                <button
                  onClick={openLibrary}
                  className="flex items-center justify-center gap-2 px-4 py-3.5 rounded-2xl font-medium text-sm text-neutral-200 bg-neutral-800/80 hover:bg-neutral-700 ring-1 ring-white/5 transition-all active:scale-[0.98]"
                >
                  <Library size={18} />
                  <span>Library ({videoLibrary.length})</span>
                </button>
              )}
            </div>

            {/* Open a shared link (receive) */}
            <button
              onClick={openReceive}
              className="flex items-center justify-center gap-2 w-full mt-3 px-4 py-3.5 rounded-2xl font-medium text-sm text-neutral-200 bg-neutral-800/80 hover:bg-neutral-700 ring-1 ring-white/5 transition-all active:scale-[0.98]"
            >
              <Share2 size={18} />
              <span>Share &amp; Receive</span>
            </button>

            {error && (
              <div className="mt-5 flex items-center text-red-400 bg-red-400/10 px-4 py-3 rounded-xl text-sm">
                <AlertCircle size={16} className="mr-2 flex-shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {/* Footer hint */}
            <p className="mt-8 flex items-center justify-center gap-2 text-center text-neutral-600 text-xs">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
              Drag &amp; drop videos anywhere to play
            </p>

            {/* Check for updates */}
            <div className="mt-6 flex flex-col items-center gap-1">
              <button
                onClick={() => runUpdateCheck(true)}
                disabled={manualCheck === 'checking'}
                className="flex items-center gap-2 text-xs font-medium text-neutral-400 hover:text-white transition-colors disabled:opacity-60"
              >
                <RefreshCw size={13} className={manualCheck === 'checking' ? 'animate-spin' : ''} />
                {manualCheck === 'checking'
                  ? 'Checking for updates…'
                  : manualCheck === 'uptodate'
                    ? "You're on the latest version"
                    : manualCheck === 'error'
                      ? "Couldn't check — tap to retry"
                      : 'Check for updates'}
              </button>
              {appVersion && <span className="text-[11px] text-neutral-600">PREV Player v{appVersion}</span>}
            </div>
          </div>
        </div>
      )}

      {/* Library Modal (from home screen) */}
      {showLibrary && playlist.length === 0 && (
        <VideoLibrary
          videos={videoLibrary}
          onPlayVideo={playFromLibrary}
          onDeleteVideo={deleteFromLibrary}
          onShareVideo={shareVideo}
          onShareFolder={handleShareFolder}
          onAddToQueue={addToQueue}
          onGoHome={handleGoHome}
          onClose={closeLibrary}
          onAddVideos={handleAddFilesViaDialog}
          onReorderVideos={handleReorderVideos}
          onPlayFolder={playFolder}
          onAddToFolder={handleAddToFolder}
          onAddFolderFromPC={handleAddFolderFromPC}
          defaultView={settings.defaultView}
          onOpenSettings={() => setShowSettings(true)}
        />
      )}

      {/* Drag-and-drop overlay — only while files are actively dragged over the
          window (ChatGPT-style). Covers both the home screen and the player. */}
      {isDragging && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-6 sm:p-10 bg-neutral-950/80 backdrop-blur-sm pointer-events-none animate-[fadeIn_0.15s_ease]">
          <div className="flex flex-col items-center justify-center gap-5 w-full max-w-2xl h-full max-h-[55vh] rounded-3xl border-2 border-dashed border-red-500/70 bg-red-500/[0.06] text-center px-6">
            <div className="w-20 h-20 rounded-2xl bg-gradient-to-br from-red-500 to-purple-600 flex items-center justify-center shadow-2xl shadow-red-500/30 animate-bounce-slow">
              <Upload size={36} className="text-white" />
            </div>
            <div>
              <p className="text-2xl font-bold text-white">Drop to play</p>
              <p className="text-neutral-400 text-sm mt-1.5">Release your video files anywhere</p>
            </div>
          </div>
        </div>
      )}

      {/* Toast (queue / save-as-folder / share confirmations) */}
      {toast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[280] flex items-center gap-3 bg-neutral-900/95 border border-neutral-700 rounded-full pl-4 pr-2 py-2 shadow-xl shadow-black/50 animate-[fadeIn_0.15s_ease]">
          <span className="text-sm text-neutral-200 whitespace-nowrap">{toast.msg}</span>
          {toast.action && (
            <button
              onClick={() => { toast.action!.run(); setToast(null); }}
              className="text-xs font-semibold text-white bg-gradient-to-r from-red-600 to-purple-600 hover:from-red-500 hover:to-purple-500 rounded-full px-3 py-1.5 transition-colors"
            >
              {toast.action.label}
            </button>
          )}
          <button onClick={() => setToast(null)} className="p-1 text-neutral-500 hover:text-white"><span className="text-lg leading-none">×</span></button>
        </div>
      )}

      {/* Share / receive modal */}
      <ShareModal
        open={shareOpen}
        onClose={() => { setShareOpen(false); setShareInitialLink(null); }}
        shareTarget={shareTarget}
        folderTarget={folderTarget}
        initialLink={shareInitialLink}
        onWatchOnline={watchOnline}
        onWatchAndDownload={watchAndDownload}
        hasInLibrary={hasInLibrary}
        onOpenByName={openByName}
      />

      {/* Persistent parallel-download panel — visible on home, library and player */}
      <DownloadsPanel
        downloads={downloads}
        onPause={pauseDownload}
        onResume={resumeDownload}
        onCancel={cancelDownload}
        onDismiss={dismissDownload}
        onPlay={playDownload}
        currentPath={playlist[currentIndex]?.path ?? null}
      />

      {/* Settings modal */}
      <SettingsModal
        open={showSettings}
        onClose={() => setShowSettings(false)}
        settings={settings}
        onChange={updateSettings}
        appVersion={appVersion}
        updateState={manualCheck}
        onCheckUpdates={() => runUpdateCheck(true)}
      />
    </div>
  );
}

export default App;
