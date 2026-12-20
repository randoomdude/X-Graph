import { describe, expect, it, vi } from 'vitest';
import type { AccountRecord, HarvestCursorRecord, HarvestStartRequest, HarvestStore, RelationType } from '../../src/shared/types.js';
import { ApifyAdapter } from '../../src/server/adapters/apifyAdapter.js';
import { estimateHarvestCost, HarvestManager } from '../../src/server/adapters/harvestRunner.js';
import { SocialDataAdapter } from '../../src/server/adapters/socialDataAdapter.js';
import type { XDataAdapter } from '../../src/server/adapters/types.js';

const secret = 'test-provider-key-do-not-persist';
const providerUser = (id: string) => ({ id_str: id, screen_name: `user${id}`, name: `User ${id}`,
  description: 'Bio', followers_count: 15, friends_count: 10, profile_image_url_https: 'https://pbs.twimg.com/avatar.png' });

class MemoryStore implements HarvestStore {
  readonly accounts = new Map<string, AccountRecord>();
  readonly relations = new Map<string, string[]>();
  readonly cursors = new Map<string, HarvestCursorRecord>();
  readonly snapshots: HarvestCursorRecord[] = [];

  getAccount(id: string) { return this.accounts.get(id) ?? null; }
  getAccountsByIds(ids: string[]) { return ids.flatMap((id) => this.accounts.get(id) ?? []); }
  upsertAccounts(profiles: Partial<AccountRecord>[]) {
    for (const profile of profiles) {
      if (!profile.id) continue;
      this.accounts.set(profile.id, {
        screenName: '', name: '', bio: '', followersCount: 0, friendsCount: 0, statusesCount: 0, avatarUrl: null,
        isProtected: false, isDeleted: false, lastProfileAt: null, friendsCollectedAt: null, followersCollectedAt: null,
        ...this.accounts.get(profile.id), ...profile, id: profile.id,
      });
    }
  }
  getRelationIds(id: string, type: RelationType) { return this.relations.get(`${id}:${type}`) ?? null; }
  saveRelationIds(id: string, type: RelationType, ids: string[], complete: boolean) {
    this.relations.set(`${id}:${type}`, [...ids]);
    const timestamp = new Date().toISOString();
    this.upsertAccounts([type === 'friends' ? { id, friendsCollectedAt: timestamp, friendsSampleComplete: complete }
      : { id, followersCollectedAt: timestamp, followersSampleComplete: complete }]);
  }
  getHarvestCursor(key: string) { return this.cursors.get(key) ?? null; }
  saveHarvestCursor(key: string, cursor: string | null, collectedIds: string[]) {
    const checkpoint = { cursor, collectedIds: [...collectedIds] };
    this.cursors.set(key, checkpoint);
    this.snapshots.push(checkpoint);
  }
  clearHarvestCursor(key: string) { this.cursors.delete(key); }
}

const request: HarvestStartRequest = {
  apiKey: secret, confirmSpend: true, maxBudgetUsd: 1, provider: 'socialdata', rootAccountId: '1', relationType: 'friends',
  sampleLimit: 4, maxAccountFollows: 100, forceRefreshDays: 30, includeProfileLookup: false,
};

function stub(overrides: Partial<XDataAdapter> = {}): XDataAdapter {
  return {
    provider: 'socialdata', unitCostUsd: 0.1, maxPerPage: 2,
    fetchProfiles: vi.fn(async () => ({ profiles: [], recordsBilled: 0 })),
    fetchRelationPage: vi.fn(async () => ({ targetIds: [], nextCursor: null, recordsBilled: 0 })),
    ...overrides,
  };
}

async function finished(manager: HarvestManager, id: string) {
  return vi.waitFor(() => {
    const job = manager.getJob(id);
    expect(job?.status).not.toBe('running');
    return job;
  });
}

