/**
 * Lightweight 2D point quadtree for hit-testing graph nodes.
 *
 * Points are collected cheaply with `insert` and the tree is (re)built lazily on
 * the first query after a mutation, so the bounds always fit the data. That makes
 * it trivial to re-index every frame of a moving force layout.
 * Duplicate coordinates are supported (depth is capped, so identical points just
 * pile up in one leaf).
 */

export interface QuadPoint<T = unknown> {
  x: number;
  y: number;
  data: T;
}

interface QuadNode<T> {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  points: QuadPoint<T>[] | null;
  children: QuadNode<T>[] | null;
}

const LEAF_CAPACITY = 8;
const MAX_DEPTH = 24;

function createNode<T>(x0: number, y0: number, x1: number, y1: number): QuadNode<T> {
  return { x0, y0, x1, y1, points: [], children: null };
}

function childIndex<T>(node: QuadNode<T>, x: number, y: number): number {
  const mx = (node.x0 + node.x1) / 2;
  const my = (node.y0 + node.y1) / 2;
  return (x >= mx ? 1 : 0) | (y >= my ? 2 : 0);
}

function splitNode<T>(node: QuadNode<T>, depth: number): void {
  const mx = (node.x0 + node.x1) / 2;
  const my = (node.y0 + node.y1) / 2;
  const children: QuadNode<T>[] = [
    createNode<T>(node.x0, node.y0, mx, my),
    createNode<T>(mx, node.y0, node.x1, my),
    createNode<T>(node.x0, my, mx, node.y1),
    createNode<T>(mx, my, node.x1, node.y1),
  ];
  const points = node.points ?? [];
  node.points = null;
  node.children = children;
  for (const p of points) {
    children[childIndex(node, p.x, p.y)].points!.push(p);
  }
  if (depth + 1 < MAX_DEPTH) {
    for (const child of children) {
      if (child.points!.length > LEAF_CAPACITY) splitNode(child, depth + 1);
    }
  }
}

/** Squared distance from a point to an axis-aligned box (0 when inside). */
function boxDistSq<T>(node: QuadNode<T>, x: number, y: number): number {
  const dx = x < node.x0 ? node.x0 - x : x > node.x1 ? x - node.x1 : 0;
  const dy = y < node.y0 ? node.y0 - y : y > node.y1 ? y - node.y1 : 0;
  return dx * dx + dy * dy;
}

export class Quadtree<T = unknown> {
  private points: QuadPoint<T>[] = [];
  private root: QuadNode<T> | null = null;
  private dirty = false;

  /** Build a tree from an existing list of points. */
  static from<T>(points: Iterable<QuadPoint<T>>): Quadtree<T> {
    const tree = new Quadtree<T>();
    tree.insertAll(points);
    return tree;
  }

  get size(): number {
    return this.points.length;
  }

  /** Add one point. Points with non-finite coordinates are ignored. */
  insert(point: QuadPoint<T>): void {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    this.points.push(point);
    this.dirty = true;
  }

  insertAll(points: Iterable<QuadPoint<T>>): void {
    for (const p of points) this.insert(p);
  }

  clear(): void {
    this.points = [];
    this.root = null;
    this.dirty = false;
  }

  /** All points within `radius` (inclusive) of (x, y). */
  queryRadius(x: number, y: number, radius: number): QuadPoint<T>[] {
    const out: QuadPoint<T>[] = [];
    const root = this.ensureBuilt();
    if (!root || !(radius >= 0)) return out;
    const r2 = radius * radius;
    const stack: QuadNode<T>[] = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (boxDistSq(node, x, y) > r2) continue;
      if (node.children) {
        for (const c of node.children) stack.push(c);
      } else if (node.points) {
        for (const p of node.points) {
          const dx = p.x - x;
          const dy = p.y - y;
          if (dx * dx + dy * dy <= r2) out.push(p);
        }
      }
    }
    return out;
  }

  /** Nearest point to (x, y) within `maxDist` (default: unbounded), or null. */
  findNearest(x: number, y: number, maxDist: number = Infinity): QuadPoint<T> | null {
    const root = this.ensureBuilt();
    if (!root || !(maxDist >= 0)) return null;
    let best: QuadPoint<T> | null = null;
    let bestD2 = Number.isFinite(maxDist) ? maxDist * maxDist : Infinity;

    const visit = (node: QuadNode<T>): void => {
      if (boxDistSq(node, x, y) > bestD2) return;
      if (node.children) {
        const order = node.children
          .map((child) => ({ child, d: boxDistSq(child, x, y) }))
          .sort((a, b) => a.d - b.d);
        for (const { child, d } of order) {
          if (d > bestD2) break;
          visit(child);
        }
      } else if (node.points) {
        for (const p of node.points) {
          const dx = p.x - x;
          const dy = p.y - y;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD2 || (best === null && d2 <= bestD2)) {
            best = p;
            bestD2 = d2;
          }
        }
      }
    };
    visit(root);
    return best;
  }

  private ensureBuilt(): QuadNode<T> | null {
    if (!this.dirty && this.root) return this.root;
    if (this.points.length === 0) {
      this.root = null;
      this.dirty = false;
      return null;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of this.points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const span = Math.max(maxX - minX, maxY - minY, 1e-6);
    const pad = span * 1e-6 + 1e-9;
    const root = createNode<T>(minX - pad, minY - pad, minX + span + pad, minY + span + pad);
    for (const p of this.points) {
      let node = root;
      let depth = 0;
      while (node.children) {
        node = node.children[childIndex(node, p.x, p.y)];
        depth++;
      }
      node.points!.push(p);
      if (node.points!.length > LEAF_CAPACITY && depth < MAX_DEPTH) splitNode(node, depth);
    }
    this.root = root;
    this.dirty = false;
    return root;
  }
}
