import { describe, expect, it } from 'vitest';
import { computeGraphBounds, planExportTiles } from '../../src/client/graph/pngExporter';

describe('computeGraphBounds', () => {
  it('returns a small origin-centered box for no nodes', () => {
    const b = computeGraphBounds([], 0);
    expect(b.width).toBeGreaterThanOrEqual(1);
    expect(b.height).toBeGreaterThanOrEqual(1);
    expect(b.centerX).toBe(0);
    expect(b.centerY).toBe(0);
    const padded = computeGraphBounds([], 10);
    expect(padded.minX).toBe(-10);
    expect(padded.maxY).toBe(10);
  });

  it('handles a single node (with and without radius)', () => {
    const bare = computeGraphBounds([{ x: 10, y: -20 }], 0);
    expect(bare.centerX).toBeCloseTo(10);
    expect(bare.centerY).toBeCloseTo(-20);
    expect(bare.width).toBeGreaterThanOrEqual(1);
    const sized = computeGraphBounds([{ x: 10, y: -20, radius: 5 }], 0);
    expect(sized.minX).toBe(5);
    expect(sized.maxX).toBe(15);
    expect(sized.minY).toBe(-25);
    expect(sized.maxY).toBe(-15);
  });

  it('spans all nodes, including radii, and applies padding on every side', () => {
    const nodes = [
      { x: -100, y: 0, radius: 10 },
      { x: 50, y: 200, radius: 20 },
      { x: 0, y: -40 },
    ];
    const raw = computeGraphBounds(nodes, 0);
    expect(raw.minX).toBe(-110);
    expect(raw.maxX).toBe(70);
    expect(raw.minY).toBe(-40);
    expect(raw.maxY).toBe(220);
    const padded = computeGraphBounds(nodes, 15);
    expect(padded.minX).toBe(-125);
    expect(padded.maxX).toBe(85);
    expect(padded.minY).toBe(-55);
    expect(padded.maxY).toBe(235);
    expect(padded.width).toBe(raw.width + 30);
    expect(padded.height).toBe(raw.height + 30);
  });

  it('ignores non-finite positions and negative padding', () => {
    const b = computeGraphBounds([{ x: NaN, y: 1 }, { x: 4, y: 4 }, { x: 8, y: 6 }], -5);
    expect(b.minX).toBe(4);
    expect(b.maxX).toBe(8);
  });
});

function assertExactCover(tiles: ReturnType<typeof planExportTiles>, width: number, height: number): void {
  // Area must match exactly and tiles must be in-bounds; together with the
  // pixel-ownership check this proves no gaps and no overlaps.
  const area = tiles.reduce((sum, t) => sum + t.width * t.height, 0);
  expect(area).toBe(width * height);
  const owner = new Uint16Array(width * height);
  for (const t of tiles) {
    expect(t.x).toBeGreaterThanOrEqual(0);
    expect(t.y).toBeGreaterThanOrEqual(0);
    expect(t.x + t.width).toBeLessThanOrEqual(width);
    expect(t.y + t.height).toBeLessThanOrEqual(height);
    for (let y = t.y; y < t.y + t.height; y++) {
      for (let x = t.x; x < t.x + t.width; x++) owner[y * width + x]++;
    }
  }
  for (let i = 0; i < owner.length; i++) {
    if (owner[i] !== 1) throw new Error(`pixel ${i} covered ${owner[i]} times`);
  }
}

describe('planExportTiles', () => {
  it('uses a single tile for 2048 when the max tile is 2048', () => {
    const tiles = planExportTiles(2048, 2048);
    expect(tiles).toEqual([{ col: 0, row: 0, x: 0, y: 0, width: 2048, height: 2048 }]);
  });

  it('tiles 8192 under a smaller max tile size with full coverage', () => {
    const tiles = planExportTiles(8192, 2048);
    expect(tiles).toHaveLength(16);
    expect(Math.max(...tiles.map((t) => t.width))).toBeLessThanOrEqual(2048);
    expect(Math.max(...tiles.map((t) => t.height))).toBeLessThanOrEqual(2048);
    assertExactCover(tiles, 8192, 8192);
  });

  it('covers sizes that are not a multiple of the tile size', () => {
    const tiles = planExportTiles(8192, 3000);
    expect(tiles).toHaveLength(9);
    assertExactCover(tiles, 8192, 8192);
    const edge = tiles.find((t) => t.col === 2 && t.row === 2)!;
    expect(edge.width).toBe(8192 - 6000);
  });

  it('supports non-square posters', () => {
    const tiles = planExportTiles({ width: 4096, height: 1500 }, 1024);
    expect(tiles).toHaveLength(8);
    assertExactCover(tiles, 4096, 1500);
  });

  it('never produces empty tiles for degenerate inputs', () => {
    const tiles = planExportTiles(1, 0);
    expect(tiles).toHaveLength(1);
    expect(tiles[0].width).toBe(1);
    assertExactCover(tiles, 1, 1);
  });
});
