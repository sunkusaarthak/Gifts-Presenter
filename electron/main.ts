import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  powerSaveBlocker,
  protocol,
  screen,
} from 'electron';
import { exec, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { describeDisplays, selectAudienceDisplay } from '../src/shared/displayRouting';
import { normalizeSyncedLines } from '../src/shared/binarySearch';
import {
  DEFAULT_STYLE_CONFIG,
  type AlignedWord,
  type AppSettings,
  type DisplayInfo,
  type MirrorStatus,
  type MediaAsset,
  type PresentationPayload,
  type SongPackage,
} from '../src/shared/types';

const execAsync = promisify(exec);

// Register custom protocol before app ready so <audio>, <video>, WaveSurfer fetch, and FontFace work seamlessly.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'satsang-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
]);

const activeMainWindows = new Set<BrowserWindow>();
const temporaryWindowIds = new Set<number>();
const closingAllowedWindows = new Set<number>();
const initialDataByWindowId = new Map<number, { initialZipPath?: string; isNewProject?: boolean }>();
let outputWindow: BrowserWindow | null = null;
let outputDisplayId: number | null = null;
let powerSaveId: number | null = null;
let latestPresentationPayload: PresentationPayload | null = null;
let presentationDisplayId: number | null = null;
let presentationOwner: number | null = null;
const pendingSongWrites = new Map<string, Promise<SongPackage>>();

function getWorkspacePrefix(winId?: number): string {
  return winId !== undefined && temporaryWindowIds.has(winId) ? `windows/win-${winId}/` : '';
}

function getStorageRoot(winId?: number): string {
  return path.join(app.getPath('userData'), 'satsang-presenter', getWorkspacePrefix(winId));
}

function getSongsDir(winId?: number): string {
  return path.join(getStorageRoot(winId), 'songs');
}

function getBackgroundsDir(winId?: number): string {
  return path.join(getStorageRoot(winId), 'assets', 'backgrounds');
}

function getFontsDir(winId?: number): string {
  return path.join(getStorageRoot(winId), 'assets', 'fonts');
}

function getSettingsPath(winId?: number): string {
  return path.join(getStorageRoot(winId), 'settings.json');
}

async function ensureStorageDirs(winId?: number): Promise<void> {
  await fsp.mkdir(getSongsDir(winId), { recursive: true });
  await fsp.mkdir(getBackgroundsDir(winId), { recursive: true });
  await fsp.mkdir(getFontsDir(winId), { recursive: true });
}

function resolveSafeStoragePath(relativePath: string, winId?: number): string {
  const baseRoot = path.resolve(getStorageRoot());
  const root = path.resolve(getStorageRoot(winId));
  const cleaned = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');

  let resolved: string;
  if (cleaned.startsWith('windows/')) {
    resolved = path.resolve(baseRoot, cleaned);
  } else {
    resolved = path.resolve(root, cleaned);
  }

  if (
    resolved !== root &&
    !resolved.startsWith(root + path.sep) &&
    resolved !== baseRoot &&
    !resolved.startsWith(baseRoot + path.sep)
  ) {
    throw new Error(`Unsafe path traversal blocked: ${relativePath}`);
  }
  return resolved;
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.mp3':
      return 'audio/mpeg';
    case '.wav':
      return 'audio/wav';
    case '.flac':
      return 'audio/flac';
    case '.m4a':
      return 'audio/mp4';
    case '.mp4':
      return 'video/mp4';
    case '.webm':
      return 'video/webm';
    case '.mov':
      return 'video/quicktime';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.ttf':
      return 'font/ttf';
    case '.otf':
      return 'font/otf';
    default:
      return 'application/octet-stream';
  }
}

function registerMediaProtocol(): void {
  protocol.handle('satsang-media', async (request) => {
    try {
      const url = new URL(request.url);
      // URL format: satsang-media://local/<encoded/rel/path>
      const rawRel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const fullPath = resolveSafeStoragePath(rawRel);
      const stat = await fsp.stat(fullPath);
      if (!stat.isFile()) {
        return new Response('Not found', { status: 404 });
      }

      const fileSize = stat.size;
      const mimeType = getMimeType(fullPath);
      const rangeHeader = request.headers.get('range');

      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
        if (match) {
          const start = match[1] ? Number(match[1]) : 0;
          const end = match[2] ? Math.min(fileSize - 1, Number(match[2])) : fileSize - 1;
          if (start >= fileSize || start > end) {
            return new Response('Range Not Satisfiable', {
              status: 416,
              headers: { 'Content-Range': `bytes */${fileSize}` },
            });
          }
          const chunkSize = end - start + 1;
          const nodeStream = fs.createReadStream(fullPath, { start, end });
          nodeStream.on('error', () => {});
          const webStream = Readable.toWeb(nodeStream) as ReadableStream;
          return new Response(webStream, {
            status: 206,
            headers: {
              'Content-Type': mimeType,
              'Content-Length': String(chunkSize),
              'Content-Range': `bytes ${start}-${end}/${fileSize}`,
              'Accept-Ranges': 'bytes',
              'Access-Control-Allow-Origin': '*',
            },
          });
        }
      }

      const nodeStream = fs.createReadStream(fullPath);
      nodeStream.on('error', () => {});
      const webStream = Readable.toWeb(nodeStream) as ReadableStream;
      return new Response(webStream, {
        status: 200,
        headers: {
          'Content-Type': mimeType,
          'Content-Length': String(fileSize),
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
        },
      });
    } catch (err) {
      console.error('satsang-media error:', err);
      return new Response('Media not found', { status: 404 });
    }
  });
}

let mirrorStatus: MirrorStatus = 'unknown';
let mirrorProbe: Promise<void> | undefined;
const runDisplayHelper = promisify(execFile);

function refreshMirrorStatus(): Promise<void> {
  if (mirrorProbe) return mirrorProbe;
  const name = process.platform === 'win32' ? 'display-mirroring.exe' : 'display-mirroring';
  const helper = path.join(app.isPackaged ? path.dirname(process.execPath) : __dirname, name);
  mirrorProbe = (async () => {
    let next: MirrorStatus = 'unknown';
    try {
      const { stdout } = await runDisplayHelper(helper, [], { windowsHide: true, timeout: 3000, maxBuffer: 1024 });
      const result = stdout.trim();
      if (result === 'mirrored' || result === 'independent') next = result;
    } catch {
      // Display queries can be unavailable on remote desktops or during a driver transition.
    }
    if (mirrorStatus !== next) {
      mirrorStatus = next;
      for (const win of activeMainWindows) {
        if (!win.isDestroyed()) win.webContents.send('displays:changed', getAllDisplayInfos(win));
      }
    }
  })().finally(() => { mirrorProbe = undefined; });
  return mirrorProbe;
}

function getAllDisplayInfos(win: BrowserWindow | null): DisplayInfo[] {
  const primary = screen.getPrimaryDisplay();
  const consoleScreen = win ? screen.getDisplayMatching(win.getBounds()) : primary;
  const liveId = win && win.webContents.id === presentationOwner ? outputDisplayId : null;
  return describeDisplays(screen.getAllDisplays(), consoleScreen, primary.id, liveId, mirrorStatus);
}

function getRendererEntryUrl(query?: string): { devUrl?: string; filePath?: string; search?: string } {
  const devServer = process.env.VITE_DEV_SERVER_URL;
  if (devServer) {
    return { devUrl: query ? `${devServer}?${query}` : devServer };
  }
  const indexHtml = path.join(__dirname, '..', 'dist', 'index.html');
  return { filePath: indexHtml, search: query };
}

