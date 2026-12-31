import Graph from 'graphology';
import louvain from 'graphology-communities-louvain';
import { CLASSIC_PRESET } from '../../shared/constants';
import type { GraphPayload } from '../../shared/types';
import type { Fa2InMessage, Fa2OutMessage, Fa2Speed } from './fa2.worker';

export type { Fa2Speed } from './fa2.worker';

export interface RenderNode {
  index: number;
  id: string;
  screenName: string;
  name: string;
  bio: string;
  followersCount: number;
  friendsCount: number;
  degree: number;
  isRoot: boolean;
  isProtected: boolean;
  isDeleted: boolean;
  isSuspended: boolean;
  hasAvatar: boolean;
  avatarUrl: string;
  overlapCoverage: number;
  /** World-space position (updated live by the layout worker). */
  x: number;
  y: number;
  /** World-space radius (square-root follower scale). */
  radius: number;
  /** Louvain community rank (0 = largest). */
  community: number;
  /** CSS color of the community. */
  color: string;
}

export interface CommunityInfo {
  id: number;
  size: number;
  color: string;
  label: string;
  /** True for the neutral bucket holding unconnected nodes. */
  isolated: boolean;
}

export interface RenderGraph {
  nodes: RenderNode[];
  indexById: Map<string, number>;
  /** Neighbor node indices per node, sorted by descending weight. */
  neighbors: number[][];
  /** Normalised edge weight (0..1] per neighbor, parallel to `neighbors`. */
  neighborWeights: number[][];
  edgeCount: number;
  communities: CommunityInfo[];
  maxRadius: number;
  payload: GraphPayload;
}

export interface LayoutCallbacks {
  /** Fired whenever node x/y were updated from a worker tick. */
  onPositions?: (iteration: number) => void;
  onSettled?: (iteration: number) => void;
  onError?: (message: string) => void;
}

const GOLDEN_ANGLE = 137.50776405003785;
const ISOLATED_COLOR = 'hsl(220, 8%, 46%)';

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

/** Deterministic, evenly spread vibrant community color for a rank. */
export function communityColor(rank: number): string {
  const hue = (rank * GOLDEN_ANGLE + 14) % 360;
  const sat = 76 + (rank % 3) * 6;
  const light = rank % 2 === 0 ? 58 : 64;
  return `hsl(${hue.toFixed(1)}, ${sat}%, ${light}%)`;
}

/** Square-root follower scale; the focal root node is rendered noticeably larger. */
export function computeRadii(nodes: Array<{ followersCount: number; isRoot: boolean }>): Float32Array {
  const radii = new Float32Array(nodes.length);
  let maxRoot = 1;
  for (const n of nodes) maxRoot = Math.max(maxRoot, Math.sqrt(Math.max(n.followersCount, 0)));
  const MIN_R = 4;
  const SPAN = 20;
  let maxR = MIN_R;
  for (let i = 0; i < nodes.length; i++) {
    const r = MIN_R + SPAN * (Math.sqrt(Math.max(nodes[i].followersCount, 0)) / maxRoot);
    radii[i] = r;
    if (r > maxR) maxR = r;
  }
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].isRoot) radii[i] = Math.max(maxR * 1.6, 34);
  }
  return radii;
}

export class LayoutController {
  private graph: RenderGraph | null = null;
  private lg: Graph | null = null;
  private worker: Worker | null = null;
  private generation = 0;
  private speed: Fa2Speed = '1x';
  private lastInit: { edges: Uint32Array; weights: Float32Array; sizes: Float32Array } | null = null;

  constructor(private readonly callbacks: LayoutCallbacks = {}) {}

  get current(): RenderGraph | null {
    return this.graph;
  }

