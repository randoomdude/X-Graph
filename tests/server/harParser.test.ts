import { describe, expect, it } from 'vitest';
import { parseHarContent } from '../../src/server/importers/harParser.js';

const user = (id: string) => ({
  __typename: 'User', rest_id: id, legacy: {
    screen_name: `person${id}`, name: `Person ${id}`, description: 'Bio', followers_count: 20,
    friends_count: 10, statuses_count: 7, profile_image_url_https: 'https://pbs.twimg.com/example.jpg', protected: false,
  },
});

function timeline(...ids: string[]) {
  return { data: { instructions: [{ type: 'TimelineAddEntries', entries: ids.map((id) => ({
    content: { itemContent: { user_results: { result: user(id) } } },
  })) }] }, unrelated: user('99') };
}

function entry(operation: string, owner: string | undefined, body: object | string, base64 = false) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    request: { url: `https://x.com/i/api/graphql/query/${operation}?variables=${encodeURIComponent(JSON.stringify({ userId: owner }))}` },
    response: { content: { text: base64 ? Buffer.from(text).toString('base64') : text, ...(base64 ? { encoding: 'base64' } : {}) } },
  };
}

describe('parseHarContent', () => {
  it('merges pages by the owner in variables and extracts profiles from recognized GraphQL responses', () => {
    const result = parseHarContent(JSON.stringify({ log: { version: '1.2', entries: [
      entry('Following', '1', timeline('2', '3')),
      entry('Following', '1', timeline('3', '4'), true),
      entry('Following', '7', timeline('8')),
      entry('Followers', '1', timeline('5')),
      entry('UserByScreenName', undefined, { data: { user: { result: user('1') } } }, true),
      entry('HomeTimeline', undefined, '<!DOCTYPE html>'),
      entry('UserTweets', undefined, ''),
      entry('NotXGraphQL', '777', timeline('888')),
    ] } }), { rootAccountId: '1' });
    expect(result.rootAccountId).toBe('1');
    expect(result.relations).toEqual([
      { accountId: '1', type: 'friends', targetIds: ['2', '3', '4'], complete: false },
      { accountId: '7', type: 'friends', targetIds: ['8'], complete: false },
      { accountId: '1', type: 'followers', targetIds: ['5'], complete: false },
    ]);
    expect(result.accounts).toContainEqual({ id: '1', screenName: 'person1', name: 'Person 1', bio: 'Bio',
      followersCount: 20, friendsCount: 10, statusesCount: 7, avatarUrl: 'https://pbs.twimg.com/example.jpg', isProtected: false });
    expect(result.accounts).toContainEqual(expect.objectContaining({ id: '99' }));
    expect(result.accounts).not.toContainEqual(expect.objectContaining({ id: '888' }));
    expect(result.warnings).toEqual([expect.stringContaining('Ignored 2')]);
  });

  it('skips malformed HARs and never substitutes the supplied root for missing request variables', () => {
    expect(parseHarContent('garbage')).toMatchObject({ accounts: [], relations: [], warnings: [expect.stringContaining('log.entries')] });
    const result = parseHarContent(JSON.stringify({ log: { entries: [entry('Followers', undefined, timeline('2'))] } }), { rootAccountId: '1' });
    expect(result.relations).toEqual([]);
    expect(result.warnings).toEqual([expect.stringContaining('variables.userId')]);
    expect(result.accounts).toContainEqual(expect.objectContaining({ id: '2' }));
  });
});
