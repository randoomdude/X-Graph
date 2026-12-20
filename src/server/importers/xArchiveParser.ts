import type { AccountRecord, InteractionKind, InteractionRecord, RelationType } from '../../shared/types.js';
import { accountId, normalizeProfile, object } from '../adapters/types.js';

type ArchiveFile = { name: string; content: string };
type Dataset = 'following' | 'follower' | 'account' | 'profile' | 'like' | 'tweet' | 'list';

function datasetName(name: string): Dataset {
  switch (name.toLowerCase()) {
    case 'following': case 'friends': return 'following';
    case 'follower': case 'followers': return 'follower';
    case 'account': return 'account';
    case 'profile': return 'profile';
    case 'like': case 'likes': return 'like';
    case 'tweet': case 'tweets': return 'tweet';
    default: return 'list';
  }
}

function csvRows(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let closedQuote = false;
  for (let index = 0; index < content.length; index++) {
    const char = content[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (content[index + 1] === '"') {
        field += '"';
        index++;
      } else {
        quoted = false;
        closedQuote = true;
      }
    } else if (char === ',' || char === '\r' || char === '\n') {
      row.push(field.trim());
      field = '';
      closedQuote = false;
      if (char !== ',') {
        if (row.some(Boolean)) rows.push(row);
        row = [];
        if (char === '\r' && content[index + 1] === '\n') index++;
      }
    } else if (char === '"' && !field.trim() && !closedQuote) {
      quoted = true;
      field = '';
    } else if (!closedQuote) field += char;
    else if (!/\s/.test(char)) throw new Error('Unexpected text after a CSV quote.');
  }
  if (quoted) throw new Error('Unclosed CSV quote.');
  row.push(field.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

const csvFields = new Map([
  ['id', 'id_str'], ['idstr', 'id_str'], ['userid', 'id_str'], ['accountid', 'id_str'], ['restid', 'id_str'],
  ['handle', 'screen_name'], ['screenname', 'screen_name'], ['username', 'screen_name'],
  ['name', 'name'], ['displayname', 'name'], ['bio', 'bio'], ['description', 'bio'],
  ['followers', 'followers_count'], ['followerscount', 'followers_count'],
  ['following', 'friends_count'], ['friendscount', 'friends_count'],
  ['statusescount', 'statuses_count'], ['avatarurl', 'avatarUrl'], ['protected', 'protected'],
]);

function parseCsv(content: string): unknown[] {
  const [header, ...rows] = csvRows(content);
  if (!header) return [];
  const fields = header.map((column) => csvFields.get(column.toLowerCase().replace(/[^a-z]/g, '')));
  if (!fields.includes('id_str') && !fields.includes('screen_name')) {
    return [header, ...rows].map((row) => row.length === 1 ? row[0] : null);
  }
  return rows.map((row) => Object.fromEntries(fields.flatMap((field, index) =>
    field && row[index] ? [[field, row[index]]] : [],
  )));
}

function parseFile(file: ArchiveFile) {
  const basename = file.name.split(/[\\/]/).pop() ?? '';
  const [, stem, filePart] = /^(.*?)(?:[._-]part(\d+))?\.(?:js|json|csv)$/i.exec(basename) ?? [];
  if (!stem) return null;
  const content = file.content.replace(/^\uFEFF/, '').trim();
  const prefix = /^window\.YTD\.([a-z_]+)\.part(\d+)\s*=\s*/i.exec(content);
  const dataset = datasetName(prefix?.[1] ?? stem);
  if (prefix && dataset === 'list') return null;
  const part = Number(prefix?.[2] ?? filePart ?? 0);
  const rows: unknown = /\.csv$/i.test(basename) ? parseCsv(content) : JSON.parse(
    prefix ? content.slice(prefix[0].length).replace(/;\s*$/, '') : content,
  );
  if (!Array.isArray(rows)) throw new Error('Expected an array.');
  return { dataset, part, rows, name: file.name };
}

function unwrap(dataset: Dataset, row: unknown) {
  const record = object(row);
  return object(record?.[dataset]) ?? record;
}

function handle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim().replace(/^@/, '');
  return /^[a-z0-9_]{1,15}$/i.test(name) ? name : undefined;
}

function xLink(value: unknown): URL | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(url.hostname)) return url;
  } catch { /* An archive URL may be empty or malformed. */ }
  return undefined;
}