  /** Build render data for a payload, detect communities and (re)start the layout worker. */
  load(payload: GraphPayload, resolution: number = CLASSIC_PRESET.louvainResolution, speed: Fa2Speed = this.speed): RenderGraph {
    this.stopWorker();
    this.speed = speed;
    const n = payload.nodes.length;
    const radii = computeRadii(payload.nodes);

    const nodes: RenderNode[] = payload.nodes.map((gn, index) => ({
      index,
      id: gn.id,
      screenName: gn.screenName,
      name: gn.name || gn.screenName,
      bio: gn.bio ?? '',
      followersCount: gn.followersCount,
      friendsCount: gn.friendsCount,
      degree: 0,
      isRoot: gn.isRoot,
      isProtected: Boolean(gn.isProtected),
      isDeleted: Boolean(gn.isDeleted),
      isSuspended: Boolean(gn.isSuspended),
      hasAvatar: gn.hasAvatar,
      avatarUrl: gn.avatarUrl && gn.avatarUrl.startsWith('/') ? gn.avatarUrl : `/api/avatars/${encodeURIComponent(gn.id)}`,
      overlapCoverage: gn.overlapCoverage,
      x: 0,
      y: 0,
      radius: radii[index],
      community: 0,
      color: ISOLATED_COLOR,
    }));
    const indexById = new Map<string, number>();
    nodes.forEach((node) => indexById.set(node.id, node.index));

    const lg = new Graph({ type: 'undirected', multi: false });
    for (let i = 0; i < n; i++) lg.addNode(String(i));

    let maxWeight = 0;
    for (const e of payload.edges) if (e.weight > maxWeight) maxWeight = e.weight;
    if (!(maxWeight > 0)) maxWeight = 1;
    for (const e of payload.edges) {
      const s = indexById.get(e.source);
      const t = indexById.get(e.target);
      if (s === undefined || t === undefined || s === t) continue;
      const w = Math.min(1, Math.max(0.05, e.weight / maxWeight));
      const sk = String(s);
      const tk = String(t);
      if (lg.hasEdge(sk, tk)) {
        const prev = lg.getEdgeAttribute(sk, tk, 'weight') as number;
        if (w > prev) lg.setEdgeAttribute(sk, tk, 'weight', w);
      } else {
        lg.addEdge(sk, tk, { weight: w });
      }
    }

    const neighbors: number[][] = Array.from({ length: n }, () => []);
    const neighborWeights: number[][] = Array.from({ length: n }, () => []);
    const edgePairs = new Uint32Array(lg.size * 2);
    const edgeWeights = new Float32Array(lg.size);
    let ei = 0;
    lg.forEachEdge((_k, attrs, source, target) => {
      const s = Number(source);
      const t = Number(target);
      const w = attrs.weight as number;
      neighbors[s].push(t);
      neighborWeights[s].push(w);
      neighbors[t].push(s);
      neighborWeights[t].push(w);
      edgePairs[ei * 2] = s;
      edgePairs[ei * 2 + 1] = t;
      edgeWeights[ei] = w;
      ei++;
    });
    for (let i = 0; i < n; i++) {
      const order = neighbors[i].map((_, k) => k).sort((a, b) => neighborWeights[i][b] - neighborWeights[i][a]);
      neighbors[i] = order.map((k) => neighbors[i][k]);
      neighborWeights[i] = order.map((k) => neighborWeights[i][k]);
      nodes[i].degree = neighbors[i].length;
    }

    let maxRadius = 0;
    for (const node of nodes) if (node.radius > maxRadius) maxRadius = node.radius;

    this.lg = lg;
    this.graph = {
      nodes,
      indexById,
      neighbors,
      neighborWeights,
      edgeCount: lg.size,
      communities: [],
      maxRadius,
      payload,
    };
    this.recolor(resolution);
    this.seedPositions();

    this.lastInit = { edges: edgePairs, weights: edgeWeights, sizes: radii };
    this.startWorker();
    return this.graph;
  }

