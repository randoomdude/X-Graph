import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  DatasetSummary,
  GraphPayload,
  HarvestCostEstimate,
  HarvestJobStatus,
  HealthResponse,
  ImportResult,
} from '../../src/shared/types.js';
import { createDb, type XGraphDb } from '../../src/server/db.js';
import { createApp } from '../../src/server/routes/api.js';
import { ProviderHttpError, type XDataAdapter } from '../../src/server/adapters/types.js';

interface TestServer {
  baseUrl: string;
  db: XGraphDb;
  close: () => Promise<void>;
}

const openServers: TestServer[] = [];

async function startTestServer(opts: {
  fetchFn?: typeof fetch;
  adapter?: XDataAdapter;
} = {}): Promise<TestServer> {
  const db = createDb(':memory:');
  const app = createApp({
    db,
    fetchFn: opts.fetchFn,
    adapterOverride: opts.adapter ? () => opts.adapter : undefined,
    staticClientDir: '__nonexistent__',
  });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  const instance: TestServer = {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    db,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          db.close();
          if (err) reject(err);
          else resolve();
        });
      }),
  };
  openServers.push(instance);
  return instance;
}

afterEach(async () => {
  while (openServers.length) {
    await openServers.pop()!.close();
  }
});

async function jsonPost<T>(baseUrl: string, path: string, body: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as T };
}

