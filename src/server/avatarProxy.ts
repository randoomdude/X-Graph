import { ALLOWED_AVATAR_HOSTS, AVATAR_FETCH_TIMEOUT_MS, MAX_AVATAR_BYTES } from '../shared/constants.js';

const allowedHosts = new Set<string>(ALLOWED_AVATAR_HOSTS);

export function validateAvatarUrl(rawUrl: string): URL {
  const authority = /^https:\/\/([^/?#]+)/i.exec(rawUrl)?.[1];
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error('Invalid avatar URL.'); }
  if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname) || url.username || url.password || url.port
    || (authority !== url.hostname && authority !== `${url.hostname}:443`) || /[\\\s\u0000-\u001F\u007F]/.test(rawUrl)) {
    throw new Error('Avatar URL must use an approved HTTPS host.');
  }
  return url;
}

function redirectTarget(location: string, base: URL): URL {
  if (location.startsWith('//')) return validateAvatarUrl(`https:${location}`);
  if (/^[a-z][a-z0-9+.-]*:/i.test(location)) return validateAvatarUrl(location);
  if (/[\\\s\u0000-\u001F\u007F]/.test(location)) throw new Error('Invalid avatar redirect.');
  return validateAvatarUrl(new URL(location, base).href);
}

async function readImage(response: Response, signal: AbortSignal) {
  const mimeType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  const length = Number(response.headers.get('content-length'));
  if (!response.ok || !/^image\/[a-z0-9.+-]+$/.test(mimeType) || /svg|xml|html/.test(mimeType)
    || length > MAX_AVATAR_BYTES || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Avatar response is not a supported image within the size limit.');
  }

  const reader = response.body.getReader();
  const abortRead = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abortRead, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_AVATAR_BYTES) {
        abortRead();
        throw new Error('Avatar exceeds the size limit.');
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', abortRead);
    reader.releaseLock();
  }
  signal.throwIfAborted();
  if (!size) throw new Error('Avatar image is empty.');

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { mimeType, bytes };
}

export async function fetchAvatarSafely(rawUrl: string, fetchFn: typeof fetch = fetch) {
  let url = validateAvatarUrl(rawUrl);
  const controller = new AbortController();
  const { signal } = controller;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Avatar fetch timed out.');
      controller.abort(error);
      reject(error);
    }, AVATAR_FETCH_TIMEOUT_MS);
  });
  async function download() {
    for (let redirects = 0; ; redirects++) {
      signal.throwIfAborted();
      const response = await fetchFn(url, { redirect: 'manual', signal });
      if (signal.aborted) {
        void response.body?.cancel().catch(() => {});
        signal.throwIfAborted();
      }
      if (response.status < 300 || response.status >= 400) return readImage(response, signal);

      void response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');
      if (redirects === 2 || !location) throw new Error('Invalid avatar redirect or redirect limit exceeded.');
      url = redirectTarget(location, url);
    }
  }
  try { return await Promise.race([download(), deadline]); } finally { clearTimeout(timer); }
}

const xmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

function escapeXml(value: string): string {
  return value.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/[&<>"']/g, (char) => xmlEntities[char]);
}

export function generateMonogramAvatarSvg(screenName: string, accountId: string): string {
  const name = screenName.trim().replace(/^@/, '');
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [];
  const [first = '?', second] = words;
  const initials = second ? `${Array.from(first)[0]}${Array.from(second)[0]}` : first;
  const monogram = escapeXml(Array.from(initials.toUpperCase()).slice(0, 2).join(''));
  let hue = 0;
  for (const char of accountId || name.toLowerCase()) hue = (hue * 31 + char.codePointAt(0)!) % 360;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96" role="img">`
    + `<title>${escapeXml(name ? `@${name}` : accountId)}</title>`
    + `<circle cx="48" cy="48" r="48" fill="hsl(${hue}, 46%, 29%)"/>`
    + `<text x="48" y="49" text-anchor="middle" dominant-baseline="central" fill="#fff" font-family="system-ui,sans-serif" font-size="38" font-weight="700">${monogram}</text></svg>`;
}
