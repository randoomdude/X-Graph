import { randomUUID } from 'node:crypto';
import { APIFY_DEFAULT_ACTOR_ID, APIFY_DEFAULT_UNIT_USD, SOCIALDATA_RPM, SOCIALDATA_UNIT_USD } from '../../shared/constants.js';
import type {
  AccountRecord, HarvestCostEstimate, HarvestEstimateRequest, HarvestJobStatus, HarvestStartRequest, HarvestStore,
} from '../../shared/types.js';
import { ApifyAdapter } from './apifyAdapter.js';
import { SocialDataAdapter } from './socialDataAdapter.js';
import { ProviderHttpError } from './types.js';
import type { AdapterRequestOptions, ProfileBatchResult, XDataAdapter } from './types.js';

const incompleteEnd = 'x-graph:incomplete-relation-end';

function actorId(req: HarvestEstimateRequest & { apifyActorId?: string }) {
  return (req.apifyActorId?.trim() || APIFY_DEFAULT_ACTOR_ID).replace('/', '~');
}

function cursorKey(req: HarvestEstimateRequest, id: string) {
  return JSON.stringify([req.provider, req.provider === 'apify' ? actorId(req) : '', req.relationType, id]);
}

function unitPrice(req: HarvestEstimateRequest) {
  const baseline = req.provider === 'socialdata' ? SOCIALDATA_UNIT_USD : APIFY_DEFAULT_UNIT_USD;
  return Number.isFinite(req.unitCostUsd) ? Math.max(baseline, req.unitCostUsd ?? baseline) : baseline;
}

function dollars(value: number): number {
  return Number(value.toPrecision(15));
}

function validateScope(req: HarvestEstimateRequest) {
  if (!['socialdata', 'apify'].includes(req.provider) || !['friends', 'followers'].includes(req.relationType)) {
    throw new Error('Select a valid harvest provider and relation type.');
  }
  if (!Number.isSafeInteger(req.sampleLimit) || req.sampleLimit < 1) throw new Error('Sample limit must be a positive integer.');
  if (!Number.isSafeInteger(req.maxAccountFollows) || req.maxAccountFollows < 0) throw new Error('Invalid account-size limit.');
  if (!Number.isFinite(req.forceRefreshDays) || req.forceRefreshDays < 0) throw new Error('Invalid refresh period.');
}

function follows(account: AccountRecord | undefined | null, req: HarvestEstimateRequest) {
  return req.relationType === 'friends' ? account?.friendsCount : account?.followersCount;
}

function usableCheckpoint(store: HarvestStore, req: HarvestEstimateRequest, id: string, fresh: boolean) {
  if (req.forceRefreshDays === 0) return null;
  const checkpoint = store.getHarvestCursor(cursorKey(req, id));
  if (!fresh && checkpoint && checkpoint.collectedIds.length >= req.sampleLimit) {
    const relation = store.getRelationIds(id, req.relationType);
    if (relation && relation.length >= req.sampleLimit) return null;
  }
  return checkpoint;
}

function scope(store: HarvestStore, req: HarvestEstimateRequest) {
  const rootRelations = store.getRelationIds(req.rootAccountId, req.relationType);
  const ids = [...new Set(rootRelations ?? [])].filter((id) => id !== req.rootAccountId);
  const numericIds = ids.filter((id) => /^\d+$/.test(id));
  const profiles = new Map(store.getAccountsByIds(numericIds).map((account) => [account.id, account]));
  const now = Date.now();
  const refreshCutoff = now - req.forceRefreshDays * 86_400_000;
  const current: { id: string; account: AccountRecord | undefined; cached: boolean; fresh: boolean }[] = [];
  let skippedMega = 0;
  let skippedInaccessible = 0;
  let unsupported = ids.length - numericIds.length;

  for (const id of numericIds) {
    const account = profiles.get(id);
    if (account?.isSynthetic) {
      unsupported++;
      continue;
    }
    if (account?.isProtected || account?.isDeleted) {
      skippedInaccessible++;
      continue;
    }
    if ((follows(account, req) ?? 0) > req.maxAccountFollows) {
      skippedMega++;
      continue;
    }
    const collectedAt = req.relationType === 'friends' ? account?.friendsCollectedAt : account?.followersCollectedAt;
    const complete = req.relationType === 'friends' ? account?.friendsSampleComplete : account?.followersSampleComplete;
    const fresh = Boolean(collectedAt && req.forceRefreshDays > 0 && Date.parse(collectedAt) >= refreshCutoff);
    let cached = false;
    if (fresh) {
      const relation = store.getRelationIds(id, req.relationType);
      const checkpoint = store.getHarvestCursor(cursorKey(req, id));
      cached = relation !== null && (complete === true || relation.length >= req.sampleLimit || !checkpoint);
    }
    current.push({ id, account, cached, fresh });
  }
  const warnings: string[] = [];
  if (!rootRelations) warnings.push('The root account has no imported relation list for this direction.');
  if (unsupported) warnings.push(`Skipped ${unsupported} synthetic or handle-only account(s) without a usable X ID.`);
  if (skippedInaccessible) warnings.push(`Skipped ${skippedInaccessible} protected or deleted account(s).`);
  return { ids, current, skippedMega, warnings };
}

