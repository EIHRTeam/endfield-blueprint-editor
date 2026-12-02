import { assetMisses, type AssetStats } from '../render/assets';

/**
 * Bridge to the Windows desktop app (desktop/app.py), which serves this page and
 * the recognition API from one local origin and adds native file dialogs.
 * In the browser (or the web edition) every helper falls back to plain web behaviour.
 */

export interface DesktopFile {
  path: string;
  name: string;
  size: number;
}

export interface SaveOutcome {
  /** Full path chosen in the native save dialog (desktop app only). */
  path?: string;
  cancelled?: boolean;
}

let probe: Promise<boolean> | null = null;

/** True when the page is hosted by the desktop app. Cached after the first call. */
export function isDesktopHost(): Promise<boolean> {
  if (!DESKTOP_EDITION || !/^https?:$/.test(location.protocol)) return Promise.resolve(false);
  probe ??= fetch('/health', { cache: 'no-store' })
    .then(response => (response.ok ? response.json() : null))
    .then((body: { desktop?: unknown } | null) => body?.desktop === true)
    .catch(() => false);
  return probe;
}

async function call<T>(path: string, init: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: 'no-store', ...init });
  const body = (await response.json().catch(() => null)) as (T & { error?: unknown }) | null;
  if (!response.ok || !body) {
    const detail = body?.error;
    throw Error(typeof detail === 'string' ? detail : `桌面程序请求失败（HTTP ${response.status}）`);
  }
  return body;
}

/** Native multi-file open dialog; null when cancelled. */
export async function chooseDesktopFiles(): Promise<DesktopFile[] | null> {
  const body = await call<{ files?: DesktopFile[]; cancelled?: boolean }>('/api/desktop/choose', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  return body.files?.length ? body.files : null;
}

function anchorDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Save a file: native save dialog in the desktop app, a browser download elsewhere. */
export async function saveFile(blob: Blob, name: string): Promise<SaveOutcome> {
  // The web edition downloads synchronously, inside the click's user activation.
  if (!DESKTOP_EDITION || !(await isDesktopHost())) {
    anchorDownload(blob, name);
    return {};
  }
  return call<SaveOutcome>(`/api/desktop/save?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: blob,
  });
}

/** Sends one diagnostic line to the app's log, so a broken page can be diagnosed from app.log. */
export function reportToAppLog(message: string): void {
  if (!DESKTOP_EDITION) return;
  void call('/api/desktop/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: message.slice(0, 2000) }),
  }).catch(() => undefined);
}

/**
 * A renderer diagnostic: always to the console, and to the app log in the desktop edition.
 *
 * Used by the asset store, which decodes sprites on demand and can report exactly which ones failed.
 */
export function reportDiagnostic(message: string): void {
  console.warn(`[素材] ${message}`);
  reportToAppLog(message);
}

/** The asset store's decode-cache counters, registered by boot once the store exists. */
let assetStats: (() => AssetStats) | null = null;

export function registerAssetStats(provider: () => AssetStats): void {
  assetStats = provider;
}

const mb = (bytes: number) => `${(bytes / 2 ** 20).toFixed(0)}MB`;

/**
 * Watches a canvas for GPU context loss.
 *
 * A lost 2D context paints nothing and throws nothing, and every cached composite canvas loses its
 * pixels with it — so this logs the event with the memory picture and lets the caller rebuild.
 */
export function watchCanvasContext(
  canvas: HTMLCanvasElement,
  name: string,
  onRestored: () => void,
  stats?: () => AssetStats,
): () => void {
  let lostAt = 0;
  const lost = (event: Event) => {
    lostAt = performance.now();
    // Explicitly allow the browser to restore the context (the default for 2D canvases).
    event.preventDefault();
    const s = stats?.();
    reportDiagnostic(
      `画布上下文丢失：${name}（${canvas.width}×${canvas.height}）` +
        (s ? `；当时已解码 ${s.decodedCount} 张 ${mb(s.decodedBytes)}` : ''),
    );
  };
  const restored = () => {
    reportDiagnostic(`画布上下文已恢复：${name}，用时 ${Math.round(performance.now() - lostAt)}ms，重建缓存并重绘`);
    onRestored();
  };
  canvas.addEventListener('contextlost', lost);
  canvas.addEventListener('contextrestored', restored);
  return () => {
    canvas.removeEventListener('contextlost', lost);
    canvas.removeEventListener('contextrestored', restored);
  };
}

/**
 * Records image load failures in the app log.
 *
 * A broken `<img>` with an empty or undecodable source produces no HTTP request, so it leaves no
 * trace in the server log; without this the only evidence is a screenshot.
 */
export function installAssetDiagnostics(): void {
  if (!DESKTOP_EDITION) return;
  const failures = new Set<string>();
  let reported = 0;
  document.addEventListener(
    'error',
    event => {
      const target = event.target as HTMLElement | null;
      if (!(target instanceof HTMLImageElement)) return;
      const source = target.currentSrc || target.src || '(空 src)';
      failures.add(`${target.id || target.className || 'img'} <- ${source}`);
      if (reported >= 20) return;
      reported += 1;
      reportToAppLog(`图片加载失败：${target.id || target.className || 'img'} <- ${source}`);
    },
    true,
  );
  // Boot (reading + decoding ~2000 sprites) can take far longer than `load` on slow machines, so the
  // tally runs several times; a check while the UI is not built yet reports "0 个图片元素".
  const selfCheck = (label: string) => {
    const images = [...document.images];
    const broken = images.filter(image => image.complete && image.naturalWidth === 0);
    const samples = broken
      .slice(0, 8)
      .map(
        image =>
          `${image.id || image.className || image.parentElement?.className || 'img'} <- ${image.getAttribute('src') || '(空)'}`,
      );
    const misses = [...assetMisses];
    const memory = (performance as unknown as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    const canvas = document.getElementById('cv') as HTMLCanvasElement | null;
    reportToAppLog(
      `素材自检(${label})：图片元素 ${images.length} 个，加载失败 ${broken.length} 个，失败种类 ${failures.size} 种；` +
        `画布缺图 ${misses.length} 种${misses.length ? `（${misses.slice(0, 10).join('，')}）` : ''}；` +
        `画布 ${canvas ? `${canvas.width}x${canvas.height}` : '无'}；` +
        (memory
          ? `JS 内存 ${Math.round(memory.usedJSHeapSize / 2 ** 20)}/${Math.round(memory.jsHeapSizeLimit / 2 ** 20)} MB`
          : '') +
        statsLine(assetStats?.()) +
        (samples.length ? `；示例：${samples.join('；')}` : ''),
    );
  };
  window.addEventListener('load', () => {
    for (const [delay, label] of [
      [15_000, '15秒'],
      [60_000, '1分钟'],
      [300_000, '5分钟'],
    ] as const) {
      setTimeout(() => selfCheck(label), delay);
    }
  });
}

/** One line describing the decode cache, or '' before boot has created it. */
function statsLine(stats: AssetStats | undefined): string {
  if (!stats) return '';
  return (
    `；素材 编码 ${stats.encodedCount} 张 ${mb(stats.encodedBytes)}，已解码 ${stats.decodedCount} 张 ${mb(stats.decodedBytes)}` +
    `（解码 ${stats.decodesStarted} 次，失败 ${stats.decodesFailed}，淘汰 ${stats.evicted}，缺失 ${stats.missing}；` +
    `合成缓存 ${stats.composites}，丢失 ${stats.lostComposites}）`
  );
}
