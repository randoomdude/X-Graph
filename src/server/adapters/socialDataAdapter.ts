import { SOCIALDATA_RPM, SOCIALDATA_UNIT_USD } from '../../shared/constants.js';
import type { RelationType } from '../../shared/types.js';
import {
  fetchWithBackoff, nextPageCursor, normalizeProfile, object, ProviderHttpError, TokenBucket,
} from './types.js';
import type { AdapterRequestOptions, FetchLike, PageResult, ProfileBatchResult, SleepLike, XDataAdapter } from './types.js';

interface SocialDataOptions {
  apiKey: string;
  fetchFn?: FetchLike;
  sleepFn?: SleepLike;
  baseUrl?: string;
  relationEndpoint?: 'documented' | 'legacy';
}

export class SocialDataAdapter implements XDataAdapter {
  readonly provider = 'socialdata';
  readonly unitCostUsd = SOCIALDATA_UNIT_USD;
  readonly maxPerPage = 200;
  readonly fixedPageSize = true;
  private readonly limiter: TokenBucket;
  private readonly baseUrl: string;

  constructor(private readonly config: SocialDataOptions) {
    this.baseUrl = (config.baseUrl ?? 'https://api.socialdata.tools').replace(/\/$/, '');
    this.limiter = new TokenBucket(SOCIALDATA_RPM, config.sleepFn);
  }

  private async get(path: string, signal?: AbortSignal): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchWithBackoff(async () => {
        await this.limiter.take(signal);
        return (this.config.fetchFn ?? fetch)(this.baseUrl + path, {
          headers: { Authorization: `Bearer ${this.config.apiKey}`, Accept: 'application/json' },
          redirect: 'error',
          signal,
        });
      }, { signal, sleepFn: this.config.sleepFn });
    } catch {
      if (signal?.aborted) throw new DOMException('SocialData request cancelled.', 'AbortError');
      throw new Error('SocialData request failed.');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ProviderHttpError(`SocialData request returned HTTP ${response.status}.`, response.status);
    }
    try { return await response.json(); } catch { throw new Error('SocialData returned invalid JSON.'); }
  }

  async fetchProfiles(ids: string[], opts: AdapterRequestOptions = {}): Promise<ProfileBatchResult> {
    const uniqueIds = [...new Set(ids)];
    const profiles: ProfileBatchResult['profiles'] = [];
    if (opts.maxChargeUsd !== undefined && uniqueIds.length * this.unitCostUsd > opts.maxChargeUsd) {
      throw new Error('SocialData profile request exceeds its authorized charge.');
    }
    for (const id of uniqueIds) {
      const result = await this.get(`/twitter/user/${encodeURIComponent(id)}`, opts.signal);
      const profile = normalizeProfile(object(result)?.user ?? result);
      if (profile?.id === id) profiles.push(profile);
    }
    return { profiles, recordsBilled: uniqueIds.length };
  }

  async fetchRelationPage(
    accountId: string, type: RelationType, cursor: string | null, limit: number,
    opts: AdapterRequestOptions = {},
  ): Promise<PageResult> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid SocialData sample limit.');
    if (opts.maxChargeUsd !== undefined && this.maxPerPage * this.unitCostUsd > opts.maxChargeUsd) {
      throw new Error('SocialData page exceeds its authorized charge.');
    }
    const params = new URLSearchParams();
    let path: string;
    if (this.config.relationEndpoint === 'legacy') {
      path = `/twitter/${type}/list`;
      params.set('user_id', accountId);
    } else {
      path = `/twitter/user/${encodeURIComponent(accountId)}/${type === 'friends' ? 'following' : 'followers'}`;
    }
    if (cursor) params.set('cursor', cursor);
    const data = object(await this.get(`${path}${params.size ? `?${params}` : ''}`, opts.signal));
    if (!Array.isArray(data?.users)) throw new Error('SocialData response contains no user list.');
    const profiles = data.users.map(normalizeProfile).filter((profile) => profile !== undefined);
    const ids = [...new Set(profiles.map((profile) => profile.id))];
    return {
      targetIds: ids.slice(0, limit), overflowTargetIds: ids.slice(limit), profiles,
      recordsBilled: data.users.length,
      // Empty responses can incur SocialData's fair-use charge.
      chargeUsd: Math.max(1, data.users.length) * this.unitCostUsd,
      nextCursor: nextPageCursor(data.next_cursor_str ?? data.next_cursor),
      complete: profiles.length === data.users.length,
    };
  }
}
