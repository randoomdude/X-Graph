import type { AccountRecord, RelationType } from '../../shared/types.js';
import { accountId, normalizeProfile, object } from '../adapters/types.js';

const operations = new Set([
  'Following', 'Followers', 'UserByScreenName', 'UserByRestId', 'UsersByRestIds', 'HomeTimeline', 'UserTweets',
]);

function graphqlRequest(value: unknown): { operation: string; ownerId?: string } | undefined {
  if (typeof value !== 'string') return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (!/^(?:(?:www|api|mobile)\.)?(?:x|twitter)\.com$/.test(url.hostname)) return undefined;
  const operation = /\/graphql\/[^/]+\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  if (!operation || !operations.has(operation)) return undefined;

  try {
    const variables = url.searchParams.get('variables');
    const ownerId = variables ? accountId(object(JSON.parse(variables))?.userId) : undefined;
    return { operation, ownerId };
  } catch {
    return { operation };
  }
}

function graphUser(record: Record<string, unknown> | undefined) {
  if (record?.__typename === 'UserWithVisibilityResults') record = object(record.user);
  if (!record) return undefined;
  const legacy = object(record.legacy);
  if (record.__typename !== 'User' && !(record.rest_id && legacy?.screen_name)) return undefined;
  const core = object(record.core);
  return normalizeProfile({
    ...legacy,
    rest_id: record.rest_id,
    name: legacy?.name ?? core?.name,
    screen_name: legacy?.screen_name ?? core?.screen_name,
    description: legacy?.description ?? object(record.profile_bio)?.description,
    profile_image_url_https: legacy?.profile_image_url_https ?? object(record.avatar)?.image_url,
    protected: legacy?.protected ?? object(record.privacy)?.protected,
  });
}

function* walk(value: unknown): Generator<Record<string, unknown>> {
  const stack = [value];
  while (stack.length) {
    const next = stack.pop();
    const record = object(next);
    if (record) yield record;
    const children = Array.isArray(next) ? next : record ? Object.values(record) : [];
    for (let index = children.length - 1; index >= 0; index--) {
      if (children[index] !== null && typeof children[index] === 'object') stack.push(children[index]);
    }
  }
}

export function parseHarContent(harJson: string, options: { rootAccountId?: string } = {}) {
  const warnings: string[] = [];
  const accounts = new Map<string, Partial<AccountRecord>>();
  const relations = new Map<string, { accountId: string; type: RelationType; targetIds: Set<string> }>();
  let entries: unknown;
  try {
    const har = object(JSON.parse(harJson.replace(/^\uFEFF/, '')));
    entries = object(har?.log)?.entries;
  } catch { /* The same diagnostic covers invalid JSON and missing entries. */ }
  let ignoredBodies = 0;
  let missingOwners = 0;
  if (!Array.isArray(entries)) warnings.push('Expected a HAR JSON document with a log.entries array.');
  for (const entry of Array.isArray(entries) ? entries : []) {
    const record = object(entry);
    const request = graphqlRequest(object(record?.request)?.url);
    if (!request) continue;
    const content = object(object(record?.response)?.content);
    if (typeof content?.text !== 'string' || !content.text.trim()) {
      ignoredBodies++;
      continue;
    }

    let body: unknown;
    try {
      const decoded = content.encoding === 'base64' ? Buffer.from(content.text, 'base64').toString('utf8') : content.text;
      body = JSON.parse(decoded.replace(/^\uFEFF/, ''));
    } catch {
      ignoredBodies++;
      continue;
    }

    const type: RelationType | undefined = request.operation === 'Following' ? 'friends'
      : request.operation === 'Followers' ? 'followers' : undefined;
    const ownerId = request.ownerId;
    if (type && !ownerId) missingOwners++;
    for (const item of walk(body)) {
      const profile = graphUser(item);
      if (profile) accounts.set(profile.id, { ...accounts.get(profile.id), ...profile });
      if (!type || !ownerId || (item.type ?? item.__typename) !== 'TimelineAddEntries' || !Array.isArray(item.entries)) continue;

      const key = `${ownerId}:${type}`;
      const relation = relations.get(key) ?? { accountId: ownerId, type, targetIds: new Set<string>() };
      relations.set(key, relation);
      if (!accounts.has(ownerId)) accounts.set(ownerId, { id: ownerId });
      for (const timelineEntry of item.entries) {
        const itemContent = object(object(object(timelineEntry)?.content)?.itemContent);
        const result = object(object(itemContent?.user_results)?.result);
        const targetId = graphUser(result)?.id ?? (!result?.__typename ? accountId(result?.rest_id) : undefined);
        if (targetId && targetId !== ownerId) {
          if (!accounts.has(targetId)) accounts.set(targetId, { id: targetId });
          relation.targetIds.add(targetId);
        }
      }
    }
  }
  if (ignoredBodies) warnings.push(`Ignored ${ignoredBodies} X GraphQL response(s) with empty or non-JSON bodies.`);
  if (missingOwners) warnings.push(`Skipped relations from ${missingOwners} X GraphQL request(s) without a valid variables.userId.`);
  const owners = [...new Set([...relations.values()].map((relation) => relation.accountId))];
  const rootAccountId = accountId(options.rootAccountId) ?? (owners.length === 1 ? owners[0] : null);
  return {
    rootAccountId,
    accounts: [...accounts.values()],
    // A HAR can contain an arbitrary subset of a timeline's pages.
    relations: [...relations.values()].map((relation) => ({
      ...relation, targetIds: [...relation.targetIds], complete: false,
    })),
    warnings,
  };
}
