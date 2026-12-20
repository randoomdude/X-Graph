/**
 * ForceAtlas2 layout worker (native Vite module worker).
 *
 * Deliberately does NOT use `graphology-layout-forceatlas2/worker`; instead it keeps a
 * graphology `Graph` and calls the synchronous `forceAtlas2.assign` in timed batches,
 * so every setting (including `adjustSizes`) is honoured and speed is adjustable live.
 *
 * Protocol (main -> worker): init | setSpeed | reset | stop
 * Protocol (worker -> main): positions (transferable Float32Array [x0,y0,x1,y1,...]) | settled | error
 */
import Graph from 'graphology';
import forceAtlas2 from 'graphology-layout-forceatlas2';
import type { ForceAtlas2Settings } from 'graphology-layout-forceatlas2';
import { CLASSIC_PRESET } from '../../shared/constants';

export type Fa2Speed = '0x' | '1x' | '2x' | '4x' | '8x';

export type Fa2InMessage =
  | {
      type: 'init';
      nodeCount: number;
      /** Flat [source0, target0, source1, target1, ...] node indices. */
      edges: Uint32Array;
      /** One weight per edge. */
      weights: Float32Array;
      /** Node radii in world units (used by `adjustSizes`). */
      sizes: Float32Array;
      /** Flat [x0, y0, ...] starting positions. */
      positions: Float32Array;
      speed: Fa2Speed;
      settings?: Partial<ForceAtlas2Settings>;
    }
  | { type: 'setSpeed'; speed: Fa2Speed }
  | { type: 'reset'; positions?: Float32Array }
  | { type: 'stop' };

export type Fa2OutMessage =
  | { type: 'positions'; positions: Float32Array; iteration: number }
  | { type: 'settled'; iteration: number }
  | { type: 'error'; message: string };

const SPEED_TABLE: Record<Fa2Speed, { iterations: number; delayMs: number }> = {
  '0x': { iterations: 0, delayMs: 0 },
  '1x': { iterations: 2, delayMs: 16 },
  '2x': { iterations: 4, delayMs: 16 },
  '4x': { iterations: 8, delayMs: 8 },
  '8x': { iterations: 16, delayMs: 0 },
};

/** Auto-pause after this many iterations so an idle tab does not burn CPU. */
const ITERATION_BUDGET = 3000;
const BARNES_HUT_THRESHOLD = 1500;

interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<Fa2InMessage>) => void) | null;
}
const ctx = self as unknown as WorkerScope;

let graph: Graph | null = null;
let keys: string[] = [];
let settings: ForceAtlas2Settings = {};
let speed: Fa2Speed = '1x';
let iteration = 0;
let budget = ITERATION_BUDGET;
let timer: ReturnType<typeof setTimeout> | null = null;
let settledNotified = false;

function post(message: Fa2OutMessage, transfer?: Transferable[]): void {
  ctx.postMessage(message, transfer);
}

function buildSettings(nodeCount: number, overrides?: Partial<ForceAtlas2Settings>): ForceAtlas2Settings {
  return {
    gravity: CLASSIC_PRESET.fa2Gravity,
    scalingRatio: CLASSIC_PRESET.fa2ScalingRatio,
    strongGravityMode: CLASSIC_PRESET.fa2StrongGravity,
    adjustSizes: CLASSIC_PRESET.fa2AdjustSizes,
    edgeWeightInfluence: 1,
    slowDown: 1,
    barnesHutOptimize: nodeCount > BARNES_HUT_THRESHOLD,
    barnesHutTheta: 0.6,
    ...overrides,
  };
}

function applyPositions(positions: Float32Array): void {
  if (!graph) return;
  for (let i = 0; i < keys.length; i++) {
    graph.setNodeAttribute(keys[i], 'x', positions[i * 2]);
    graph.setNodeAttribute(keys[i], 'y', positions[i * 2 + 1]);
  }
}

function snapshot(): Float32Array {
  const out = new Float32Array(keys.length * 2);
  if (!graph) return out;
  for (let i = 0; i < keys.length; i++) {
    out[i * 2] = graph.getNodeAttribute(keys[i], 'x') as number;
    out[i * 2 + 1] = graph.getNodeAttribute(keys[i], 'y') as number;
  }
  return out;
}

function clearTimer(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

function schedule(delay: number): void {
  clearTimer();
  timer = setTimeout(tick, delay);
}

function tick(): void {
  timer = null;
  if (!graph) return;
  const { iterations, delayMs } = SPEED_TABLE[speed];
  if (iterations === 0) return;
  if (iteration >= budget) {
    if (!settledNotified) {
      settledNotified = true;
      post({ type: 'settled', iteration });
    }
    return;
  }
  const started = performance.now();
  try {
    forceAtlas2.assign(graph, { iterations, settings });
    iteration += iterations;
    const positions = snapshot();
    post({ type: 'positions', positions, iteration }, [positions.buffer]);
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    return;
  }
  const elapsed = performance.now() - started;
  schedule(Math.max(0, delayMs - elapsed));
}

function init(msg: Extract<Fa2InMessage, { type: 'init' }>): void {
  clearTimer();
  const g = new Graph({ type: 'undirected', multi: false });
  keys = new Array<string>(msg.nodeCount);
  for (let i = 0; i < msg.nodeCount; i++) {
    keys[i] = String(i);
    g.addNode(keys[i], {
      x: msg.positions[i * 2],
      y: msg.positions[i * 2 + 1],
      size: Math.max(msg.sizes[i] ?? 1, 0.1),
    });
  }
  const edgeCount = msg.edges.length / 2;
  for (let e = 0; e < edgeCount; e++) {
    const s = msg.edges[e * 2];
    const t = msg.edges[e * 2 + 1];
    if (s === t || s >= msg.nodeCount || t >= msg.nodeCount) continue;
    g.mergeEdge(keys[s], keys[t], { weight: msg.weights[e] ?? 1 });
  }
  graph = g;
  settings = buildSettings(msg.nodeCount, msg.settings);
  speed = msg.speed;
  iteration = 0;
  budget = ITERATION_BUDGET;
  settledNotified = false;
  if (SPEED_TABLE[speed].iterations > 0) schedule(0);
}

ctx.onmessage = (event: MessageEvent<Fa2InMessage>) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case 'init':
        init(msg);
        break;
      case 'setSpeed': {
        const wasIdle = SPEED_TABLE[speed].iterations === 0 || iteration >= budget;
        speed = msg.speed;
        if (SPEED_TABLE[speed].iterations === 0) {
          clearTimer();
        } else if (graph) {
          if (iteration >= budget) {
            budget = iteration + ITERATION_BUDGET;
            settledNotified = false;
          }
          if (wasIdle || timer === null) schedule(0);
        }
        break;
      }
      case 'reset':
        if (graph) {
          if (msg.positions) applyPositions(msg.positions);
          iteration = 0;
          budget = ITERATION_BUDGET;
          settledNotified = false;
          if (SPEED_TABLE[speed].iterations > 0) schedule(0);
          else {
            const positions = snapshot();
            post({ type: 'positions', positions, iteration }, [positions.buffer]);
          }
        }
        break;
      case 'stop':
        clearTimer();
        graph = null;
        keys = [];
        break;
    }
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
