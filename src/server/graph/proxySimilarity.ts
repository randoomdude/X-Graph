import type { EmbeddingConfig, GraphBuildRequest, GraphEdge, GraphNode } from '../../shared/types.js';
import type { XGraphDb } from '../db.js';
import { finishGraph, makeOverlapRow, readScope } from './overlapEngine.js';

const scripts = {
  latin: /\p{Script=Latin}/u,
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  han: /\p{Script=Han}/u,
  hangul: /\p{Script=Hangul}/u,
  cyrillic: /\p{Script=Cyrillic}/u,
  arabic: /\p{Script=Arabic}/u,
  thai: /\p{Script=Thai}/u,
  emoji: /\p{Extended_Pictographic}/u,
};

function profile(node: GraphNode) {
  // Harvest stubs use the ID as their display name and handle.
  return [node.bio, node.name === node.id ? '' : node.name,
    node.screenName === node.id ? '' : node.screenName];
}

function tokens(node: GraphNode) {
  const terms = new Map<string, number>();
  const add = (key: string, weight: number) => terms.set(key, (terms.get(key) ?? 0) + weight);
  profile(node).forEach((part, index) => {
    const text = part.normalize('NFKC').toLowerCase();
    const scale = [1, 0.5, 0.3][index];
    for (const [script, pattern] of Object.entries(scripts)) {
      if (pattern.test(text)) add('script:' + script, 0.18 * scale);
    }
    for (const word of text.match(/[\p{L}\p{N}\p{M}]+|\p{Extended_Pictographic}/gu) ?? []) {
      add('word:' + word, scale);
      // Code points, not UTF-16 units. Trigrams also capture substrings in
      // scripts whose word boundaries aren't marked with spaces.
      const chars = [...word];
      for (let i = 2; i < chars.length; i++) {
        add('gram:' + chars[i - 2] + chars[i - 1] + chars[i], 0.45 * scale);
      }
    }
  });
  if (terms.size) {
    const ratio = (1 + node.followersCount) / (1 + node.friendsCount);
    add('ratio:' + Math.round(Math.log10(ratio)), 0.12);
  }
  return terms;
}

type Accumulate = (i: number, add: (j: number, value: number) => void) => void;

function tfidf(nodes: GraphNode[]): Accumulate {
  const vectors = nodes.map(tokens);
  const postings = new Map<string, { indices: number[]; weights: number[] }>();
  vectors.forEach((terms, i) => {
    for (const key of terms.keys()) {
      let list = postings.get(key);
      if (!list) postings.set(key, list = { indices: [], weights: [] });
      list.indices.push(i);
    }
  });
  for (const terms of vectors) {
    let square = 0;
    for (const [key, tf] of terms) {
      const idf = 1 + Math.log((nodes.length + 1) / (postings.get(key)!.indices.length + 1));
      const value = Math.log1p(tf) * idf;
      terms.set(key, value);
      square += value * value;
    }
    const norm = Math.sqrt(square);
    for (const [key, value] of terms) {
      terms.set(key, value / norm);
      postings.get(key)!.weights.push(value / norm);
    }
  }
  return (i, add) => {
    for (const [key, value] of vectors[i]) {
      const { indices, weights } = postings.get(key)!;
      for (let p = indices.length - 1; p >= 0 && indices[p] > i; p--) {
        add(indices[p], value * weights[p]);
      }
    }
  };
}

async function embeddings(nodes: GraphNode[], config: EmbeddingConfig, fetchFn: typeof fetch): Promise<Accumulate> {
  const url = new URL(config.baseUrl);
  const base = url.pathname.replace(/\/+$/, '');
  url.pathname = base.endsWith('/embeddings') ? base : base + '/embeddings';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.apiKey) headers.Authorization = 'Bearer ' + config.apiKey;
  const vectors: Float64Array[] = [];
  const inputs = nodes.flatMap((node, i) => {
    const text = profile(node).join(' ').trim();
    return text ? [{ text, i }] : [];
  });
  let dimensions = 0;
  for (let offset = 0; offset < inputs.length; offset += 64) {
    const batch = inputs.slice(offset, offset + 64);
    const response = await fetchFn(url.toString(), {
      method: 'POST', headers, signal: AbortSignal.timeout(10_000), redirect: 'error',
      body: JSON.stringify({ model: config.model, input: batch.map(item => item.text) }),
    });
    if (!response.ok) throw new Error('Embedding request failed');
    const contentLength = Number(response.headers.get('content-length'));
    const maxBytes = 10 * 1024 * 1024;
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Embedding response too large');
    }
    const rawText = await response.text();
    if (Buffer.byteLength(rawText, 'utf8') > maxBytes) throw new Error('Embedding response too large');
    const { data } = JSON.parse(rawText) as { data: { index?: number; embedding: number[] }[] };
    if (!Array.isArray(data) || data.length !== batch.length) throw new Error('Incomplete batch');
    data.forEach(({ index, embedding }, position) => {
      const item = batch[index ?? position];
      if (!item || vectors[item.i] || !Array.isArray(embedding) || !embedding.length ||
          !embedding.every(Number.isFinite)) throw new Error('Invalid embedding');
      dimensions ||= embedding.length;
      const norm = Math.sqrt(embedding.reduce((sum, value) => sum + value * value, 0));
      if (embedding.length !== dimensions || !Number.isFinite(norm) || !norm) throw new Error('Invalid vector');
      vectors[item.i] = Float64Array.from(embedding, x => x / norm);
    });
  }
  return (i, add) => {
    const a = vectors[i];
    if (!a) return;
    for (let j = i + 1; j < vectors.length; j++) {
      const b = vectors[j];
      if (!b) continue;
      let dot = 0;
      for (let k = 0; k < dimensions; k++) dot += a[k] * b[k];
      if (dot > 0) add(j, dot);
    }
  };
}

