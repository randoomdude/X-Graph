/**
 * High-resolution PNG poster export.
 *
 * `computeGraphBounds` and `planExportTiles` are pure (no DOM) so they can be unit-tested in Node.
 * `exportGraphAsPng` renders the poster in tiles onto a stitched canvas so no single draw call
 * has to cover the whole poster, and it degrades gracefully when the browser refuses a huge canvas.
 */

export type ExportSize = 2048 | 4096 | 8192;

export interface BoundsNode {
  x: number;
  y: number;
  radius?: number;
}

export interface GraphBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
}

/**
 * Bounding box of all nodes (including their radii), grown by `padding` world units on every side.
 * Empty input yields a small box centered on the origin; width/height are always >= 1.
 */
export function computeGraphBounds(nodes: readonly BoundsNode[], padding: number = 0): GraphBounds {
  const pad = Number.isFinite(padding) ? Math.max(padding, 0) : 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) continue;
    const r = Math.max(n.radius ?? 0, 0);
    if (n.x - r < minX) minX = n.x - r;
    if (n.x + r > maxX) maxX = n.x + r;
    if (n.y - r < minY) minY = n.y - r;
    if (n.y + r > maxY) maxY = n.y + r;
  }
  if (minX === Infinity) {
    const half = Math.max(pad, 0.5);
    return makeBounds(-half, -half, half, half);
  }
  minX -= pad;
  minY -= pad;
  maxX += pad;
  maxY += pad;
  if (maxX - minX < 1) {
    const mid = (minX + maxX) / 2;
    minX = mid - 0.5;
    maxX = mid + 0.5;
  }
  if (maxY - minY < 1) {
    const mid = (minY + maxY) / 2;
    minY = mid - 0.5;
    maxY = mid + 0.5;
  }
  return makeBounds(minX, minY, maxX, maxY);
}

function makeBounds(minX: number, minY: number, maxX: number, maxY: number): GraphBounds {
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
  };
}

export interface ExportTile {
  col: number;
  row: number;
  /** Pixel offset of the tile within the full poster. */
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Split a poster of `targetSize` pixels (a square number, or explicit width/height) into a grid of
 * tiles no larger than `maxTileSize` on either side. Tiles exactly cover the poster: no gaps, no overlap.
 */
export function planExportTiles(
  targetSize: number | { width: number; height: number },
  maxTileSize: number,
): ExportTile[] {
  const width = Math.max(1, Math.floor(typeof targetSize === 'number' ? targetSize : targetSize.width));
  const height = Math.max(1, Math.floor(typeof targetSize === 'number' ? targetSize : targetSize.height));
  const max = Math.max(1, Math.floor(maxTileSize));
  const cols = Math.ceil(width / max);
  const rows = Math.ceil(height / max);
  const tiles: ExportTile[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const x = col * max;
      const y = row * max;
      tiles.push({ col, row, x, y, width: Math.min(max, width - x), height: Math.min(max, height - y) });
    }
  }
  return tiles;
}

export interface ExportNode {
  id: string;
  x: number;
  y: number;
  radius: number;
  color: string;
  community?: number;
  hasAvatar?: boolean;
  avatarUrl?: string;
}

export interface ExportOptions {
  nodes: readonly ExportNode[];
  size: ExportSize;
  showAvatars: boolean;
  showRings: boolean;
  watermark: boolean;
  /** When set, nodes outside this community are dimmed like on screen. */
  focusCommunity?: number | null;
  maxTileSize?: number;
  filename?: string;
  onProgress?: (fraction: number, label: string) => void;
  signal?: AbortSignal;
  /** Override avatar loading (defaults to same-origin `<img>` loading). */
  loadAvatar?: (node: ExportNode) => Promise<CanvasImageSource | null>;
}

export interface ExportResult {
  blob: Blob;
  filename: string;
  width: number;
  height: number;
  /** True when the browser refused the requested size and a smaller poster was produced. */
  downscaled: boolean;
}

