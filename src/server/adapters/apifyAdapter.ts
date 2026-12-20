import { APIFY_DEFAULT_ACTOR_ID, APIFY_DEFAULT_UNIT_USD } from '../../shared/constants.js';
import type { AccountRecord, RelationType } from '../../shared/types.js';
import { nextPageCursor, normalizeProfile, object, ProviderHttpError } from './types.js';
import type { AdapterRequestOptions, FetchLike, PageResult, ProfileBatchResult, XDataAdapter } from './types.js';

interface ApifyOptions {
  apiKey: string;
  actorId?: string;
  unitCostUsd?: number;
  fetchFn?: FetchLike;
  baseUrl?: string;
}

export class ApifyAdapter implements XDataAdapter {
  readonly provider = 'apify';
  readonly unitCostUsd: number;
  readonly maxPerPage = 200;
  private readonly actorId: string;
  private readonly baseUrl: string;

  constructor(private readonly config: ApifyOptions) {
    this.actorId = (config.actorId?.trim() || APIFY_DEFAULT_ACTOR_ID).replace('/', '~');
    this.unitCostUsd = config.unitCostUsd ?? APIFY_DEFAULT_UNIT_USD;
    this.baseUrl = (config.baseUrl ?? 'https://api.apify.com/v2').replace(/\/$/, '');
  }

  private async runActor(input: Record<string, unknown>, maxItems: number, opts: AdapterRequestOptions) {
    const chargeUsd = opts.maxChargeUsd ?? maxItems * this.unitCostUsd;
    if (!Number.isFinite(chargeUsd) || chargeUsd <= 0) throw new Error('Invalid Apify charge limit.');
    const params = new URLSearchParams({
      maxItems: String(maxItems), maxTotalChargeUsd: String(chargeUsd), restartOnError: 'false',
    });
    const url = `${this.baseUrl}/acts/${encodeURIComponent(this.actorId)}/run-sync-get-dataset-items?${params}`;
    let response: Response;
    try {
      // An ambiguous failure can still leave a paid Actor run active.
      opts.signal?.throwIfAborted();
      response = await (this.config.fetchFn ?? fetch)(url, {
        method: 'POST', redirect: 'error', signal: opts.signal,
        headers: { Authorization: `Bearer ${this.config.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, maxItems }),
      });
    } catch {
      if (opts.signal?.aborted) throw new DOMException('Apify request cancelled.', 'AbortError');
      throw new Error('Apify Actor request failed.');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ProviderHttpError(`Apify Actor request returned HTTP ${response.status}.`, response.status);
    }
    let data: unknown;
    try { data = await response.json(); } catch { throw new Error('Apify returned invalid JSON.'); }
    const payload = object(data);
    const items = Array.isArray(data) ? data : payload?.items;
    if (!Array.isArray(items)) throw new Error('Apify returned an invalid dataset.');
    // The sync API exposes dataset rows but omits the actual dollar charge.
    return { items, payload, chargeUsd };
  }

  async fetchProfiles(ids: string[], opts: AdapterRequestOptions = {}): Promise<ProfileBatchResult> {
    const uniqueIds = new Set(ids);
    if (!uniqueIds.size) return { recordsBilled: 0, profiles: [] };
    const input = this.actorId === APIFY_DEFAULT_ACTOR_ID
      ? { startUrls: [...uniqueIds].map((id) => `https://x.com/i/user/${encodeURIComponent(id)}`) }
      : { twitterUserIds: [...uniqueIds], getFollowers: false, getFollowing: false };
    const { items, chargeUsd } = await this.runActor(input, uniqueIds.size, opts);
    const profiles = new Map<string, Partial<AccountRecord>>();
    for (const item of items) {
      const row = object(item);
      const profile = normalizeProfile(row?.author ?? row?.user ?? row?.profile ?? item);
      if (profile && uniqueIds.has(profile.id)) profiles.set(profile.id, profile);
    }
    return { profiles: [...profiles.values()], recordsBilled: items.length, chargeUsd };
  }

  async fetchRelationPage(
    accountId: string, type: RelationType, cursor: string | null, limit: number,
    opts: AdapterRequestOptions = {},
  ): Promise<PageResult> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid Apify sample limit.');
    if (this.actorId === APIFY_DEFAULT_ACTOR_ID) {
      throw new Error('Select an Apify Actor that supports following and follower lists.');
    }
    const { items, payload, chargeUsd } = await this.runActor({
      twitterUserIds: [accountId], getFollowing: type === 'friends', getFollowers: type === 'followers',
      ...(cursor ? { cursor } : {}),
    }, limit, opts);
    const profiles = items.flatMap((item) => {
      const row = object(item);
      const profile = normalizeProfile(row?.user ?? row?.profile ?? item);
      return profile && profile.id !== accountId ? [profile] : [];
    });
    const ids = [...new Set(profiles.map((profile) => profile.id))];
    const nextCursor = nextPageCursor(payload?.nextCursor ?? payload?.next_cursor
      ?? object(items.at(-1))?.nextCursor);
    return {
      targetIds: ids.slice(0, limit), overflowTargetIds: ids.slice(limit), profiles,
      nextCursor, complete: payload?.complete === true,
      recordsBilled: items.length, chargeUsd,
    };
  }
}
