import type { GraphBuildRequest, GraphEdge, GraphNode, GraphPayload } from '../../shared/types.js';
import type { XGraphDb } from '../db.js';

type Options = Pick<GraphBuildRequest, 'topN' | 'maxFriendRank' | 'maxFriendRatio' | 'mutualsOnly'>;
type List = { edges: GraphEdge[]; index: number };

function top(list: List) {
  return list.edges[list.index].weight;
}

// Each unordered pair is yielded once. Both endpoint lists can nominate it.
// Bounded insertion keeps memory proportional to nodes * rank even if every
// pair shares a popular target.
export function selectHeapOrderedEdges(candidates: Iterable<GraphEdge>, options: Options): GraphEdge[] {
  const cap = options.topN * 2;
  const rank = options.maxFriendRank;
  if (cap <= 0 || rank <= 0) return [];
  const lists = new Map<string, GraphEdge[]>();
  function offer(id: string, edge: GraphEdge) {
    let edges = lists.get(id);
    if (!edges) lists.set(id, edges = []);
    if (edges.length === rank && edge.weight <= edges[rank - 1].weight) return;
    let pos = edges.length;
    while (pos && edge.weight > edges[pos - 1].weight) pos--;
    edges.splice(pos, 0, edge);
    if (edges.length > rank) edges.pop();
  }
  for (const edge of candidates) {
    if (edge.source === edge.target || !(edge.weight > 0) || (options.mutualsOnly && !edge.isMutual)) continue;
    offer(edge.source, edge);
    offer(edge.target, edge);
  }

  // Heapify once. Advancing the winning list can only lower its priority.
  const heap: List[] = Array.from(lists.values(), edges => ({ edges, index: 0 }));
  function siftDown(i: number) {
    while (2 * i + 1 < heap.length) {
      let child = 2 * i + 1;
      if (child + 1 < heap.length && top(heap[child + 1]) > top(heap[child])) child++;
      if (top(heap[i]) >= top(heap[child])) break;
      [heap[i], heap[child]] = [heap[child], heap[i]];
      i = child;
    }
  }
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) siftDown(i);
  const degree = new Map<string, number>();
  const selected = new Set<GraphEdge>();
  while (heap.length) {
    const list = heap[0];
    const edge = list.edges[list.index++];
    if (list.index === list.edges.length) {
      const last = heap.pop()!;
      if (heap.length) heap[0] = last;
    }
    siftDown(0);
    if (selected.has(edge)) continue;
    const { source, target, weight } = edge;
    const a = degree.get(source) ?? 0;
    const b = degree.get(target) ?? 0;
    if (a >= cap || b >= cap) continue;
    const highest = Math.max(lists.get(source)![0].weight, lists.get(target)![0].weight);
    if (weight < highest * (options.maxFriendRatio / 100)) continue;
    selected.add(edge);
    degree.set(source, a + 1);
    degree.set(target, b + 1);
  }
  return [...selected];
}

export function readScope(db: XGraphDb, req: GraphBuildRequest) {
  const start = performance.now();
  const root = req.rootAccountId;
  const type = req.mode === '2hop-followers' ? 'followers' : 'friends';
  // A followers harvest may contain only the followees' follower samples.
  // In that case compare those same followees using their incoming lists.
  const incoming = type === 'followers' ? db.getRelationIds(root, type) : null;
  const scope = incoming?.length ? incoming : db.getRelationIds(root, 'friends') ?? [];
  const ids = [root, ...scope.filter(id => id !== root)];
  const accounts = new Map(db.getAccountsByIds(ids).map(a => [a.id, a]));
  const cachedAvatars = db.getCachedAvatarIds(ids);
  const relations = ids.map(id => db.getRelationIds(id, type));
  const positions = new Map(ids.map((id, i) => [id, i]));
  // Only links within the scope are relevant to reciprocity.
  const links = relations.map(row => {
    const neighbors = new Set<number>();
    for (const id of row ?? []) {
      const index = positions.get(id);
      if (index !== undefined) neighbors.add(index);
    }
    return neighbors;
  });
  const nodes: GraphNode[] = ids.map((id, i) => {
    const a = accounts.get(id);
    return {
      id, screenName: a?.screenName ?? id, name: a?.name ?? id, bio: a?.bio ?? '',
      followersCount: a?.followersCount ?? 0, friendsCount: a?.friendsCount ?? 0,
      isRoot: i === 0,
      isProtected: Boolean(a?.isProtected),
      isDeleted: Boolean(a?.isDeleted),
      isSuspended: Boolean(a?.isSuspended),
      hasAvatar: Boolean(a?.avatarUrl || a?.isSynthetic || cachedAvatars.has(id)),
      avatarUrl: '/api/avatars/' + encodeURIComponent(id), degree: 0,
      overlapCoverage: relations[i] === null ? 0 : 1,
    };
  });
  return { nodes, ids, relations, positions, start, version: db.getDatasetVersion(),
    mutual: (i: number, j: number) => links[i].has(j) && links[j].has(i) };
}

