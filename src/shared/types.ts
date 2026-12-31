export type RelationType = 'friends' | 'followers';
export type GraphMode = '2hop-friends' | '2hop-followers' | 'bio-proxy' | 'hybrid';
export type EdgeWeighting = 'raw' | 'jaccard' | 'cosine' | 'idf';
export type InteractionKind = 'like' | 'mention' | 'reply' | 'retweet';
export type EdgeSignal = '2hop' | 'bio' | 'interaction' | 'hybrid';
export type HarvestProvider = 'socialdata' | 'apify';

export interface AccountStatusPatch {
  isProtected?: boolean;
  isDeleted?: boolean;
  isSuspended?: boolean;
}

export interface AccountRecord {
  id: string;
  screenName: string;
  name: string;
  bio: string;
  followersCount: number;
  friendsCount: number;
  statusesCount: number;
  avatarUrl: string | null;
  isProtected: boolean;
  isDeleted: boolean;
  isSuspended?: boolean;
  isSynthetic?: boolean;
  lastProfileAt: string | null;
  friendsCollectedAt: string | null;
  followersCollectedAt: string | null;
  friendsSampleComplete?: boolean;
  followersSampleComplete?: boolean;
}

export interface InteractionRecord {
  sourceId: string;
  targetId: string;
  kind: InteractionKind;
  weight: number;
}

export interface AvatarRecord {
  accountId: string;
  mimeType: string;
  bytes: Uint8Array;
  fetchedAt: string;
}

export interface DatasetRootSummary {
  id: string;
  screenName: string;
  name: string;
  friendsCount: number;
  harvested2HopFriends: number;
  harvested2HopFollowers: number;
}

export interface DatasetSummary {
  datasetVersion: number;
  accountCount: number;
  relationOwnerCount: number;
  totalRelationEdges: number;
  interactionCount: number;
  cachedAvatarCount: number;
  roots: DatasetRootSummary[];
}

export interface ImportResult {
  importedAccounts: number;
  importedRelations: number;
  importedInteractions: number;
  rootAccountId: string | null;
  warnings: string[];
  datasetVersion: number;
}

export interface HarvestEstimateRequest {
  provider: HarvestProvider;
  rootAccountId: string;
  relationType: RelationType;
  sampleLimit: number;
  maxAccountFollows: number;
  includeProfileLookup: boolean;
  forceRefreshDays: number;
  unitCostUsd?: number;
  apifyActorId?: string;
}

export interface HarvestCostEstimate {
  totalFollows: number;
  eligibleAccounts: number;
  skippedMegaAccounts: number;
  skippedCachedAccounts: number;
  accountsNeedingProfiles: number;
  accountsToHarvest: number;
  estimated2HopRecords: number;
  estimatedProfileCostUsd: number;
  estimated2HopCostUsd: number;
  estimatedTotalUsd: number;
  estimatedMinutes: number;
  warnings: string[];
}

export interface HarvestStartRequest extends HarvestEstimateRequest {
  apiKey: string;
  apifyActorId?: string;
  maxBudgetUsd: number;
  confirmSpend: boolean;
}

export type HarvestJobState =
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'budget_stopped'
  | 'failed';

export interface HarvestJobStatus {
  jobId: string;
  provider: HarvestProvider;
  rootAccountId: string;
  relationType: RelationType;
  status: HarvestJobState;
  totalAccounts: number;
  processedAccounts: number;
  skippedCached: number;
  fetchedEdges: number;
  spentUsd: number;
  maxBudgetUsd: number;
  currentScreenName: string | null;
  error: string | null;
  warnings: string[];
  startedAt: string;
  updatedAt: string;
}

export interface HarvestCursorRecord {
  cursor: string | null;
  collectedIds: string[];
}

export interface HarvestStore {
  getAccount(id: string): AccountRecord | null;
  getAccountsByIds(ids: string[]): AccountRecord[];
  upsertAccounts(accounts: Partial<AccountRecord>[]): void;
  getRelationIds(accountId: string, type: RelationType): string[] | null;
  saveRelationIds(
    accountId: string,
    type: RelationType,
    targetIds: string[],
    complete: boolean,
  ): void;
  getHarvestCursor(jobKey: string): HarvestCursorRecord | null;
  saveHarvestCursor(jobKey: string, cursor: string | null, collectedIds: string[]): void;
  clearHarvestCursor(jobKey: string): void;
}

export interface EmbeddingConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
}

export interface GraphBuildRequest {
  rootAccountId: string;
  mode: GraphMode;
  edgeWeighting: EdgeWeighting;
  topN: number;
  maxFriendRank: number;
  maxFriendRatio: number;
  mutualsOnly: boolean;
  embeddingConfig?: EmbeddingConfig;
}

export interface GraphNode {
  id: string;
  screenName: string;
  name: string;
  bio: string;
  followersCount: number;
  friendsCount: number;
  isRoot: boolean;
  isProtected?: boolean;
  isDeleted?: boolean;
  isSuspended?: boolean;
  hasAvatar: boolean;
  avatarUrl: string;
  degree?: number;
  overlapCoverage: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  weight: number;
  rawOverlap: number;
  isMutual: boolean;
  signal: EdgeSignal;
}

export interface GraphStats {
  totalAccountsInScope: number;
  connectedNodes: number;
  isolatedNodes: number;
  edgeCount: number;
  twoHopCoverageRatio: number;
  bioCoverageRatio: number;
  computeMs: number;
}

export interface GraphPayload {
  rootAccountId: string;
  mode: GraphMode;
  edgeWeighting: EdgeWeighting;
  datasetVersion: number;
  cached: boolean;
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats: GraphStats;
  warnings: string[];
}

export interface HealthResponse {
  ok: boolean;
  datasetVersion: number;
  accountCount: number;
  relationCount: number;
}