export function loadAvatarImage(url: string, timeoutMs = 15000): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    const timer = setTimeout(() => {
      img.onload = null;
      img.onerror = null;
      img.src = '';
      reject(new Error('avatar load timed out'));
    }, timeoutMs);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      clearTimeout(timer);
      reject(new Error('avatar load failed'));
    };
    img.src = url;
  });
}

const DOT_RADIUS_PX = 5;
const AVATAR_CONCURRENCY = 8;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function loadAvatarsBounded(
  nodes: ExportNode[],
  loader: (node: ExportNode) => Promise<CanvasImageSource | null>,
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<Map<string, CanvasImageSource>> {
  const out = new Map<string, CanvasImageSource>();
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (next < nodes.length) {
      throwIfAborted(signal);
      const node = nodes[next++];
      try {
        const img = await loader(node);
        if (img) out.set(node.id, img);
      } catch {
        /* missing avatars simply fall back to the tinted placeholder */
      }
      done++;
      onProgress(done, nodes.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AVATAR_CONCURRENCY, nodes.length) }, worker));
  return out;
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
}

interface Poster {
  width: number;
  height: number;
  bounds: GraphBounds;
  scale: number;
}

function planPoster(nodes: readonly ExportNode[], size: number): Poster {
  const raw = computeGraphBounds(nodes, 0);
  const pad = Math.max(raw.width, raw.height) * 0.04;
  const bounds = computeGraphBounds(nodes, pad);
  const scale = size / Math.max(bounds.width, bounds.height);
  return {
    bounds,
    scale,
    width: Math.max(1, Math.round(bounds.width * scale)),
    height: Math.max(1, Math.round(bounds.height * scale)),
  };
}

