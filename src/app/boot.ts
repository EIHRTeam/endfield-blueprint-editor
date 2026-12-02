/**
 * Application boot.
 *
 * This is the transcription of the original's bottom-of-file boot sequence
 * (`editor_app.js:683-688`):
 *
 *   buildList(); refreshInspector(); refreshSummary(); refreshHistory();
 *   $('bpName').value = data.name;
 *   resize(); fit(); selectTool('select');
 *   window.BlueprintEditor.ready = prepareScene(data).then(() => { $('loading').hidden = true; ... })
 *
 * The one part that is not a transcription is where the sprite set comes from. The original had it
 * pre-baked into the page at build time; Pillow now runs in the browser through Pyodide, so the boot
 * sequence bakes first and then proceeds unchanged.
 */
import { bakeCacheKey, readCachedBake, writeCachedBake } from './cache';
import { bakeBlueprint } from '../bake/bridge';
import { AssetStore, DEFAULT_DECODED_BUDGET } from '../render/assets';
import { installAssetDiagnostics, registerAssetStats, reportDiagnostic } from '../ui/desktopHost';
import type { AssetsManifest, BakeProgress } from '../bake/protocol';
import type { AssetIndex, BakePayload } from '../core/types';

export interface BootResult {
  payload: BakePayload;
  assets: AssetStore;
  licence: string;
  reports: Record<string, string>;
  /** True when the bake was served from IndexedDB rather than recomputed. */
  fromCache: boolean;
  /** Non-fatal draft-restore problem, surfaced by the status bar. */
  restoreNotice: string;
  /** True when the restored draft has devices. */
  restoredDevices: boolean;
}

export type ProgressReporter = (progress: BakeProgress) => void;

const BASE = import.meta.env.BASE_URL;

async function fetchManifest(): Promise<AssetsManifest> {
  const response = await fetch(`${BASE}assets-manifest.json`, { cache: 'no-cache' });
  if (!response.ok) throw Error(`无法读取资源清单（HTTP ${response.status}）`);
  return (await response.json()) as AssetsManifest;
}

async function stagedPyodideVersion(): Promise<string> {
  try {
    const response = await fetch(`${BASE}pyodide/vendor-manifest.json`, { cache: 'force-cache' });
    if (response.ok) return ((await response.json()) as { pyodideVersion?: string }).pyodideVersion ?? 'unknown';
  } catch {
    /* falls through to the sentinel */
  }
  return 'unknown';
}

function assetUrl(key: string, extension: string): string {
  return `${BASE}baked/assets/${key}.${extension}`;
}

const mimeType = (extension: 'png' | 'webp') => (extension === 'webp' ? 'image/webp' : 'image/png');

/**
 * Registers encoded sprites with the store. Nothing is decoded here: decoding every sprite up front
 * held ~780 MB of bitmaps for the whole session; the store now decodes each one on first use.
 */
function registerEncoded(images: Map<string, PrebakedImage>, assets: AssetStore): void {
  for (const [key, image] of images) assets.putEncoded(key, image.blob);
}

type EncodedImages = Map<string, { extension: 'png' | 'webp'; bytes: ArrayBuffer }>;

/** One encoded sprite as the store receives it. */
interface PrebakedImage {
  extension: 'png' | 'webp';
  blob: Blob;
}

function toBlobs(images: EncodedImages): Map<string, PrebakedImage> {
  return new Map(
    [...images].map(([key, { extension, bytes }]) => [
      key,
      { extension, blob: new Blob([bytes], { type: mimeType(extension) }) },
    ]),
  );
}

/** Restores the bake from IndexedDB, or runs it through Pyodide and stores it. */
async function bakeOrRestore(
  cached: Awaited<ReturnType<typeof readCachedBake>>,
  cacheKey: string,
  onProgress: ProgressReporter,
): Promise<{ payloadJson: string; reports: Record<string, string>; images: EncodedImages }> {
  if (cached) {
    onProgress({ phase: 'decode', message: '正在读取本机缓存…', ratio: 0 });
    return { payloadJson: cached.payload, reports: cached.reports, images: cached.images };
  }
  const result = await bakeBlueprint(BASE, { onProgress });
  const images: EncodedImages = new Map(
    result.assets.map(asset => [asset.key, { extension: asset.extension, bytes: asset.bytes }]),
  );
  await writeCachedBake({ key: cacheKey, payload: result.payload, reports: result.reports, images });
  return { payloadJson: result.payload, reports: result.reports, images };
}