export type Scope = ReturnType<typeof readScope>;

// Reused scratch space for the upper triangle. A caller must consume each
// row before advancing. No frequency cutoff, including for raw overlap.
export function makeOverlapRow(scope: Scope, weighting: GraphBuildRequest['edgeWeighting']) {
  const { relations, ids } = scope;
  const postings = new Map<string, number[]>();
  relations.forEach((row, i) => {
    for (const id of row ?? []) {
      let list = postings.get(id);
      if (!list) postings.set(id, list = []);
      list.push(i);
    }
  });
  const counts = new Int32Array(ids.length);
  const scores = new Float64Array(ids.length);
  const touched: number[] = [];
  return (i: number) => {
    for (const j of touched) counts[j] = scores[j] = 0;
    touched.length = 0;
    const row = relations[i] ?? [];
    for (const id of row) {
      const list = postings.get(id)!;
      const idf = weighting === 'idf' ? 1 / Math.log(2 + list.length) : 0;
      for (let p = list.length - 1; p >= 0 && list[p] > i; p--) {
        const j = list[p];
        if (counts[j]++ === 0) touched.push(j);
        if (idf) scores[j] += idf;
      }
    }
    if (weighting !== 'idf') {
      for (const j of touched) {
        const n = counts[j];
        const size = relations[j]!.length;
        scores[j] = weighting === 'raw' ? n : weighting === 'jaccard'
          ? n / (row.length + size - n) : n / Math.sqrt(row.length * size);
      }
    }
    return { counts, scores, touched };
  };
}

export function finishGraph(scope: Scope, req: GraphBuildRequest, candidates: Iterable<GraphEdge>,
  warnings: string[] = []): GraphPayload {
  const { nodes, positions } = scope;
  const edges = selectHeapOrderedEdges(candidates, req);
  for (const edge of edges) {
    nodes[positions.get(edge.source)!].degree!++;
    nodes[positions.get(edge.target)!].degree!++;
  }
  const connectedNodes = nodes.filter(n => n.degree).length;
  const peers = nodes.slice(1);
  const twoHopCoverageRatio = peers.filter(n => n.overlapCoverage).length / (peers.length || 1);
  if (req.mode !== 'bio-proxy' && twoHopCoverageRatio < 0.5) {
    warnings.push('Less than half of the accounts have second-hop lists. Harvest more lists for better coverage.');
  }
  return {
    rootAccountId: req.rootAccountId, mode: req.mode, edgeWeighting: req.edgeWeighting,
    datasetVersion: scope.version, cached: false, nodes, edges, warnings,
    stats: {
      totalAccountsInScope: nodes.length, connectedNodes, isolatedNodes: nodes.length - connectedNodes,
      edgeCount: edges.length, twoHopCoverageRatio,
      bioCoverageRatio: peers.filter(n => n.bio.trim()).length / (peers.length || 1),
      computeMs: performance.now() - scope.start,
    },
  };
}

export function buildTwoHopGraph(db: XGraphDb, req: GraphBuildRequest): GraphPayload {
  const scope = readScope(db, req);
  const { ids, mutual } = scope;
  const row = makeOverlapRow(scope, req.edgeWeighting);
  function* pairs(): Generator<GraphEdge> {
    for (let i = 0; i < ids.length; i++) {
      const { touched, counts, scores } = row(i);
      for (const j of touched) {
        yield { source: ids[i], target: ids[j], weight: scores[j], rawOverlap: counts[j],
          isMutual: mutual(i, j), signal: '2hop' };
      }
    }
  }
  return finishGraph(scope, req, pairs());
}
