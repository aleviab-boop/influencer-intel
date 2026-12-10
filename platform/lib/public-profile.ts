// ============================================================
// Account-free Instagram profile scraper.
//
// Replaces the logged-in service-account pool (web_profile_info + feed API via
// the relay) as the PRIMARY source of profile data. Everything here comes from
// Instagram's PUBLIC pages, fetched logged-out through the home-IP og proxy
// (tools/og-relay.mjs, see lib/og-proxy.ts):
//
//   instagram.com/{handle}/   → followers / following / posts, name, bio,
//                               verified, private, profile pic, and the 12 most
//                               recent post ids (the grid)
//   instagram.com/p/{code}/   → per post: likes, comments, date, caption,
//                               thumbnail
//
// No cookies, no accounts, no /api/ endpoints — so nothing can be suspended. The
// one shared risk is the home IP itself, so fetches are capped in concurrency and
// results are cached in `creators` (see scrapePublicProfileCached) so a profile is
// only re-scraped once its cache goes stale.
// ============================================================

import { getBolticClient } from '@influencer-intel/shared/db';
import { decodeEntities, ogFetch, ogImage, ogMeta, pageProfilePic } from './og-proxy';

export interface PublicPost {
  shortcode: string;
  url: string;
  is_video: boolean;
  thumbnail: string | null;
  likes: number;
  comments: number;
  taken_at: number | null; // unix seconds
  caption: string;
  /** false when the post page couldn't be read (likes/comments are unknown, not 0) */
  enriched: boolean;
  /** the post page was requested (even if it failed) — don't retry until the next full scrape */
  tried?: boolean;
  /** the creator hides like counts on this post (date / caption / thumbnail still known) */
  likes_hidden?: boolean;
}

export interface PublicProfile {
  handle: string;
  full_name: string;
  biography: string;
  followers: number;
  following: number;
  posts: number;
  is_verified: boolean;
  is_private: boolean;
  profile_pic_url: string | null;
  grid: PublicPost[];
  /** avg (likes + comments) / followers over enriched posts, as a % (e.g. 2.4) */
  engagement: number | null;
  scraped_at: string;
}

export type ScrapeResult =
  | { status: 'ok'; profile: PublicProfile }
  | { status: 'not_found' } // IG served its generic page: handle doesn't exist / is gone
  | { status: 'unavailable' }; // proxy down, timeout, or an unparseable page — try later

// ---- parsing helpers ------------------------------------------------------------

// IG media pk (big integer) → post shortcode: base64 with IG's URL-safe alphabet.
const IG_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
export function pkToShortcode(pk: string): string {
  let n: bigint;
  try { n = BigInt(pk); } catch { return ''; }
  if (n <= 0n) return '';
  let s = '';
  while (n > 0n) { s = IG_B64[Number(n % 64n)] + s; n /= 64n; }
  return s;
}

// "684M" / "2,990" / "1.2K" → number. IG rounds big counts in og text, so this is
// approximate for large accounts and exact for small ones.
export function parseCountToken(t: string): number {
  const s = t.trim().replace(/,/g, '');
  const m = s.match(/^([\d.]+)\s*([KMB]?)$/i);
  if (!m) return 0;
  let n = parseFloat(m[1] ?? '0');
  const suf = (m[2] || '').toUpperCase();
  if (suf === 'K') n *= 1e3;
  else if (suf === 'M') n *= 1e6;
  else if (suf === 'B') n *= 1e9;
  return Number.isFinite(n) ? Math.round(n) : 0;
}