export function estimateHarvestCost(store: HarvestStore, req: HarvestEstimateRequest): HarvestCostEstimate {
  validateScope(req);
  const { ids, current, skippedMega, warnings } = scope(store, req);
  const pending = current.filter(({ cached }) => !cached);
  let accountsNeedingProfiles = 0;
  let estimated2HopRecords = 0;
  let estimatedPageCalls = 0;
  for (const { id, account, fresh } of pending) {
    const checkpoint = usableCheckpoint(store, req, id, fresh);
    if (!checkpoint && !account?.lastProfileAt) accountsNeedingProfiles++;
    if (checkpoint?.cursor === null || checkpoint?.cursor === incompleteEnd) continue;
    const count = follows(account, req);
    const wanted = Math.min(req.sampleLimit, count && count > 0 ? count : req.sampleLimit);
    const saved = checkpoint?.collectedIds.length ?? 0;
    const remaining = Math.max(0, wanted - saved);
    estimated2HopRecords += remaining;
    if (saved < req.sampleLimit) estimatedPageCalls += Math.max(1, Math.ceil(remaining / 200));
  }
  const estimatedProfiles = req.includeProfileLookup ? accountsNeedingProfiles : 0;
  const unit = unitPrice(req);
  const estimatedProfileCostUsd = dollars(estimatedProfiles * unit);
  const estimated2HopCostUsd = dollars(estimated2HopRecords * unit);
  if (pending.length && req.provider === 'socialdata') {
    warnings.push('SocialData bills entire pages. The budget check reserves a full page even for small samples.');
  }
  if (pending.length && req.provider === 'apify') {
    warnings.push('Apify uses the configured per-run charge ceiling. Actor pricing can include fees beyond dataset rows.');
    if (actorId(req) === APIFY_DEFAULT_ACTOR_ID) warnings.push('Select an Apify Actor that supports following and follower lists.');
  }
  const estimatedMinutes = (estimatedProfiles + estimatedPageCalls) / (req.provider === 'socialdata' ? SOCIALDATA_RPM : 1);
  return {
    totalFollows: ids.length, eligibleAccounts: current.length, skippedMegaAccounts: skippedMega,
    skippedCachedAccounts: current.length - pending.length, accountsNeedingProfiles, accountsToHarvest: pending.length,
    estimated2HopRecords, estimatedProfileCostUsd, estimated2HopCostUsd,
    estimatedTotalUsd: dollars(estimatedProfileCostUsd + estimated2HopCostUsd), estimatedMinutes, warnings,
  };
}

class BudgetStop extends Error {}

export class HarvestManager {
  private readonly jobs = new Map<string, HarvestJobStatus>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(private readonly store: HarvestStore) {}

