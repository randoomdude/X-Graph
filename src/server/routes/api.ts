import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import cors from 'cors';
import express from 'express';
import type { ErrorRequestHandler, Express, Request, Response } from 'express';
import type {
  EdgeWeighting,
  EmbeddingConfig,
  GraphBuildRequest,
  GraphMode,
  GraphPayload,
  HarvestEstimateRequest,
  HarvestStartRequest,
  ImportResult,
} from '../../shared/types.js';
import {
  CLASSIC_PRESET,
  DEFAULT_FORCE_REFRESH_DAYS,
  DEFAULT_MAX_ACCOUNT_FOLLOWS,
  DEFAULT_SAMPLE_LIMIT,
} from '../../shared/constants.js';
import type { XGraphDb } from '../db.js';
import { seedDemoDataset } from '../graph/demoGenerator.js';
import { buildTwoHopGraph } from '../graph/overlapEngine.js';
import { buildHybridGraph, buildProxyGraph } from '../graph/proxySimilarity.js';
import { parseXArchiveFiles } from '../importers/xArchiveParser.js';
import { parseHarContent } from '../importers/harParser.js';
import { estimateHarvestCost, HarvestManager } from '../adapters/harvestRunner.js';
import type { XDataAdapter } from '../adapters/types.js';
import { fetchAvatarSafely, generateMonogramAvatarSvg } from '../avatarProxy.js';

export interface CreateAppOptions {
  db: XGraphDb;
  fetchFn?: typeof fetch;
  adapterOverride?: (req: HarvestStartRequest) => XDataAdapter | undefined;
  staticClientDir?: string;
}

const VALID_MODES = new Set<GraphMode>(['2hop-friends', '2hop-followers', 'bio-proxy', 'hybrid']);
const VALID_WEIGHTINGS = new Set<EdgeWeighting>(['raw', 'jaccard', 'cosine', 'idf']);

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function validateEmbeddingConfig(raw: unknown): EmbeddingConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const baseUrl = asString(obj.baseUrl);
  const model = asString(obj.model);
  if (!baseUrl || !model) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new HttpError(400, 'Invalid embedding endpoint URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'Embedding endpoint must use HTTP or HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'Embedding endpoint URL must not include embedded credentials.');
  }
  const allowRemote = process.env.ALLOW_REMOTE_EMBEDDINGS === '1';
  if (!allowRemote && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new HttpError(
      400,
      'Embedding endpoint must be a loopback address (localhost / 127.0.0.1 / [::1]) unless ALLOW_REMOTE_EMBEDDINGS=1 is set.',
    );
  }
  const apiKey = asString(obj.apiKey);
  return apiKey ? { baseUrl: parsed.href, model, apiKey } : { baseUrl: parsed.href, model };
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function buildSnapshotKey(req: GraphBuildRequest): string {
  // Never include embeddingConfig.apiKey in the cache key.
  return JSON.stringify({
    rootAccountId: req.rootAccountId,
    mode: req.mode,
    edgeWeighting: req.edgeWeighting,
    topN: req.topN,
    maxFriendRank: req.maxFriendRank,
    maxFriendRatio: req.maxFriendRatio,
    mutualsOnly: req.mutualsOnly,
    embedding: req.embeddingConfig
      ? { baseUrl: req.embeddingConfig.baseUrl, model: req.embeddingConfig.model }
      : null,
  });
}

function sendSafeError(res: Response, err: unknown): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof SyntaxError && 'status' in err) {
    res.status(400).json({ error: 'Malformed JSON request body.' });
    return;
  }
  res.status(500).json({ error: 'Internal server error.' });
}

