import { describe, expect, it } from 'vitest';
import { parseXArchiveFiles } from '../../src/server/importers/xArchiveParser.js';

describe('parseXArchiveFiles', () => {
  it('infers the owner and merges numbered assignments, followers, and profile metadata', () => {
    const result = parseXArchiveFiles([
      { name: 'data/following-part1.js', content: 'window.YTD.following.part1 = [{"following":{"accountId":"3"}},{"following":{"accountId":"2"}}];' },
      { name: 'data/following.js', content: '\uFEFFwindow.YTD.following.part0 = [{"following":{"accountId":"2"}}]' },
      { name: 'data/follower.js', content: 'window.YTD.follower.part0 = [{"follower":{"accountId":"4"}}]' },
      { name: 'data/account.js', content: 'window.YTD.account.part0 = [{"account":{"accountId":"1","username":"owner","accountDisplayName":"Owner"}}]' },
      { name: 'data/profile.js', content: 'window.YTD.profile.part0 = [{"profile":{"description":{"bio":"Owner bio"},"avatarMediaUrl":"https://pbs.twimg.com/owner.png"}}]' },
    ]);
    expect(result.rootAccountId).toBe('1');
    expect(result.accounts).toContainEqual({ id: '1', screenName: 'owner', name: 'Owner', bio: 'Owner bio', avatarUrl: 'https://pbs.twimg.com/owner.png' });
    expect(result.relations).toEqual([
      { accountId: '1', type: 'friends', targetIds: ['2', '3'], complete: true },
      { accountId: '1', type: 'followers', targetIds: ['4'], complete: true },
    ]);
    expect(result.warnings).toEqual([]);
  });

  it('counts tweets and likes without confusing tweet IDs for author IDs', () => {
    const result = parseXArchiveFiles([
      { name: 'tweets.js', content: `window.YTD.tweets.part0 = ${JSON.stringify([
        { tweet: { id_str: '11', in_reply_to_user_id_str: '2', full_text: 'RT @name: hello', entities: { user_mentions: [
          { screen_name: 'name', id_str: '3' }, { id_str: '4' }, { id_str: '4' },
        ] } } },
        { tweet: { id_str: '12', in_reply_to_user_id_str: '2' } },
        { tweet: { id_str: '12', in_reply_to_user_id_str: '2' } },
      ])}` },
      { name: 'like.js', content: 'window.YTD.like.part0 = [{"like":{"tweetId":"99","expandedUrl":"https://twitter.com/i/web/status/99"}},{"like":{"tweetId":"98","url":"https://x.com/i/user/5"}}]' },
    ], { rootAccountId: '1' });
    expect(result.interactions).toEqual([
      { sourceId: '1', targetId: '2', kind: 'reply', weight: 2 },
      { sourceId: '1', targetId: '3', kind: 'retweet', weight: 1 },
      { sourceId: '1', targetId: '3', kind: 'mention', weight: 1 },
      { sourceId: '1', targetId: '4', kind: 'mention', weight: 1 },
      { sourceId: '1', targetId: '5', kind: 'like', weight: 1 },
    ]);
    expect(result.warnings.join(' ')).toMatch(/omit an author ID/);
  });

  it('reads JSON and CSV with quoted fields and merges handle-only rows with known IDs', () => {
    const result = parseXArchiveFiles([
      { name: 'ids.txt.csv', content: '1555555555555555555\r\n@Alias\r\n@OnlyHandle\r\n' },
      { name: 'rows.csv', content: 'username,account_id,display_name,bio\nAlias,3,"Last, First","Line one\nLine ""two"""\n' },
      { name: 'accounts.json', content: '["1555555555555555555", 4, {"id":"5","screen_name":"fifth"}]' },
    ], { rootAccountId: '1', rootScreenName: '@owner' });
    expect(result.relations[0]).toEqual({
      accountId: '1', type: 'friends', targetIds: ['1555555555555555555', '3', '4', '5', '@onlyhandle'], complete: false,
    });
    expect(result.accounts).toContainEqual({ id: '3', screenName: 'Alias', name: 'Last, First', bio: 'Line one\nLine "two"' });
    expect(result.accounts).toContainEqual({ id: '@onlyhandle', screenName: 'OnlyHandle', isSynthetic: true });
  });

  it('discards executable or malformed input and warns about missing archive parts', () => {
    const result = parseXArchiveFiles([
      { name: 'following.js', content: 'window.YTD.following.part0 = [{"following":{"accountId":"2"}}]; throw new Error("executed");' },
      { name: 'following-part1.js', content: 'window.YTD.following.part1 = [{"following":{"accountId":"3"}}]' },
      { name: 'bad.csv', content: '"unclosed quote' },
      { name: 'unknown.txt', content: '2' },
    ], { rootAccountId: '1' });
    expect(result.warnings).toHaveLength(4);
    expect(result.relations[0]).toMatchObject({ targetIds: ['3'], complete: false });
    expect(parseXArchiveFiles([{ name: 'ids.json', content: '["2"]' }])).toMatchObject({
      rootAccountId: null, relations: [], warnings: [expect.stringContaining('root account ID')],
    });
    const globals = globalThis as typeof globalThis & { xArchiveCodeExecuted?: boolean };
    try {
      parseXArchiveFiles([{
        name: 'following.js', content: 'window.YTD.following.part0 = (globalThis.xArchiveCodeExecuted = true, [])',
      }], { rootAccountId: '1' });
      expect(globals.xArchiveCodeExecuted).toBeUndefined();
    } finally {
      delete globals.xArchiveCodeExecuted;
    }
  });
});
