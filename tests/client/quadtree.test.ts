import { describe, expect, it } from 'vitest';
import { Quadtree, type QuadPoint } from '../../src/client/graph/quadtree';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomPoints(count: number, seed: number, span = 10_000): QuadPoint<number>[] {
  const rng = mulberry32(seed);
  return Array.from({ length: count }, (_, i) => ({ x: (rng() - 0.5) * span, y: (rng() - 0.5) * span, data: i }));
}

function bruteNearest(points: QuadPoint<number>[], x: number, y: number, maxDist = Infinity): QuadPoint<number> | null {
  let best: QuadPoint<number> | null = null;
  let bestD = maxDist * maxDist;
  for (const p of points) {
    const d = (p.x - x) ** 2 + (p.y - y) ** 2;
    if (d < bestD || (best === null && d <= bestD)) {
      best = p;
      bestD = d;
    }
  }
  return best;
}

describe('Quadtree', () => {
  it('returns nothing from an empty tree', () => {
    const tree = new Quadtree<number>();
    expect(tree.size).toBe(0);
    expect(tree.queryRadius(0, 0, 100)).toEqual([]);
    expect(tree.findNearest(0, 0)).toBeNull();
    expect(tree.findNearest(0, 0, 50)).toBeNull();
  });

  it('inserts points and queries by radius', () => {
    const tree = new Quadtree<string>();
    tree.insert({ x: 0, y: 0, data: 'a' });
    tree.insert({ x: 3, y: 4, data: 'b' }); // distance 5
    tree.insert({ x: 100, y: 100, data: 'c' });
    expect(tree.size).toBe(3);
    const hits = tree.queryRadius(0, 0, 5).map((p) => p.data).sort();
    expect(hits).toEqual(['a', 'b']);
    expect(tree.queryRadius(0, 0, 4.99).map((p) => p.data)).toEqual(['a']);
    expect(tree.queryRadius(100, 100, 0).map((p) => p.data)).toEqual(['c']);
  });

  it('supports points inserted after a query (lazy rebuild)', () => {
    const tree = new Quadtree<number>();
    tree.insert({ x: 0, y: 0, data: 1 });
    expect(tree.findNearest(50, 50)?.data).toBe(1);
    tree.insert({ x: 49, y: 49, data: 2 });
    expect(tree.findNearest(50, 50)?.data).toBe(2);
  });

  it('keeps all duplicate coordinates', () => {
    const tree = new Quadtree<number>();
    for (let i = 0; i < 200; i++) tree.insert({ x: 5, y: -7, data: i });
    tree.insert({ x: 500, y: 500, data: -1 });
    const hits = tree.queryRadius(5, -7, 0.001);
    expect(hits).toHaveLength(200);
    expect(new Set(hits.map((p) => p.data)).size).toBe(200);
    expect(tree.findNearest(5, -7)?.x).toBe(5);
  });

  it('handles a tree made only of identical points', () => {
    const tree = new Quadtree<number>();
    for (let i = 0; i < 50; i++) tree.insert({ x: 1, y: 1, data: i });
    expect(tree.queryRadius(1, 1, 0)).toHaveLength(50);
    expect(tree.findNearest(10, 10, 100)).not.toBeNull();
  });

  it('respects findNearest maxDist', () => {
    const tree = Quadtree.from([{ x: 10, y: 0, data: 1 }]);
    expect(tree.findNearest(0, 0, 9.9)).toBeNull();
    expect(tree.findNearest(0, 0, 10)?.data).toBe(1);
  });

  it('ignores non-finite coordinates and clears', () => {
    const tree = new Quadtree<number>();
    tree.insert({ x: NaN, y: 0, data: 1 });
    tree.insert({ x: 0, y: Infinity, data: 2 });
    expect(tree.size).toBe(0);
    tree.insert({ x: 1, y: 1, data: 3 });
    tree.clear();
    expect(tree.size).toBe(0);
    expect(tree.findNearest(1, 1)).toBeNull();
  });

  it('matches brute-force nearest and radius queries exactly', () => {
    const points = randomPoints(3000, 42);
    const tree = Quadtree.from(points);
    const rng = mulberry32(7);
    for (let q = 0; q < 300; q++) {
      const x = (rng() - 0.5) * 12_000;
      const y = (rng() - 0.5) * 12_000;
      const maxDist = q % 3 === 0 ? 400 : Infinity;
      const expected = bruteNearest(points, x, y, maxDist);
      const actual = tree.findNearest(x, y, maxDist);
      if (expected === null) {
        expect(actual).toBeNull();
      } else {
        expect(actual).not.toBeNull();
        const de = (expected.x - x) ** 2 + (expected.y - y) ** 2;
        const da = (actual!.x - x) ** 2 + (actual!.y - y) ** 2;
        expect(da).toBeCloseTo(de, 6);
      }
      const radius = 50 + rng() * 900;
      const want = points.filter((p) => (p.x - x) ** 2 + (p.y - y) ** 2 <= radius * radius).map((p) => p.data).sort((a, b) => a - b);
      const got = tree.queryRadius(x, y, radius).map((p) => p.data).sort((a, b) => a - b);
      expect(got).toEqual(want);
    }
  });

  it('answers 200 queries over 10,000 nodes in under 100ms', () => {
    const points = randomPoints(10_000, 1234);
    const tree = Quadtree.from(points);
    tree.findNearest(0, 0); // warm: force the lazy build outside the timed section
    const rng = mulberry32(99);
    const queries = Array.from({ length: 200 }, () => ({ x: (rng() - 0.5) * 10_000, y: (rng() - 0.5) * 10_000 }));
    const start = performance.now();
    let found = 0;
    for (const q of queries) {
      if (tree.findNearest(q.x, q.y, 250)) found++;
      tree.queryRadius(q.x, q.y, 120);
    }
    const elapsed = performance.now() - start;
    expect(found).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(100);
  });
});