export function createApp(options: CreateAppOptions): Express {
  const { db, fetchFn = fetch, adapterOverride } = options;
  const harvestManager = new HarvestManager(db);
  const app = express();
  app.locals.cancelHarvests = () => harvestManager.cancelAll();

  app.disable('x-powered-by');
  app.use(
    cors({
      origin: (origin, cb) => {
        if (!origin) return cb(null, true);
        try {
          const url = new URL(origin);
          if (LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
            return cb(null, true);
          }
        } catch {
          // Reject malformed Origin headers
        }
        return cb(null, false);
      },
    }),
  );
  // Block cross-site/form/no-cors simple POST requests against localhost API routes.
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      return next();
    }
    const fetchSite = req.get('sec-fetch-site');
    if (fetchSite && fetchSite.toLowerCase() === 'cross-site') {
      res.status(403).json({ error: 'Cross-site requests are not allowed.' });
      return;
    }
    const origin = req.get('origin');
    if (origin) {
      let hostname = '';
      try {
        hostname = new URL(origin).hostname.toLowerCase();
      } catch {
        res.status(403).json({ error: 'Invalid request origin.' });
        return;
      }
      if (!LOOPBACK_HOSTS.has(hostname)) {
        res.status(403).json({ error: 'Origin is not allowed.' });
        return;
      }
    }
    const contentType = req.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.includes('application/json')) {
      res.status(415).json({ error: 'Content-Type must be application/json.' });
      return;
    }
    next();
  });
  app.use(express.json({ limit: '100mb' }));

  app.get('/api/health', (_req, res) => {
    res.json(db.getHealthStats());
  });

  app.get('/api/dataset/summary', (_req, res) => {
    res.json(db.getDatasetSummary());
  });

  app.post('/api/demo/seed', (req, res) => {
    try {
      const body = asObject(req.body);
      const nodeCount = typeof body.nodeCount === 'number' ? body.nodeCount : undefined;
      const seed = typeof body.seed === 'number' ? body.seed : undefined;
      const summary = seedDemoDataset(db, { nodeCount, seed });
      res.json(summary);
    } catch (err) {
      sendSafeError(res, err);
    }
  });

  app.post('/api/dataset/clear', (_req, res) => {
    try {
      harvestManager.cancelAll();
      db.clearAll();
      res.json(db.getDatasetSummary());
    } catch (err) {
      sendSafeError(res, err);
    }
  });

  app.post('/api/import/x-archive', (req, res) => {
    try {
      const body = asObject(req.body);
      const rawFiles = body.files;
      if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
        throw new HttpError(400, 'Provide at least one archive file.');
      }
      const files: Array<{ name: string; content: string }> = [];
      for (const item of rawFiles) {
        const obj = asObject(item);
        if (typeof obj.name !== 'string' || typeof obj.content !== 'string') {
          throw new HttpError(400, 'Each file must include string name and content fields.');
        }
        files.push({ name: obj.name, content: obj.content });
      }
      const parsed = parseXArchiveFiles(files, {
        rootAccountId: asString(body.rootAccountId),
        rootScreenName: asString(body.rootScreenName),
      });

      db.transaction(() => {
        if (parsed.accounts.length) db.upsertAccounts(parsed.accounts);
        for (const rel of parsed.relations) {
          db.saveRelationIds(rel.accountId, rel.type, rel.targetIds, rel.complete);
        }
        if (parsed.interactions.length) db.saveInteractions(parsed.interactions);
      });

      const result: ImportResult = {
        importedAccounts: parsed.accounts.length,
        importedRelations: parsed.relations.reduce((sum, r) => sum + r.targetIds.length, 0),
        importedInteractions: parsed.interactions.length,
        rootAccountId: parsed.rootAccountId,
        warnings: parsed.warnings,
        datasetVersion: db.getDatasetVersion(),
      };
      res.json(result);
    } catch (err) {
      sendSafeError(res, err);
    }
  });

  app.post('/api/import/har', (req, res) => {
    try {
      const body = asObject(req.body);
      const harJson =
        typeof body.harJson === 'string'
          ? body.harJson
          : typeof body.content === 'string'
            ? body.content
            : null;
      if (!harJson || !harJson.trim()) {
        throw new HttpError(400, 'Provide a non-empty HAR JSON string.');
      }
      const parsed = parseHarContent(harJson, {
        rootAccountId: asString(body.rootAccountId),
      });

      db.transaction(() => {
        if (parsed.accounts.length) db.upsertAccounts(parsed.accounts);
        for (const rel of parsed.relations) {
          const existing = db.getRelationIds(rel.accountId, rel.type) ?? [];
          const acct = db.getAccount(rel.accountId);
          const existingComplete = rel.type === 'friends'
            ? Boolean(acct?.friendsSampleComplete)
            : Boolean(acct?.followersSampleComplete);
          const merged = existing.length ? [...new Set([...existing, ...rel.targetIds])] : rel.targetIds;
          db.saveRelationIds(rel.accountId, rel.type, merged, rel.complete || existingComplete);
        }
      });

      const result: ImportResult = {
        importedAccounts: parsed.accounts.length,
        importedRelations: parsed.relations.reduce((sum, r) => sum + r.targetIds.length, 0),
        importedInteractions: 0,
        rootAccountId: parsed.rootAccountId,
        warnings: parsed.warnings,
        datasetVersion: db.getDatasetVersion(),
      };
      res.json(result);
    } catch (err) {
      sendSafeError(res, err);
    }
  });

  app.patch('/api/accounts/:id/status', (req, res) => {
    try {
      const id = req.params.id?.trim();
      if (!id) throw new HttpError(400, 'Account ID is required.');
      const body = asObject(req.body);
      const patch: { isProtected?: boolean; isDeleted?: boolean; isSuspended?: boolean } = {};
      for (const key of ['isProtected', 'isDeleted', 'isSuspended'] as const) {
        if (body[key] !== undefined) {
          if (typeof body[key] !== 'boolean') {
            throw new HttpError(400, `${key} must be a boolean.`);
          }
          patch[key] = body[key];
        }
      }
      if (Object.keys(patch).length === 0) {
        throw new HttpError(400, 'Provide at least one status flag (isProtected, isDeleted, isSuspended).');
      }
      const updated = db.updateAccountStatus(id, patch);
      if (!updated) throw new HttpError(404, 'Account not found.');
      res.json(updated);
    } catch (err) {
      sendSafeError(res, err);
    }
  });

  app.post('/api/harvest/estimate', (req, res) => {
    try {
      const body = asObject(req.body);
      const rootAccountId = asString(body.rootAccountId);
      if (!rootAccountId) throw new HttpError(400, 'rootAccountId is required.');
      const estimateReq: HarvestEstimateRequest = {
        provider: (body.provider as HarvestEstimateRequest['provider']) ?? 'socialdata',
        rootAccountId,
        relationType: (body.relationType as HarvestEstimateRequest['relationType']) ?? 'friends',
        sampleLimit: Math.trunc(asNumber(body.sampleLimit, DEFAULT_SAMPLE_LIMIT)),
        maxAccountFollows: Math.trunc(asNumber(body.maxAccountFollows, DEFAULT_MAX_ACCOUNT_FOLLOWS)),
        includeProfileLookup: asBoolean(body.includeProfileLookup, true),
        forceRefreshDays: asNumber(body.forceRefreshDays, DEFAULT_FORCE_REFRESH_DAYS),
        unitCostUsd: typeof body.unitCostUsd === 'number' ? body.unitCostUsd : undefined,
        apifyActorId: asString(body.apifyActorId),
      };
      const estimate = estimateHarvestCost(db, estimateReq);
      res.json(estimate);
    } catch (err) {
      if (err instanceof HttpError) return sendSafeError(res, err);
      const msg = err instanceof Error ? err.message : 'Invalid harvest estimate parameters.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/harvest/start', (req, res) => {
    try {
      const body = asObject(req.body);
      const rootAccountId = asString(body.rootAccountId);
      if (!rootAccountId) throw new HttpError(400, 'rootAccountId is required.');
      const provider = (body.provider as HarvestStartRequest['provider']) ?? 'socialdata';
      const envFallbackKey =
        provider === 'socialdata'
          ? process.env.SOCIALDATA_API_KEY?.trim() ?? ''
          : process.env.APIFY_API_TOKEN?.trim() ?? '';
      const providedKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const startReq: HarvestStartRequest = {
        provider,
        rootAccountId,
        relationType: (body.relationType as HarvestStartRequest['relationType']) ?? 'friends',
        sampleLimit: Math.trunc(asNumber(body.sampleLimit, DEFAULT_SAMPLE_LIMIT)),
        maxAccountFollows: Math.trunc(asNumber(body.maxAccountFollows, DEFAULT_MAX_ACCOUNT_FOLLOWS)),
        includeProfileLookup: asBoolean(body.includeProfileLookup, true),
        forceRefreshDays: asNumber(body.forceRefreshDays, DEFAULT_FORCE_REFRESH_DAYS),
        unitCostUsd: typeof body.unitCostUsd === 'number' ? body.unitCostUsd : undefined,
        apiKey: providedKey || envFallbackKey,
        apifyActorId: asString(body.apifyActorId),
        maxBudgetUsd: asNumber(body.maxBudgetUsd, 0),
        confirmSpend: body.confirmSpend === true,
      };
      const adapter = adapterOverride?.(startReq);
      const status = harvestManager.startJob(startReq, adapter);
      res.status(202).json(status);
    } catch (err) {
      if (err instanceof HttpError) return sendSafeError(res, err);
      const msg = err instanceof Error ? err.message : 'Unable to start harvest job.';
      res.status(400).json({ error: msg });
    }
  });

  app.get('/api/harvest/jobs/:jobId', (req, res) => {
    const job = harvestManager.getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Harvest job not found.' });
      return;
    }
    res.json(job);
  });

  app.post('/api/harvest/jobs/:jobId/cancel', (req, res) => {
    const job = harvestManager.cancelJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Harvest job not found.' });
      return;
    }
    res.json(job);
  });

  app.post('/api/graph/build', async (req: Request, res: Response) => {
    try {
      const body = asObject(req.body);
      const rootAccountId = asString(body.rootAccountId);
      if (!rootAccountId) throw new HttpError(400, 'rootAccountId is required.');

      const mode = (asString(body.mode) ?? '2hop-friends') as GraphMode;
      if (!VALID_MODES.has(mode)) throw new HttpError(400, 'Unsupported graph mode.');

      const edgeWeighting = (asString(body.edgeWeighting) ?? 'raw') as EdgeWeighting;
      if (!VALID_WEIGHTINGS.has(edgeWeighting)) throw new HttpError(400, 'Unsupported edge weighting.');

      const embeddingConfig = validateEmbeddingConfig(body.embeddingConfig);
      const buildReq: GraphBuildRequest = {
        rootAccountId,
        mode,
        edgeWeighting,
        topN: clamp(Math.trunc(asNumber(body.topN, CLASSIC_PRESET.topN)), 1, 500),
        maxFriendRank: clamp(Math.trunc(asNumber(body.maxFriendRank, CLASSIC_PRESET.maxFriendRank)), 1, 200),
        maxFriendRatio: clamp(asNumber(body.maxFriendRatio, CLASSIC_PRESET.maxFriendRatio), 0, 99),
        mutualsOnly: asBoolean(body.mutualsOnly, CLASSIC_PRESET.mutualsOnly),
        embeddingConfig,
      };

      const version = db.getDatasetVersion();
      const cacheKey = buildSnapshotKey(buildReq);
      const cached = db.getCachedGraphSnapshot(cacheKey, version);
      if (cached) {
        res.json({ ...cached, cached: true });
        return;
      }

      let payload: GraphPayload;
      if (mode === 'bio-proxy') {
        payload = await buildProxyGraph(db, buildReq, fetchFn);
      } else if (mode === 'hybrid') {
        payload = await buildHybridGraph(db, buildReq, fetchFn);
      } else {
        payload = buildTwoHopGraph(db, buildReq);
      }

      db.saveGraphSnapshot(cacheKey, payload.datasetVersion, payload);
      res.json(payload);
    } catch (err) {
      sendSafeError(res, err);
    }
  });

  app.get('/api/avatars/:accountId', async (req, res) => {
    const accountId = req.params.accountId;
    if (!accountId || accountId.length > 128) {
      res.status(400).json({ error: 'Invalid account ID.' });
      return;
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');

    const cached = db.getAvatar(accountId);
    if (cached) {
      res.setHeader('Content-Type', cached.mimeType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(Buffer.from(cached.bytes));
      return;
    }

    const account = db.getAccount(accountId);
    if (account?.avatarUrl && !account.isSynthetic) {
      try {
        const fetched = await fetchAvatarSafely(account.avatarUrl, fetchFn);
        db.saveAvatar({
          accountId,
          mimeType: fetched.mimeType,
          bytes: fetched.bytes,
          fetchedAt: new Date().toISOString(),
        });
        res.setHeader('Content-Type', fetched.mimeType);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(Buffer.from(fetched.bytes));
        return;
      } catch {
        // Invalid/SSRF/unreachable avatar URLs fall back cleanly to deterministic monogram SVG.
      }
    }

    const svg = generateMonogramAvatarSvg(account?.screenName ?? accountId, accountId);
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(svg);
  });

  const clientDir = options.staticClientDir ?? resolve(process.cwd(), 'dist', 'client');
  if (existsSync(resolve(clientDir, 'index.html'))) {
    app.use(express.static(clientDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(resolve(clientDir, 'index.html'));
    });
  }

  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    sendSafeError(res, err);
  };
  app.use(errorHandler);

  return app;
}
