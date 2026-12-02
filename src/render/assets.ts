/**
 * Asset loading and caching for the canvas renderer.
 *
 * Baked sprites arrive as encoded PNG/WEBP bytes (prebaked.bin, the IndexedDB bake cache or a fresh
 * bake). Only the encoded `Blob`s stay resident — about 26 MB for the full set. A sprite is decoded
 * the first time something asks for it, and decoded bitmaps live in a byte-bounded LRU. Decoding all
 * 1600-odd sprites up front held ~780 MB of bitmaps for the whole session, which low-memory machines
 * with integrated graphics could not sustain (canvases silently lost their contents).
 *
 * Nothing is ever a data URL: `<img>` tags get a blob URL of the encoded bytes.
 */
import type { AssetIndex } from '../core/types';

/**
 * An image the renderer can draw: either an `HTMLImageElement` loaded from an asset URL, or an
 * `ImageBitmap` decoded from encoded bytes.
 */
export type DrawableImage = HTMLImageElement | ImageBitmap;

/** Keys the renderer asked for but had nothing to draw (diagnostics only, capped). */
export const assetMisses = new Set<string>();

/** Records a miss for the "画布缺图" diagnostic without growing without bound. */
function noteMiss(entry: string): void {
  if (assetMisses.size < 500) assetMisses.add(entry);
}

export interface AssetEntry {
  image: DrawableImage | null;
  loaded: boolean;
  ready: Promise<DrawableImage>;
  /** Decoded size in bytes (width × height × 4); 0 for pinned entries that are never evicted. */
  bytes: number;
  /** `performance.now()` of the last `get`/`load`, for LRU eviction. */
  used: number;
  /** True when the entry was decoded from `encoded` and may be dropped and decoded again. */
  evictable: boolean;
}

export interface AssetStoreOptions {
  /** Diagnostic sink: missing sprites, decode failures, lost canvases. */
  onError?: (message: string) => void;
  /** Called whenever a sprite becomes drawable, so the scene can repaint. */
  onLoad?: () => void;
  /** Decoded-bitmap budget in bytes. Defaults to {@link DEFAULT_DECODED_BUDGET}. */
  decodedBudget?: number;
}

/** Decoded bitmaps kept around, in bytes. The full set is ~780 MB; a scene rarely needs 100 MB. */
export const DEFAULT_DECODED_BUDGET = 160 * 1024 * 1024;
/** Bitmaps used this recently are never evicted, so a preload → paint sequence cannot lose them. */
const EVICTION_GRACE_MS = 15_000;
/** How many distinct problems of each kind are reported before going quiet. */
const REPORT_LIMIT = 30;

export interface AssetStats {
  encodedCount: number;
  encodedBytes: number;
  decodedCount: number;
  decodedBytes: number;
  decodesStarted: number;
  decodesFailed: number;
  evicted: number;
  missing: number;
  composites: number;
  lostComposites: number;
}

function isLost(canvas: HTMLCanvasElement): boolean {
  const context = canvas.getContext('2d') as (CanvasRenderingContext2D & { isContextLost?: () => boolean }) | null;
  return !context || Boolean(context.isContextLost?.());
}

/**
 * Loads and caches every image the scene can draw.
 *
 * `get` is synchronous and never blocks: a sprite that is not decoded yet returns null, starts
 * decoding, and `onLoad` fires when it is ready so the caller can repaint.
 */
export class AssetStore {
  private readonly urls: AssetIndex;
  /** Object URLs for `<img>` tags; built from encoded bytes, so they cost no decode. */
  private readonly objectUrls = new Map<string, string>();
  /** Encoded sprites, decoded on demand. */
  private readonly encoded = new Map<string, Blob>();
  private readonly entries = new Map<string, AssetEntry>();
  private readonly customBodies = new Map<string, HTMLCanvasElement>();
  /** Tinted status badges keyed by `${assetKey}|${color}`. */
  private readonly statusColors = new Map<string, HTMLCanvasElement>();
  private readonly onError: (message: string) => void;
  private readonly loadListeners = new Set<() => void>();
  private readonly budget: number;
  private decodedBytes = 0;
  private evictTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly reported = new Set<string>();
  private readonly counters = { decodesStarted: 0, decodesFailed: 0, evicted: 0, missing: 0, lostComposites: 0 };