function drawTile(
  ctx: CanvasRenderingContext2D,
  tile: ExportTile,
  poster: Poster,
  nodes: readonly ExportNode[],
  avatars: Map<string, CanvasImageSource>,
  opts: Pick<ExportOptions, 'showAvatars' | 'showRings' | 'focusCommunity'>,
): void {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, tile.width, tile.height);
  const { bounds, scale } = poster;
  for (const node of nodes) {
    const px = (node.x - bounds.minX) * scale - tile.x;
    const py = (node.y - bounds.minY) * scale - tile.y;
    const pr = Math.max(node.radius * scale, 1.2);
    const ringWidth = Math.max(1.5, pr * 0.07);
    const cullRadius = pr + ringWidth;
    if (px + cullRadius < 0 || py + cullRadius < 0 || px - cullRadius > tile.width || py - cullRadius > tile.height) continue;
    const dimmed =
      opts.focusCommunity !== null && opts.focusCommunity !== undefined && node.community !== opts.focusCommunity;
    ctx.globalAlpha = dimmed ? 0.1 : 1;
    const avatar = opts.showAvatars && pr >= DOT_RADIUS_PX ? avatars.get(node.id) : undefined;
    if (pr < DOT_RADIUS_PX || (opts.showAvatars === false)) {
      ctx.fillStyle = node.color;
      ctx.beginPath();
      ctx.arc(px, py, pr, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    if (avatar) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(px, py, pr, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(avatar, px - pr, py - pr, pr * 2, pr * 2);
      ctx.restore();
    } else {
      ctx.fillStyle = node.color;
      ctx.globalAlpha *= 0.35;
      ctx.beginPath();
      ctx.arc(px, py, pr, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = dimmed ? 0.1 : 1;
    }
    if (opts.showRings || !avatar) {
      ctx.strokeStyle = node.color;
      ctx.lineWidth = Math.max(1.5, pr * 0.07);
      ctx.beginPath();
      ctx.arc(px, py, pr + ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}

/** Try a full-size stitched canvas; return null if the browser refuses it. */
function tryCreateStitchCanvas(width: number, height: number): HTMLCanvasElement | null {
  try {
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, 1, 1);
    const px = ctx.getImageData(0, 0, 1, 1).data;
    return px[3] === 255 ? canvas : null;
  } catch {
    return null;
  }
}

export async function exportGraphAsPng(options: ExportOptions): Promise<ExportResult> {
  const { signal, onProgress } = options;
  const maxTile = options.maxTileSize ?? 2048;
  const nodes = options.nodes.map((n) => ({ ...n })).sort((a, b) => b.radius - a.radius);
  const report = (f: number, label: string) => onProgress?.(Math.min(1, Math.max(0, f)), label);
  throwIfAborted(signal);

  // 1. Pick the largest size the browser will give us (requested, then halved down to 2048).
  let size: number = options.size;
  let poster = planPoster(nodes, size);
  let stitch = tryCreateStitchCanvas(poster.width, poster.height);
  while (!stitch && size > 2048) {
    size = Math.max(2048, size / 2);
    poster = planPoster(nodes, size);
    stitch = tryCreateStitchCanvas(poster.width, poster.height);
  }
  if (!stitch) throw new Error('This browser cannot allocate a canvas large enough for the poster export.');
  const downscaled = size !== options.size;
  const stitchCtx = stitch.getContext('2d')!;

  // 2. Preload only the avatars that will actually render as images at this scale.
  const avatars = new Map<string, CanvasImageSource>();
  if (options.showAvatars) {
    const needed = nodes.filter((n) => n.hasAvatar !== false && n.radius * poster.scale >= DOT_RADIUS_PX);
    const loader =
      options.loadAvatar ??
      (async (node: ExportNode) => (node.avatarUrl ? await loadAvatarImage(node.avatarUrl) : null));
    report(0, 'Loading avatars');
    const loaded = await loadAvatarsBounded(
      needed,
      loader,
      (done, total) => report(0.4 * (done / Math.max(total, 1)), 'Loading avatars'),
      signal,
    );
    loaded.forEach((v, k) => avatars.set(k, v));
  }

  // 3. Render tiles and stitch them.
  const tiles = planExportTiles({ width: poster.width, height: poster.height }, maxTile);
  const tileCanvas = createCanvas(Math.min(maxTile, poster.width), Math.min(maxTile, poster.height));
  const tileCtx = tileCanvas.getContext('2d');
  if (!tileCtx) throw new Error('Unable to create a 2D drawing context for export.');
  for (let i = 0; i < tiles.length; i++) {
    throwIfAborted(signal);
    const tile = tiles[i];
    tileCtx.setTransform(1, 0, 0, 1, 0, 0);
    tileCtx.clearRect(0, 0, tileCanvas.width, tileCanvas.height);
    drawTile(tileCtx, tile, poster, nodes, avatars, options);
    stitchCtx.drawImage(tileCanvas, 0, 0, tile.width, tile.height, tile.x, tile.y, tile.width, tile.height);
    report(0.4 + 0.5 * ((i + 1) / tiles.length), `Rendering tile ${i + 1}/${tiles.length}`);
    await yieldToUi();
  }

  // 4. Watermark (once, on the stitched poster).
  if (options.watermark) {
    const fontPx = Math.max(14, Math.round(Math.min(poster.width, poster.height) * 0.014));
    stitchCtx.font = `600 ${fontPx}px Inter, -apple-system, 'Segoe UI', sans-serif`;
    stitchCtx.textAlign = 'right';
    stitchCtx.textBaseline = 'bottom';
    stitchCtx.fillStyle = 'rgba(255, 255, 255, 0.38)';
    stitchCtx.fillText('X-Graph', poster.width - fontPx, poster.height - fontPx * 0.8);
  }

  // 5. Encode + download.
  report(0.92, 'Encoding PNG');
  const blob = await canvasToBlob(stitch);
  if (!blob) throw new Error('PNG encoding failed (the poster may exceed browser limits). Try a smaller size.');
  const filename = options.filename ?? `x-graph-${poster.width}x${poster.height}.png`;
  triggerDownload(blob, filename);
  report(1, 'Done');
  return { blob, filename, width: poster.width, height: poster.height, downscaled };
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Give the browser a moment to start the download before releasing the blob.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