async function build(db: XGraphDb, req: GraphBuildRequest, hybrid: boolean, fetchFn: typeof fetch) {
  const scope = readScope(db, req);
  const { nodes, ids, positions, mutual } = scope;
  const interactions = new Map<number, Map<number, number>>();
  // Read all inputs before awaiting network I/O so the payload belongs to
  // the dataset version captured by readScope.
  for (const item of db.getInteractionsForRoot(req.rootAccountId)) {
    const a = positions.get(item.sourceId);
    const b = positions.get(item.targetId);
    if (a === undefined || b === undefined || a === b || item.weight <= 0) continue;
    const i = Math.min(a, b);
    const j = Math.max(a, b);
    let row = interactions.get(i);
    if (!row) interactions.set(i, row = new Map());
    row.set(j, (row.get(j) ?? 0) + item.weight);
  }
  const warnings: string[] = [];
  const config = req.embeddingConfig;
  let accumulate: Accumulate | undefined;
  if (config?.baseUrl && config.model) {
    try {
      accumulate = await embeddings(nodes, config, fetchFn);
    } catch {
      warnings.push('Embedding request failed. Using local multilingual TF-IDF similarity instead.');
    }
  }
  const compare = accumulate ?? tfidf(nodes);
  const overlap = hybrid ? makeOverlapRow(scope, req.edgeWeighting) : null;
  function* pairs(): Generator<GraphEdge> {
    const scores = new Float64Array(nodes.length);
    const touched = new Set<number>();
    function add(j: number, value: number) {
      touched.add(j);
      scores[j] += value;
    }
    for (let i = 0; i < nodes.length; i++) {
      compare(i, add);
      const boosts = interactions.get(i);
      if (boosts) for (const j of boosts.keys()) touched.add(j);
      const row = overlap?.(i);
      if (row) for (const j of row.touched) touched.add(j);
      for (const j of touched) {
        // Ignore incidental script/ratio agreement. Repeated interactions
        // have diminishing returns and cannot dominate the bounded score.
        const bio = scores[j] < 0.01 ? 0 : Math.min(1, scores[j]);
        scores[j] = 0;
        const boost = boosts?.get(j) ?? 0;
        const proxy = 1 - (1 - bio) / (1 + boost / 3);
        const rawOverlap = row?.counts[j] ?? 0;
        const score = row?.scores[j] ?? 0;
        if (!proxy && !score) continue;
        // Cosine and Jaccard are already in [0,1]. Saturate unbounded
        // weights at a scale of ten common targets (two IDF units).
        const normalized = req.edgeWeighting === 'raw' ? score / (score + 10)
          : req.edgeWeighting === 'idf' ? score / (score + 2) : score;
        const weight = score && proxy ? 0.6 * normalized + 0.4 * proxy : normalized || proxy;
        yield { source: ids[i], target: ids[j], weight, rawOverlap, isMutual: mutual(i, j),
          signal: score ? (proxy ? 'hybrid' : '2hop') : boost ? 'interaction' : 'bio' };
      }
      touched.clear();
    }
  }
  return finishGraph(scope, req, pairs(), warnings);
}

export function buildProxyGraph(db: XGraphDb, req: GraphBuildRequest, fetchFn: typeof fetch = fetch) {
  return build(db, req, false, fetchFn);
}

export function buildHybridGraph(db: XGraphDb, req: GraphBuildRequest, fetchFn: typeof fetch = fetch) {
  return build(db, req, true, fetchFn);
}