  constructor(urls: AssetIndex, options: AssetStoreOptions = {}) {
    this.urls = urls;
    this.onError = options.onError ?? (() => {});
    if (options.onLoad) this.loadListeners.add(options.onLoad);
    this.budget = options.decodedBudget ?? DEFAULT_DECODED_BUDGET;
  }

  /** Subscribes to "a sprite became drawable". Returns the unsubscribe function. */
  onLoaded(listener: () => void): () => void {
    this.loadListeners.add(listener);
    return () => this.loadListeners.delete(listener);
  }

  private notifyLoad(): void {
    for (const listener of this.loadListeners) listener();
  }

  /** Reports a problem once per `id`, up to {@link REPORT_LIMIT} distinct ids. */
  private report(id: string, message: string): void {
    if (this.reported.has(id) || this.reported.size >= REPORT_LIMIT) return;
    this.reported.add(id);
    this.onError(message);
  }

  /** Registers a URL discovered after construction (e.g. a lazily baked product badge). */
  setUrl(key: string, url: string): void {
    this.urls[key] = url;
  }

  /** True when the asset exists — decoded already or decodable on demand. Never starts a decode. */
  has(key: string | null | undefined): boolean {
    if (!key) return false;
    return Boolean(this.entries.get(key)?.loaded || this.encoded.has(key));
  }

  /**
   * The decoded image, or null while it is not decoded yet. A miss on an encoded sprite starts its
   * decode; a key that exists nowhere is reported once.
   */
  get(key: string | null | undefined): DrawableImage | null {
    if (!key) return null;
    const entry = this.entries.get(key);
    if (entry) {
      entry.used = performance.now();
      if (!entry.loaded) noteMiss(`${key}(解码中)`);
      return entry.loaded ? entry.image : null;
    }
    if (this.encoded.has(key)) {
      void this.load(key).catch(() => undefined);
      noteMiss(`${key}(解码中)`);
      return null;
    }
    noteMiss(`${key}(未注册)`);
    if (!this.urls[key]) {
      this.counters.missing += 1;
      this.report(`missing:${key}`, `素材缺失：${key} 不在素材包里`);
    }
    return null;
  }

  /**
   * The URL an asset key resolves to, for plain `<img>` elements.
   *
   * Encoded sprites are exposed through a blob URL of their bytes; falling back to the manifest URL
   * keeps static assets loading normally.
   */
  urlsFor(key: string | null | undefined): string {
    if (!key) return '';
    const known = this.objectUrls.get(key);
    if (known) return known;
    const blob = this.encoded.get(key);
    if (blob && typeof URL.createObjectURL === 'function') {
      const url = URL.createObjectURL(blob);
      this.objectUrls.set(key, url);
      return url;
    }
    if (!this.urls[key]) {
      this.counters.missing += 1;
      this.report(`missing:${key}`, `素材缺失：${key} 不在素材包里（列表图标）`);
    }
    return this.urls[key] ?? '';
  }

  /** Releases every object URL. The store owns them for its lifetime. */
  dispose(): void {
    for (const url of this.objectUrls.values()) URL.revokeObjectURL(url);
    this.objectUrls.clear();
    clearTimeout(this.evictTimer);
  }

  /** Installs an already-decoded image. Pinned: never evicted, since there is nothing to re-decode. */
  put(key: string, image: DrawableImage): void {
    const previous = this.entries.get(key);
    if (previous?.evictable && previous.loaded) this.decodedBytes -= previous.bytes;
    const entry: AssetEntry = {
      image,
      loaded: true,
      ready: Promise.resolve(image),
      bytes: 0,
      used: performance.now(),
      evictable: false,
    };
    this.entries.set(key, entry);
    this.registerObjectUrl(key, image);
    this.notifyLoad();
  }

  /** Registers encoded bytes for on-demand decoding. Synchronous and cheap: nothing is decoded here. */
  putEncoded(key: string, data: Blob): void {
    if (this.entries.get(key)?.loaded && !this.entries.get(key)?.evictable) return;
    this.encoded.set(key, data);
  }