  startJob(req: HarvestStartRequest, adapterOverride?: XDataAdapter): HarvestJobStatus {
    validateScope(req);
    if (req.confirmSpend !== true) throw new Error('Confirm spending before starting a harvest.');
    if (!Number.isFinite(req.maxBudgetUsd) || req.maxBudgetUsd <= 0) throw new Error('Set a positive harvest budget.');
    const apiKey = typeof req.apiKey === 'string' ? req.apiKey.trim() : '';
    if (!adapterOverride && !apiKey) throw new Error('A provider API key is required.');
    if (apiKey && req.rootAccountId.includes(apiKey)) throw new Error('Invalid harvest root account ID.');
    if (!adapterOverride && req.provider === 'apify' && actorId(req) === APIFY_DEFAULT_ACTOR_ID) {
      throw new Error('Select an Apify Actor that supports following and follower lists.');
    }
    if (this.controllers.size) throw new Error('Wait for the active harvest to finish before starting another.');

    const { apiKey: _, ...settings } = req;
    const adapter = adapterOverride ?? (req.provider === 'socialdata' ? new SocialDataAdapter({ apiKey })
      : new ApifyAdapter({ apiKey, actorId: actorId(req), unitCostUsd: unitPrice(req) }));
    if (!Number.isFinite(adapter.unitCostUsd) || adapter.unitCostUsd <= 0
      || !Number.isSafeInteger(adapter.maxPerPage) || adapter.maxPerPage < 1) {
      throw new Error('Invalid harvest adapter pricing or page size.');
    }
    const candidates = scope(this.store, settings);
    const now = new Date().toISOString();
    const status: HarvestJobStatus = {
      jobId: randomUUID(), provider: settings.provider, rootAccountId: settings.rootAccountId,
      relationType: settings.relationType, status: 'running', totalAccounts: candidates.current.length,
      processedAccounts: 0, skippedCached: 0, fetchedEdges: 0, spentUsd: 0, maxBudgetUsd: settings.maxBudgetUsd,
      currentScreenName: null, error: null, warnings: [...candidates.warnings], startedAt: now, updatedAt: now,
    };
    const controller = new AbortController();
    this.jobs.set(status.jobId, status);
    this.controllers.set(status.jobId, controller);
    void this.run(status, settings, candidates.current, adapter, controller.signal, apiKey);
    return this.snapshot(status);
  }

  getJob(jobId: string): HarvestJobStatus | null {
    const job = this.jobs.get(jobId);
    return job ? this.snapshot(job) : null;
  }

  cancelJob(jobId: string): HarvestJobStatus | null {
    this.controllers.get(jobId)?.abort();
    return this.getJob(jobId);
  }

  cancelAll(): void {
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
  }

  listJobs(): HarvestJobStatus[] {
    return [...this.jobs.values()].map((job) => this.snapshot(job));
  }

  private snapshot(status: HarvestJobStatus): HarvestJobStatus {
    return { ...status, warnings: [...status.warnings] };
  }