function getAppIconPath(): string | undefined {
  const isWin = process.platform === 'win32';
  const candidateFolders = [
    path.join(__dirname, '../public'),
    path.join(__dirname, '../dist'),
    path.join(process.resourcesPath, 'app.asar.unpacked/public'),
    path.join(process.resourcesPath, 'app.asar.unpacked/dist'),
    path.join(process.resourcesPath, 'public'),
    path.join(process.resourcesPath, 'dist'),
    path.join(app.getAppPath(), 'public'),
    path.join(app.getAppPath(), 'dist'),
  ];

  if (isWin) {
    for (const folder of candidateFolders) {
      const ico = path.join(folder, 'logo.ico');
      if (fs.existsSync(ico)) return ico;
    }
  }

  for (const folder of candidateFolders) {
    const png = path.join(folder, 'logo.png');
    if (fs.existsSync(png)) return png;
  }

  for (const folder of candidateFolders) {
    const webp = path.join(folder, 'logo.webp');
    if (fs.existsSync(webp)) return webp;
  }

  return undefined;
}

function createMainWindow(
  params?: { initialZipPath?: string; isNewProject?: boolean },
  temporary = false,
): BrowserWindow {
  nativeTheme.themeSource = 'dark';
  const consoleScreen = screen.getAllDisplays().find((display) => display.internal) ?? screen.getPrimaryDisplay();
  const area = consoleScreen.workArea;
  const width = Math.min(1480, area.width);
  const height = Math.min(920, area.height);
  const iconPath = getAppIconPath();
  const isMac = process.platform === 'darwin';
  const win = new BrowserWindow({
    x: area.x + Math.floor((area.width - width) / 2),
    y: area.y + Math.floor((area.height - height) / 2),
    width,
    height,
    minWidth: Math.min(1120, width),
    minHeight: Math.min(700, height),
    backgroundColor: '#08090c',
    title: 'Gifts Presenter',
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    titleBarOverlay: isMac
      ? false
      : {
          color: '#0b0d13',
          symbolColor: '#f1f5f9',
          height: 42,
        },
    trafficLightPosition: isMac ? { x: 14, y: 13 } : undefined,
    icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  const senderId = win.webContents.id;

  if (iconPath && !isMac) {
    win.setIcon(iconPath);
  }

  activeMainWindows.add(win);
  win.on('move', scheduleDisplayRefresh);
  win.on('resize', scheduleDisplayRefresh);
  if (temporary) {
    temporaryWindowIds.add(win.id);
  }
  if (powerSaveId === null) {
    powerSaveId = powerSaveBlocker.start('prevent-display-sleep');
  }

  if (params) {
    initialDataByWindowId.set(win.id, params);
  }

  const target = getRendererEntryUrl();
  if (target.devUrl) {
    win.loadURL(target.devUrl);
  } else if (target.filePath) {
    win.loadFile(target.filePath);
  }

  let checkingClose = false;
  win.on('close', async (e) => {
    if (closingAllowedWindows.has(win.id)) {
      closingAllowedWindows.delete(win.id);
      return;
    }

    if (win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed()) {
      return;
    }

    e.preventDefault();
    if (checkingClose) return;
    checkingClose = true;
    try {
      const songs = await listAllSongs(win.id).catch(() => null);
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      if (songs?.length === 0) {
        closingAllowedWindows.add(win.id);
        win.close();
      } else {
        win.webContents.send('window:request-close');
      }
    } finally {
      checkingClose = false;
    }
  });

  win.on('closed', () => {
    closingAllowedWindows.delete(win.id);
    activeMainWindows.delete(win);
    initialDataByWindowId.delete(win.id);
    if (temporaryWindowIds.has(win.id)) {
      const tempDir = getStorageRoot(win.id);
      temporaryWindowIds.delete(win.id);
      fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }

    if (presentationOwner === senderId || activeMainWindows.size === 0) {
      if (outputWindow && !outputWindow.isDestroyed()) {
        outputWindow.close();
      }
    }
  });

  return win;
}

function openOrUpdateOutputWindow(
  owner: BrowserWindow,
  payload: PresentationPayload,
  preferredDisplayId?: number | null,
  displays = getAllDisplayInfos(owner),
): { isPreviewFallback: boolean } {
  const externalDisplay = selectAudienceDisplay(displays, preferredDisplayId);
  const isPreviewFallback = externalDisplay === null;
  const previousWindow = outputWindow;
  const targetId = externalDisplay?.id ?? null;

  latestPresentationPayload = {
    ...payload,
    isPreviewFallback,
  };

  if (previousWindow && !previousWindow.isDestroyed() && outputDisplayId === targetId) {
    if (externalDisplay) {
      const bounds = previousWindow.getBounds();
      const target = externalDisplay.bounds;
      if (bounds.x !== target.x || bounds.y !== target.y || bounds.width !== target.width || bounds.height !== target.height) {
        previousWindow.setBounds(target);
      }
    }
    previousWindow.webContents.send('presentation:update', latestPresentationPayload);
    if (!previousWindow.isVisible()) previousWindow.show();
    return { isPreviewFallback };
  }

  const preloadPath = path.join(__dirname, 'preload.cjs');
  const iconPath = getAppIconPath();
  const isMac = process.platform === 'darwin';

  if (externalDisplay) {
    outputWindow = new BrowserWindow({
      focusable: false,
      x: externalDisplay.bounds.x,
      y: externalDisplay.bounds.y,
      width: externalDisplay.bounds.width,
      height: externalDisplay.bounds.height,
      frame: false,
      titleBarStyle: 'hidden',
      fullscreen: !isMac,
      simpleFullscreen: false,
      kiosk: !isMac,
      hasShadow: false,
      enableLargerThanScreen: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      autoHideMenuBar: true,
      backgroundColor: '#000000',
      icon: iconPath,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    outputWindow.setBounds(externalDisplay.bounds);
    outputWindow.setAlwaysOnTop(true, 'screen-saver');
    if (process.platform !== 'win32') {
      outputWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
  } else {
    // Single-Monitor Fallback: resizable preview window
    outputWindow = new BrowserWindow({
      useContentSize: true,
      width: 960,
      height: 540,
      minWidth: 480,
      minHeight: 270,
      frame: true,
      fullscreen: false,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      title: 'Audience Output — Stage Preview',
      backgroundColor: '#000000',
      icon: iconPath,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    if (iconPath && !isMac) {
      outputWindow.setIcon(iconPath);
    }
  }

  outputDisplayId = targetId;
  const createdWindow = outputWindow;
  if (previousWindow && !previousWindow.isDestroyed()) previousWindow.close();
  const target = getRendererEntryUrl('window=output');
  if (target.devUrl) {
    outputWindow.loadURL(target.devUrl);
  } else if (target.filePath) {
    outputWindow.loadFile(target.filePath, { search: target.search });
  }

  createdWindow.webContents.on('did-finish-load', () => {
    if (outputWindow === createdWindow && latestPresentationPayload) {
      createdWindow.webContents.send('presentation:update', latestPresentationPayload);
    }
  });

  createdWindow.on('closed', () => {
    if (outputWindow !== createdWindow) return;
    outputWindow = null;
    presentationOwner = null;
    if (latestPresentationPayload) {
      latestPresentationPayload = { ...latestPresentationPayload, isPresenting: false };
    }
    if (!owner.isDestroyed()) owner.webContents.send('presentation:closed');
  });

  return { isPreviewFallback };
}

function updateDisplaysForWindow(win: BrowserWindow): DisplayInfo[] {
  const displays = getAllDisplayInfos(win);
  win.webContents.send('displays:changed', displays);
  if (win.webContents.id === presentationOwner && outputWindow && !outputWindow.isDestroyed() &&
      latestPresentationPayload?.isPresenting) {
    openOrUpdateOutputWindow(win, latestPresentationPayload, presentationDisplayId, displays);
  }
  return displays;
}

let displayRefreshTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleDisplayRefresh(): void {
  clearTimeout(displayRefreshTimer);
  displayRefreshTimer = setTimeout(() => {
    for (const win of activeMainWindows) {
      if (!win.isDestroyed()) updateDisplaysForWindow(win);
    }
  }, 150);
}

async function listAllSongs(winId?: number): Promise<SongPackage[]> {
  await ensureStorageDirs(winId);
  const songsDir = getSongsDir(winId);
  const entries = await fsp.readdir(songsDir, { withFileTypes: true }).catch(() => []);
  const songs: SongPackage[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const jsonPath = path.join(songsDir, entry.name, 'song.json');
    try {
      const raw = await fsp.readFile(jsonPath, 'utf-8');
      const parsed = JSON.parse(raw) as SongPackage;
      parsed.syncedLines = normalizeSyncedLines(parsed.syncedLines ?? [], parsed.duration);
      parsed.styleConfig = { ...DEFAULT_STYLE_CONFIG, ...(parsed.styleConfig ?? {}) };
      songs.push(parsed);
    } catch {
      // Skip incomplete or corrupt song folder
    }
  }

  songs.sort((a, b) => {
    const orderA = typeof a.orderIndex === 'number' ? a.orderIndex : Infinity;
    const orderB = typeof b.orderIndex === 'number' ? b.orderIndex : Infinity;
    if (orderA !== orderB) return orderA - orderB;
    return a.title.localeCompare(b.title);
  });
  return songs;
}

async function reorderSongsOnDisk(orderedIds: string[], winId?: number): Promise<SongPackage[]> {
  await ensureStorageDirs(winId);
  await waitForWorkspaceWrites(winId);
  const idToOrder = new Map(orderedIds.map((id, idx) => [id, idx]));
  const songs = await listAllSongs(winId);

  for (const song of songs) {
    const newIdx = idToOrder.get(song.id);
    if (newIdx !== undefined && song.orderIndex !== newIdx) {
      song.orderIndex = newIdx;
      await saveSongToDisk(song, winId);
    }
  }

  songs.sort((a, b) => {
    const orderA = typeof a.orderIndex === 'number' ? a.orderIndex : Infinity;
    const orderB = typeof b.orderIndex === 'number' ? b.orderIndex : Infinity;
    if (orderA !== orderB) return orderA - orderB;
    return a.title.localeCompare(b.title);
  });
  return songs;
}

async function waitForWorkspaceWrites(winId?: number): Promise<void> {
  const prefix = getSongsDir(winId) + path.sep;
  await Promise.allSettled([...pendingSongWrites]
    .filter(([dir]) => dir.startsWith(prefix))
    .map(([, write]) => write));
}

async function saveSongToDisk(song: SongPackage, winId?: number): Promise<SongPackage> {
  const songDir = path.join(getSongsDir(winId), song.id);
  const previous = pendingSongWrites.get(songDir);
  const pending = (async () => {
    await previous?.catch(() => {});
    return writeSongFile(songDir, song);
  })();
  pendingSongWrites.set(songDir, pending);
  try {
    return await pending;
  } finally {
    if (pendingSongWrites.get(songDir) === pending) pendingSongWrites.delete(songDir);
  }
}

async function writeSongFile(songDir: string, song: SongPackage): Promise<SongPackage> {
  await fsp.mkdir(songDir, { recursive: true });
  const normalized: SongPackage = {
    ...song,
    syncedLines: normalizeSyncedLines(song.syncedLines, song.duration),
    styleConfig: { ...DEFAULT_STYLE_CONFIG, ...song.styleConfig },
    updatedAt: new Date().toISOString(),
  };
  const jsonPath = path.join(songDir, 'song.json');
  const tmpPath = `${jsonPath}.${randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tmpPath, JSON.stringify(normalized, null, 2), 'utf-8');
    await fsp.rename(tmpPath, jsonPath);
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
  return normalized;
}

async function readSettingsFromDisk(winId?: number): Promise<AppSettings> {
  const defaults: AppSettings = {
    audioSinkId: '',
    preferredDisplayId: null,
    elevenLabsApiKey: '',
    localAlignerCommand: '',
  };
  try {
    const raw = await fsp.readFile(getSettingsPath(winId), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...defaults,
      ...parsed,
    } satisfies AppSettings;
  } catch {
    return defaults;
  }
}

async function writeSettingsToDisk(settings: AppSettings, winId?: number): Promise<AppSettings> {
  await ensureStorageDirs(winId);
  await fsp.writeFile(getSettingsPath(winId), JSON.stringify(settings, null, 2), 'utf-8');
  return settings;
}

async function generateProjectZipBytes(
  songs: SongPackage[],
  settings: AppSettings,
  winId?: number,
): Promise<Buffer> {
  const zip = new JSZip();
  const projectManifest = {
    version: 1,
    appName: 'Gifts Presenter',
    exportedAt: new Date().toISOString(),
    settings,
    songs: [] as SongPackage[],
  };

  for (const song of songs) {
    const bundledSong: SongPackage = { ...song, styleConfig: { ...song.styleConfig } };
    try {
      const audioFull = resolveSafeStoragePath(song.audioPath, winId);
      const audioExt = path.extname(audioFull) || '.mp3';
      const zipAudioPath = `songs/${song.id}/audio${audioExt}`;
      const audioBuf = await fsp.readFile(audioFull);
      if (audioBuf.length === 0) throw new Error('The audio file is empty.');
      zip.file(zipAudioPath, audioBuf, { compression: /\.(mp3|m4a|flac)$/i.test(audioExt) ? 'STORE' : 'DEFLATE' });
      bundledSong.audioPath = zipAudioPath;
    } catch (err) {
      throw new Error(`Cannot export project. Audio for "${song.title}" is unreadable.`, { cause: err });
    }

    if (
      (song.styleConfig.backgroundType === 'image' || song.styleConfig.backgroundType === 'video') &&
      song.styleConfig.backgroundSrc &&
      !song.styleConfig.backgroundSrc.startsWith('http')
    ) {
      try {
        const bgFull = resolveSafeStoragePath(song.styleConfig.backgroundSrc, winId);
        const bgName = path.basename(bgFull);
        const zipBgPath = `songs/${song.id}/assets/${bgName}`;
        zip.file(zipBgPath, await fsp.readFile(bgFull));
        bundledSong.styleConfig.backgroundSrc = zipBgPath;
      } catch {}
    }

    if (song.styleConfig.fontAssetPath) {
      try {
        const fontFull = resolveSafeStoragePath(song.styleConfig.fontAssetPath, winId);
        const fontName = path.basename(fontFull);
        const zipFontPath = `songs/${song.id}/assets/${fontName}`;
        zip.file(zipFontPath, await fsp.readFile(fontFull));
        bundledSong.styleConfig.fontAssetPath = zipFontPath;
      } catch {}
    }

    projectManifest.songs.push(bundledSong);
  }

  zip.file('project.json', JSON.stringify(projectManifest, null, 2));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

const projectManifestNames = ['project.json', 'manifest.json', 'song.json'];

async function loadProjectArchive(selectedPath: string): Promise<JSZip> {
  const isFolder = (await fsp.stat(selectedPath)).isDirectory();
  const selectedName = path.basename(selectedPath);
  if (!isFolder && !projectManifestNames.includes(selectedName)) {
    const bytes = await fsp.readFile(selectedPath);
    try {
      return await JSZip.loadAsync(bytes);
    } catch (cause) {
      throw new Error('Cannot read this ZIP. Choose a project archive or its extracted project folder.', { cause });
    }
  }

  // Safari can expand a downloaded ZIP. Read only the files used by its manifest.
  const root = await fsp.realpath(isFolder ? selectedPath : path.dirname(selectedPath));
  const zip = new JSZip();
  async function addFile(name: string): Promise<Buffer | null> {
    const relative = name.replace(/\\/g, '/');
    if (path.isAbsolute(relative) || relative.split('/').includes('..')) {
      throw new Error('A project file points outside the selected folder.');
    }
    let target: string;
    try {
      target = await fsp.realpath(path.join(root, relative));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    const withinRoot = path.relative(root, target);
    if (withinRoot === '..' || withinRoot.startsWith('..' + path.sep) || path.isAbsolute(withinRoot)) {
      throw new Error('A project file points outside the selected folder.');
    }
    if (!(await fsp.stat(target)).isFile()) throw new Error('Expected a project file: ' + name);
    const data = await fsp.readFile(target);
    zip.file(relative, data);
    return data;
  }

  for (const name of isFolder ? projectManifestNames : [selectedName]) {
    const bytes = await addFile(name);
    if (!bytes) continue;
    const manifest = JSON.parse(bytes.toString('utf8'));
    const songs = name === 'project.json' ? manifest.songs : [manifest];
    if (!Array.isArray(songs)) throw new Error('Project is missing its song list.');
    for (const song of songs) {
      const style = song?.styleConfig;
      const background = ['image', 'video'].includes(style?.backgroundType) ? style.backgroundSrc : null;
      for (const asset of [song?.audioPath, background, style?.fontAssetPath]) {
        if (typeof asset === 'string' && asset && !/^https?:/i.test(asset) && !zip.file(asset)) {
          await addFile(asset);
        }
      }
    }
    return zip;
  }
  throw new Error('Select the ZIP or the extracted folder containing project.json, manifest.json, or song.json.');
}

function projectOpenOptions(): Electron.OpenDialogOptions {
  const mac = process.platform === 'darwin';
  return {
    title: mac ? 'Select a project ZIP or its extracted folder' : 'Select a project ZIP or an extracted project manifest',
    properties: mac ? ['openFile', 'openDirectory'] : ['openFile'],
    filters: mac ? undefined : [{ name: 'Project archives and manifests', extensions: ['zip', 'json'] }],
  };
}

async function importProjectZipFile(
  zipFilePath: string,
  winId?: number,
): Promise<{ importedCount: number; songs: SongPackage[] }> {
  await ensureStorageDirs(winId);
  const zip = await loadProjectArchive(zipFilePath);

  const projectJsonFile = zip.file('project.json');
  if (projectJsonFile) {
    // Multi-song project archive (.gifts.zip)
    const projectData = JSON.parse(await projectJsonFile.async('string'));
    const importedSongs: SongPackage[] = [];
    const songsDir = getSongsDir(winId);
    if (!Array.isArray(projectData.songs)) throw new Error('Project archive is missing its song list.');
    const entries = (projectData.songs as SongPackage[]).map((song) => {
      if (!song || typeof song.audioPath !== 'string') throw new Error('A song is missing its audio path.');
      const name = song.audioPath.replace(/\\/g, '/').replace(/^\/+/, '');
      const audio = zip.file(name);
      if (!audio) throw new Error(`Project archive is missing audio for "${song.title}".`);
      return { song, audio, name };
    });
    const createdDirs: string[] = [];

    try {
      for (const { song, audio, name } of entries) {
        const newId = `song-${randomUUID().slice(0, 8)}`;
        const songDir = path.join(songsDir, newId);
        createdDirs.push(songDir);
        await fsp.mkdir(path.join(songDir, 'assets'), { recursive: true });

        const audioBytes = await audio.async('nodebuffer');
        if (audioBytes.length === 0) throw new Error(`Project archive contains empty audio for "${song.title}".`);
        const audioExt = path.extname(name) || '.mp3';
        const destAudioRel = `${getWorkspacePrefix(winId)}songs/${newId}/audio${audioExt}`;
        await fsp.writeFile(resolveSafeStoragePath(destAudioRel, winId), audioBytes);

        const nextStyle = { ...DEFAULT_STYLE_CONFIG, ...song.styleConfig };
        if (nextStyle.backgroundSrc && !nextStyle.backgroundSrc.startsWith('http')) {
          const bgZipName = nextStyle.backgroundSrc.replace(/\\/g, '/').replace(/^\/+/, '');
          const bgEntry = zip.file(bgZipName);
          if (bgEntry) {
            const bgName = path.basename(bgZipName);
            const prefix = getWorkspacePrefix(winId);
            const destBgRel = `${prefix}songs/${newId}/assets/${bgName}`;
            await fsp.writeFile(resolveSafeStoragePath(destBgRel, winId), await bgEntry.async('nodebuffer'));
            nextStyle.backgroundSrc = destBgRel;
          }
        }

        if (nextStyle.fontAssetPath) {
          const fontZipName = nextStyle.fontAssetPath.replace(/\\/g, '/').replace(/^\/+/, '');
          const fontEntry = zip.file(fontZipName);
          if (fontEntry) {
            const fontName = path.basename(fontZipName);
            const prefix = getWorkspacePrefix(winId);
            const destFontRel = `${prefix}songs/${newId}/assets/${fontName}`;
            await fsp.writeFile(resolveSafeStoragePath(destFontRel, winId), await fontEntry.async('nodebuffer'));
            nextStyle.fontAssetPath = destFontRel;
          }
        }

        const importedSong: SongPackage = {
          ...song,
          id: newId,
          audioPath: destAudioRel,
          styleConfig: nextStyle,
          syncedLines: normalizeSyncedLines(song.syncedLines ?? [], song.duration),
        };

        await saveSongToDisk(importedSong, winId);
        importedSongs.push(importedSong);
      }

      if (projectData.settings) {
        await writeSettingsToDisk(projectData.settings, winId);
      }
    } catch (err) {
      await Promise.allSettled(createdDirs.map((dir) => fsp.rm(dir, { recursive: true, force: true })));
      throw err;
    }

    const allSongs = await listAllSongs(winId);
    return { importedCount: importedSongs.length, songs: allSongs };
  }

  // Single song package (.satsang.zip)
  const manifestFile = zip.file('manifest.json') ?? zip.file('song.json');
  if (manifestFile) {
    const manifest = JSON.parse(await manifestFile.async('string')) as SongPackage;
    const newId = `song-${randomUUID().slice(0, 8)}`;
    const songDir = path.join(getSongsDir(winId), newId);
    await fsp.mkdir(path.join(songDir, 'assets'), { recursive: true });

    const audioZipEntryName = manifest.audioPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const audioEntry = zip.file(audioZipEntryName);
    if (!audioEntry) {
      throw new Error(`Bundle missing audio entry: ${audioZipEntryName}`);
    }
    const audioExt = path.extname(audioZipEntryName) || '.mp3';
    const prefix = getWorkspacePrefix(winId);
    const destAudioRel = `${prefix}songs/${newId}/audio${audioExt}`;
    await fsp.writeFile(resolveSafeStoragePath(destAudioRel, winId), await audioEntry.async('nodebuffer'));

    const nextStyle = { ...DEFAULT_STYLE_CONFIG, ...manifest.styleConfig };
    if (
      (nextStyle.backgroundType === 'image' || nextStyle.backgroundType === 'video') &&
      nextStyle.backgroundSrc &&
      !nextStyle.backgroundSrc.startsWith('http')
    ) {
      const bgEntryName = nextStyle.backgroundSrc.replace(/\\/g, '/').replace(/^\/+/, '');
      const bgEntry = zip.file(bgEntryName);
      if (bgEntry) {
        const safeBgName = path.basename(bgEntryName);
        const destBgRel = `${prefix}songs/${newId}/assets/${safeBgName}`;
        await fsp.writeFile(resolveSafeStoragePath(destBgRel, winId), await bgEntry.async('nodebuffer'));
        nextStyle.backgroundSrc = destBgRel;
      }
    }

    if (nextStyle.fontAssetPath) {
      const fontEntryName = nextStyle.fontAssetPath.replace(/\\/g, '/').replace(/^\/+/, '');
      const fontEntry = zip.file(fontEntryName);
      if (fontEntry) {
        const safeFontName = path.basename(fontEntryName);
        const destFontRel = `${prefix}songs/${newId}/assets/${safeFontName}`;
        await fsp.writeFile(resolveSafeStoragePath(destFontRel, winId), await fontEntry.async('nodebuffer'));
        nextStyle.fontAssetPath = destFontRel;
      }
    }

    const importedSong: SongPackage = {
      ...manifest,
      id: newId,
      audioPath: destAudioRel,
      styleConfig: nextStyle,
      syncedLines: normalizeSyncedLines(manifest.syncedLines ?? [], manifest.duration),
    };

    await saveSongToDisk(importedSong, winId);
    const allSongs = await listAllSongs(winId);
    return { importedCount: 1, songs: allSongs };
  }

  throw new Error('Invalid archive: neither project.json nor manifest.json found');
}

function sanitizeFileSlug(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 48) || 'asset';
}

function extractWordsFromGenericJson(data: unknown): AlignedWord[] {
  if (!data || typeof data !== 'object') return [];
  const obj = data as Record<string, unknown>;

  // ElevenLabs / standard { words: [{ text | word, start, end }] }
  if (Array.isArray(obj.words)) {
    return obj.words
      .map((w: unknown) => {
        const item = w as Record<string, unknown>;
        const text = String(item.word ?? item.text ?? '').trim();
        const start = Number(item.start ?? item.start_time ?? 0);
        const end = Number(item.end ?? item.end_time ?? start + 0.2);
        return { word: text, start, end };
      })
      .filter((w) => w.word.length > 0 && Number.isFinite(w.start));
  }

  // whisper.cpp -oj JSON format: { transcription: [{ timestamps: { from, to }, offsets: { from, to }, text, tokens? }] }
  if (Array.isArray(obj.transcription)) {
    const out: AlignedWord[] = [];
    for (const seg of obj.transcription as Array<Record<string, unknown>>) {
      const tokens = Array.isArray(seg.tokens) ? (seg.tokens as Array<Record<string, unknown>>) : null;
      if (tokens && tokens.length > 0) {
        for (const t of tokens) {
          const text = String(t.text ?? '').trim();
          if (!text || text.startsWith('[')) continue;
          const offsets = (t.offsets ?? {}) as Record<string, unknown>;
          const start = Number(offsets.from ?? 0) / 1000;
          const end = Number(offsets.to ?? Number(offsets.from ?? 0) + 200) / 1000;
          out.push({ word: text, start, end });
        }
      } else {
        const segText = String(seg.text ?? '').trim();
        const offsets = (seg.offsets ?? {}) as Record<string, unknown>;
        const segStart = Number(offsets.from ?? 0) / 1000;
        const segEnd = Number(offsets.to ?? segStart * 1000 + 1000) / 1000;
        const parts = segText.split(/\s+/).filter(Boolean);
        const span = Math.max(0.1, segEnd - segStart);
        parts.forEach((p, idx) => {
          out.push({
            word: p,
            start: segStart + (idx / parts.length) * span,
            end: segStart + ((idx + 1) / parts.length) * span,
          });
        });
      }
    }
    return out;
  }

  return [];
}

function showOpenDialogFor(
  win: BrowserWindow | null | undefined,
  options: Electron.OpenDialogOptions,
): Promise<Electron.OpenDialogReturnValue> {
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options);
}

function showSaveDialogFor(
  win: BrowserWindow | null | undefined,
  options: Electron.SaveDialogOptions,
): Promise<Electron.SaveDialogReturnValue> {
  return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options);
}

function registerIpcHandlers(): void {
  ipcMain.handle('displays:refresh', async (event) => {
    await refreshMirrorStatus();
    const win = BrowserWindow.fromWebContents(event.sender);
    return win && activeMainWindows.has(win) ? updateDisplaysForWindow(win) : getAllDisplayInfos(win);
  });
  ipcMain.handle('displays:getAll', async (event) => {
    await refreshMirrorStatus();
    return getAllDisplayInfos(BrowserWindow.fromWebContents(event.sender));
  });

  ipcMain.handle(
    'presentation:start',
    (event, payload: PresentationPayload, preferredDisplayId?: number | null) => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || !activeMainWindows.has(window)) throw new Error('Start the presentation from a project window.');
      if (presentationOwner !== null && presentationOwner !== event.sender.id) {
        throw new Error('The presentation is already controlled by another project window.');
      }
      presentationDisplayId = preferredDisplayId ?? null;
      const result = openOrUpdateOutputWindow(window, { ...payload, isPresenting: true }, presentationDisplayId);
      presentationOwner = event.sender.id;
      return result;
    },
  );

  ipcMain.handle('presentation:stop', (event) => {
    if (presentationOwner === null) return;
    if (presentationOwner !== event.sender.id) throw new Error('Stop the presentation from its project window.');
    if (latestPresentationPayload) {
      latestPresentationPayload = { ...latestPresentationPayload, isPresenting: false };
    }
    if (outputWindow && !outputWindow.isDestroyed()) {
      outputWindow.close();
    }
  });

  ipcMain.on('presentation:aspectRatio', (event, ratio: number) => {
    if (!outputWindow || event.sender !== outputWindow.webContents || !Number.isFinite(ratio) || ratio <= 0) return;
    for (const owner of activeMainWindows) {
      if (!owner.isDestroyed() && owner.webContents.id === presentationOwner) {
        owner.webContents.send('presentation:aspectRatio', ratio);
        break;
      }
    }
  });

  ipcMain.on('presentation:sync', (event, payload: PresentationPayload) => {
    if (presentationOwner !== event.sender.id || !outputWindow || outputWindow.isDestroyed()) return;
    latestPresentationPayload = {
      ...payload,
      isPresenting: true,
      isPreviewFallback: latestPresentationPayload?.isPreviewFallback ?? payload.isPreviewFallback,
    };
    outputWindow.webContents.send('presentation:update', latestPresentationPayload);
  });

  ipcMain.on('audio-visualizer-tick', (event, payload: unknown) => {
    if (presentationOwner === event.sender.id && outputWindow && !outputWindow.isDestroyed()) {
      outputWindow.webContents.send('audio-visualizer-tick', payload);
    }
  });

  ipcMain.handle('presentation:getLatest', () => latestPresentationPayload);

  ipcMain.handle('songs:list', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return listAllSongs(win?.id);
  });

  ipcMain.handle('songs:reorder', async (event, orderedIds: string[]) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return reorderSongsOnDisk(orderedIds, win?.id);
  });

  ipcMain.handle(
    'songs:create',
    async (
      event,
      input: {
        title: string;
        audioSourcePath: string;
        rawLyrics: string;
        duration: number;
        syncedLines?: SongPackage['syncedLines'];
        styleConfig?: SongPackage['styleConfig'];
      },
    ) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const winId = win?.id;
      await ensureStorageDirs(winId);
      const id = `song-${randomUUID().slice(0, 8)}`;
      const songDir = path.join(getSongsDir(winId), id);
      await fsp.mkdir(songDir, { recursive: true });

      const ext = path.extname(input.audioSourcePath).toLowerCase() || '.mp3';
      const audioDestName = `audio${ext}`;
      const audioDestPath = path.join(songDir, audioDestName);
      await fsp.copyFile(input.audioSourcePath, audioDestPath);

      const prefix = getWorkspacePrefix(winId);
      const song: SongPackage = {
        id,
        title: input.title.trim() || path.basename(input.audioSourcePath, ext),
        audioPath: `${prefix}songs/${id}/${audioDestName}`,
        duration: input.duration || 0,
        rawLyrics: input.rawLyrics ?? '',
        syncedLines: normalizeSyncedLines(input.syncedLines ?? [], input.duration || undefined),
        styleConfig: { ...DEFAULT_STYLE_CONFIG, ...(input.styleConfig ?? {}) },
        globalOffsetSeconds: 0,
      };
      return saveSongToDisk(song, winId);
    },
  );

  ipcMain.handle('songs:save', (event, song: SongPackage) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return saveSongToDisk(song, win?.id);
  });

  ipcMain.handle('songs:createDemo', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    await ensureStorageDirs(winId);
    const id = `song-demo-${randomUUID().slice(0, 6)}`;
    const songDir = path.join(getSongsDir(winId), id);
    await fsp.mkdir(songDir, { recursive: true });

    // Synthesize deterministic 20s 22050Hz 16-bit mono WAV:
    // Low tanpura drone (110Hz + 165Hz, filtered out by 300Hz-3400Hz bandpass!)
    // + 4 clear vocal-band (523Hz/659Hz/784Hz) phrases matching the 4 demo verses.
    const sampleRate = 22050;
    const duration = 20;
    const totalSamples = sampleRate * duration;
    const phrases = [
      { start: 1.0, end: 4.3, freq: 523.25, text: 'Om Shanti Shanti Shantih — Peace within every heart' },
      { start: 5.1, end: 8.6, freq: 587.33, text: 'May stillness guide our breath and silence our mind' },
      { start: 9.5, end: 13.4, freq: 659.25, text: 'In the light of truth, one song unites ten thousand souls' },
      { start: 14.3, end: 18.2, freq: 523.25, text: 'Hari Om Tat Sat — Eternal presence, boundless grace' },
    ];

    const dataBytes = totalSamples * 2;
    const wav = Buffer.alloc(44 + dataBytes);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + dataBytes, 4);
    wav.write('WAVE', 8);
    wav.write('fmt ', 12);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); // PCM
    wav.writeUInt16LE(1, 22); // mono
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(dataBytes, 40);

    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      let sig = 0.12 * Math.sin(2 * Math.PI * 110 * t) + 0.08 * Math.sin(2 * Math.PI * 165 * t);
      for (const p of phrases) {
        if (t >= p.start && t <= p.end) {
          const env = Math.min(1, (t - p.start) / 0.12) * Math.min(1, (p.end - t) / 0.18);
          sig +=
            env *
            (0.38 * Math.sin(2 * Math.PI * p.freq * t) +
              0.18 * Math.sin(2 * Math.PI * p.freq * 2 * t));
        }
      }
      const clamped = Math.max(-0.98, Math.min(0.98, sig));
      wav.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
    }

    const prefix = getWorkspacePrefix(winId);
    const audioRel = `${prefix}songs/${id}/audio.wav`;
    await fsp.writeFile(resolveSafeStoragePath(audioRel, winId), wav);

    const demoSong: SongPackage = {
      id,
      title: 'Satsang Opening Invocation (Demo)',
      audioPath: audioRel,
      duration,
      rawLyrics: phrases.map((p) => p.text).join('\n'),
      syncedLines: phrases.map((p, idx) => ({
        id: `demo-line-${idx}`,
        index: idx,
        startTime: p.start,
        endTime: p.end,
        text: p.text,
      })),
      styleConfig: { ...DEFAULT_STYLE_CONFIG },
      globalOffsetSeconds: 0,
    };

    return saveSongToDisk(demoSong, winId);
  });

  ipcMain.handle('songs:delete', async (event, songId: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    const prefix = `${getWorkspacePrefix(winId)}songs/${songId}`;
    const safeDir = resolveSafeStoragePath(prefix, winId);
    await pendingSongWrites.get(safeDir)?.catch(() => {});
    await fsp.rm(safeDir, { recursive: true, force: true });
  });

  ipcMain.handle('songs:pickAudio', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await showOpenDialogFor(win, {
      title: 'Select Satsang Audio Track',
      properties: ['openFile'],
      filters: [{ name: 'Audio Files', extensions: ['mp3', 'wav', 'flac', 'm4a'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const filePath = res.filePaths[0];
    return { filePath, fileName: path.basename(filePath) };
  });

  ipcMain.handle('media:readBuffer', async (event, relativePath: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const fullPath = resolveSafeStoragePath(relativePath, win?.id);
    const buf = await fsp.readFile(fullPath);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  });

  ipcMain.handle('lrc:importDialog', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await showOpenDialogFor(win, {
      title: 'Import Standard .LRC Timecode File',
      properties: ['openFile'],
      filters: [{ name: 'LRC Lyric Timecodes', extensions: ['lrc', 'txt'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const filePath = res.filePaths[0];
    const content = await fsp.readFile(filePath, 'utf-8');
    return { content, fileName: path.basename(filePath) };
  });

  ipcMain.handle('lrc:exportDialog', async (event, defaultName: string, content: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await showSaveDialogFor(win, {
      title: 'Export Standard .LRC File',
      defaultPath: `${sanitizeFileSlug(defaultName)}.lrc`,
      filters: [{ name: 'LRC Lyric Timecodes', extensions: ['lrc'] }],
    });
    if (res.canceled || !res.filePath) return false;
    await fsp.writeFile(res.filePath, content, 'utf-8');
    return true;
  });

  ipcMain.handle(
    'lyrics:exportFileDialog',
    async (
      event,
      defaultName: string,
      content: string,
      extension: string,
      filterName: string,
    ) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const ext = extension.replace(/^\.+/, '');
      const res = await showSaveDialogFor(win, {
        title: `Export ${filterName}`,
        defaultPath: `${sanitizeFileSlug(defaultName)}.${ext}`,
        filters: [{ name: filterName, extensions: [ext] }],
      });
      if (res.canceled || !res.filePath) return false;
      await fsp.writeFile(res.filePath, content, 'utf-8');
      return true;
    },
  );

  ipcMain.handle('bundle:export', async (event, songId: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    const prefix = `${getWorkspacePrefix(winId)}songs/${songId}`;
    const songDir = resolveSafeStoragePath(prefix, winId);
    const songJsonPath = path.join(songDir, 'song.json');
    const raw = await fsp.readFile(songJsonPath, 'utf-8');
    const song = JSON.parse(raw) as SongPackage;

    const saveRes = await showSaveDialogFor(win, {
      title: 'Export Portable .satsang.zip Bundle',
      defaultPath: `${sanitizeFileSlug(song.title)}.satsang.zip`,
      filters: [{ name: 'Satsang Song Bundle', extensions: ['zip'] }],
    });
    if (saveRes.canceled || !saveRes.filePath) {
      return { canceled: true };
    }

    const zip = new JSZip();
    const audioFullPath = resolveSafeStoragePath(song.audioPath, winId);
    const audioBaseName = path.basename(audioFullPath);
    const audioBuf = await fsp.readFile(audioFullPath);
    zip.file(`audio/${audioBaseName}`, audioBuf);

    const bundledSong: SongPackage = {
      ...song,
      audioPath: `audio/${audioBaseName}`,
      styleConfig: { ...song.styleConfig },
    };

    if (
      (song.styleConfig.backgroundType === 'image' || song.styleConfig.backgroundType === 'video') &&
      song.styleConfig.backgroundSrc &&
      !song.styleConfig.backgroundSrc.startsWith('http')
    ) {
      try {
        const bgFull = resolveSafeStoragePath(song.styleConfig.backgroundSrc, winId);
        const bgName = path.basename(bgFull);
        zip.file(`assets/${bgName}`, await fsp.readFile(bgFull));
        bundledSong.styleConfig.backgroundSrc = `assets/${bgName}`;
      } catch {
        // Keep reference as-is if missing
      }
    }

    if (song.styleConfig.fontAssetPath) {
      try {
        const fontFull = resolveSafeStoragePath(song.styleConfig.fontAssetPath, winId);
        const fontName = path.basename(fontFull);
        zip.file(`assets/${fontName}`, await fsp.readFile(fontFull));
        bundledSong.styleConfig.fontAssetPath = `assets/${fontName}`;
      } catch {
        // Ignore missing custom font
      }
    }

    zip.file('manifest.json', JSON.stringify(bundledSong, null, 2));
    const zipBytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    await fsp.writeFile(saveRes.filePath, zipBytes);
    return { canceled: false, filePath: saveRes.filePath };
  });

  ipcMain.handle('bundle:import', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    const res = await showOpenDialogFor(win, projectOpenOptions());
    if (res.canceled || res.filePaths.length === 0) return null;
    const result = await importProjectZipFile(res.filePaths[0], winId);
    return result.songs[result.songs.length - 1] ?? null;
  });

  ipcMain.handle('bundle:loadDemo', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    const candidatePaths = [
      path.join(app.getAppPath(), 'demo-project', 'Gifts-Demo-Bhajan.zip'),
      path.join(app.getAppPath(), 'demo-project', 'Gifts_Project_Demo_Project.gifts.zip'),
      path.join(process.resourcesPath, 'demo-project', 'Gifts-Demo-Bhajan.zip'),
      path.join(process.resourcesPath, 'demo-project', 'Gifts_Project_Demo_Project.gifts.zip'),
      path.join(__dirname, '..', 'demo-project', 'Gifts-Demo-Bhajan.zip'),
      path.join(process.cwd(), 'demo-project', 'Gifts-Demo-Bhajan.zip'),
      path.join(app.getPath('downloads'), 'Gifts_Project_Demo_Project.gifts.zip'),
      'C:\\Users\\User\\Downloads\\Gifts_Project_Demo_Project.gifts.zip',
      path.join(app.getPath('downloads'), 'Gifts_Project 2 bhajans.gifts.zip'),
      'C:\\Users\\User\\Downloads\\Gifts_Project 2 bhajans.gifts.zip',
    ];
    let demoPath: string | null = null;
    for (const p of candidatePaths) {
      if (fs.existsSync(p)) {
        demoPath = p;
        break;
      }
    }
    if (!demoPath) {
      throw new Error('Demo project package (Gifts-Demo-Bhajan.zip) not found.');
    }
    const result = await importProjectZipFile(demoPath, winId);
    return result.songs[result.songs.length - 1] ?? null;
  });

  ipcMain.handle('project:export', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    const saveRes = await showSaveDialogFor(win, {
      title: 'Export Full Gifts Presenter Project Backup',
      defaultPath: `Gifts_Project_${new Date().toISOString().slice(0, 10)}.gifts.zip`,
      filters: [{ name: 'Gifts Presenter Project (.gifts.zip)', extensions: ['zip'] }],
    });
    if (saveRes.canceled || !saveRes.filePath) {
      return { canceled: true };
    }

    await waitForWorkspaceWrites(winId);
    const songs = await listAllSongs(winId);
    const settings = await readSettingsFromDisk(winId);
    const zipBytes = await generateProjectZipBytes(songs, settings, winId);
    const tempFile = `${saveRes.filePath}.${randomUUID()}.tmp`;
    try {
      await fsp.writeFile(tempFile, zipBytes);
      await fsp.rename(tempFile, saveRes.filePath);
    } finally {
      await fsp.rm(tempFile, { force: true }).catch(() => {});
    }
    return { canceled: false, filePath: saveRes.filePath, songCount: songs.length };
  });

  ipcMain.handle('project:import', async (event, explicitFilePath?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    let targetPath = explicitFilePath;
    if (!targetPath) {
      const res = await showOpenDialogFor(win, projectOpenOptions());
      if (res.canceled || res.filePaths.length === 0) return null;
      targetPath = res.filePaths[0];
    }
    return importProjectZipFile(targetPath, winId);
  });

  ipcMain.handle('project:new', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    const songsDir = getSongsDir(winId);
    await waitForWorkspaceWrites(winId);
    await fsp.rm(songsDir, { recursive: true, force: true });
    await ensureStorageDirs(winId);
    return true;
  });

  ipcMain.handle('dialog:pickZip', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await showOpenDialogFor(win, projectOpenOptions());
    if (res.canceled || res.filePaths.length === 0) return null;
    const filePath = res.filePaths[0];
    return { filePath, fileName: path.basename(filePath) };
  });

  ipcMain.handle('window:openNew', async (_event, params?: { initialZipPath?: string; isNewProject?: boolean }) => {
    createMainWindow(params, true);
    return true;
  });

  ipcMain.handle('window:getInitialData', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return null;
    const data = initialDataByWindowId.get(win.id) ?? null;
    initialDataByWindowId.delete(win.id);
    return data;
  });

  ipcMain.handle('window:confirmClose', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      closingAllowedWindows.add(win.id);
      win.close();
    }
    return true;
  });

  ipcMain.handle('assets:list', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    await ensureStorageDirs(winId);
    const assets: MediaAsset[] = [];

    const bgFiles = await fsp.readdir(getBackgroundsDir(winId), { withFileTypes: true }).catch(() => []);
    for (const f of bgFiles) {
      if (!f.isFile()) continue;
      const ext = path.extname(f.name).toLowerCase();
      const kind = ['.mp4', '.webm', '.mov'].includes(ext) ? 'video' : 'image';
      const prefix = getWorkspacePrefix(winId);
      assets.push({
        id: `bg-${f.name}`,
        name: f.name,
        kind,
        relativePath: `${prefix}assets/backgrounds/${f.name}`,
      });
    }

    const fontFiles = await fsp.readdir(getFontsDir(winId), { withFileTypes: true }).catch(() => []);
    for (const f of fontFiles) {
      if (!f.isFile()) continue;
      const base = path.basename(f.name, path.extname(f.name));
      const prefix = getWorkspacePrefix(winId);
      assets.push({
        id: `font-${f.name}`,
        name: f.name,
        kind: 'font',
        relativePath: `${prefix}assets/fonts/${f.name}`,
        fontFamily: `SatsangFont_${sanitizeFileSlug(base)}`,
      });
    }

    return assets;
  });

  ipcMain.handle('assets:importBackground', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    await ensureStorageDirs(winId);
    const res = await showOpenDialogFor(win, {
      title: 'Import Background Image or Looping Video',
      properties: ['openFile'],
      filters: [
        { name: 'Images & Videos', extensions: ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'webm', 'mov'] },
      ],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const src = res.filePaths[0];
    const ext = path.extname(src).toLowerCase();
    const safeName = `${sanitizeFileSlug(path.basename(src, ext))}_${Date.now().toString(36)}${ext}`;
    const dest = path.join(getBackgroundsDir(winId), safeName);
    await fsp.copyFile(src, dest);
    const kind = ['.mp4', '.webm', '.mov'].includes(ext) ? 'video' : 'image';
    const prefix = getWorkspacePrefix(winId);
    return {
      id: `bg-${safeName}`,
      name: safeName,
      kind,
      relativePath: `${prefix}assets/backgrounds/${safeName}`,
    } satisfies MediaAsset;
  });

  ipcMain.handle('assets:importFont', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const winId = win?.id;
    await ensureStorageDirs(winId);
    const res = await showOpenDialogFor(win, {
      title: 'Import Custom Stage Font (.ttf / .otf)',
      properties: ['openFile'],
      filters: [{ name: 'Fonts', extensions: ['ttf', 'otf'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const src = res.filePaths[0];
    const ext = path.extname(src).toLowerCase();
    const baseSlug = sanitizeFileSlug(path.basename(src, ext));
    const safeName = `${baseSlug}_${Date.now().toString(36)}${ext}`;
    const dest = path.join(getFontsDir(winId), safeName);
    await fsp.copyFile(src, dest);
    const fontFamily = `SatsangFont_${baseSlug}`;
    const prefix = getWorkspacePrefix(winId);
    return {
      id: `font-${safeName}`,
      name: safeName,
      kind: 'font',
      relativePath: `${prefix}assets/fonts/${safeName}`,
      fontFamily,
    } satisfies MediaAsset;
  });

  ipcMain.handle('settings:get', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return readSettingsFromDisk(win?.id);
  });

  ipcMain.handle('settings:save', async (event, settings: AppSettings) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const saved = await writeSettingsToDisk(settings, win?.id);
    if (win && !win.isDestroyed() && presentationOwner === event.sender.id &&
        presentationDisplayId !== saved.preferredDisplayId) {
      presentationDisplayId = saved.preferredDisplayId;
      updateDisplaysForWindow(win);
    }
    return saved;
  });

  ipcMain.handle(
    'align:elevenlabs',
    async (
      _event,
      params: { audioRelativePath: string; rawLyrics: string; apiKey: string },
    ) => {
      if (!params.apiKey.trim()) {
        throw new Error('ElevenLabs API key is required for API Forced Alignment.');
      }
      const audioFullPath = resolveSafeStoragePath(params.audioRelativePath);
      const audioBytes = await fsp.readFile(audioFullPath);
      const form = new FormData();
      form.append('file', new Blob([audioBytes]), path.basename(audioFullPath));
      form.append('text', params.rawLyrics);

      const response = await fetch('https://api.elevenlabs.io/v1/forced-alignment', {
        method: 'POST',
        headers: {
          'xi-api-key': params.apiKey.trim(),
        },
        body: form,
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new Error(`Forced Alignment API error (${response.status}): ${bodyText}`);
      }

      const data = await response.json();
      const words = extractWordsFromGenericJson(data);
      if (words.length === 0) {
        throw new Error('Forced Alignment API returned no word timestamps.');
      }
      return words;
    },
  );

  ipcMain.handle(
    'align:localCli',
    async (
      _event,
      params: { audioRelativePath: string; rawLyrics: string; commandTemplate: string },
    ) => {
      if (!params.commandTemplate.trim()) {
        throw new Error('Local CLI forced aligner command is empty. Configure it in Settings.');
      }
      const audioFullPath = resolveSafeStoragePath(params.audioRelativePath);
      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'satsang-align-'));
      const lyricsFile = path.join(tmpDir, 'lyrics.txt');
      const outJsonFile = path.join(tmpDir, 'alignment.json');
      await fsp.writeFile(lyricsFile, params.rawLyrics, 'utf-8');

      try {
        const cmd = params.commandTemplate
          .replace(/\{audio\}/g, audioFullPath)
          .replace(/\{lyrics\}/g, lyricsFile)
          .replace(/\{out\}/g, outJsonFile);

        const { stdout } = await execAsync(cmd, { maxBuffer: 25 * 1024 * 1024 });

        let jsonData: unknown = null;
        if (fs.existsSync(outJsonFile)) {
          jsonData = JSON.parse(await fsp.readFile(outJsonFile, 'utf-8'));
        } else if (fs.existsSync(`${audioFullPath}.json`)) {
          // whisper.cpp -oj writes <audio>.json
          jsonData = JSON.parse(await fsp.readFile(`${audioFullPath}.json`, 'utf-8'));
        } else if (stdout.trim().startsWith('{') || stdout.trim().startsWith('[')) {
          jsonData = JSON.parse(stdout.trim());
        }

        const words = extractWordsFromGenericJson(jsonData);
        if (words.length === 0) {
          throw new Error(
            'Local CLI ran but produced no parseable word timestamps ({ words: [...] } or whisper.cpp JSON).',
          );
        }
        return words;
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  ipcMain.handle('app:info', (event) => ({
    platform: process.platform,
    userDataDir: getStorageRoot(),
    powerSaveActive: powerSaveId !== null && powerSaveBlocker.isStarted(powerSaveId),
    temporaryWorkspace: getWorkspacePrefix(BrowserWindow.fromWebContents(event.sender)?.id) !== '',
  }));
}

app.whenReady().then(async () => {
  if (process.platform === 'win32') {
    app.setAppUserModelId('org.gifts.presenter');
  }
  await ensureStorageDirs();
  registerMediaProtocol();
  registerIpcHandlers();

  const topologyChanged = () => {
    scheduleDisplayRefresh();
    void refreshMirrorStatus();
  };
  screen.on('display-added', topologyChanged);
  screen.on('display-removed', topologyChanged);
  screen.on('display-metrics-changed', topologyChanged);
  // Clone mode can change while Electron still reports exactly the same desktop.
  const mirrorTimer = setInterval(() => {
    if (activeMainWindows.size > 0 && app.isPackaged) void refreshMirrorStatus();
  }, 10000);
  mirrorTimer.unref();
  app.once('will-quit', () => clearInterval(mirrorTimer));

  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (powerSaveId !== null && powerSaveBlocker.isStarted(powerSaveId)) {
    powerSaveBlocker.stop(powerSaveId);
  }
  powerSaveId = null;
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
