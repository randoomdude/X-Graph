import { Quadtree } from './quadtree';
import { loadAvatarImage } from './pngExporter';
import type { RenderGraph, RenderNode } from './layoutController';

export interface RendererOptions {
  showAvatars: boolean;
  showRings: boolean;
  /** Community rank to isolate (others are dimmed), or null for none. */
  focusCommunity: number | null;
}

export interface RendererCallbacks {
  onHover?: (index: number | null) => void;
  onSelect?: (index: number | null) => void;
}

export interface Insets {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface View {
  cx: number;
  cy: number;
  zoom: number;
}

/** Below this on-screen radius nodes render as crisp dots; at or above it as circular avatars. */
export const AVATAR_LOD_RADIUS_PX = 5;
const LO_AVATAR_PX = 64;
const HI_AVATAR_PX = 256;
const LO_CACHE_CAP = 2500;
const HI_CACHE_CAP = 96;
const AVATAR_CONCURRENCY = 6;
const MAX_WANTED_PER_FRAME = 500;

type Tier = 'lo' | 'hi';

/** LRU cache of pre-clipped circular avatar bitmaps, fetched with bounded concurrency. */
class AvatarCache {
  private lo = new Map<string, HTMLCanvasElement>();
  private hi = new Map<string, HTMLCanvasElement>();
  private inflight = new Set<string>();
  private failed = new Set<string>();
  private queue: Array<{ key: string; id: string; url: string; tier: Tier }> = [];
  private destroyed = false;

  constructor(private readonly onLoad: () => void) {}

  get(id: string, tier: Tier): HTMLCanvasElement | null {
    const map = tier === 'lo' ? this.lo : this.hi;
    const hit = map.get(id);
    if (!hit) return null;
    map.delete(id);
    map.set(id, hit); // refresh LRU recency
    return hit;
  }

  isFailed(id: string): boolean {
    return this.failed.has(`lo:${id}`);
  }

  /** Replace the pending queue with this frame's visible, not-yet-loaded avatars (priority order). */
  want(items: Array<{ id: string; url: string; tier: Tier }>): void {
    const queue: typeof this.queue = [];
    const seen = new Set<string>();
    for (const it of items) {
      const key = `${it.tier}:${it.id}`;
      if (seen.has(key) || this.inflight.has(key) || this.failed.has(key)) continue;
      const map = it.tier === 'lo' ? this.lo : this.hi;
      if (map.has(it.id)) continue;
      seen.add(key);
      queue.push({ key, ...it });
    }
    this.queue = queue;
    this.pump();
  }

  clearFailed(): void {
    this.failed.clear();
  }

  destroy(): void {
    this.destroyed = true;
    this.queue = [];
    this.lo.clear();
    this.hi.clear();
  }

  private pump(): void {
    while (!this.destroyed && this.inflight.size < AVATAR_CONCURRENCY && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.inflight.add(job.key);
      void this.load(job);
    }
  }

