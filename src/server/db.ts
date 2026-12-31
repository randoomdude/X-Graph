import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLOutputValue, StatementSync } from 'node:sqlite';
import type {
  AccountRecord, AccountStatusPatch, AvatarRecord, DatasetSummary, GraphPayload, HarvestCursorRecord,
  HarvestStore, HealthResponse, InteractionRecord, RelationType,
} from '../shared/types.js';

type Row = Record<string, SQLOutputValue>;

function account(row: Row): AccountRecord {
  return {
    id: String(row.id),
    screenName: String(row.screen_name),
    name: String(row.name),
    bio: String(row.bio),
    followersCount: Number(row.followers_count),
    friendsCount: Number(row.friends_count),
    statusesCount: Number(row.statuses_count),
    avatarUrl: row.avatar_url as string | null,
    isProtected: Boolean(row.protected),
    isDeleted: Boolean(row.deleted),
    isSuspended: Boolean(row.suspended),
    isSynthetic: Boolean(row.synthetic),
    lastProfileAt: row.last_profile_at as string | null,
    friendsCollectedAt: row.friends_at as string | null,
    followersCollectedAt: row.followers_at as string | null,
    friendsSampleComplete: Boolean(row.friends_complete),
    followersSampleComplete: Boolean(row.followers_complete),
  };
}

