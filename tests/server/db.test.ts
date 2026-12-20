import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { GraphPayload, HarvestStore } from '../../src/shared/types.js';
import { createDb, XGraphDb } from '../../src/server/db.js';

let db: XGraphDb;
beforeEach(() => { db = createDb(':memory:'); });
afterEach(() => db.close());

it('implements HarvestStore with plain objects, partial updates and separate relation metadata', () => {
  const store: HarvestStore = db;
  const id = "a' OR 1=1 --";
  expect(store.getAccount(id)).toBeNull();
  expect(store.getRelationIds(id, 'friends')).toBeNull();
  store.saveRelationIds(id, 'friends', ['z', '12', 'z', '001'], false);
  store.saveRelationIds(id, 'followers', [], true);
  store.upsertAccounts([{ id, screenName: 'alpha', bio: '絵', isProtected: true }, { id: 'b' }]);
  store.upsertAccounts([{ id, followersCount: 1337 }]);
  const a = store.getAccount(id)!;
  expect(Object.getPrototypeOf(a)).toBe(Object.prototype);
  expect(a).toMatchObject({ id, screenName: 'alpha', bio: '絵', isProtected: true, followersCount: 1337,
    friendsSampleComplete: false, followersSampleComplete: true });
  expect(new Date(a.friendsCollectedAt!).toISOString()).toEqual(a.friendsCollectedAt);
  expect(a.followersCollectedAt).toBeTruthy();
  expect(store.getAccountsByIds(['b', 'missing', id])).toEqual([store.getAccount('b'), a]);
  expect(store.getRelationIds(id, 'friends')).toEqual(['001', '12', 'z']);
  expect(store.getRelationIds(id, 'followers')).toEqual([]);
  expect(db.getHealthStats()).toMatchObject({ ok: true, accountCount: 2, relationCount: 2 });
  expect(db.getDatasetSummary()).toMatchObject({ relationOwnerCount: 1, totalRelationEdges: 3 });
});

it('resumes cursors, preserves binary avatar data and persists a nested file database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xgraph-'));
  const path = join(dir, 'new', 'data.sqlite');
  const avatar = { accountId: 'a', bytes: Buffer.from([255, 0, 45]), mimeType: 'image/png', fetchedAt: 'now' };
  const file = new XGraphDb(path);
  try {
    file.saveAvatar(avatar);
    file.saveHarvestCursor('job', 'token', ['2', '1']);
  } finally { file.close(); }
  const reopened = createDb(path);
  try {
    expect(reopened.getAvatar('a')).toStrictEqual(avatar);
    expect(reopened.getHarvestCursor('job')).toStrictEqual({ cursor: 'token', collectedIds: ['2', '1'] });
    reopened.saveHarvestCursor('job', null, ['2', '1', '3']);
    expect(reopened.getHarvestCursor('job')?.cursor).toBeNull();
    reopened.clearHarvestCursor('job');
    expect(reopened.getHarvestCursor('job')).toBeNull();
    expect(reopened.getDatasetVersion()).toBe(1);
    reopened.clearAll();
    expect(reopened.getAvatar('a')).toBeNull();
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true });
  }
});

it('invalidates snapshots with atomic version changes, including rollbacks and clearAll', () => {
  const interaction = { sourceId: 'a', targetId: 'b', kind: 'reply', weight: 2 } as const;
  expect(db.getDatasetVersion()).toBe(1);
  expect(() => db.upsertAccounts([{ id: 'x' }, {}])).toThrow();
  expect(db.getAccount('x')).toBeNull();
  expect(db.getDatasetVersion()).toBe(1);
  for (const write of [
    () => db.upsertAccounts([{ id: 'a' }]),
    () => db.saveRelationIds('a', 'friends', ['b'], true),
    () => db.saveInteractions([interaction, { ...interaction, targetId: 'outside' }]),
    () => {
      expect(db.getInteractionsForRoot('a')).toStrictEqual([interaction]);
      db.clearAll();
    },
  ]) {
    const version = db.getDatasetVersion();
    const payload = { datasetVersion: version, nodes: [], edges: [] } as unknown as GraphPayload;
    db.saveGraphSnapshot('key', version, payload);
    expect(db.getCachedGraphSnapshot('key', version)).toStrictEqual(payload);
    write();
    expect(db.getDatasetVersion()).toBe(version + 1);
    expect(db.getCachedGraphSnapshot('key', version)).toBeNull();
    expect(db.getCachedGraphSnapshot('key', version + 1)).toBeNull();
  }
  expect(db.getDatasetSummary()).toMatchObject({ accountCount: 0, relationOwnerCount: 0, interactionCount: 0 });
});