  private async run(
    status: HarvestJobStatus, req: Omit<HarvestStartRequest, 'apiKey'>, candidates: ReturnType<typeof scope>['current'],
    adapter: XDataAdapter, signal: AbortSignal, apiKey: string,
  ) {
    const update = () => { status.updatedAt = new Date().toISOString(); };
    const hasSecret = (value: unknown) => Boolean(apiKey && typeof value === 'string' && value.includes(apiKey));

    const saveProfiles = (profiles: Partial<AccountRecord>[]) => {
      const fields = ['screenName', 'name', 'bio', 'avatarUrl', 'followersCount', 'friendsCount',
        'statusesCount', 'isProtected', 'isDeleted', 'isSuspended'] as const;
      const checked = profiles.flatMap((profile) => {
        if (!profile.id || !/^\d+$/.test(profile.id) || hasSecret(profile.id)) return [];
        const metadata = fields.flatMap((field) => {
          const value = profile[field];
          return value !== undefined && !hasSecret(value) && (value === null || typeof value !== 'object')
            ? [[field, value]] : [];
        });
        return [{
          ...Object.fromEntries(metadata), id: profile.id,
          ...(metadata.length ? { lastProfileAt: new Date().toISOString() } : {}),
        }];
      });
      if (checked.length) this.store.upsertAccounts(checked);
    };

    async function paid<T extends Omit<ProfileBatchResult, 'profiles'>>(
      records: number, request: (opts: AdapterRequestOptions) => Promise<T>,
    ): Promise<T> {
      signal.throwIfAborted();
      const reserved = dollars(records * adapter.unitCostUsd);
      if (dollars(status.spentUsd + reserved) > status.maxBudgetUsd) throw new BudgetStop();
      let result: T;
      try {
        result = await request({ signal, maxChargeUsd: reserved });
      } catch (error) {
        // A lost response or abort can occur after the provider has accepted the request.
        status.spentUsd = dollars(status.spentUsd + reserved);
        throw error;
      }
      const charge = result.chargeUsd ?? dollars(result.recordsBilled * adapter.unitCostUsd);
      if (!Number.isSafeInteger(result.recordsBilled) || result.recordsBilled < 0 || !Number.isFinite(charge) || charge < 0) {
        status.spentUsd = dollars(status.spentUsd + reserved);
        throw new Error('Invalid provider billing data.');
      }
      status.spentUsd = dollars(status.spentUsd + charge);
      if (dollars(charge) > reserved) throw new Error('Provider exceeded the request charge bound.');
      update();
      return result;
    }

    try {
      // Return a job snapshot before beginning any provider requests.
      await Promise.resolve();
      for (const { id, cached, fresh } of candidates) {
        signal.throwIfAborted();
        if (cached) {
          status.skippedCached++;
          update();
          continue;
        }
        let account = this.store.getAccount(id);
        const key = cursorKey(req, id);
        if (hasSecret(id) || hasSecret(key)) throw new Error('Invalid harvest account or actor identifier.');
        const checkpoint = usableCheckpoint(this.store, req, id, fresh);
        status.currentScreenName = account?.screenName && !hasSecret(account.screenName) ? account.screenName : id;
        update();
        const collected = new Set(checkpoint?.collectedIds ?? []);
        let cursor = checkpoint?.cursor === incompleteEnd ? null : checkpoint?.cursor ?? null;
        let exhausted = checkpoint !== null && cursor === null;
        let complete = checkpoint?.cursor === null;
        let havePage = checkpoint !== null;
        const visited = new Set<string>();

        try {
          if (req.includeProfileLookup && !account?.lastProfileAt && !havePage) {
            const batch = await paid(1, (opts) => adapter.fetchProfiles([id], opts));
            saveProfiles(batch.profiles);
            account = this.store.getAccount(id);
            if (account?.screenName && !hasSecret(account.screenName)) status.currentScreenName = account.screenName;
          }
          if (account?.isProtected || account?.isDeleted || account?.isSuspended) {
            status.warnings.push(`Skipped unavailable (protected/deleted/banned) account ${status.currentScreenName ?? id}.`);
            status.processedAccounts++;
            continue;
          }
          if ((follows(account, req) ?? 0) > req.maxAccountFollows) {
            status.warnings.push(`Skipped an account above the configured ${req.relationType} limit after profile lookup.`);
            status.processedAccounts++;
            continue;
          }

          while (!exhausted && collected.size < req.sampleLimit) {
            const previousSize = collected.size;
            const limit = Math.min(adapter.maxPerPage, req.sampleLimit - collected.size);
            if (cursor) visited.add(cursor);
            const page = await paid(adapter.fixedPageSize ? adapter.maxPerPage : limit,
              (opts) => adapter.fetchRelationPage(id, req.relationType, cursor, limit, opts));
            for (const target of [...page.targetIds, ...(page.overflowTargetIds ?? [])]) {
              if (target !== id && /^\d+$/.test(target) && !hasSecret(target)) collected.add(target);
            }
            havePage = true;
            const unusableCursor = page.nextCursor !== null && (visited.has(page.nextCursor) || hasSecret(page.nextCursor));
            exhausted = !page.nextCursor || unusableCursor;
            complete = exhausted && !unusableCursor && page.complete !== false;
            cursor = exhausted ? null : page.nextCursor;
            this.store.saveHarvestCursor(key, exhausted && !complete ? incompleteEnd : cursor, [...collected]);
            status.fetchedEdges += Math.min(req.sampleLimit, collected.size) - previousSize;
            saveProfiles(page.profiles ?? []);
            if (unusableCursor) status.warnings.push('Stopped a relation because the provider returned an unusable pagination cursor.');
            signal.throwIfAborted();
          }
          status.processedAccounts++;
        } catch (err) {
          if (err instanceof ProviderHttpError && (err.status === 403 || err.status === 404)) {
            const suspended = err.status === 403 && /suspend|banned/i.test(err.message);
            const patch = suspended
              ? { id, isSuspended: true }
              : err.status === 403
                ? { id, isProtected: true }
                : { id, isDeleted: true };
            this.store.upsertAccounts([patch]);
            const label = suspended ? 'banned/suspended' : err.status === 403 ? 'protected' : 'deleted/unavailable';
            status.warnings.push(
              `Skipped ${label} account ${status.currentScreenName ?? id} (HTTP ${err.status}).`,
            );
            status.processedAccounts++;
            continue;
          }
          throw err;
        } finally {
          if (havePage) {
            const fullyCollected = complete && collected.size <= req.sampleLimit;
            this.store.saveRelationIds(id, req.relationType, [...collected].slice(0, req.sampleLimit), fullyCollected);
            if (exhausted && collected.size <= req.sampleLimit) this.store.clearHarvestCursor(key);
          }
          update();
        }
      }
      signal.throwIfAborted();
      status.status = 'completed';
    } catch (error) {
      if (signal.aborted) status.status = 'cancelled';
      else if (error instanceof BudgetStop) status.status = 'budget_stopped';
      else {
        status.status = 'failed';
        status.error = 'Harvest failed. Check the provider settings, balance, and response format before retrying.';
      }
    } finally {
      status.currentScreenName = null;
      this.controllers.delete(status.jobId);
      update();
    }
  }
}
