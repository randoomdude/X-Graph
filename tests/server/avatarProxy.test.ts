import { describe, expect, it, vi } from 'vitest';
import { AVATAR_FETCH_TIMEOUT_MS, MAX_AVATAR_BYTES } from '../../src/shared/constants.js';
import { fetchAvatarSafely, generateMonogramAvatarSvg, validateAvatarUrl } from '../../src/server/avatarProxy.js';

const url = 'https://pbs.twimg.com/profile_images/avatar.png';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBYkAAAAASUVORK5CYII=', 'base64');

describe('avatar proxy', () => {
  it.each([
    'http://pbs.twimg.com/a.png', 'file:///a.png', 'https://127.0.0.1/a.png', 'https://evil.com/a.png',
    'https://pbs.twimg.com.evil.com/a.png', 'https://abc:def@pbs.twimg.com/a.png', 'https://@pbs.twimg.com/a.png',
    'https://pbs.twimg.com:8443/a.png', 'https://pbs.twimg.com./a.png', 'https://%70bs.twimg.com/a.png',
    'https://PBS.TWIMG.COM/a.png', 'https://pbs.twimg.com\\@evil.com/a.png',
  ])('rejects %s', async (badUrl) => {
    const fetchFn = vi.fn<typeof fetch>();
    expect(() => validateAvatarUrl(badUrl)).toThrow();
    await expect(fetchAvatarSafely(badUrl, fetchFn)).rejects.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('accepts allowed HTTPS hosts and two validated redirects without automatic redirects', async () => {
    expect(validateAvatarUrl('https://pbs.twimg.com:443/a.png').origin).toBe('https://pbs.twimg.com');
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/new.png' } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: 'https://abs.twimg.com/image.png' } }))
      .mockResolvedValueOnce(new Response(png, { headers: { 'Content-Type': 'image/png; charset=binary' } }));
    await expect(fetchAvatarSafely(url, fetchFn)).resolves.toEqual({ mimeType: 'image/png', bytes: new Uint8Array(png) });
    expect(fetchFn.mock.calls.map(([location, options]) => [String(location), options?.redirect])).toEqual([
      [url, 'manual'], ['https://pbs.twimg.com/new.png', 'manual'], ['https://abs.twimg.com/image.png', 'manual'],
    ]);
  });

  it('blocks off-host redirects and a third redirect before issuing a follow-up request', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 302, headers: { Location: '//evil.com/a.png' } }));
    await expect(fetchAvatarSafely(url, fetchFn)).rejects.toThrow();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const loop = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 302, headers: { Location: '/loop.png' } }));
    await expect(fetchAvatarSafely(url, loop)).rejects.toThrow(/redirect limit/);
    expect(loop).toHaveBeenCalledTimes(3);
  });

  it.each(['text/html', 'image/svg+xml', 'image/svg', 'application/xml'])('rejects %s', async (type) => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('<svg/>', { headers: { 'Content-Type': type } }));
    await expect(fetchAvatarSafely(url, fetchFn)).rejects.toThrow(/supported image/);
  });

  it('enforces the size limit with and without a content-length header', async () => {
    await expect(fetchAvatarSafely(url, async () => new Response(png, {
      headers: { 'Content-Type': 'image/png', 'Content-Length': String(MAX_AVATAR_BYTES + 1) },
    }))).rejects.toThrow(/size limit/);
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_AVATAR_BYTES));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    await expect(fetchAvatarSafely(url, async () => new Response(body, { headers: { 'Content-Type': 'image/png' } })))
      .rejects.toThrow(/size limit/);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('times out a stalled image body and aborts the fetch', async () => {
    vi.useFakeTimers();
    try {
      const stream = new ReadableStream<Uint8Array>();
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(stream, { headers: { 'Content-Type': 'image/png' } }));
      const result = expect(fetchAvatarSafely(url, fetchFn)).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(AVATAR_FETCH_TIMEOUT_MS);
      await result;
      expect(fetchFn.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('generates a deterministic monogram and escapes XML-sensitive characters in the accessible title', () => {
    const svg = generateMonogramAvatarSvg('<script>"\'&', '123');
    expect(svg).toBe(generateMonogramAvatarSvg('<script>"\'&', '123'));
    expect(svg).toContain('width="96" height="96"');
    expect(svg).toContain('&lt;script&gt;&quot;&apos;&amp;');
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('>SC</text>');
  });
});
