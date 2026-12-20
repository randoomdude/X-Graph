export const CLASSIC_PRESET = {
  topN: 50,
  maxFriendRank: 20,
  maxFriendRatio: 0,
  mutualsOnly: false,
  louvainResolution: 1.0,
  fa2Gravity: 0.1,
  fa2ScalingRatio: 10,
  fa2StrongGravity: true,
  fa2AdjustSizes: true,
} as const;

export const SOCIALDATA_UNIT_USD = 0.0002;
export const SOCIALDATA_RPM = 120;
export const APIFY_DEFAULT_UNIT_USD = 0.0005;
export const APIFY_DEFAULT_ACTOR_ID = 'apidojo~tweet-scraper';

export const DEFAULT_SAMPLE_LIMIT = 200;
export const DEFAULT_MAX_ACCOUNT_FOLLOWS = 100_000;
export const DEFAULT_MAX_BUDGET_USD = 5;
export const DEFAULT_FORCE_REFRESH_DAYS = 30;

export const ALLOWED_AVATAR_HOSTS = ['pbs.twimg.com', 'abs.twimg.com'] as const;
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
export const AVATAR_FETCH_TIMEOUT_MS = 8_000;

export const DEMO_DEFAULT_NODE_COUNT = 800;
export const DEMO_NODE_COUNT_OPTIONS = [600, 1200, 2000] as const;
