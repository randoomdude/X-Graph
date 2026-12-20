import { afterEach, beforeEach, expect, it } from 'vitest';
import { CLASSIC_PRESET } from '../../src/shared/constants.js';
import { createDb, XGraphDb } from '../../src/server/db.js';
import { seedDemoDataset } from '../../src/server/graph/demoGenerator.js';
import { buildTwoHopGraph } from '../../src/server/graph/overlapEngine.js';
import { buildHybridGraph, buildProxyGraph } from '../../src/server/graph/proxySimilarity.js';

let db: XGraphDb;
beforeEach(() => { db = createDb(':memory:'); });
afterEach(() => db.close());

it('reproduces accounts and both directions from the seed, replacing only the demo', () => {
  db.upsertAccounts([{ id: 'real', name: 'Keep me' }]);
  function snapshot(seed: number) {
    const summary = seedDemoDataset(db, { seed, nodeCount: 42 });
    expect(summary.accountCount).toBe(43);
    return summary.roots.map(({ id }) => [
      db.getAccount(id), db.getRelationIds(id, 'friends'), db.getRelationIds(id, 'followers'),
    ]);
  }
  const initial = snapshot(7);
  expect(snapshot(7)).toEqual(initial);
  expect(snapshot(8)).not.toEqual(initial);
  expect(seedDemoDataset(db, { nodeCount: -1 }).accountCount).toBe(3);
  expect(db.getAccount('real')?.name).toBe('Keep me');
});

it('defaults to 800 accounts and clamps requests to the largest supported demo', () => {
  expect(seedDemoDataset(db).accountCount).toBe(800);
  expect(seedDemoDataset(db, { nodeCount: 100_000 }).accountCount).toBe(2000);
}, 15_000);

it('provides complete scope, local avatars and clustered edges in all four modes', async () => {
  const summary = seedDemoDataset(db, { nodeCount: 240 });
  const root = summary.roots[0];
  expect(root).toMatchObject({ screenName: 'demo_you', friendsCount: 239,
    harvested2HopFriends: 239, harvested2HopFollowers: 239 });
  expect(summary.interactionCount).toBeGreaterThan(0);
  const peers = db.getAccountsByIds(db.getRelationIds(root.id, 'friends')!);
  expect(peers.every(a => a.isSynthetic && a.avatarUrl === null)).toBe(true);
  const labels = new Map(peers.map(a => [a.id, a.screenName.split('_')[0]]));
  expect(new Set(labels.values()).size).toBe(8);
  for (const mode of ['2hop-friends', '2hop-followers', 'bio-proxy', 'hybrid'] as const) {
    const req = { ...CLASSIC_PRESET, rootAccountId: root.id, mode, edgeWeighting: 'raw' as const };
    const graph = mode === 'hybrid' ? await buildHybridGraph(db, req)
      : mode === 'bio-proxy' ? await buildProxyGraph(db, req) : buildTwoHopGraph(db, req);
    expect(graph.warnings).toEqual([]);
    expect(graph.stats).toMatchObject({ twoHopCoverageRatio: 1, bioCoverageRatio: 1, totalAccountsInScope: 240 });
    expect(graph.stats.connectedNodes).toBeGreaterThan(230);
    const within = graph.edges.filter(e => labels.get(e.source) === labels.get(e.target));
    expect(within.length / graph.edges.length).toBeGreaterThan(0.8);
  }
});