interface PrebakedIndex {
  payload: string;
  reports: Record<string, string>;
  images: Array<[string, 'png' | 'webp', number, number]>;
}

/**
 * Desktop edition: sprites composed at build time (scripts/prebake_desktop.py), so the app opens
 * without running Pyodide. Returns null when the build has no prebaked set (falls back to baking).
 */
async function loadPrebaked(
  onProgress: ProgressReporter,
): Promise<{ payload: string; reports: Record<string, string>; images: Map<string, PrebakedImage> } | null> {
  try {
    onProgress({ phase: 'decode', message: '正在读取素材…', ratio: 0 });
    const [index, blob] = await Promise.all([
      fetch(`${BASE}baked/prebaked.json`, { cache: 'no-cache' }).then(response =>
        response.ok ? (response.json() as Promise<PrebakedIndex>) : null,
      ),
      fetch(`${BASE}baked/prebaked.bin`, { cache: 'no-cache' }).then(response =>
        response.ok ? response.blob() : null,
      ),
    ]);
    if (!index || !blob || !Array.isArray(index.images)) return null;
    // Blob slices share the one prebaked.bin buffer instead of copying 1600 ArrayBuffers.
    const images = new Map(
      index.images.map(([key, extension, offset, length]) => [
        key,
        { extension, blob: blob.slice(offset, offset + length, mimeType(extension)) },
      ]),
    );
    return { payload: index.payload, reports: index.reports, images };
  } catch {
    return null;
  }
}

/**
 * Bakes (or restores) the sprite set, then hands back everything the editor needs.
 *
 * Progress is reported through `onProgress`; the original showed a single static line while its assets
 * were already embedded, so the messages land in the existing `#loading` element rather than a new
 * progress surface.
 */
export async function boot(onProgress: ProgressReporter): Promise<BootResult> {
  installAssetDiagnostics();
  const prebaked = DESKTOP_EDITION ? await loadPrebaked(onProgress) : null;

  const licence = await fetch(`${BASE}assets/fonts/HarmonyOS_Sans_SC/LICENSE.txt`, { cache: 'force-cache' })
    .then(response => (response.ok ? response.text() : ''))
    .catch(() => '');

  let cached: Awaited<ReturnType<typeof readCachedBake>> = null;
  let payloadJson: string;
  let reports: Record<string, string>;
  let images: Map<string, PrebakedImage>;

  if (prebaked) {
    ({ payload: payloadJson, reports, images } = prebaked);
  } else {
    let encoded: EncodedImages;
    const manifest = await fetchManifest();
    const cacheKey = await bakeCacheKey({
      pyodideVersion: await stagedPyodideVersion(),
      contentDigest: manifest.contentDigest,
    });
    cached = await readCachedBake(cacheKey);
    ({ payloadJson, reports, images: encoded } = await bakeOrRestore(cached, cacheKey, onProgress));
    images = toBlobs(encoded);
  }

  const payload = JSON.parse(payloadJson) as BakePayload;
  const urls: AssetIndex = {};
  for (const [key, asset] of images) urls[key] = assetUrl(key, asset.extension);

  const assets = new AssetStore(urls, { onError: reportDiagnostic });
  registerEncoded(images, assets);
  const stats = assets.stats();
  reportDiagnostic(
    `素材按需解码：共 ${stats.encodedCount} 张，编码 ${(stats.encodedBytes / 1048576).toFixed(1)} MB，` +
      `解码缓存上限 ${(DEFAULT_DECODED_BUDGET / 1048576).toFixed(0)} MB`,
  );
  registerAssetStats(() => assets.stats());

  for (const key of Object.values(payload.sprites)) {
    if (!urls[key]) urls[key] = assetUrl(key, 'png');
  }

  return {
    payload,
    assets,
    licence,
    reports,
    fromCache: Boolean(cached || prebaked),
    restoreNotice: '',
    restoredDevices: false,
  };
}

/** The message the original's boot tail set, in the same order of precedence. */
export function startupMessage(result: BootResult): { text: string; error: boolean } {
  if (result.restoreNotice) return { text: result.restoreNotice, error: true };
  if (result.restoredDevices) return { text: '已恢复本机草稿', error: false };
  return { text: '选择设备或点击“示例”开始编辑', error: false };
}

export { BASE };
