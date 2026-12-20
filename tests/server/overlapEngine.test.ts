import { afterEach, beforeEach, expect, it } from 'vitest';
import { CLASSIC_PRESET } from '../../src/shared/constants.js';
import type { GraphBuildRequest, GraphEdge } from '../../src/shared/types.js';
import { createDb, XGraphDb } from '../../src/server/db.js';
import { buildTwoHopGraph, selectHeapOrderedEdges } from '../../src/server/graph/overlapEngine.js';

const req: GraphBuildRequest = { ...CLASSIC_PRESET, rootAccountId: 'root', mode: '2hop-friends', edgeWeighting: 'raw' };
let db: XGraphDb;
beforeEach(() => { db = createDb(':memory:'); });
afterEach(() => db.close());

it.each(['raw', 'cosine', 'jaccard', 'idf'] as const)('matches brute-force %s scores including very common targets', edgeWeighting => {
  const rows: Record<string, string[]> = {
    root: ['a', 'b', 'c', 'd'], a: ['root', 'b', 'c', 'x'], b: ['a', 'c', 'x'],
    c: ['x', 'z', 'a'], d: ['x', 'y', 'a', 'b', 'c'],
  };
  const ids = Object.keys(rows);
  for (const id of ids) db.saveRelationIds(id, 'friends', [...rows[id], rows[id][0]], true);
  const graph = buildTwoHopGraph(db, { ...req, edgeWeighting });
  const expected = new Map<string, number>();
  for (const [i, a] of ids.entries()) {
    for (const b of ids.slice(i + 1)) {
      const shared = rows[a].filter(x => rows[b].includes(x));
      if (!shared.length) continue;
      const n = shared.length;
      const l = rows[a].length;
      const r = rows[b].length;
      const idf = shared.reduce((sum, t) => sum + 1 / Math.log(2 + ids.filter(id => rows[id].includes(t)).length), 0);
      const weight = { raw: n, cosine: n / Math.sqrt(l * r), jaccard: n / (l + r - n), idf }[edgeWeighting];
      expected.set(a + b, weight);
      const edge = graph.edges.find(e => e.source === a && e.target === b)!;
      expect(edge.rawOverlap).toBe(n);
      expect(edge.weight).toBeCloseTo(weight, 10);
      expect(edge.isMutual).toBe(rows[a].includes(b) && rows[b].includes(a));
    }
  }
  expect(graph.edges).toHaveLength(expected.size);
  expect(graph.stats.twoHopCoverageRatio).toBe(1);
});

it('applies rank to each list, ratio to both endpoints, degree caps and mutual filtering', () => {
  const edge = (source: string, target: string, weight: number, isMutual = false): GraphEdge =>
    ({ source, target, weight, rawOverlap: weight, isMutual, signal: '2hop' });
  const ab = edge('a', 'b', 10);
  const ac = edge('a', 'c', 8);
  const bc = edge('b', 'c', 7, true);
  const ad = edge('a', 'd', 5);
  const candidates = [bc, ad, ac, ab];
  const select = (opts: Partial<GraphBuildRequest>) => selectHeapOrderedEdges(candidates, { ...req, ...opts });
  expect(select({ topN: 1 })).toEqual([ab, ac, bc]);
  expect(select({ maxFriendRank: 1 })).toEqual([ab, ac, ad]);
  expect(select({ maxFriendRatio: 80 })).toEqual([ab, ac]);
  expect(select({ mutualsOnly: true })).toEqual([bc]);
});

it('uses a root follower list if present, falls back to followees and warns on missing samples', () => {
  db.saveRelationIds('root', 'friends', ['a/b'], true);
  db.saveAvatar({ accountId: 'a/b', mimeType: 'image/png', bytes: new Uint8Array([0]), fetchedAt: 'now' });
  const followers = { ...req, mode: '2hop-followers' as const };
  const first = buildTwoHopGraph(db, followers);
  expect(first.nodes[1]).toMatchObject({ id: 'a/b', avatarUrl: '/api/avatars/a%2Fb', hasAvatar: true, overlapCoverage: 0 });
  expect(first.warnings.length).toBeGreaterThan(0);
  db.saveRelationIds('root', 'followers', ['b', 'c'], true);
  db.saveRelationIds('b', 'followers', ['x'], true);
  db.saveRelationIds('c', 'followers', ['x'], true);
  const graph = buildTwoHopGraph(db, followers);
  expect(graph.nodes.map(n => n.id)).toEqual(['root', 'b', 'c']);
  expect(graph.stats).toMatchObject({ connectedNodes: 2, edgeCount: 1, isolatedNodes: 1 });
});

it('builds a 2,000-node sparse graph with 150 targets per peer in under a second', () => {
  const ids = Array.from({ length: 1999 }, (_, i) => String(i));
  db.transaction(() => {
    db.saveRelationIds('root', 'friends', ids, true);
    ids.forEach((id, i) => db.saveRelationIds(id, 'friends',
      Array.from({ length: 150 }, (_, k) => 't' + ((i * 19 + k) % 30000)), true));
  });
  const start = performance.now();
  const graph = buildTwoHopGraph(db, req);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(graph.nodes).toHaveLength(2000);
  expect(graph.edges.length).toBeGreaterThan(10_000);
});
