import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CLASSIC_PRESET } from '../../src/shared/constants.js';
import type { GraphBuildRequest, GraphPayload } from '../../src/shared/types.js';
import { createDb, XGraphDb } from '../../src/server/db.js';
import { buildHybridGraph, buildProxyGraph } from '../../src/server/graph/proxySimilarity.js';

const req: GraphBuildRequest = { ...CLASSIC_PRESET, rootAccountId: 'root', mode: 'bio-proxy', edgeWeighting: 'raw' };
let db: XGraphDb;
beforeEach(() => { db = createDb(':memory:'); });
afterEach(() => db.close());

function setup(bios: string[]) {
  const accounts = bios.map((bio, i) => ({ id: String(i), bio }));
  db.upsertAccounts(accounts);
  db.saveRelationIds('root', 'friends', accounts.map(a => a.id), true);
}

function match(graph: GraphPayload, a: number, b: number) {
  return graph.edges.find(e => e.source === String(a) && e.target === String(b));
}

it('separates multilingual profiles and boosts repeated interactions in both directions', async () => {
  setup(['水彩イラストを描いています 🎨 그림', '創作イラストを描いています 🎨 작가',
    'Rust developer, open source 시스템', 'open source Rust developer 💻',
    'Bitcoin crypto BTC markets', 'crypto trader BTC Bitcoin']);
  const graph = await buildProxyGraph(db, req);
  for (const i of [0, 2, 4]) {
    const closest = graph.edges.find(e => e.source === String(i) || e.target === String(i));
    expect(closest).toBe(match(graph, i, i + 1));
    expect(closest?.signal).toBe('bio');
  }
  db.saveInteractions([
    { sourceId: '0', targetId: '2', kind: 'mention', weight: 2 },
    { sourceId: '2', targetId: '0', kind: 'like', weight: 2 },
    { sourceId: '0', targetId: '2', kind: 'retweet', weight: 2 },
    { sourceId: '2', targetId: '0', kind: 'reply', weight: 2 },
  ]);
  const boosted = match(await buildProxyGraph(db, req), 0, 2);
  expect(boosted?.signal).toBe('interaction');
  expect(boosted!.weight).toBeGreaterThan((match(graph, 0, 2)?.weight ?? 0) + 0.5);
});

const embeddingConfig = { baseUrl: 'https://example.invalid/v1/', model: 'test-model' };
it('batches embeddings, honors response indices and omits unconfigured authorization', async () => {
  setup(Array.from({ length: 65 }, (_, i) => 'profile ' + i));
  const mock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe(embeddingConfig.model);
    const data = body.input.map((text: string, index: number) => ({
      index, embedding: text === 'profile 2' ? [1, 0] : [0, 1],
    }));
    return Response.json({ data: data.reverse() });
  });
  const graph = await buildProxyGraph(db, { ...req, embeddingConfig }, mock);
  expect(mock).toHaveBeenCalledTimes(2);
  expect(mock.mock.calls[0][0]).toBe('https://example.invalid/v1/embeddings');
  expect(mock.mock.calls[0][1]?.method).toBe('POST');
  expect(mock.mock.calls[0][1]?.headers).not.toHaveProperty('Authorization');
  expect(graph.warnings).toEqual([]);
  expect(match(graph, 0, 1)?.weight).toBe(1);
  expect(match(graph, 0, 2)).toBeUndefined();
});

it('falls back locally without exposing request details', async () => {
  setup(['ภาษาไทย สวัสดี', 'ภาษาไทย สวัสดี']);
  const local = await buildProxyGraph(db, req);
  const config = { ...embeddingConfig, apiKey: 'test-placeholder' };
  const mock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    throw new Error(config.apiKey);
  });
  const graph = await buildProxyGraph(db, { ...req, embeddingConfig: config }, mock);
  expect(mock.mock.calls[0][1]?.headers).toHaveProperty('Authorization', 'Bearer ' + config.apiKey);
  expect(graph.edges).toEqual(local.edges);
  expect(graph.warnings.join()).toContain('TF-IDF');
  expect(graph.warnings.join()).not.toContain(config.apiKey);
});

it('blends both signals before selection and keeps pairs with only one available signal', async () => {
  setup(['絵画 アート', '絵画 アート', '絵画 アート', '', '']);
  for (const id of ['0', '1', '3']) db.saveRelationIds(id, 'friends', ['x', 'y'], true);
  db.saveInteractions([{ sourceId: '3', targetId: '4', kind: 'reply', weight: 1 }]);
  const graph = await buildHybridGraph(db, { ...req, mode: 'hybrid' });
  expect(match(graph, 0, 1)).toMatchObject({ signal: 'hybrid', rawOverlap: 2 });
  expect(match(graph, 0, 1)!.weight).toBeGreaterThan(match(graph, 0, 3)!.weight);
  expect(match(graph, 0, 2)?.signal).toBe('bio');
  expect(match(graph, 0, 3)?.signal).toBe('2hop');
  expect(match(graph, 3, 4)?.signal).toBe('interaction');
  expect(graph.edges.every(e => e.weight > 0 && e.weight <= 1)).toBe(true);
});