  /** Re-run Louvain at a new resolution and re-color, without rebuilding the graph or relayouting. */
  recolor(resolution: number): CommunityInfo[] {
    const graph = this.graph;
    const lg = this.lg;
    if (!graph || !lg) return [];
    const n = graph.nodes.length;
    const raw = new Int32Array(n).fill(-1);

    if (lg.size > 0) {
      const rng = mulberry32(0x9e3779b9 ^ n);
      const mapping = louvain(lg, { resolution, getEdgeWeight: 'weight', rng });
      for (let i = 0; i < n; i++) {
        if (graph.nodes[i].degree > 0) raw[i] = mapping[String(i)] ?? -1;
      }
    }

    // Count sizes of real communities; isolated nodes (raw -1) go to a neutral bucket.
    const sizes = new Map<number, number>();
    let isolatedCount = 0;
    for (let i = 0; i < n; i++) {
      if (raw[i] < 0) isolatedCount++;
      else sizes.set(raw[i], (sizes.get(raw[i]) ?? 0) + 1);
    }
    const ranked = [...sizes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const rankOf = new Map<number, number>();
    const communities: CommunityInfo[] = ranked.map(([rawId, size], rank) => {
      rankOf.set(rawId, rank);
      return { id: rank, size, color: communityColor(rank), label: `Cluster ${rank + 1}`, isolated: false };
    });
    let isolatedRank = -1;
    if (isolatedCount > 0) {
      isolatedRank = communities.length;
      communities.push({ id: isolatedRank, size: isolatedCount, color: ISOLATED_COLOR, label: 'Unconnected', isolated: true });
    }
    for (let i = 0; i < n; i++) {
      const rank = raw[i] < 0 ? isolatedRank : (rankOf.get(raw[i]) as number);
      graph.nodes[i].community = rank;
      graph.nodes[i].color = communities[rank].color;
    }
    graph.communities = communities;
    return communities;
  }

  setSpeed(speed: Fa2Speed): void {
    this.speed = speed;
    this.post({ type: 'setSpeed', speed });
  }

  /** Re-scatter nodes (grouped by community) and restart the simulation. */
  resetLayout(): void {
    if (!this.graph) return;
    this.seedPositions();
    const positions = this.currentPositions();
    this.post({ type: 'reset', positions }, [positions.buffer]);
    this.callbacks.onPositions?.(0);
  }

  dispose(): void {
    this.stopWorker();
    this.graph = null;
    this.lg = null;
    this.lastInit = null;
  }

  private currentPositions(): Float32Array {
    const nodes = this.graph?.nodes ?? [];
    const out = new Float32Array(nodes.length * 2);
    nodes.forEach((node, i) => {
      out[i * 2] = node.x;
      out[i * 2 + 1] = node.y;
    });
    return out;
  }

  /** Deterministic starting layout: communities placed on a sunflower spiral, nodes jittered inside. */
  private seedPositions(): void {
    const graph = this.graph;
    if (!graph) return;
    const n = graph.nodes.length;
    const k = Math.max(graph.communities.length, 1);
    const spread = 38 * Math.sqrt(n + 1);
    const rng = mulberry32(0x85ebca6b ^ n);
    const centers = graph.communities.map((c) => {
      const angle = c.id * GOLDEN_ANGLE * (Math.PI / 180);
      const dist = spread * Math.sqrt((c.id + 0.5) / k);
      return { x: Math.cos(angle) * dist, y: Math.sin(angle) * dist, r: 10 * Math.sqrt(c.size) + 20 };
    });
    for (const node of graph.nodes) {
      const c = centers[node.community] ?? { x: 0, y: 0, r: spread };
      const a = rng() * Math.PI * 2;
      const d = Math.sqrt(rng()) * c.r;
      node.x = c.x + Math.cos(a) * d;
      node.y = c.y + Math.sin(a) * d;
      if (node.isRoot) {
        node.x = 0;
        node.y = 0;
      }
    }
  }

  private startWorker(): void {
    if (!this.graph || !this.lastInit || this.graph.nodes.length === 0) return;
    const generation = ++this.generation;
    const worker = new Worker(new URL('./fa2.worker.ts', import.meta.url), { type: 'module' });
    this.worker = worker;
    worker.onmessage = (event: MessageEvent<Fa2OutMessage>) => {
      if (generation !== this.generation || !this.graph) return;
      const msg = event.data;
      if (msg.type === 'positions') {
        const nodes = this.graph.nodes;
        if (msg.positions.length >= nodes.length * 2) {
          for (let i = 0; i < nodes.length; i++) {
            nodes[i].x = msg.positions[i * 2];
            nodes[i].y = msg.positions[i * 2 + 1];
          }
          this.callbacks.onPositions?.(msg.iteration);
        }
      } else if (msg.type === 'settled') {
        this.callbacks.onSettled?.(msg.iteration);
      } else if (msg.type === 'error') {
        this.callbacks.onError?.(msg.message);
      }
    };
    worker.onerror = (event) => {
      this.callbacks.onError?.(event.message || 'Layout worker crashed');
    };
    const positions = this.currentPositions();
    const { edges, weights, sizes } = this.lastInit;
    const init: Fa2InMessage = {
      type: 'init',
      nodeCount: this.graph.nodes.length,
      edges: edges.slice(),
      weights: weights.slice(),
      sizes: sizes.slice(),
      positions,
      speed: this.speed,
    };
    worker.postMessage(init, [init.edges.buffer, init.weights.buffer, init.sizes.buffer, positions.buffer]);
  }

  private stopWorker(): void {
    this.generation++;
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'stop' } satisfies Fa2InMessage);
      } catch {
        /* worker already gone */
      }
      this.worker.terminate();
      this.worker = null;
    }
  }

  private post(message: Fa2InMessage, transfer: Transferable[] = []): void {
    this.worker?.postMessage(message, transfer);
  }
}
