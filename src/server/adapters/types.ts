import { setTimeout } from 'node:timers/promises';
import type { AccountRecord, HarvestProvider, RelationType } from '../../shared/types.js';

export type FetchLike = typeof fetch;
export type SleepLike = (ms: number, signal?: AbortSignal) => Promise<void>;

export class ProviderHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'ProviderHttpError';
  }
}

export interface AdapterRequestOptions {
  signal?: AbortSignal;
  /** The maximum charge authorized for this request. */
  maxChargeUsd?: number;
}

export interface ProfileBatchResult {
  profiles: Partial<AccountRecord>[];
  recordsBilled: number;
  /** Reserved charge when dataset row counts alone do not determine the bill. */
  chargeUsd?: number;
}

export interface PageResult extends Omit<ProfileBatchResult, 'profiles'> {
  targetIds: string[];
  /** Already-paid records beyond the sample, usable if a later job increases it. */
  overflowTargetIds?: string[];
  profiles?: Partial<AccountRecord>[];
  nextCursor: string | null;
  /** Whether an exhausted cursor establishes a complete relation. Defaults to true. */
  complete?: boolean;
}

export interface XDataAdapter {
  provider: HarvestProvider;
  unitCostUsd: number;
  maxPerPage: number;
  /** Fixed-size provider pages can yield more billable records than the requested sample. */
  fixedPageSize?: boolean;
  fetchProfiles(ids: string[], opts?: AdapterRequestOptions): Promise<ProfileBatchResult>;
  fetchRelationPage(
    accountId: string, type: RelationType, cursor: string | null, limit: number,
    opts?: AdapterRequestOptions,
  ): Promise<PageResult>;
}

export const sleep: SleepLike = (ms, signal) => setTimeout(ms, undefined, { signal });

export class TokenBucket {
  private tokens: number;
  private lastRefill = Date.now();

  constructor(
    private readonly requestsPerMinute: number,
    private readonly sleepFn: SleepLike = sleep,
    private readonly capacity = 1,
  ) {
    if (!Number.isFinite(requestsPerMinute) || requestsPerMinute <= 0 || capacity < 1) {
      throw new Error('Invalid rate limit.');
    }
    this.tokens = capacity;
  }

  async take(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const now = Date.now();
    const tokensPerMs = this.requestsPerMinute / 60_000;
    this.tokens = Math.min(this.capacity, this.tokens + Math.max(0, now - this.lastRefill) * tokensPerMs);
    this.lastRefill = Math.max(this.lastRefill, now);
    // Reserve synchronously so concurrent callers each get a different slot.
    this.tokens -= 1;
    if (this.tokens < 0) await this.sleepFn(Math.ceil(-this.tokens / tokensPerMs), signal);
    signal?.throwIfAborted();
  }
}

export async function fetchWithBackoff(
  request: () => Promise<Response>,
  { signal, sleepFn = sleep, retries = 3 }: {
    signal?: AbortSignal; sleepFn?: SleepLike; retries?: number;
  } = {},
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const response = await request();
    const transient = response.status === 429 || (response.status >= 500 && response.status < 600);
    if (!transient || attempt >= retries) return response;

    const retryAfter = response.headers.get('retry-after');
    const delay = retryAfter === null ? 0 : /^\d+(?:\.\d+)?$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - Date.now();
    if (delay > 60_000) return response;
    void response.body?.cancel().catch(() => {});
    await sleepFn(Math.max(500 * 2 ** attempt, Number.isFinite(delay) ? delay : 0), signal);
  }
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function accountId(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return value.trim();
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  }
  return undefined;
}

export function normalizeProfile(value: unknown): (Partial<AccountRecord> & { id: string }) | undefined {
  const row = object(value);
  if (!row) return undefined;
  const id = accountId(row.id_str, row.rest_id, row.id, row.user_id_str, row.user_id, row.userId, row.accountId);
  if (!id) return undefined;

  const profile: Partial<AccountRecord> & { id: string } = { id };
  const strings = {
    screenName: row.screen_name ?? row.userName ?? row.username ?? row.screenName,
    name: row.name ?? row.displayName ?? row.accountDisplayName,
    bio: row.description ?? row.bio,
    avatarUrl: row.profile_image_url_https ?? row.profilePicture ?? row.avatarUrl ?? row.avatar,
  };
  for (const [key, field] of Object.entries(strings) as [keyof typeof strings, unknown][]) {
    if (typeof field === 'string') profile[key] = field;
  }
  const counts = {
    followersCount: row.followers_count ?? row.followersCount ?? row.followers,
    friendsCount: row.friends_count ?? row.friendsCount ?? row.followingCount ?? row.following,
    statusesCount: row.statuses_count ?? row.statusesCount ?? row.twitterStatusesCount,
  };
  for (const [key, field] of Object.entries(counts) as [keyof typeof counts, unknown][]) {
    const count = typeof field === 'string' && /^\d+$/.test(field) ? Number(field) : field;
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) profile[key] = count;
  }
  const isProtected = row.protected ?? row.isProtected;
  if (typeof isProtected === 'boolean') profile.isProtected = isProtected;
  else if (isProtected === 'true' || isProtected === 'false') profile.isProtected = isProtected === 'true';
  return profile;
}

export function nextPageCursor(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  return typeof value === 'string' && value.trim() && value.trim() !== '0' ? value.trim() : null;
}