async function waitForJob(baseUrl: string, jobId: string): Promise<HarvestJobStatus> {
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${baseUrl}/api/harvest/jobs/${encodeURIComponent(jobId)}`);
    const job = (await res.json()) as HarvestJobStatus;
    if (job.status !== 'running') return job;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for harvest job');
}

describe('X-Graph Express API end-to-end', () => {
  it('seeds demo dataset, builds and caches graphs across modes, and serves SVG monogram avatars', async () => {
    const srv = await startTestServer();

    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as HealthResponse;
    expect(health.ok).toBe(true);
    expect(health.accountCount).toBe(0);

    const seed = await jsonPost<DatasetSummary>(srv.baseUrl, '/api/demo/seed', { nodeCount: 80, seed: 42 });
    expect(seed.status).toBe(200);
    expect(seed.data.accountCount).toBe(80);
    expect(seed.data.roots[0]?.id).toBe('demo:you');

    for (const mode of ['2hop-friends', 'bio-proxy', 'hybrid'] as const) {
      const first = await jsonPost<GraphPayload>(srv.baseUrl, '/api/graph/build', {
        rootAccountId: 'demo:you',
        mode,
        edgeWeighting: 'raw',
        topN: 20,
        maxFriendRank: 15,
        maxFriendRatio: 0,
        mutualsOnly: false,
      });
      expect(first.status).toBe(200);
      expect(first.data.cached).toBe(false);
      expect(first.data.nodes.length).toBe(80);
      expect(first.data.edges.length).toBeGreaterThan(0);

      const second = await jsonPost<GraphPayload>(srv.baseUrl, '/api/graph/build', {
        rootAccountId: 'demo:you',
        mode,
        edgeWeighting: 'raw',
        topN: 20,
        maxFriendRank: 15,
        maxFriendRatio: 0,
        mutualsOnly: false,
      });
      expect(second.status).toBe(200);
      expect(second.data.cached).toBe(true);
    }

    const avatarRes = await fetch(`${srv.baseUrl}/api/avatars/${encodeURIComponent('demo:you')}`);
    expect(avatarRes.status).toBe(200);
    expect(avatarRes.headers.get('content-type')).toContain('image/svg+xml');
    const svg = await avatarRes.text();
    expect(svg).toContain('<svg');
  });

  it('imports X Archive, estimates harvest cost, runs mocked harvest, and invalidates cached graphs', async () => {
    const adapter: XDataAdapter = {
      provider: 'socialdata',
      unitCostUsd: 0.0002,
      maxPerPage: 200,
      fixedPageSize: false,
      async fetchProfiles(ids) {
        return {
          profiles: ids.map((id) => ({
            id,
            screenName: `user_${id}`,
            name: `User ${id}`,
            bio: 'TypeScript developer and open source',
            followersCount: 500,
            friendsCount: 200,
          })),
          recordsBilled: ids.length,
        };
      },
      async fetchRelationPage(accountId) {
        return {
          targetIds: ['9001', '9002', '9003', accountId === '200' ? '300' : '200'],
          nextCursor: null,
          complete: true,
          recordsBilled: 4,
          profiles: [],
        };
      },
    };
    const srv = await startTestServer({ adapter });

    const archive = await jsonPost<ImportResult>(srv.baseUrl, '/api/import/x-archive', {
      files: [
        {
          name: 'account.js',
          content: 'window.YTD.account.part0 = [{"account":{"accountId":"100","username":"rootuser"}}];',
        },
        {
          name: 'following.js',
          content:
            'window.YTD.following.part0 = [{"following":{"accountId":"200"}},{"following":{"accountId":"300"}}];',
        },
      ],
    });
    expect(archive.status).toBe(200);
    expect(archive.data.rootAccountId).toBe('100');
    expect(archive.data.importedRelations).toBe(2);

    // Build initial graph (zero 2-hop edges yet)
    const before = await jsonPost<GraphPayload>(srv.baseUrl, '/api/graph/build', {
      rootAccountId: '100',
      mode: '2hop-friends',
      edgeWeighting: 'raw',
      topN: 20,
      maxFriendRank: 20,
      maxFriendRatio: 0,
      mutualsOnly: false,
    });
    expect(before.status).toBe(200);
    expect(before.data.edges.length).toBe(0);

    // Estimate cost
    const est = await jsonPost<HarvestCostEstimate>(srv.baseUrl, '/api/harvest/estimate', {
      provider: 'socialdata',
      rootAccountId: '100',
      relationType: 'friends',
      sampleLimit: 100,
      maxAccountFollows: 100000,
      includeProfileLookup: true,
      forceRefreshDays: 30,
    });
    expect(est.status).toBe(200);
    expect(est.data.accountsToHarvest).toBe(2);
    expect(est.data.estimatedTotalUsd).toBeGreaterThan(0);

    // Reject unconfirmed spend
    const denied = await jsonPost<{ error: string }>(srv.baseUrl, '/api/harvest/start', {
      provider: 'socialdata',
      rootAccountId: '100',
      relationType: 'friends',
      sampleLimit: 100,
      maxAccountFollows: 100000,
      includeProfileLookup: true,
      forceRefreshDays: 30,
      apiKey: 'secret-token-xyz',
      maxBudgetUsd: 1,
      confirmSpend: false,
    });
    expect(denied.status).toBe(400);

    // Start confirmed harvest
    const started = await jsonPost<HarvestJobStatus>(srv.baseUrl, '/api/harvest/start', {
      provider: 'socialdata',
      rootAccountId: '100',
      relationType: 'friends',
      sampleLimit: 100,
      maxAccountFollows: 100000,
      includeProfileLookup: true,
      forceRefreshDays: 30,
      apiKey: 'secret-token-xyz',
      maxBudgetUsd: 1,
      confirmSpend: true,
    });
    expect(started.status).toBe(202);
    const done = await waitForJob(srv.baseUrl, started.data.jobId);
    expect(done.status).toBe('completed');
    expect(JSON.stringify(done)).not.toContain('secret-token-xyz');

    // Graph cache must auto-invalidate and now reflect 2-hop overlap between 200 and 300
    const after = await jsonPost<GraphPayload>(srv.baseUrl, '/api/graph/build', {
      rootAccountId: '100',
      mode: '2hop-friends',
      edgeWeighting: 'raw',
      topN: 20,
      maxFriendRank: 20,
      maxFriendRatio: 0,
      mutualsOnly: false,
    });
    expect(after.status).toBe(200);
    expect(after.data.cached).toBe(false);
    expect(after.data.datasetVersion).toBeGreaterThan(before.data.datasetVersion);
    expect(after.data.edges.some((e) => e.rawOverlap >= 3)).toBe(true);
  });

  it('imports HAR files and guards avatar proxy against SSRF URLs', async () => {
    let fetchCalled = false;
    const srv = await startTestServer({
      fetchFn: (async (input: RequestInfo | URL) => {
        fetchCalled = true;
        const url = String(input);
        if (url.startsWith('https://pbs.twimg.com/')) {
          return new Response(new Uint8Array([137, 80, 78, 71]), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        throw new Error('Unexpected fetch');
      }) as typeof fetch,
    });

    const har = {
      log: {
        entries: [
          {
            request: {
              url: 'https://x.com/i/api/graphql/abc123/Following?variables=%7B%22userId%22%3A%22500%22%7D',
            },
            response: {
              content: {
                text: JSON.stringify({
                  data: {
                    user: {
                      result: {
                        timeline: {
                          timeline: {
                            instructions: [
                              {
                                type: 'TimelineAddEntries',
                                entries: [
                                  {
                                    content: {
                                      itemContent: {
                                        user_results: {
                                          result: {
                                            __typename: 'User',
                                            rest_id: '501',
                                            legacy: {
                                              screen_name: 'ssrf_test',
                                              name: 'SSRF Test',
                                              description: 'Testing safety',
                                              followers_count: 100,
                                              friends_count: 50,
                                              profile_image_url_https: 'http://169.254.169.254/latest/meta-data/',
                                            },
                                          },
                                        },
                                      },
                                    },
                                  },
                                  {
                                    content: {
                                      itemContent: {
                                        user_results: {
                                          result: {
                                            __typename: 'User',
                                            rest_id: '502',
                                            legacy: {
                                              screen_name: 'valid_pic',
                                              name: 'Valid Pic',
                                              description: 'Real pbs avatar',
                                              followers_count: 200,
                                              friends_count: 80,
                                              profile_image_url_https: 'https://pbs.twimg.com/profile_images/502/pic.png',
                                            },
                                          },
                                        },
                                      },
                                    },
                                  },
                                ],
                              },
                            ],
                          },
                        },
                      },
                    },
                  },
                }),
              },
            },
          },
        ],
      },
    };

    const imported = await jsonPost<ImportResult>(srv.baseUrl, '/api/import/har', {
      harJson: JSON.stringify(har),
    });
    expect(imported.status).toBe(200);
    expect(imported.data.rootAccountId).toBe('500');
    expect(imported.data.importedRelations).toBe(2);

    // Disallowed SSRF URL must NEVER trigger upstream fetch; falls back to SVG monogram
    const ssrfAvatar = await fetch(`${srv.baseUrl}/api/avatars/501`);
    expect(ssrfAvatar.status).toBe(200);
    expect(ssrfAvatar.headers.get('content-type')).toContain('image/svg+xml');
    expect(fetchCalled).toBe(false);

    // Approved pbs.twimg.com URL is fetched and cached
    const okAvatar = await fetch(`${srv.baseUrl}/api/avatars/502`);
    expect(okAvatar.status).toBe(200);
    expect(okAvatar.headers.get('content-type')).toBe('image/png');
    expect(fetchCalled).toBe(true);
  });

  it('guards against localhost CSRF, remote/credentialed embedding URLs, preserves HAR complete flag, forwards apifyActorId, and skips 403/404 accounts', async () => {
    const adapter: XDataAdapter = {
      provider: 'socialdata',
      unitCostUsd: 0.0002,
      maxPerPage: 200,
      fixedPageSize: false,
      async fetchProfiles(ids) {
        if (ids[0] === '403') throw new ProviderHttpError('Forbidden', 403);
        if (ids[0] === '404') throw new ProviderHttpError('Not found', 404);
        return {
          profiles: ids.map((id) => ({ id, screenName: `ok_${id}`, name: 'OK', followersCount: 10, friendsCount: 5 })),
          recordsBilled: ids.length,
        };
      },
      async fetchRelationPage() {
        return { targetIds: ['900'], nextCursor: null, complete: true, recordsBilled: 1, profiles: [] };
      },
    };
    const srv = await startTestServer({ adapter });

    // CSRF protections
    const crossOrigin = await fetch(`${srv.baseUrl}/api/dataset/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: '{}',
    });
    expect(crossOrigin.status).toBe(403);

    const secFetch = await fetch(`${srv.baseUrl}/api/dataset/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: '{}',
    });
    expect(secFetch.status).toBe(403);

    const simpleForm = await fetch(`${srv.baseUrl}/api/dataset/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '',
    });
    expect(simpleForm.status).toBe(415);

    // Seed archive with 403, 404, and valid account 777
    await jsonPost<ImportResult>(srv.baseUrl, '/api/import/x-archive', {
      files: [
        { name: 'account.js', content: 'window.YTD.account.part0 = [{"account":{"accountId":"1","username":"me"}}];' },
        {
          name: 'following.js',
          content:
            'window.YTD.following.part0 = [{"following":{"accountId":"403"}},{"following":{"accountId":"404"}},{"following":{"accountId":"777"}}];',
        },
      ],
    });
    expect(srv.db.getAccount('1')?.friendsSampleComplete).toBe(true);

    // Merging a partial HAR onto account 1 must preserve friendsSampleComplete = true
    await jsonPost<ImportResult>(srv.baseUrl, '/api/import/har', {
      harJson: JSON.stringify({
        log: {
          entries: [
            {
              request: { url: 'https://x.com/i/api/graphql/x/Following?variables=%7B%22userId%22%3A%221%22%7D' },
              response: {
                content: {
                  text: JSON.stringify({
                    instructions: [
                      {
                        type: 'TimelineAddEntries',
                        entries: [
                          {
                            content: {
                              itemContent: {
                                user_results: {
                                  result: {
                                    __typename: 'User',
                                    rest_id: '888',
                                    legacy: { screen_name: 'extra_888', name: 'Extra' },
                                  },
                                },
                              },
                            },
                          },
                        ],
                      },
                    ],
                  }),
                },
              },
            },
          ],
        },
      }),
    });
    expect(srv.db.getAccount('1')?.friendsSampleComplete).toBe(true);
    expect(srv.db.getRelationIds('1', 'friends')).toContain('888');

    // Embedding endpoint hardening
    const remoteEmb = await jsonPost<{ error: string }>(srv.baseUrl, '/api/graph/build', {
      rootAccountId: '1',
      mode: 'bio-proxy',
      embeddingConfig: { baseUrl: 'https://attacker.example/v1/embeddings', model: 'm' },
    });
    expect(remoteEmb.status).toBe(400);

    const credEmb = await jsonPost<{ error: string }>(srv.baseUrl, '/api/graph/build', {
      rootAccountId: '1',
      mode: 'bio-proxy',
      embeddingConfig: { baseUrl: 'http://user:pass@127.0.0.1:11434/v1/embeddings', model: 'm' },
    });
    expect(credEmb.status).toBe(400);

    // Custom apifyActorId forwarded on /api/harvest/estimate
    const est = await jsonPost<HarvestCostEstimate>(srv.baseUrl, '/api/harvest/estimate', {
      provider: 'apify',
      apifyActorId: 'custom-owner~following-scraper',
      rootAccountId: '1',
      relationType: 'friends',
      sampleLimit: 50,
      maxAccountFollows: 100000,
      includeProfileLookup: true,
      forceRefreshDays: 30,
    });
    expect(est.status).toBe(200);
    expect(est.data.warnings.some((w) => w.includes('Select an Apify Actor'))).toBe(false);

    // Harvest continues past 403/404 accounts, marks flags, and succeeds for 777
    const started = await jsonPost<HarvestJobStatus>(srv.baseUrl, '/api/harvest/start', {
      provider: 'socialdata',
      rootAccountId: '1',
      relationType: 'friends',
      sampleLimit: 50,
      maxAccountFollows: 100000,
      includeProfileLookup: true,
      forceRefreshDays: 30,
      apiKey: 'secret-token-xyz',
      maxBudgetUsd: 1,
      confirmSpend: true,
    });
    expect(started.status).toBe(202);
    const done = await waitForJob(srv.baseUrl, started.data.jobId);
    expect(done.status).toBe('completed');
    expect(srv.db.getAccount('403')?.isProtected).toBe(true);
    expect(srv.db.getAccount('404')?.isDeleted).toBe(true);
    expect(srv.db.getRelationIds('777', 'friends')).toEqual(['900']);

    // Subsequent estimate skips 403 and 404 accounts automatically
    const reEst = await jsonPost<HarvestCostEstimate>(srv.baseUrl, '/api/harvest/estimate', {
      provider: 'socialdata',
      rootAccountId: '1',
      relationType: 'friends',
      sampleLimit: 50,
      maxAccountFollows: 100000,
      includeProfileLookup: true,
      forceRefreshDays: 30,
    });
    expect(reEst.status).toBe(200);
    expect(reEst.data.warnings.some((w) => w.includes('protected or deleted'))).toBe(true);
  });

  it('persists deleted, hidden and banned status tags across profile updates', async () => {
    const srv = await startTestServer();
    srv.db.upsertAccounts([{ id: '@me' }, { id: '@alice' }, { id: '@bob' }]);
    srv.db.saveRelationIds('@me', 'friends', ['@alice', '@bob'], true);

    // Tag @alice as deleted and @bob as banned/suspended
    const patchAlice = await fetch(`${srv.baseUrl}/api/accounts/${encodeURIComponent('@alice')}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isDeleted: true, isProtected: true }),
    });
    expect(patchAlice.status).toBe(200);
    const patchBob = await fetch(`${srv.baseUrl}/api/accounts/${encodeURIComponent('@bob')}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isSuspended: true }),
    });
    expect(patchBob.status).toBe(200);

    // Verify status flags appear in /api/graph/build payload
    const graphRes = await jsonPost<GraphPayload>(srv.baseUrl, '/api/graph/build', {
      rootAccountId: '@me',
      mode: 'bio-proxy',
      edgeWeighting: 'raw',
      topN: 20,
      maxFriendRank: 15,
      maxFriendRatio: 0,
      mutualsOnly: false,
    });
    expect(graphRes.status).toBe(200);
    const aliceNode = graphRes.data.nodes.find((n) => n.id === '@alice');
    const bobNode = graphRes.data.nodes.find((n) => n.id === '@bob');
    expect(aliceNode?.isDeleted).toBe(true);
    expect(aliceNode?.isProtected).toBe(true);
    expect(bobNode?.isSuspended).toBe(true);

    srv.db.upsertAccounts([{ id: '@alice', name: 'Alice' }, { id: '@bob', name: 'Bob' }]);
    expect(srv.db.getAccount('@alice')?.isDeleted).toBe(true);
    expect(srv.db.getAccount('@bob')?.isSuspended).toBe(true);
  });
});
