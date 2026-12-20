import type { App } from '../hono.ts';
import { toPublicSite } from '../services/site.ts';
import { sha256Hex } from '../lib/hash.ts';
import { defaultEdgeCache, ifNoneMatchMatches } from '../lib/cache.ts';

const SITE_CACHE_PATH = '/__ee-internal-cache/api/site';
const CACHE_CONTROL = 'public, max-age=0, must-revalidate';

export function registerSiteRoutes(app: App): void {
  app.get('/api/site', async (c) => {
    const ctx = c.get('ctx');
    const settings = await ctx.siteSettings();
    const payload = JSON.stringify({ site: toPublicSite(settings) });

    // The public site payload is small and safe for Cache API storage. The cache
    // key is versioned by the settings row so an admin update is never served stale,
    // even if a cache entry cannot be synchronously deleted at every PoP.
    const cache = defaultEdgeCache();
    const cacheKey = new URL(SITE_CACHE_PATH, c.req.url).toString();
    let body = payload;
    let etag = `"${(await sha256Hex(payload)).slice(0, 32)}"`;
    let cached = false;
    if (cache) {
      try {
        const hit = await cache.match(new Request(cacheKey));
        if (hit && hit.headers.get('x-ee-site-version') === settings.updatedAt) {
          const hitBody = await hit.text();
          const hitEtag = hit.headers.get('etag');
          if (hitBody && hitEtag) {
            body = hitBody;
            etag = hitEtag;
            cached = true;
          }
        }
      } catch {
        /* Cache API is an optimization; fall through to a fresh response. */
      }
    }

    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': CACHE_CONTROL,
      'ETag': etag,
      'X-EE-Site-Version': settings.updatedAt,
    });
    if (ifNoneMatchMatches(c.req.header('if-none-match'), etag)) {
      headers.delete('Content-Type');
      return new Response(null, { status: 304, headers });
    }
    if (cache && !cached) {
      try {
        await cache.put(new Request(cacheKey), new Response(body, { status: 200, headers }));
      } catch {
        /* Best-effort edge cache. */
      }
    }
    return new Response(body, { status: 200, headers });
  });
}