export function parseXArchiveFiles(
  files: ArchiveFile[],
  options: { rootAccountId?: string; rootScreenName?: string } = {},
) {
  const warnings: string[] = [];
  const parsed = files.flatMap((file) => {
    try {
      const result = parseFile(file);
      if (result) return [result];
      warnings.push(`Skipped ${file.name}: unsupported file type or archive dataset.`);
    } catch {
      warnings.push(`Skipped ${file.name}: expected a valid JSON array, X archive assignment, or CSV.`);
    }
    return [];
  }).sort((first, second) => first.part - second.part);

  const accounts = new Map<string, Partial<AccountRecord>>();
  const knownHandles = new Map<string, string>();
  function saveAccount(profile: Partial<AccountRecord> & { id: string }) {
    accounts.set(profile.id, { ...accounts.get(profile.id), ...profile });
    if (profile.screenName && !profile.isSynthetic) knownHandles.set(profile.screenName.toLowerCase(), profile.id);
  }

  const accountRows = parsed.filter((file) => file.dataset === 'account').flatMap((file) =>
    file.rows.flatMap((row) => {
      const profile = normalizeProfile(unwrap('account', row));
      return profile ? [profile] : [];
    }),
  );
  const rootHandle = handle(options.rootScreenName);
  const inferredRoot = rootHandle
    ? accountRows.find((profile) => profile.screenName?.toLowerCase() === rootHandle.toLowerCase()) ?? accountRows[0]
    : accountRows[0];
  const rootAccountId = accountId(options.rootAccountId) ?? inferredRoot?.id ?? null;
  for (const profile of accountRows) saveAccount(profile);
  if (rootAccountId) saveAccount(rootHandle ? { id: rootAccountId, screenName: rootHandle } : { id: rootAccountId });

  const groups = new Map<RelationType, { targetIds: Set<string>; complete: boolean }>();
  const pendingHandles: { name: string; type: RelationType }[] = [];
  for (const file of parsed) {
    if (file.dataset === 'profile') {
      if (!rootAccountId) continue;
      for (const row of file.rows) {
        const profile = unwrap('profile', row);
        const description = object(profile?.description);
        const root = normalizeProfile({
          id_str: rootAccountId, bio: description?.bio ?? profile?.bio ?? profile?.description,
          avatarUrl: profile?.avatarMediaUrl ?? profile?.avatarUrl,
        });
        if (root) saveAccount(root);
      }
      continue;
    }
    if (file.dataset !== 'following' && file.dataset !== 'follower' && file.dataset !== 'list') continue;
    const type: RelationType = file.dataset === 'follower' ? 'followers' : 'friends';
    const group = groups.get(type) ?? { targetIds: new Set<string>(), complete: true };
    groups.set(type, group);
    group.complete &&= file.dataset !== 'list';
    let skipped = 0;
    for (const row of file.rows) {
      const record = unwrap(file.dataset, row);
      const profile = normalizeProfile(record);
      const id = profile?.id ?? accountId(row, xLink(record?.userLink)?.searchParams.get('user_id'));
      if (id) {
        saveAccount(profile ?? { id });
        if (id !== rootAccountId) group.targetIds.add(id);
        continue;
      }
      const name = handle(record?.screen_name ?? record?.username ?? record?.screenName ?? record?.handle
        ?? (typeof row === 'string' && row.trim().startsWith('@') ? row : undefined));
      if (name) pendingHandles.push({ name, type });
      else skipped++;
    }
    if (skipped) {
      group.complete = false;
      warnings.push(`Skipped ${skipped} row(s) without a valid account ID or handle in ${file.name}.`);
    }
  }

  for (const { name, type } of pendingHandles) {
    const id = knownHandles.get(name.toLowerCase()) ?? `@${name.toLowerCase()}`;
    if (id.startsWith('@')) saveAccount({ id, screenName: name, isSynthetic: true });
    if (id !== rootAccountId) groups.get(type)?.targetIds.add(id);
  }
  for (const dataset of ['following', 'follower'] as const) {
    const parts = [...new Set(parsed.filter((file) => file.dataset === dataset).map((file) => file.part))];
    if (parts.some((part, index) => part !== index)) {
      const group = groups.get(dataset === 'following' ? 'friends' : 'followers');
      if (group) group.complete = false;
      warnings.push(`The ${dataset} archive has missing parts.`);
    }
  }
  // A failed part cannot establish a complete archive even if its number was the largest supplied.
  for (const file of files) {
    if (parsed.some((entry) => entry.name === file.name)) continue;
    const dataset = datasetName(file.name.split(/[\\/]/).pop()?.split(/[._-]/)[0] ?? '');
    const group = dataset === 'follower' ? groups.get('followers') : dataset === 'following' ? groups.get('friends') : undefined;
    if (group) group.complete = false;
  }

  const interactions = new Map<string, InteractionRecord>();
  const seenEvents = new Set<string>();
  function addInteraction(targetId: string | undefined, kind: InteractionKind, eventId?: string) {
    if (!rootAccountId || !targetId || targetId === rootAccountId) return;
    const key = `${kind}:${targetId}`;
    if (eventId) {
      const eventKey = `${key}:${eventId}`;
      if (seenEvents.has(eventKey)) return;
      seenEvents.add(eventKey);
    }
    saveAccount({ id: targetId });
    const existing = interactions.get(key);
    if (existing) existing.weight++;
    else interactions.set(key, { sourceId: rootAccountId, targetId, kind, weight: 1 });
  }

  let likesWithoutAuthor = 0;
  for (const file of parsed) {
    if (file.dataset !== 'like' && file.dataset !== 'tweet') continue;
    for (const row of file.rows) {
      const record = unwrap(file.dataset, row);
      if (!record) continue;
      if (file.dataset === 'like') {
        const url = xLink(record.expandedUrl ?? record.url);
        const path = url?.pathname.split('/').filter(Boolean) ?? [];
        const author = accountId(record.userId, record.user_id_str, record.user_id, record.authorId, record.author_id,
          object(record.author)?.id_str, object(record.author)?.id, object(record.user)?.id_str, object(record.user)?.id,
          object(record.metadata)?.authorId, object(record.metadata)?.userId,
          url?.searchParams.get('user_id'), path[0] === 'i' && path[1] === 'user' ? path[2] : undefined)
          ?? (path[1] === 'status' ? knownHandles.get(path[0].toLowerCase()) : undefined);
        if (!author) likesWithoutAuthor++;
        else addInteraction(author, 'like', accountId(record.tweetId, record.id_str));
        continue;
      }

      const tweetId = accountId(record.id_str, record.id);
      addInteraction(accountId(record.in_reply_to_user_id_str, record.in_reply_to_user_id), 'reply', tweetId);
      const mentions = object(record.entities)?.user_mentions;
      const retweetHandle = typeof (record.full_text ?? record.text) === 'string'
        ? /^RT @([a-z0-9_]+):/i.exec(String(record.full_text ?? record.text))?.[1].toLowerCase() : undefined;
      const retweetedUser = object(object(record.retweeted_status)?.user);
      const mentionRows = Array.isArray(mentions) ? mentions.map(object) : [];
      const retweetMention = retweetHandle
        ? mentionRows.find((mention) => handle(mention?.screen_name)?.toLowerCase() === retweetHandle)
        : undefined;
      addInteraction(accountId(retweetedUser?.id_str, retweetedUser?.id, record.retweeted_user_id_str,
        retweetMention?.id_str, retweetMention?.id), 'retweet', tweetId);
      const mentionedIds = new Set(mentionRows.map((mention) => accountId(mention?.id_str, mention?.id)));
      for (const id of mentionedIds) addInteraction(id, 'mention', tweetId);
    }
  }
  if (likesWithoutAuthor) warnings.push(`Skipped ${likesWithoutAuthor} like(s) whose archive rows omit an author ID.`);
  if (!rootAccountId && (groups.size || parsed.some((file) => ['profile', 'like', 'tweet'].includes(file.dataset)))) {
    warnings.push('Provide a root account ID or include account.js to associate relations, interactions, and profile data.');
  }

  return {
    rootAccountId,
    accounts: [...accounts.values()],
    relations: rootAccountId ? [...groups].map(([type, group]) => ({
      accountId: rootAccountId, type, targetIds: [...group.targetIds], complete: group.complete,
    })) : [],
    interactions: [...interactions.values()],
    warnings,
  };
}