const jsonString = (body: string, key: string): string | null => {
  const raw = body.match(new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`))?.[1];
  if (raw == null) return null;
  try { return JSON.parse(`"${raw}"`) as string; } catch { return raw; }
};
const jsonBool = (body: string, key: string): boolean =>
  body.match(new RegExp(`"${key}":(true|false)`))?.[1] === 'true';

// The 12 most recent posts, as embedded in the logged-out profile page:
// `…(Carousel|Video|Image)Media","is_timeline_pinned":<bool>,"pk":"<id>"`.
function parseGrid(body: string, limit = 12): Array<{ shortcode: string; is_video: boolean }> {
  const out: Array<{ shortcode: string; is_video: boolean }> = [];
  const seen = new Set<string>();
  const re = /(\w*)Media","is_timeline_pinned":(?:false|true),"pk":"(\d{12,})"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) && out.length < limit) {
    const pk = m[2] ?? '';
    if (!pk || seen.has(pk)) continue;
    seen.add(pk);
    const code = pkToShortcode(pk);
    if (code) out.push({ shortcode: code, is_video: /Video/i.test(m[1] ?? '') });
  }
  return out;
}

/** Parse a logged-out profile page. Exported for tests. */
export function parseProfilePage(handle: string, body: string): ScrapeResult {
  const desc = ogMeta(body, 'og:description');
  const counts = desc?.match(/([\d.,KMB]+)\s+Followers,\s+([\d.,KMB]+)\s+Following,\s+([\d.,KMB]+)\s+Posts/i);
  if (!counts) {
    // IG answers an unknown handle with 200 + its generic "Instagram" shell (no
    // og:description, bare <title>Instagram</title>). Anything else unparseable is
    // treated as transient so we never retire a real creator on a bad read.
    const title = body.match(/<title>([^<]*)<\/title>/)?.[1]?.trim() ?? '';
    return title === 'Instagram' && !body.includes('"profile_pic_url') ? { status: 'not_found' } : { status: 'unavailable' };
  }
  const title = ogMeta(body, 'og:title');
  // og:title = "NASA (@nasa) • Instagram photos and videos" → just the name.
  const full_name = title ? decodeEntities(title).replace(/\s*\(@[^)]+\).*$/, '').replace(/\s*[•·].*$/, '').trim() : '';
  return {
    status: 'ok',
    profile: {
      handle,
      full_name,
      biography: jsonString(body, 'biography') ?? '',
      followers: parseCountToken(counts[1] ?? ''),
      following: parseCountToken(counts[2] ?? ''),
      posts: parseCountToken(counts[3] ?? ''),
      is_verified: jsonBool(body, 'is_verified'),
      is_private: jsonBool(body, 'is_private'),
      profile_pic_url: pageProfilePic(body),
      grid: parseGrid(body).map((g) => ({
        shortcode: g.shortcode,
        url: `https://www.instagram.com/p/${g.shortcode}/`,
        is_video: g.is_video,
        thumbnail: null,
        likes: 0,
        comments: 0,
        taken_at: null,
        caption: '',
        enriched: false,
      })),
      engagement: null,
      scraped_at: new Date().toISOString(),
    },
  };
}

/** Parse a logged-out post page's og: tags. Exported for tests. */
export function parsePostPage(
  body: string,
): (Pick<PublicPost, 'likes' | 'comments' | 'taken_at' | 'caption' | 'thumbnail'> & { counts: boolean }) | null {
  const desc = ogMeta(body, 'og:description');
  if (!desc) return null;
  // "1,003 likes, 23 comments - kabitaskitchen on December 9, 2026: "caption…""
  // When the creator hides like counts, the "N likes, N comments - " prefix is
  // missing but date / caption / thumbnail are still there — keep those.
  const m = desc.match(/([\d.,KMB]+)\s+likes?,\s+([\d.,KMB]+)\s+comments?/i);
  let taken_at: number | null = null;
  const ts = body.match(/"taken_at":(\d{9,11})/)?.[1];
  if (ts) taken_at = Number(ts);
  else {
    const dm = desc?.match(/on ([A-Z][a-z]+ \d{1,2}, \d{4})/);
    const t = dm?.[1] ? Math.floor(Date.parse(dm[1]) / 1000) : NaN;
    if (Number.isFinite(t)) taken_at = t;
  }
  const title = decodeEntities(ogMeta(body, 'og:title') ?? '');
  const cm = title.match(/on Instagram:\s*["“”]?([\s\S]+?)["“”]?\s*$/i);
  return {
    counts: Boolean(m),
    likes: m ? parseCountToken(m[1] ?? '') : 0,
    comments: m ? parseCountToken(m[2] ?? '') : 0,
    taken_at,
    caption: (cm?.[1] ?? '').trim().slice(0, 300),
    thumbnail: ogImage(body),
  };
}

export function engagementPct(followers: number, grid: PublicPost[]): number | null {
  const withEng = grid.filter((p) => p.enriched);
  if (followers <= 0 || withEng.length === 0) return null;
  const avg = withEng.reduce((s, p) => s + p.likes + p.comments, 0) / withEng.length;
  return Math.round((avg / followers) * 1000) / 10;
}

// ---- fetching -------------------------------------------------------------------

export interface ScrapeOptions {
  /** how many grid posts to open for likes/comments (0 = profile page only) */
  posts?: number;
  /** parallel post-page fetches; kept low to be gentle on the home IP */
  concurrency?: number;
  profileTimeoutMs?: number;
  postTimeoutMs?: number;
}