export class XGraphDb implements HarvestStore {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, screen_name TEXT NOT NULL, name TEXT NOT NULL,
        bio TEXT NOT NULL DEFAULT '', followers_count INTEGER NOT NULL DEFAULT 0,
        friends_count INTEGER NOT NULL DEFAULT 0, statuses_count INTEGER NOT NULL DEFAULT 0,
        avatar_url TEXT, protected INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0,
        suspended INTEGER DEFAULT 0,
        synthetic INTEGER DEFAULT 0, last_profile_at TEXT, friends_at TEXT, followers_at TEXT,
        friends_complete INTEGER DEFAULT 0, followers_complete INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS relations (
        account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE, type TEXT NOT NULL,
        target_ids TEXT NOT NULL, complete INTEGER NOT NULL, collected_at TEXT NOT NULL,
        PRIMARY KEY(account_id, type)
      );
      CREATE TABLE IF NOT EXISTS interactions (
        source_id TEXT, target_id TEXT, kind TEXT, weight REAL NOT NULL,
        PRIMARY KEY(source_id, target_id, kind)
      );
      CREATE TABLE IF NOT EXISTS avatars (
        account_id TEXT PRIMARY KEY, mime_type TEXT NOT NULL, bytes BLOB NOT NULL, fetched_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harvest_cursors (
        job_key TEXT PRIMARY KEY, cursor TEXT, collected_ids TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS graph_snapshots (
        cache_key TEXT PRIMARY KEY, dataset_version INTEGER NOT NULL,
        payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      INSERT OR IGNORE INTO meta VALUES ('dataset_version', 1);
    `);
    const cols = this.db.prepare('PRAGMA table_info(accounts)').all() as Row[];
    if (!cols.some((c) => String(c.name) === 'suspended')) {
      this.db.exec('ALTER TABLE accounts ADD COLUMN suspended INTEGER DEFAULT 0');
    }
  }

  private sql(query: string): StatementSync {
    let stmt = this.statements.get(query);
    if (!stmt) {
      stmt = this.db.prepare(query);
      this.statements.set(query, stmt);
    }
    return stmt;
  }

  // Nested writes (e.g. demo seeding) share the outer transaction.
  transaction<T>(run: () => T): T {
    if (this.db.isTransaction) return run();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private mutate(run: () => void) {
    this.transaction(() => {
      run();
      this.sql("UPDATE meta SET value = value + 1 WHERE key = 'dataset_version'").run();
    });
  }

  getDatasetVersion(): number {
    return Number(this.sql("SELECT value FROM meta WHERE key = 'dataset_version'").get()!.value);
  }

  getHealthStats(): HealthResponse {
    const counts = this.sql(`SELECT (SELECT count(*) FROM accounts) AS accounts,
      (SELECT count(*) FROM relations) AS relations`).get()!;
    return { ok: true, datasetVersion: this.getDatasetVersion(),
      accountCount: Number(counts.accounts), relationCount: Number(counts.relations) };
  }

  getDatasetSummary(): DatasetSummary {
    const counts = this.sql(`SELECT count(DISTINCT account_id) AS owners,
      coalesce(sum(json_array_length(target_ids)), 0) AS edges,
      (SELECT count(*) FROM interactions) AS interactions,
      (SELECT count(*) FROM avatars) AS avatars FROM relations`).get()!;
    // Rank possible roots by actual in-dataset reach. A public friendsCount
    // can be much larger than the list that has been imported.
    const roots = this.sql(`
      SELECT a.id, a.name, a.screen_name, a.friends_count, r.type,
        count(j.value) AS list_size,
        count(f.account_id) AS friends, count(g.account_id) AS followers
      FROM accounts a JOIN relations r ON a.id = r.account_id
      LEFT JOIN json_each(r.target_ids) j ON true
      LEFT JOIN relations f ON f.account_id = j.value AND f.type = 'friends'
      LEFT JOIN relations g ON g.account_id = j.value AND g.type = 'followers'
      WHERE r.type = 'friends' OR NOT EXISTS (
        SELECT 1 FROM relations own WHERE own.account_id=a.id AND own.type='friends'
      )
      GROUP BY a.id ORDER BY friends + followers DESC, r.complete DESC, list_size DESC, a.id
    `).all();
    return {
      datasetVersion: this.getDatasetVersion(),
      accountCount: this.getHealthStats().accountCount,
      relationOwnerCount: Number(counts.owners),
      totalRelationEdges: Number(counts.edges),
      interactionCount: Number(counts.interactions),
      cachedAvatarCount: Number(counts.avatars),
      roots: roots.map(row => ({
        id: String(row.id), screenName: String(row.screen_name), name: String(row.name),
        friendsCount: Math.max(Number(row.friends_count), row.type === 'friends' ? Number(row.list_size) : 0),
        harvested2HopFriends: Number(row.friends),
        harvested2HopFollowers: Number(row.followers),
      })),
    };
  }

  getAccount(id: string): AccountRecord | null {
    const row = this.sql('SELECT * FROM accounts WHERE id = ?').get(id);
    return row ? account(row) : null;
  }

  getAccountsByIds(ids: string[]): AccountRecord[] {
    return this.sql(`SELECT a.* FROM json_each(?) j JOIN accounts a ON a.id = j.value
      ORDER BY j.key`).all(JSON.stringify(ids)).map(account);
  }

  upsertAccounts(accounts: Partial<AccountRecord>[]): void {
    if (!accounts.length) return;
    this.mutate(() => {
      const save = this.sql(`INSERT INTO accounts
        (id, screen_name, name, bio, followers_count, friends_count, statuses_count, avatar_url,
         protected, deleted, suspended, synthetic, last_profile_at, friends_at, followers_at, friends_complete, followers_complete)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET screen_name=excluded.screen_name, name=excluded.name,
        bio=excluded.bio, followers_count=excluded.followers_count, friends_count=excluded.friends_count,
        statuses_count=excluded.statuses_count, avatar_url=excluded.avatar_url, protected=excluded.protected,
        deleted=excluded.deleted, suspended=excluded.suspended, synthetic=excluded.synthetic,
        last_profile_at=excluded.last_profile_at,
        friends_at=excluded.friends_at, followers_at=excluded.followers_at,
        friends_complete=excluded.friends_complete, followers_complete=excluded.followers_complete`);
      for (const patch of accounts) {
        const { id } = patch;
        if (!id) throw new Error('Account ID is required');
        const old = this.getAccount(id);
        const defined: Partial<AccountRecord> = Object.fromEntries(
          Object.entries(patch).filter(([, value]) => value !== undefined),
        );
        const a = { ...old, ...defined };
        save.run(id, a.screenName ?? id, a.name ?? a.screenName ?? id, a.bio ?? '',
          a.followersCount ?? 0, a.friendsCount ?? 0, a.statusesCount ?? 0, a.avatarUrl ?? null,
          +!!a.isProtected, +!!a.isDeleted, +!!a.isSuspended, +!!a.isSynthetic, a.lastProfileAt ?? null,
          a.friendsCollectedAt ?? old?.friendsCollectedAt ?? null,
          a.followersCollectedAt ?? old?.followersCollectedAt ?? null,
          +!!a.friendsSampleComplete, +!!a.followersSampleComplete);
      }
    });
  }

  updateAccountStatus(id: string, patch: AccountStatusPatch): AccountRecord | null {
    const existing = this.getAccount(id);
    if (!existing) return null;
    this.mutate(() => {
      this.sql('UPDATE accounts SET protected=?, deleted=?, suspended=? WHERE id=?').run(
        +(patch.isProtected ?? existing.isProtected),
        +(patch.isDeleted ?? existing.isDeleted),
        +(patch.isSuspended ?? Boolean(existing.isSuspended)),
        id,
      );
    });
    return this.getAccount(id);
  }

  getRelationIds(accountId: string, type: RelationType): string[] | null {
    const row = this.sql('SELECT target_ids FROM relations WHERE account_id=? AND type=?').get(accountId, type);
    return row ? JSON.parse(String(row.target_ids)) : null;
  }

  saveRelationIds(accountId: string, type: RelationType, targetIds: string[], complete: boolean,
    now = new Date().toISOString()): void {
    const ids = JSON.stringify([...new Set(targetIds.map(String))].sort());
    this.mutate(() => {
      this.sql('INSERT OR IGNORE INTO accounts(id, screen_name, name) VALUES (?, ?, ?)').run(accountId, accountId, accountId);
      this.sql(type === 'friends'
        ? 'UPDATE accounts SET friends_at=?, friends_complete=? WHERE id=?'
        : 'UPDATE accounts SET followers_at=?, followers_complete=? WHERE id=?').run(now, +complete, accountId);
      this.sql('INSERT OR REPLACE INTO relations VALUES (?, ?, ?, ?, ?)').run(accountId, type, ids, +complete, now);
    });
  }

  getHarvestCursor(jobKey: string): HarvestCursorRecord | null {
    const row = this.sql('SELECT cursor, collected_ids FROM harvest_cursors WHERE job_key=?').get(jobKey);
    return row ? { cursor: row.cursor as string | null, collectedIds: JSON.parse(String(row.collected_ids)) } : null;
  }

  saveHarvestCursor(jobKey: string, cursor: string | null, collectedIds: string[]): void {
    this.sql('INSERT OR REPLACE INTO harvest_cursors VALUES (?, ?, ?, ?)').run(
      jobKey, cursor, JSON.stringify(collectedIds), new Date().toISOString());
  }

  clearHarvestCursor(jobKey: string): void {
    this.sql('DELETE FROM harvest_cursors WHERE job_key=?').run(jobKey);
  }

  saveInteractions(items: InteractionRecord[]): void {
    if (!items.length) return;
    this.mutate(() => {
      const save = this.sql('INSERT OR REPLACE INTO interactions VALUES (?, ?, ?, ?)');
      for (const item of items) save.run(item.sourceId, item.targetId, item.kind, item.weight);
    });
  }

  getInteractionsForRoot(rootAccountId: string): InteractionRecord[] {
    return this.sql(`WITH scope(id) AS (
      SELECT ? UNION SELECT j.value FROM relations r, json_each(r.target_ids) j
      WHERE r.account_id=? AND r.type='friends'
    ) SELECT * FROM interactions WHERE source_id IN scope AND target_id IN scope`)
      .all(rootAccountId, rootAccountId).map(row => ({
        sourceId: String(row.source_id), targetId: String(row.target_id),
        kind: row.kind as InteractionRecord['kind'], weight: Number(row.weight),
      }));
  }

  getCachedAvatarIds(ids: string[]): Set<string> {
    const rows = this.sql('SELECT account_id FROM avatars WHERE account_id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(ids));
    return new Set(rows.map(row => String(row.account_id)));
  }

  getAvatar(accountId: string): AvatarRecord | null {
    const row = this.sql('SELECT * FROM avatars WHERE account_id=?').get(accountId);
    return row ? { accountId, mimeType: String(row.mime_type),
      bytes: Buffer.from(row.bytes as Uint8Array), fetchedAt: String(row.fetched_at) } : null;
  }

  saveAvatar(avatar: AvatarRecord): void {
    this.sql('INSERT OR REPLACE INTO avatars VALUES (?, ?, ?, ?)').run(
      avatar.accountId, avatar.mimeType, avatar.bytes, avatar.fetchedAt);
  }

  getCachedGraphSnapshot(cacheKey: string, datasetVersion: number): GraphPayload | null {
    const row = this.sql(`SELECT payload_json FROM graph_snapshots WHERE cache_key=? AND dataset_version=?
      AND dataset_version=(SELECT value FROM meta WHERE key='dataset_version')`).get(cacheKey, datasetVersion);
    return row ? JSON.parse(String(row.payload_json)) : null;
  }

  saveGraphSnapshot(cacheKey: string, datasetVersion: number, payload: GraphPayload): void {
    this.sql(`INSERT OR REPLACE INTO graph_snapshots SELECT ?, ?, ?, ?
      WHERE ?=(SELECT value FROM meta WHERE key='dataset_version')`).run(
      cacheKey, datasetVersion, JSON.stringify(payload), new Date().toISOString(), datasetVersion);
  }

  clearDemo(): void {
    this.mutate(() => this.db.exec(`
      DELETE FROM interactions WHERE source_id IN (SELECT id FROM accounts WHERE synthetic=1 AND id GLOB 'demo:*')
        OR target_id IN (SELECT id FROM accounts WHERE synthetic=1 AND id GLOB 'demo:*');
      DELETE FROM avatars WHERE account_id IN (SELECT id FROM accounts WHERE synthetic=1 AND id GLOB 'demo:*');
      DELETE FROM accounts WHERE synthetic=1 AND id GLOB 'demo:*';
    `));
  }

  clearAll(): void {
    this.mutate(() => this.db.exec(`
      DELETE FROM accounts; DELETE FROM interactions; DELETE FROM avatars;
      DELETE FROM harvest_cursors; DELETE FROM graph_snapshots;
    `));
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }
}

export function createDb(dbPath: string): XGraphDb {
  return new XGraphDb(dbPath);
}