  /** Creates a blob URL for a bitmap so `<img>` tags can render it. */
  private registerObjectUrl(key: string, image: DrawableImage): void {
    if (this.objectUrls.has(key) || this.encoded.has(key) || typeof URL.createObjectURL !== 'function') return;
    // An `HTMLImageElement` was itself decoded from a blob URL, which is already registered.
    if (typeof HTMLImageElement !== 'undefined' && image instanceof HTMLImageElement) return;
    if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) {
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext('2d')?.drawImage(image, 0, 0);
      canvas.toBlob(blob => {
        if (blob) this.objectUrls.set(key, URL.createObjectURL(blob));
      }, 'image/png');
      return;
    }
    this.objectUrls.set(key, URL.createObjectURL(image as unknown as Blob));
  }

  /** A blob URL for encoded bytes, created once and owned by the store. */
  private objectUrl(key: string, blob: Blob): string {
    const known = this.objectUrls.get(key);
    if (known) return known;
    const url = URL.createObjectURL(blob);
    this.objectUrls.set(key, url);
    return url;
  }

  /**
   * Decodes encoded bytes into a drawable image.
   *
   * `createImageBitmap` is the cheap path, but some GPUs/drivers refuse it under memory pressure; the
   * `<img>` fallback decodes through the normal image pipeline instead of leaving the sprite missing.
   */
  private async decodeBytes(key: string, blob: Blob): Promise<DrawableImage> {
    try {
      return await createImageBitmap(blob);
    } catch (error) {
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      this.report(`bitmap:${key}`, `createImageBitmap 失败，改用 <img> 解码：${key} ${reason}`);
      const image = new Image();
      image.src = this.objectUrl(key, blob);
      await image.decode();
      return image;
    }
  }

  /** Decodes an encoded sprite into an evictable LRU entry. */
  private decode(key: string, blob: Blob): AssetEntry {
    const entry: AssetEntry = {
      image: null,
      loaded: false,
      ready: undefined as unknown as Promise<DrawableImage>,
      bytes: 0,
      used: performance.now(),
      evictable: true,
    };
    this.counters.decodesStarted += 1;
    entry.ready = this.decodeBytes(key, blob).then(
      image => {
        // Evicted (or replaced) while decoding: hand the bitmap to the caller but do not keep it.
        if (this.entries.get(key) !== entry) return image;
        entry.image = image;
        entry.loaded = true;
        entry.bytes = image.width * image.height * 4;
        this.decodedBytes += entry.bytes;
        this.scheduleEviction();
        this.notifyLoad();
        return image;
      },
      (error: unknown) => {
        // The failed entry stays (unloaded), so every later paint does not retry the decode.
        this.counters.decodesFailed += 1;
        const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        this.report(`decode:${key}`, `素材解码失败：${key}（${blob.size}B ${blob.type}）${reason}`);
        throw Error(`图片解码失败：${key}`);
      },
    );
    this.entries.set(key, entry);
    return entry;
  }

  /** Starts loading an asset and returns a promise that settles when it can be drawn. */
  load(key: string | null | undefined): Promise<DrawableImage> {
    if (!key) return Promise.resolve(undefined as unknown as DrawableImage);
    const existing = this.entries.get(key);
    if (existing) {
      existing.used = performance.now();
      return existing.ready;
    }
    const blob = this.encoded.get(key);
    if (blob) return this.decode(key, blob).ready;

    const entry: AssetEntry = {
      image: null,
      loaded: false,
      ready: undefined as unknown as Promise<DrawableImage>,
      bytes: 0,
      used: performance.now(),
      evictable: false,
    };
    entry.ready = new Promise<DrawableImage>((resolve, reject) => {
      const url = this.urls[key];
      if (!url) {
        this.counters.missing += 1;
        reject(Error(`缺少图片资源：${key}`));
        return;
      }
      const image = new Image();
      image.onload = () => {
        entry.image = image;
        entry.loaded = true;
        this.notifyLoad();
        resolve(image);
      };
      image.onerror = () => reject(Error(`图片加载失败：${key} <- ${url}`));
      image.src = url;
    });
    entry.ready.catch(error => this.report(`load:${key}`, (error as Error).message));
    this.entries.set(key, entry);
    return entry.ready;
  }

  /** Loads every key and resolves once all of them are drawable. */
  async preload(keys: Iterable<string | null | undefined>): Promise<void> {
    await Promise.all(
      [...keys].filter((key): key is string => Boolean(key)).map(key => this.load(key).catch(() => undefined)),
    );
  }

  private scheduleEviction(): void {
    if (this.decodedBytes <= this.budget || this.evictTimer !== undefined) return;
    this.evictTimer = setTimeout(() => {
      this.evictTimer = undefined;
      this.evict();
    }, 1000);
  }

  /**
   * Drops least-recently-used decoded bitmaps until the budget fits. Bitmaps used within the grace
   * period stay even over budget (the scene on screen needs them); a later pass retries.
   */
  private evict(): void {
    if (this.decodedBytes <= this.budget) return;
    const now = performance.now();
    const candidates = [...this.entries.entries()]
      .filter(([, entry]) => entry.evictable && entry.loaded && now - entry.used > EVICTION_GRACE_MS)
      .toSorted((a, b) => a[1].used - b[1].used);
    for (const [key, entry] of candidates) {
      if (this.decodedBytes <= this.budget) break;
      this.entries.delete(key);
      this.decodedBytes -= entry.bytes;
      this.counters.evicted += 1;
      // Not `close()`d: a composed canvas or an in-flight paint may still hold the bitmap; GC frees it.
      entry.image = null;
    }
    if (this.decodedBytes > this.budget) {
      this.evictTimer = setTimeout(() => {
        this.evictTimer = undefined;
        this.evict();
      }, EVICTION_GRACE_MS);
    }
  }

  /**
   * Drops every decoded bitmap and composed canvas. Used after the GPU loses canvas contexts: all of
   * them are re-created from the encoded bytes on the next paint.
   */
  resetDecoded(): void {
    for (const [key, entry] of this.entries) {
      if (!entry.evictable) continue;
      this.entries.delete(key);
      if (entry.loaded) this.decodedBytes -= entry.bytes;
    }
    this.clearComposites();
  }

  /** Forgets composed device bodies and tinted badges (e.g. after a lost canvas context). */
  clearComposites(): void {
    this.customBodies.clear();
    this.statusColors.clear();
  }

  stats(): AssetStats {
    let encodedBytes = 0;
    for (const blob of this.encoded.values()) encodedBytes += blob.size;
    let decodedCount = 0;
    for (const entry of this.entries.values()) if (entry.loaded) decodedCount += 1;
    return {
      encodedCount: this.encoded.size,
      encodedBytes,
      decodedCount,
      decodedBytes: this.decodedBytes,
      composites: this.customBodies.size + this.statusColors.size,
      ...this.counters,
    };
  }

  /** A cached composite, unless its backing store was lost (then it is dropped and reported). */
  private liveComposite(cache: Map<string, HTMLCanvasElement>, key: string): HTMLCanvasElement | undefined {
    const canvas = cache.get(key);
    if (!canvas) return undefined;
    if (!isLost(canvas)) {
      // Refresh LRU order.
      cache.delete(key);
      cache.set(key, canvas);
      return canvas;
    }
    cache.delete(key);
    this.counters.lostComposites += 1;
    this.report('lost-composite', `合成画布丢失内容（GPU 上下文丢失），将重新合成：${key}`);
    return undefined;
  }

  /**
   * Caches composed device bodies (devices with hidden ports) in a bounded LRU, keyed by the exact
   * portrait that was requested.
   */
  bodyCache(key: string): HTMLCanvasElement | undefined {
    return this.liveComposite(this.customBodies, key);
  }

  cacheBody(key: string, canvas: HTMLCanvasElement): void {
    if (this.customBodies.size >= 128) {
      const oldest = this.customBodies.keys().next().value;
      if (oldest !== undefined) this.customBodies.delete(oldest);
    }
    this.customBodies.set(key, canvas);
  }

  /** Tints a status badge with a flat colour, cached per (badge, colour). */
  tintedStatus(assetKey: string, image: DrawableImage, color: string): HTMLCanvasElement {
    const cacheKey = `${assetKey}|${color}`;
    const cached = this.liveComposite(this.statusColors, cacheKey);
    if (cached) return cached;
    const out = document.createElement('canvas');
    out.width = image.width;
    out.height = image.height;
    const context = out.getContext('2d')!;
    context.drawImage(image, 0, 0);
    context.globalCompositeOperation = 'source-in';
    context.fillStyle = color;
    context.fillRect(0, 0, out.width, out.height);
    if (this.statusColors.size >= 64) {
      const oldest = this.statusColors.keys().next().value;
      if (oldest !== undefined) this.statusColors.delete(oldest);
    }
    this.statusColors.set(cacheKey, out);
    return out;
  }
}