/** Scrape one profile + its post grid from public pages. Never throws. */
export async function scrapePublicProfile(rawHandle: string, opts: ScrapeOptions = {}): Promise<ScrapeResult> {
  const handle = rawHandle.trim().replace(/^@/, '').toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(handle)) return { status: 'not_found' };
  const { posts = 12, concurrency = 3, profileTimeoutMs = 10_000, postTimeoutMs = 8_000 } = opts;

  const body = await ogFetch(`https://www.instagram.com/${encodeURIComponent(handle)}/`, profileTimeoutMs);
  if (!body) return { status: 'unavailable' };
  const parsed = parseProfilePage(handle, body);
  if (parsed.status !== 'ok') return parsed;
  const profile = parsed.profile;

  await enrichPosts(profile.grid.slice(0, Math.max(0, posts)), concurrency, postTimeoutMs);
  profile.engagement = engagementPct(profile.followers, profile.grid);
  return { status: 'ok', profile };
}

// Open each post's public page and fill likes / comments / date / caption /
// thumbnail in place. Posts whose page can't be read stay `enriched: false`.
async function enrichPosts(targets: PublicPost[], concurrency: number, timeoutMs: number): Promise<void> {
  let i = 0;
  const worker = async () => {
    while (i < targets.length) {
      const post = targets[i++]!;
      post.tried = true;
      const page = await ogFetch(post.url, timeoutMs);
      const p = page ? parsePostPage(page) : null;
      if (!p) continue;
      const { counts, ...fields } = p;
      Object.assign(post, fields, { enriched: counts, likes_hidden: !counts });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
}

// ---- DB cache -------------------------------------------------------------------

/** How long a scraped profile is served from the DB before it's re-scraped. */
export const PUBLIC_PROFILE_TTL_MS = 24 * 60 * 60 * 1000;

interface CachedRow {
  display_name: string | null;
  bio: string | null;
  follower_count: string | number | null;
  following_count: string | number | null;
  posts_count: string | number | null;
  is_verified: boolean | null;
  profile_photo_url: string | null;
  engagement_rate: string | number | null;
  recent_posts: unknown;
  last_scraped_at: string | null;
}

function fromCache(handle: string, row: CachedRow): PublicProfile | null {
  if (!Array.isArray(row.recent_posts)) return null;
  const grid: PublicPost[] = [];
  for (const raw of row.recent_posts as Array<Record<string, unknown>>) {
    const shortcode = typeof raw.shortcode === 'string' ? raw.shortcode : '';
    if (!shortcode) continue;
    const likes = Number(raw.likes ?? 0) || 0;
    const comments = Number(raw.comments ?? 0) || 0;
    grid.push({
      shortcode,
      url: `https://www.instagram.com/p/${shortcode}/`,
      is_video: Boolean(raw.is_video),
      thumbnail: typeof raw.thumbnail === 'string' ? raw.thumbnail : null,
      likes,
      comments,
      taken_at: raw.taken_at == null ? null : Number(raw.taken_at),
      caption: typeof raw.caption === 'string' ? raw.caption : '',
      enriched: likes > 0 || comments > 0,
      tried: Boolean(raw.tried) || likes > 0 || comments > 0,
      likes_hidden: Boolean(raw.likes_hidden),
    });
  }
  const followers = Number(row.follower_count ?? 0); // pg returns BIGINT as string
  return {
    handle,
    full_name: row.display_name ?? '',
    biography: row.bio ?? '',
    followers,
    following: Number(row.following_count ?? 0),
    posts: Number(row.posts_count ?? 0),
    is_verified: Boolean(row.is_verified),
    is_private: false,
    profile_pic_url: row.profile_photo_url,
    grid,
    engagement:
      engagementPct(followers, grid) ??
      (row.engagement_rate != null ? Math.round(Number(row.engagement_rate) * 1000) / 10 : null),
    scraped_at: row.last_scraped_at ?? new Date(0).toISOString(),
  };
}

/**
 * Save a scraped profile onto its `creators` row (insert as a `scrape` creator if
 * new). Never writes a zero follower count over a real one, so a degraded read
 * can't wipe good data.
 */
export async function persistPublicProfile(p: PublicProfile): Promise<void> {
  const db = getBolticClient();
  const posts = p.grid.map((g) => ({
    shortcode: g.shortcode,
    thumbnail: g.thumbnail,
    likes: g.likes,
    comments: g.comments,
    is_video: g.is_video,
    taken_at: g.taken_at,
    caption: g.caption,
    tried: Boolean(g.tried || g.enriched),
    likes_hidden: Boolean(g.likes_hidden),
  }));
  const er = p.engagement != null ? p.engagement / 100 : null;
  const existing = await db.query<{ id: string }>(
    `SELECT id FROM creators WHERE platform = 'instagram' AND lower(handle) = lower($1) LIMIT 1`,
    [p.handle],
  );
  if (existing.length > 0) {
    await db.query(
      `UPDATE creators SET
         display_name      = coalesce(nullif($2, ''), display_name),
         bio               = coalesce(nullif($3, ''), bio),
         follower_count    = CASE WHEN $4::bigint > 0 THEN $4::bigint ELSE follower_count END,
         following_count   = CASE WHEN $5::bigint > 0 THEN $5::bigint ELSE following_count END,
         posts_count       = CASE WHEN $6::bigint > 0 THEN $6::bigint ELSE posts_count END,
         is_verified       = $7 OR coalesce(is_verified, false),
         profile_photo_url = coalesce($8, profile_photo_url),
         engagement_rate   = coalesce($9::numeric, engagement_rate),
         recent_posts      = CASE WHEN jsonb_array_length($10::jsonb) > 0 THEN $10::json ELSE recent_posts END,
         recent_posts_cached_at = now(),
         last_scraped_at   = now(),
         updated_at        = now()
       WHERE id = $1`,
      [existing[0]!.id, p.full_name, p.biography, p.followers, p.following, p.posts, p.is_verified, p.profile_pic_url, er, JSON.stringify(posts)],
    );
  } else {
    await db.insert('creators', {
      handle: p.handle,
      platform: 'instagram',
      is_active: true,
      source: 'scrape',
      display_name: p.full_name,
      bio: p.biography,
      follower_count: p.followers,
      following_count: p.following,
      posts_count: p.posts,
      is_verified: p.is_verified,
      profile_photo_url: p.profile_pic_url,
      engagement_rate: er,
      recent_posts: posts,
      recent_posts_cached_at: new Date().toISOString(),
      last_scraped_at: new Date().toISOString(),
    });
  }
}

/**
 * Cache-first lookup: serve the DB copy if it was scraped within `ttlMs`, else
 * scrape the public pages and save the result. `force` skips the cache.
 */
export async function scrapePublicProfileCached(
  rawHandle: string,
  { ttlMs = PUBLIC_PROFILE_TTL_MS, force = false, ...opts }: ScrapeOptions & { ttlMs?: number; force?: boolean } = {},
): Promise<ScrapeResult & { cached?: boolean }> {
  const handle = rawHandle.trim().replace(/^@/, '').toLowerCase();
  if (!force) {
    try {
      const rows = await getBolticClient().query<CachedRow>(
        `SELECT display_name, bio, follower_count, following_count, posts_count, is_verified,
                profile_photo_url, engagement_rate, recent_posts, last_scraped_at
         FROM creators
         WHERE platform = 'instagram' AND lower(handle) = lower($1)
           AND last_scraped_at > now() - ($2::bigint * interval '1 millisecond')
           AND coalesce(follower_count, 0) > 0
         LIMIT 1`,
        [handle, ttlMs],
      );
      const hit = rows[0] ? fromCache(handle, rows[0]) : null;
      if (hit && hit.grid.length > 0) {
        // A lighter caller (e.g. search-row stats, 6 posts) may have cached a grid
        // whose later posts were never opened. If this caller wants more, fetch
        // just the missing post pages instead of serving a half-filled grid.
        const missing = hit.grid.slice(0, opts.posts ?? 12).filter((g) => !g.enriched && !g.tried);
        if (missing.length === 0) return { status: 'ok', profile: hit, cached: true };
        await enrichPosts(missing, opts.concurrency ?? 3, opts.postTimeoutMs ?? 8_000);
        hit.engagement = engagementPct(hit.followers, hit.grid);
        await persistPublicProfile(hit).catch(() => {}); // also records `tried`, so failures aren't refetched
        return { status: 'ok', profile: hit, cached: true };
      }
    } catch {
      /* DB unavailable → scrape live */
    }
  }
  const res = await scrapePublicProfile(handle, opts);
  if (res.status === 'ok' && res.profile.followers > 0) {
    await persistPublicProfile(res.profile).catch(() => {});
  }
  return res;
}
