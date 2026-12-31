import type {
  AccountRecord,
  AccountStatusPatch,
  DatasetSummary,
  GraphBuildRequest,
  GraphPayload,
  HarvestCostEstimate,
  HarvestEstimateRequest,
  HarvestJobStatus,
  HarvestStartRequest,
  HealthResponse,
  ImportResult,
} from '../../shared/types';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('Cannot reach the X-Graph server. Is it running?', 0);
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const obj = data as { error?: unknown; message?: unknown } | null;
    const detail =
      (typeof obj?.error === 'string' && obj.error) ||
      (typeof obj?.message === 'string' && obj.message) ||
      `Request failed (${res.status})`;
    throw new ApiError(detail, res.status);
  }
  return data as T;
}

export const api = {
  health: (signal?: AbortSignal) => request<HealthResponse>('GET', '/api/health', undefined, signal),
  datasetSummary: (signal?: AbortSignal) => request<DatasetSummary>('GET', '/api/dataset/summary', undefined, signal),
  seedDemo: (opts: { nodeCount?: number; seed?: number } = {}) => request<DatasetSummary>('POST', '/api/demo/seed', opts),
  clearDataset: () => request<DatasetSummary>('POST', '/api/dataset/clear', {}),
  importXArchive: (payload: {
    files: Array<{ name: string; content: string }>;
    rootAccountId?: string;
    rootScreenName?: string;
  }) => request<ImportResult>('POST', '/api/import/x-archive', payload),
  importHar: (payload: { harJson: string; rootAccountId?: string }) =>
    request<ImportResult>('POST', '/api/import/har', payload),
  updateAccountStatus: (accountId: string, patch: AccountStatusPatch) =>
    request<AccountRecord>('PATCH', `/api/accounts/${encodeURIComponent(accountId)}/status`, patch),
  estimateHarvest: (req: HarvestEstimateRequest) => request<HarvestCostEstimate>('POST', '/api/harvest/estimate', req),
  startHarvest: (req: HarvestStartRequest) => request<HarvestJobStatus>('POST', '/api/harvest/start', req),
  harvestJob: (jobId: string, signal?: AbortSignal) =>
    request<HarvestJobStatus>('GET', `/api/harvest/jobs/${encodeURIComponent(jobId)}`, undefined, signal),
  cancelHarvest: (jobId: string) =>
    request<HarvestJobStatus>('POST', `/api/harvest/jobs/${encodeURIComponent(jobId)}/cancel`, {}),
  buildGraph: (req: GraphBuildRequest, signal?: AbortSignal) =>
    request<GraphPayload>('POST', '/api/graph/build', req, signal),
};

/** Same-origin avatar URL (image or SVG bytes). */
export function avatarUrl(accountId: string): string {
  return `/api/avatars/${encodeURIComponent(accountId)}`;
}