  private async load(job: { key: string; id: string; url: string; tier: Tier }): Promise<void> {
    try {
      const img = await loadAvatarImage(job.url);
      if (this.destroyed) return;
      const size = job.tier === 'lo' ? LO_AVATAR_PX : HI_AVATAR_PX;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const c = canvas.getContext('2d');
      if (!c) throw new Error('no 2d context');
      const sw = img.naturalWidth || size;
      const sh = img.naturalHeight || size;
      const side = Math.min(sw, sh);
      c.beginPath();
      c.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
      c.clip();
      c.imageSmoothingQuality = 'high';
      c.drawImage(img, (sw - side) / 2, (sh - side) / 2, side, side, 0, 0, size, size);
      const map = job.tier === 'lo' ? this.lo : this.hi;
      const cap = job.tier === 'lo' ? LO_CACHE_CAP : HI_CACHE_CAP;
      map.set(job.id, canvas);
      while (map.size > cap) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
      this.onLoad();
    } catch {
      this.failed.add(job.key);
      if (job.tier === 'lo') this.failed.add(`hi:${job.id}`);
    } finally {
      this.inflight.delete(job.key);
      this.pump();
    }
  }
}

const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

export class GraphRenderer {
  private ctx: CanvasRenderingContext2D;
  private dpr = 1;
  private width = 1;
  private height = 1;
  private view: View = { cx: 0, cy: 0, zoom: 1 };
  private insets: Insets = { left: 0, right: 0, top: 0, bottom: 0 };
  private graph: RenderGraph | null = null;
  private drawOrder: number[] = [];
  private options: RendererOptions = { showAvatars: true, showRings: true, focusCommunity: null };
  private avatars: AvatarCache;
  private quadtree = new Quadtree<number>();
  private treeDirty = true;
  private treeBuiltAt = 0;
  private hovered = -1;
  private selected = -1;
  private pointer = { x: 0, y: 0, inside: false };
  private drag: { x: number; y: number; vx: number; vy: number; moved: boolean; id: number } | null = null;
  private autoFit = true;
  private fitZoom = 1;
  private anim: { from: View; to: View; start: number; duration: number } | null = null;
  private raf = 0;
  private needsDraw = true;
  private resizeObserver: ResizeObserver | null = null;
  private destroyed = false;
  private cleanup: Array<() => void> = [];

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly callbacks: RendererCallbacks = {},
  ) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is not available');
    this.ctx = ctx;
    this.avatars = new AvatarCache(() => this.requestRender());
    canvas.style.touchAction = 'none';
    this.bindEvents();
    this.resize();
    const parent = canvas.parentElement;
    if (parent && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(parent);
    }
  }

  // ───────── public API ─────────

  setGraph(graph: RenderGraph | null): void {
    this.graph = graph;
    this.hovered = -1;
    this.selected = -1;
    this.quadtree.clear(); // never hit-test against a previous graph's indices
    this.avatars.clearFailed();
    this.treeDirty = true;
    this.autoFit = true;
    this.anim = null;
    this.drawOrder = graph ? graph.nodes.map((n) => n.index).sort((a, b) => graph.nodes[b].radius - graph.nodes[a].radius) : [];
    if (graph) this.fitView(false);
    this.requestRender();
  }

  setOptions(patch: Partial<RendererOptions>): void {
    this.options = { ...this.options, ...patch };
    this.requestRender();
  }

  setInsets(insets: Partial<Insets>): void {
    this.insets = { ...this.insets, ...insets };
    if (this.autoFit) this.fitView(false);
    this.requestRender();
  }

  /** Call whenever node positions changed (layout tick). */
  notifyPositions(): void {
    this.treeDirty = true;
    if (this.autoFit && this.graph) this.fitView(false);
    this.requestRender();
  }

  /** Re-draw after node colors/communities changed. */
  notifyStyle(): void {
    this.requestRender();
  }

  select(index: number | null, notify = false): void {
    this.selected = index ?? -1;
    if (notify) this.callbacks.onSelect?.(index);
    this.requestRender();
  }

  getSelected(): number | null {
    return this.selected >= 0 ? this.selected : null;
  }

  fitView(animate = true): void {
    const graph = this.graph;
    if (!graph || graph.nodes.length === 0) return;
    const target = this.computeFit(graph);
    this.fitZoom = target.zoom;
    if (animate) {
      this.autoFit = true;
      this.animateTo(target, 650);
    } else {
      this.anim = null;
      this.view = target;
      this.requestRender();
    }
  }

  /** Smoothly center on a node (used by search / sidebar neighbors). */
  flyTo(index: number, zoom?: number): void {
    const node = this.graph?.nodes[index];
    if (!node) return;
    this.autoFit = false;
    const targetZoom = zoom ?? Math.min(Math.max(this.view.zoom, 14 / node.radius), 60);
    this.animateTo({ cx: node.x, cy: node.y, zoom: Math.max(targetZoom, this.fitZoom * 2.2) }, 750);
  }

  resize(): void {
    const parent = this.canvas.parentElement;
    const rect = parent ? parent.getBoundingClientRect() : this.canvas.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.width = Math.max(1, Math.floor(rect.width));
    this.height = Math.max(1, Math.floor(rect.height));
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    this.canvas.width = Math.floor(this.width * this.dpr);
    this.canvas.height = Math.floor(this.height * this.dpr);
    if (this.autoFit && this.graph) this.fitView(false);
    this.requestRender();
  }

  destroy(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
    this.cleanup.forEach((fn) => fn());
    this.cleanup = [];
    this.avatars.destroy();
    this.quadtree.clear();
    this.graph = null;
  }

  // ───────── view math ─────────

  private screenCenter(): { x: number; y: number } {
    return {
      x: this.insets.left + (this.width - this.insets.left - this.insets.right) / 2,
      y: this.insets.top + (this.height - this.insets.top - this.insets.bottom) / 2,
    };
  }

  private toWorld(sx: number, sy: number): { x: number; y: number } {
    const c = this.screenCenter();
    return { x: (sx - c.x) / this.view.zoom + this.view.cx, y: (sy - c.y) / this.view.zoom + this.view.cy };
  }

  private computeFit(graph: RenderGraph): View {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of graph.nodes) {
      if (n.x - n.radius < minX) minX = n.x - n.radius;
      if (n.x + n.radius > maxX) maxX = n.x + n.radius;
      if (n.y - n.radius < minY) minY = n.y - n.radius;
      if (n.y + n.radius > maxY) maxY = n.y + n.radius;
    }
    const bw = Math.max(maxX - minX, 1);
    const bh = Math.max(maxY - minY, 1);
    const availW = Math.max(this.width - this.insets.left - this.insets.right, 50);
    const availH = Math.max(this.height - this.insets.top - this.insets.bottom, 50);
    const zoom = Math.min(availW / bw, availH / bh) * 0.92;
    return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, zoom };
  }

  private zoomLimits(): { min: number; max: number } {
    return { min: Math.max(this.fitZoom * 0.3, 1e-4), max: Math.max(this.fitZoom * 400, 60) };
  }

  private animateTo(to: View, duration: number): void {
    this.anim = { from: { ...this.view }, to, start: performance.now(), duration };
    this.requestRender();
  }

  private zoomAt(sx: number, sy: number, factor: number): void {
    const { min, max } = this.zoomLimits();
    const before = this.toWorld(sx, sy);
    this.view.zoom = Math.min(max, Math.max(min, this.view.zoom * factor));
    const after = this.toWorld(sx, sy);
    this.view.cx += before.x - after.x;
    this.view.cy += before.y - after.y;
  }

  // ───────── events ─────────

  private bindEvents(): void {
    const c = this.canvas;
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      c.addEventListener(type, fn as EventListener, opts);
      this.cleanup.push(() => c.removeEventListener(type, fn as EventListener));
    };
    const local = (e: MouseEvent) => {
      const r = c.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    on('pointerdown', (e) => {
      if (e.button !== 0) return;
      const p = local(e);
      this.drag = { x: p.x, y: p.y, vx: this.view.cx, vy: this.view.cy, moved: false, id: e.pointerId };
      c.setPointerCapture(e.pointerId);
      c.style.cursor = 'grabbing';
    });
    on('pointermove', (e) => {
      const p = local(e);
      this.pointer = { x: p.x, y: p.y, inside: true };
      if (this.drag && this.drag.id === e.pointerId) {
        const dx = p.x - this.drag.x;
        const dy = p.y - this.drag.y;
        if (!this.drag.moved && Math.hypot(dx, dy) > 4) {
          this.drag.moved = true;
          this.autoFit = false;
          this.anim = null;
        }
        if (this.drag.moved) {
          this.view.cx = this.drag.vx - dx / this.view.zoom;
          this.view.cy = this.drag.vy - dy / this.view.zoom;
          this.setHover(-1);
          this.requestRender();
          return;
        }
      }
      this.updateHover();
    });
    on('pointerup', (e) => {
      const d = this.drag;
      this.drag = null;
      if (c.hasPointerCapture(e.pointerId)) c.releasePointerCapture(e.pointerId);
      c.style.cursor = this.hovered >= 0 ? 'pointer' : 'grab';
      if (d && !d.moved) {
        const p = local(e);
        const hit = this.hitTest(p.x, p.y);
        this.selected = hit;
        this.callbacks.onSelect?.(hit >= 0 ? hit : null);
        this.requestRender();
      }
    });
    on('pointercancel', (e) => {
      this.drag = null;
      if (c.hasPointerCapture(e.pointerId)) c.releasePointerCapture(e.pointerId);
      c.style.cursor = this.hovered >= 0 ? 'pointer' : 'grab';
    });
    on('pointerleave', () => {
      this.pointer.inside = false;
      if (!this.drag) this.setHover(-1);
    });
    on(
      'wheel',
      (e) => {
        e.preventDefault();
        const p = local(e);
        this.autoFit = false;
        this.anim = null;
        const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        this.zoomAt(p.x, p.y, Math.exp(-delta * 0.0016));
        this.updateHover();
        this.requestRender();
      },
      { passive: false },
    );
    on('dblclick', (e) => {
      const p = local(e);
      const hit = this.hitTest(p.x, p.y);
      if (hit >= 0 && this.graph) {
        this.flyTo(hit, Math.min(this.zoomLimits().max, Math.max(this.view.zoom * 2.5, 18 / this.graph.nodes[hit].radius)));
        return;
      }
      if (this.view.zoom > this.fitZoom * 6) {
        this.autoFit = true;
        this.fitView(true);
      } else {
        const w = this.toWorld(p.x, p.y);
        this.autoFit = false;
        const z = Math.min(this.zoomLimits().max, this.view.zoom * 2.5);
        const c0 = this.screenCenter();
        this.animateTo({ cx: w.x - (p.x - c0.x) / z, cy: w.y - (p.y - c0.y) / z, zoom: z }, 450);
      }
    });
    c.style.cursor = 'grab';
  }

  private ensureTree(): void {
    const graph = this.graph;
    if (!graph) return;
    const now = performance.now();
    if (!this.treeDirty && this.quadtree.size > 0) return;
    if (this.treeDirty && this.quadtree.size > 0 && now - this.treeBuiltAt < 100) return;
    this.quadtree.clear();
    for (const n of graph.nodes) this.quadtree.insert({ x: n.x, y: n.y, data: n.index });
    this.treeDirty = false;
    this.treeBuiltAt = now;
  }

  /** Node under a screen point, or -1. Prefers the smaller (top-drawn) node on overlap. */
  private hitTest(sx: number, sy: number): number {
    const graph = this.graph;
    if (!graph) return -1;
    this.ensureTree();
    const w = this.toWorld(sx, sy);
    const slack = 4 / this.view.zoom;
    const candidates = this.quadtree.queryRadius(w.x, w.y, graph.maxRadius + slack);
    let best = -1;
    let bestScore = Infinity;
    let bestRadius = Infinity;
    for (const p of candidates) {
      const node = graph.nodes[p.data];
      const reach = node.radius + slack;
      const d = Math.hypot(node.x - w.x, node.y - w.y);
      if (d > reach) continue;
      const score = d - node.radius;
      if (score < bestScore - 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && node.radius < bestRadius)) {
        best = node.index;
        bestScore = score;
        bestRadius = node.radius;
      }
    }
    return best;
  }

  private updateHover(): void {
    if (!this.pointer.inside || this.drag?.moved) return;
    const hit = this.hitTest(this.pointer.x, this.pointer.y);
    this.setHover(hit);
  }

  private setHover(index: number): void {
    if (index === this.hovered) {
      if (index >= 0) this.requestRender(); // tooltip follows the cursor
      return;
    }
    this.hovered = index;
    this.canvas.style.cursor = index >= 0 ? 'pointer' : this.drag ? 'grabbing' : 'grab';
    this.callbacks.onHover?.(index >= 0 ? index : null);
    this.requestRender();
  }

  // ───────── rendering ─────────

  requestRender(): void {
    this.needsDraw = true;
    if (this.raf || this.destroyed) return;
    this.raf = requestAnimationFrame((t) => {
      this.raf = 0;
      this.frame(t);
    });
  }

  private frame(now: number): void {
    if (this.destroyed) return;
    this.needsDraw = false;
    if (this.anim) {
      const a = this.anim;
      const t = Math.min(1, (performance.now() - a.start) / a.duration);
      const e = easeInOutCubic(t);
      this.view = {
        cx: a.from.cx + (a.to.cx - a.from.cx) * e,
        cy: a.from.cy + (a.to.cy - a.from.cy) * e,
        zoom: Math.exp(Math.log(a.from.zoom) + (Math.log(a.to.zoom) - Math.log(a.from.zoom)) * e),
      };
      if (t >= 1) this.anim = null;
      else this.needsDraw = true;
    }
    this.draw();
    if (this.needsDraw) this.requestRender();
    void now;
  }

  private draw(): void {
    const ctx = this.ctx;
    const { width: w, height: h, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, w, h);
    const graph = this.graph;
    if (!graph || graph.nodes.length === 0) return;

    const { cx, cy, zoom } = this.view;
    const sc = this.screenCenter();
    const nodes = graph.nodes;
    const { showAvatars, showRings, focusCommunity } = this.options;
    const active = this.hovered >= 0 ? this.hovered : this.selected;
    const activeIsHover = this.hovered >= 0;
    const neighborIdx = active >= 0 ? graph.neighbors[active] : null;
    const neighborSet = new Set<number>(neighborIdx ?? []);
    const nodeDim = active >= 0 ? (activeIsHover ? 0.25 : 0.55) : 1;

    // 1. Tapered translucent rays from the active node to its neighbors.
    if (active >= 0 && neighborIdx) {
      const a = nodes[active];
      const ax = (a.x - cx) * zoom + sc.x;
      const ay = (a.y - cy) * zoom + sc.y;
      const weights = graph.neighborWeights[active];
      for (let k = 0; k < neighborIdx.length; k++) {
        const b = nodes[neighborIdx[k]];
        if (focusCommunity !== null && b.community !== focusCommunity && a.community !== focusCommunity) continue;
        const bx = (b.x - cx) * zoom + sc.x;
        const by = (b.y - cy) * zoom + sc.y;
        const dx = bx - ax;
        const dy = by - ay;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const wn = weights[k];
        const halfW = Math.min(1 + 3.2 * wn + a.radius * zoom * 0.06, 6);
        const nx = (-dy / len) * halfW;
        const ny = (dx / len) * halfW;
        ctx.globalAlpha = (activeIsHover ? 0.12 : 0.07) + 0.3 * wn * (activeIsHover ? 1 : 0.6);
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.moveTo(ax + nx, ay + ny);
        ctx.lineTo(bx, by);
        ctx.lineTo(ax - nx, ay - ny);
        ctx.closePath();
        ctx.fill();
      }
    }

    // 2. Nodes: viewport culling + zoom LOD.
    const margin = graph.maxRadius;
    const minX = cx - (sc.x + 0) / zoom - margin;
    const maxX = cx + (w - sc.x) / zoom + margin;
    const minY = cy - sc.y / zoom - margin;
    const maxY = cy + (h - sc.y) / zoom + margin;
    const wantedLo: Array<{ id: string; url: string; tier: Tier }> = [];
    const wantedHi: Array<{ id: string; url: string; tier: Tier }> = [];
    let lastAlpha = -1;
    let lastFill = '';
    for (const idx of this.drawOrder) {
      const n = nodes[idx];
      if (n.x < minX || n.x > maxX || n.y < minY || n.y > maxY) continue;
      let alpha = 1;
      if (focusCommunity !== null && n.community !== focusCommunity) alpha = 0.1;
      if (active >= 0 && idx !== active && !neighborSet.has(idx)) alpha *= nodeDim;
      if (alpha !== lastAlpha) {
        ctx.globalAlpha = alpha;
        lastAlpha = alpha;
      }
      const sx = (n.x - cx) * zoom + sc.x;
      const sy = (n.y - cy) * zoom + sc.y;
      const sr = n.radius * zoom;

      const useAvatar = showAvatars && n.hasAvatar && sr >= AVATAR_LOD_RADIUS_PX;
      if (sr < AVATAR_LOD_RADIUS_PX || !showAvatars) {
        if (n.color !== lastFill) {
          ctx.fillStyle = n.color;
          lastFill = n.color;
        }
        if (sr < 1.1) {
          ctx.fillRect(sx - 0.8, sy - 0.8, 1.6, 1.6);
        } else {
          ctx.beginPath();
          ctx.arc(sx, sy, sr, 0, Math.PI * 2);
          ctx.fill();
        }
        continue;
      }

      let bitmap: HTMLCanvasElement | null = null;
      if (useAvatar) {
        const needHi = sr * this.dpr * 2 > LO_AVATAR_PX * 1.6;
        const hiBitmap = needHi ? this.avatars.get(n.id, 'hi') : null;
        bitmap = hiBitmap ?? this.avatars.get(n.id, 'lo');
        if (needHi && !hiBitmap && wantedHi.length < MAX_WANTED_PER_FRAME) {
          wantedHi.push({ id: n.id, url: n.avatarUrl, tier: 'hi' });
        }
        if (!bitmap && !this.avatars.isFailed(n.id) && wantedLo.length < MAX_WANTED_PER_FRAME) {
          wantedLo.push({ id: n.id, url: n.avatarUrl, tier: 'lo' });
        }
      }
      if (bitmap) {
        ctx.drawImage(bitmap, sx - sr, sy - sr, sr * 2, sr * 2);
      } else {
        // Instant tinted placeholder until the avatar bitmap arrives.
        ctx.globalAlpha = alpha * 0.4;
        ctx.fillStyle = n.color;
        ctx.beginPath();
        ctx.arc(sx, sy, sr, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = alpha;
        lastFill = '';
      }
      const isOffline = n.isDeleted || n.isSuspended || n.isProtected;
      if (showRings || !bitmap || isOffline) {
        const lw = Math.max(1.5, sr * 0.07);
        ctx.strokeStyle = n.isSuspended ? '#ef4444' : n.isDeleted ? '#94a3b8' : n.isProtected ? '#f59e0b' : n.color;
        ctx.lineWidth = isOffline ? Math.max(2, lw) : lw;
        if (isOffline) ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.arc(sx, sy, sr + lw / 2, 0, Math.PI * 2);
        ctx.stroke();
        if (isOffline) ctx.setLineDash([]);
      }
    }
    ctx.globalAlpha = 1;
    this.avatars.want([...wantedLo, ...wantedHi]);

    // 3. Highlight rings for hovered / selected / neighbor nodes.
    const ring = (i: number, color: string, extra: number, lw: number) => {
      const n = nodes[i];
      const sx = (n.x - cx) * zoom + sc.x;
      const sy = (n.y - cy) * zoom + sc.y;
      const sr = Math.max(n.radius * zoom, 2.2);
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.arc(sx, sy, sr + extra, 0, Math.PI * 2);
      ctx.stroke();
    };
    if (activeIsHover) {
      for (const nb of neighborSet) {
        const n = nodes[nb];
        const sx = (n.x - cx) * zoom + sc.x;
        const sy = (n.y - cy) * zoom + sc.y;
        if (sx < -20 || sy < -20 || sx > w + 20 || sy > h + 20) continue;
        ring(nb, 'rgba(255,255,255,0.55)', 1.5, 1);
      }
    }
    if (this.selected >= 0) ring(this.selected, '#ffffff', 3.5, 2);
    if (this.hovered >= 0 && this.hovered !== this.selected) ring(this.hovered, '#ffffff', 2.5, 1.5);

    // 4. Tooltip.
    if (this.hovered >= 0 && this.pointer.inside) this.drawTooltip(nodes[this.hovered], graph);
  }

  private drawTooltip(n: RenderNode, graph: RenderGraph): void {
    const ctx = this.ctx;
    const community = graph.communities[n.community];
    const lines = [
      `@${n.screenName}`,
      `${community ? community.label : 'Cluster'} · ${community ? community.size.toLocaleString() : '?'} accounts`,
      `${n.followersCount.toLocaleString()} followers · degree ${n.degree}`,
    ];
    const padX = 10;
    const padY = 8;
    const lineH = 17;
    ctx.font = '600 13px Inter, -apple-system, "Segoe UI", sans-serif';
    let tw = ctx.measureText(lines[0]).width;
    ctx.font = '12px Inter, -apple-system, "Segoe UI", sans-serif';
    for (let i = 1; i < lines.length; i++) tw = Math.max(tw, ctx.measureText(lines[i]).width);
    const boxW = tw + padX * 2 + 12;
    const boxH = lines.length * lineH + padY * 2 - 2;
    let bx = this.pointer.x + 16;
    let by = this.pointer.y + 16;
    if (bx + boxW > this.width - 8) bx = this.pointer.x - boxW - 16;
    if (by + boxH > this.height - 8) by = this.pointer.y - boxH - 16;
    bx = Math.max(8, bx);
    by = Math.max(8, by);
    ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(15, 15, 18, 0.92)';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, boxH, 8);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = n.color;
    ctx.beginPath();
    ctx.arc(bx + padX + 3, by + padY + 8, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = '600 13px Inter, -apple-system, "Segoe UI", sans-serif';
    ctx.fillStyle = '#f4f4f5';
    ctx.fillText(lines[0], bx + padX + 12, by + padY + 8);
    ctx.font = '12px Inter, -apple-system, "Segoe UI", sans-serif';
    ctx.fillStyle = 'rgba(244, 244, 245, 0.66)';
    for (let i = 1; i < lines.length; i++) ctx.fillText(lines[i], bx + padX + 12, by + padY + 8 + i * lineH);
  }
}