describe('paid provider adapters', () => {
  it('normalizes SocialData pages, bills all records, and retries 429 using injected sleep', async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '2' } }))
      .mockResolvedValueOnce(Response.json({ users: [providerUser('2'), providerUser('3')], next_cursor_str: 'page+2' }))
      .mockResolvedValueOnce(Response.json({ users: [providerUser('4')], next_cursor_str: '0' }))
      .mockResolvedValueOnce(Response.json(providerUser('1')));
    const sleepFn = vi.fn(async () => {});
    const adapter = new SocialDataAdapter({ apiKey: secret, fetchFn, sleepFn });
    const page = await adapter.fetchRelationPage('1', 'friends', null, 1);
    expect(page).toMatchObject({ targetIds: ['2'], overflowTargetIds: ['3'], recordsBilled: 2, nextCursor: 'page+2',
      profiles: [expect.objectContaining({ id: '2', friendsCount: 10, avatarUrl: 'https://pbs.twimg.com/avatar.png' }), expect.objectContaining({ id: '3' })] });
    expect(sleepFn).toHaveBeenCalledWith(2000, undefined);
    expect(fetchFn.mock.calls[0]).toEqual(['https://api.socialdata.tools/twitter/user/1/following', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Bearer ${secret}` }), redirect: 'error',
    })]);
    expect(await adapter.fetchRelationPage('1', 'friends', page.nextCursor, 2)).toMatchObject({ targetIds: ['4'], nextCursor: null, recordsBilled: 1 });
    expect(fetchFn.mock.calls[2][0]).toContain('cursor=page%2B2');
    expect(await adapter.fetchProfiles(['1'])).toMatchObject({ recordsBilled: 1, profiles: [{ id: '1', screenName: 'user1' }] });
  });

  it('supports legacy SocialData relation endpoints and suppresses provider error text', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error(secret));
    const adapter = new SocialDataAdapter({ apiKey: secret, fetchFn, relationEndpoint: 'legacy' });
    await expect(adapter.fetchRelationPage('1', 'followers', '42', 1)).rejects.toThrow(/^SocialData request failed\.$/);
    expect(fetchFn.mock.calls[0][0]).toBe('https://api.socialdata.tools/twitter/followers/list?user_id=1&cursor=42');
  });

  it('caps Apify runs at the platform, normalizes profile shapes, and avoids retrying ambiguous POST failures', async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([
        { user: { id: '20', userName: 'indigo', name: 'Indigo', bio: 'Hello', followers: 12,
          following: 34, profilePicture: 'https://pbs.twimg.com/indigo.png', protected: false } },
        { id_str: '21', screen_name: 'violet' },
      ]))
      .mockResolvedValueOnce(Response.json([{ rest_id: '1', screen_name: 'owner' }]))
      .mockResolvedValueOnce(new Response(secret, { status: 503 }));
    const adapter = new ApifyAdapter({ apiKey: secret, actorId: 'example/user-actor', fetchFn });
    const result = await adapter.fetchRelationPage('1', 'followers', 'page-1', 1, { maxChargeUsd: 0.01 });
    expect(result).toMatchObject({ targetIds: ['20'], overflowTargetIds: ['21'], nextCursor: null, recordsBilled: 2, chargeUsd: 0.01,
      profiles: [{ id: '20', screenName: 'indigo', name: 'Indigo', bio: 'Hello', followersCount: 12, friendsCount: 34,
        avatarUrl: 'https://pbs.twimg.com/indigo.png', isProtected: false }, { id: '21', screenName: 'violet' }] });
    const [url, init] = fetchFn.mock.calls[0];
    expect(String(url)).toContain('/acts/example~user-actor/run-sync-get-dataset-items?');
    expect(new URL(String(url)).searchParams.get('maxTotalChargeUsd')).toBe('0.01');
    expect(init).toMatchObject({ method: 'POST', headers: { Authorization: `Bearer ${secret}` } });
    expect(JSON.parse(String(init?.body))).toEqual({ twitterUserIds: ['1'], getFollowing: false, getFollowers: true, cursor: 'page-1', maxItems: 1 });
    expect(await adapter.fetchProfiles(['1'])).toMatchObject({ profiles: [{ id: '1', screenName: 'owner' }], recordsBilled: 1 });
    await expect(adapter.fetchProfiles(['1'])).rejects.toThrow(/^Apify Actor request returned HTTP 503\.$/);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });
});

describe('harvest estimator and manager', () => {
  it('estimates the requested direction and skips cached and over-limit accounts', () => {
    const store = new MemoryStore();
    store.saveRelationIds('1', 'friends', ['2', '3', '4', '5', '@handle'], true);
    store.saveRelationIds('3', 'friends', ['25'], true);
    store.upsertAccounts([{ id: '2', friendsCount: 101 }, { id: '4', friendsCount: 2, followersCount: 1000 },
      { id: '5', friendsCount: 10, lastProfileAt: new Date().toISOString() }]);
    expect(estimateHarvestCost(store, { ...request, includeProfileLookup: true })).toMatchObject({
      totalFollows: 5, eligibleAccounts: 3, skippedMegaAccounts: 1, skippedCachedAccounts: 1, accountsNeedingProfiles: 1,
      accountsToHarvest: 2, estimated2HopRecords: 6, estimatedProfileCostUsd: 0.0002,
      estimated2HopCostUsd: 0.0012, estimatedTotalUsd: 0.0014, estimatedMinutes: 3 / 120,
    });
  });

  it('requires consent, a positive finite budget, and a key for real adapters', () => {
    const manager = new HarvestManager(new MemoryStore());
    expect(() => manager.startJob({ ...request, confirmSpend: false }, stub())).toThrow(/Confirm spending/);
    for (const invalid of [0, -1, NaN, Infinity]) {
      expect(() => manager.startJob({ ...request, maxBudgetUsd: invalid }, stub())).toThrow(/positive/);
    }
    expect(() => manager.startJob({ ...request, apiKey: ' ' })).toThrow(/API key/);
    expect(manager.listJobs()).toEqual([]);
  });

  it('halts before overspending, reserves fixed provider pages, and resumes without paying for the prior page', async () => {
    const store = new MemoryStore();
    store.saveRelationIds('1', 'friends', ['2'], true);
    const fetchRelationPage = vi.fn<XDataAdapter['fetchRelationPage']>()
      .mockResolvedValueOnce({ targetIds: ['20', '21'], nextCursor: 'next', recordsBilled: 2 })
      .mockResolvedValueOnce({ targetIds: ['22', '23'], nextCursor: null, recordsBilled: 2 });
    const adapter = stub({ fetchRelationPage });
    const manager = new HarvestManager(store);
    const first = manager.startJob({ ...request, maxBudgetUsd: 0.39 }, adapter);
    expect(await finished(manager, first.jobId)).toMatchObject({ status: 'budget_stopped', spentUsd: 0.2, fetchedEdges: 2 });
    expect(store.getRelationIds('2', 'friends')).toEqual(['20', '21']);
    expect(store.snapshots).toEqual([{ cursor: 'next', collectedIds: ['20', '21'] }]);
    expect(fetchRelationPage).toHaveBeenCalledTimes(1);

    const resumedManager = new HarvestManager(store);
    const resumed = resumedManager.startJob({ ...request, apiKey: '', maxBudgetUsd: 0.2 }, adapter);
    expect(await finished(resumedManager, resumed.jobId)).toMatchObject({ status: 'completed', spentUsd: 0.2, fetchedEdges: 2 });
    expect(fetchRelationPage.mock.calls.map((call) => call[2])).toEqual([null, 'next']);
    expect(store.getRelationIds('2', 'friends')).toEqual(['20', '21', '22', '23']);
    expect(store.cursors.size).toBe(0);

    const fixed = stub({ fixedPageSize: true, maxPerPage: 10 });
    const blocked = manager.startJob({ ...request, sampleLimit: 1, forceRefreshDays: 0, maxBudgetUsd: 0.1 }, fixed);
    expect(await finished(manager, blocked.jobId)).toMatchObject({ status: 'budget_stopped', spentUsd: 0 });
    expect(fixed.fetchRelationPage).not.toHaveBeenCalled();
  });

  it('stores inline profiles, keeps unexposed credential fields out of the store, and aborts an active page', async () => {
    const store = new MemoryStore();
    store.saveRelationIds('1', 'friends', ['2', '3'], true);
    store.upsertAccounts([{ id: '2', lastProfileAt: new Date().toISOString() }]);
    const fetchRelationPage = vi.fn<XDataAdapter['fetchRelationPage']>()
      .mockResolvedValueOnce({ targetIds: ['3'], nextCursor: null, recordsBilled: 1,
        profiles: [{ id: '3', screenName: 'three', bio: secret, friendsCount: 5 }] })
      .mockResolvedValueOnce({ targetIds: ['30'], nextCursor: 'resume', recordsBilled: 1 })
      .mockImplementationOnce((_id, _type, _cursor, _limit, opts) => new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error(secret)), { once: true });
      }));
    const adapter = stub({ fetchRelationPage });
    const manager = new HarvestManager(store);
    const { jobId } = manager.startJob({ ...request, includeProfileLookup: true }, adapter);
    await vi.waitFor(() => expect(fetchRelationPage).toHaveBeenCalledTimes(3));
    expect(manager.getJob(jobId)).toMatchObject({ currentScreenName: 'three', fetchedEdges: 2 });
    manager.cancelJob(jobId);
    expect(await finished(manager, jobId)).toMatchObject({ status: 'cancelled', error: null });
    expect(store.getRelationIds('3', 'friends')).toEqual(['30']);
    expect(store.snapshots.at(-1)).toEqual({ cursor: 'resume', collectedIds: ['30'] });
    expect(store.getAccount('3')).toMatchObject({ screenName: 'three', friendsCount: 5 });
    expect(adapter.fetchProfiles).not.toHaveBeenCalled();
    expect(JSON.stringify([manager.listJobs(), [...store.accounts], [...store.relations], [...store.cursors]])).not.toContain(secret);
  });

  it('keeps a paid fixed-size page tail for larger samples', async () => {
    const store = new MemoryStore();
    store.saveRelationIds('1', 'friends', ['2'], true);
    const adapter = stub({ fixedPageSize: true, maxPerPage: 3, fetchRelationPage: vi.fn().mockResolvedValue({
      targetIds: ['3'], overflowTargetIds: ['4', '5'], nextCursor: null, recordsBilled: 3,
    }) });
    const manager = new HarvestManager(store);
    const initial = manager.startJob({ ...request, sampleLimit: 1 }, adapter);
    await finished(manager, initial.jobId);
    expect(store.getRelationIds('2', 'friends')).toEqual(['3']);
    const expanded = manager.startJob({ ...request, sampleLimit: 3 }, adapter);
    expect(await finished(manager, expanded.jobId)).toMatchObject({ status: 'completed', spentUsd: 0 });
    expect(store.getRelationIds('2', 'friends')).toEqual(['3', '4', '5']);
    expect(adapter.fetchRelationPage).toHaveBeenCalledTimes(1);
  });
});
