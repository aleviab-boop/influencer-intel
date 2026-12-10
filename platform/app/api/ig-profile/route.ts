import { NextRequest, NextResponse, after } from 'next/server';
import { extractContact } from '@/lib/live-discovery';
import {
  toPostSample,
  analyzeAuthenticity,
  analyzePosting,
  topHashtags,
  campaignFit,
} from '@/lib/creator-analytics';
import { igFetch } from '@/lib/ig-fetch';
import { scrapePublicProfileCached, type PublicProfile as ScrapedPublicProfile } from '@/lib/public-profile';
import { apifyProfileOrNull } from '@/lib/apify';
import type { ScrapedProfile } from '@/lib/instagram-scraper';
import { getBolticClient } from '@influencer-intel/shared/db';
import { getOpenAIClient } from '@influencer-intel/shared/llm';

export const runtime = 'nodejs';
export const maxDuration = 30; // headroom for the on-the-fly audience estimate

// GET /api/ig-profile?handle=X
//   Powers the profile drawer. HYBRID model:
//   - The browser worker (scraper workspace) DISCOVERS handles and writes basic
//     creator rows during a crawl. It no longer deep-scrapes each creator.
//   - This endpoint fetches the RICH view (followers, recent posts, live ER,
//     reel-forecast inputs) on demand via the COOKIE scraper (igFetch, through a
//     residential relay/proxy so it works from Vercel). That live payload is what
//     the drawer renders, and we persist it back into `creators` so the DB stays
//     warm.
//   - If the live fetch fails (no relay configured, 401/429, network), we fall
//     back to whatever the DB already has (source 'db'). Deep scraping has been
//     removed from the browser worker entirely, so we no longer enqueue a worker
//     refresh here — the cookie scraper IS the deep-scrape path.

const APP_ID = '936619743392459';
const PROFILE_URL = (u: string) =>
  `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(u)}`;

// Node's fetch (undici) auto-adds Sec-Fetch-* headers IG rejects with a "400
// SecFetch Policy violation"; override them to look like a same-origin XHR.
const REQUEST_HEADERS: Record<string, string> = {
  'x-ig-app-id': APP_ID,
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.instagram.com/',
  'X-Requested-With': 'XMLHttpRequest',
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Dest': 'empty',
};

// ---- live cookie fetch (web_profile_info gives profile + recent posts) ------

interface MediaNode {
  shortcode?: string;
  is_video?: boolean;
  taken_at_timestamp?: number;
  display_url?: string;
  thumbnail_src?: string;
  video_view_count?: number;
  edge_liked_by?: { count?: number };
  edge_media_preview_like?: { count?: number };
  edge_media_to_comment?: { count?: number };
  edge_media_to_caption?: { edges?: Array<{ node?: { text?: string } }> };
}
interface LiveUser {
  id?: string;
  username?: string;
  full_name?: string;
  biography?: string;
  category_name?: string;
  is_private?: boolean;
  is_verified?: boolean;
  profile_pic_url_hd?: string;
  profile_pic_url?: string;
  external_url?: string | null;
  business_email?: string | null;
  public_email?: string | null;
  edge_followed_by?: { count?: number };
  edge_follow?: { count?: number };
  edge_owner_to_timeline_media?: { count?: number; edges?: Array<{ node?: MediaNode }> };
  edge_related_profiles?: {
    edges?: Array<{
      node?: {
        username?: string;
        full_name?: string;
        is_verified?: boolean;
        profile_pic_url?: string;
      };
    }>;
  };
}

// Returns the live user when available, plus `notFound` = IG DEFINITIVELY says
// this handle doesn't exist (404, or 200 with a null user). That's distinct from
// a throttle (401/429/network), where the account may well be real — we must NOT
// prune on those. Only a definitive not-found lets us clean up a hallucinated stub.
async function fetchLiveUser(handle: string): Promise<{ user: LiveUser | null; notFound: boolean }> {
  const ctrl = new AbortController();
  // 8s (was 12s): while live scraping is walled this fetch almost always fails,
  // so cap it tighter to fall through to the DB / fallback quickly instead of
  // making the drawer wait. Combined with the relay now honouring this signal,
  // the endpoint can no longer stall to a 504.
  const timer = setTimeout(() => ctrl.abort(), 8_000);
  try {
    const res = await igFetch(PROFILE_URL(handle), {
      headers: REQUEST_HEADERS,
      signal: ctrl.signal,
    });
    if (res.status === 404) return { user: null, notFound: true }; // confirmed gone
    if (!res.ok) return { user: null, notFound: false }; // 401 (no cookie) / 429 → throttle, keep
    const json = (await res.json()) as { data?: { user?: LiveUser } };
    const user = json?.data?.user ?? null;
    return { user, notFound: user == null }; // 200 but no user → also confirmed gone
  } catch {
    return { user: null, notFound: false }; // network error / abort / relay down → throttle, keep
  } finally {
    clearTimeout(timer);
  }
}

// ---- free public (og:) fallback --------------------------------------------
// Instagram embeds follower/following/post counts + name + profile pic in og:
// meta tags for social-crawler user-agents (the link-preview path used by FB/
// Twitter). That is a DIFFERENT endpoint from the rate-limited web_profile_info
// API, so it keeps returning data from an IP that's throttled on the API — with
// no login/cookie. It only carries the top-line numbers (no post grid / live ER),
// so we use it to fill the drawer's headline stats when the live scrape is blocked.
// One recent post discovered from the logged-out profile page. IG embeds each
// recent media as an object carrying a numeric `pk` (→ shortcode) even in the
// crawler view — so we can list a creator's recent shortcodes for FREE, with no
// login and without touching the throttled feed API. Engagement isn't in this
// payload (IG hides it logged-out), so callers top each post up via the per-post
// og: path.
interface PublicGridPost {
  shortcode: string;
  is_video: boolean;
  thumbnail: string | null;
}
interface PublicProfile {
  full_name: string;
  followers: number;
  following: number;
  posts: number;
  profile_pic_url: string | null;
  grid: PublicGridPost[];
}

// IG media pk (a big integer) → post shortcode. IG derives the shortcode by
// base64-encoding the pk with this URL-safe alphabet, so the map is exact and
// reversible. e.g. 3982925818644395585 → "DdGMe37B_ZB".
const IG_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function pkToShortcode(pk: string): string {
  let n: bigint;
  try { n = BigInt(pk); } catch { return ''; }
  if (n <= 0n) return '';
  let s = '';
  while (n > 0n) { s = IG_B64[Number(n % 64n)] + s; n /= 64n; }
  return s;
}

// Extract the recent-media grid from the logged-out profile HTML. Each recent
// post shows up as `…Media","is_timeline_pinned":<bool>,"pk":"<id>"`. We convert
// the pk to a shortcode and infer video-ness from the media-type token. Capped so
// a runaway match can never blow up the parse.
function parsePublicGrid(body: string, limit = 12): PublicGridPost[] {
  const out: PublicGridPost[] = [];
  const seen = new Set<string>();
  const re = /(\w*)Media","is_timeline_pinned":(?:false|true),"pk":"(\d{12,})"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) && out.length < limit) {
    const pk = m[2] ?? '';
    if (!pk || seen.has(pk)) continue;
    seen.add(pk);
    const code = pkToShortcode(pk);
    if (!code) continue;
    out.push({ shortcode: code, is_video: /Video/i.test(m[1] ?? ''), thumbnail: null });
  }
  return out;
}

// "104M" / "2,990" / "1.2K" / "680B" → number. IG rounds large counts in og text,
// so this is approximate for big accounts and exact for small ones.
function parseCountToken(t: string): number {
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

const decodeEntities = (s: string) =>
  s
    // numeric entities first: &#x1f525; (emoji), &#x2019; (curly '), &#x2013; (–), &#064; (@) …
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return _; } })
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return _; } })
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&'); // amp LAST so we never double-decode

// Fetches the public profile page with a crawler UA and parses the og: tags.
// Goes through the home-IP og proxy on the server (IG blanks the og: payload for
// data-center IPs), or direct when running locally. Cookieless + page-only, so it
// never touches the throttled API. Returns null on any failure so callers cleanly
// fall through to the DB row.
// Social-crawler UA that makes IG serve the link-preview og: tags (not the JS app
// shell). Shared by the profile and per-post fetchers.
const CRAWLER_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const ogMeta = (body: string, prop: string): string | null =>
  body.match(new RegExp(`<meta property="${prop}" content="([^"]+)"`))?.[1] ?? null;

// og:image URLs come HTML-encoded (`&amp;` between query params). Left as-is they
// corrupt the CDN signature (`oh`/`oe`) and every thumbnail 403s in the browser.
// Decode the entities so the image actually loads. (Percent-encoding is left
// untouched — decodeEntities only maps HTML entities, not %XX.)
const ogImage = (body: string): string | null => {
  const u = ogMeta(body, 'og:image');
  return u ? decodeEntities(u) : null;
};

// The og: crawler payload is served to residential IPs but NOT to Vercel's
// data-center IPs (verified: works locally, returns blank on prod). So on the
// server we route the og: page fetch through a tiny home-IP proxy (tools/
// og-relay.mjs) whose URL lives in system_config.og_proxy_url — SEPARATE from
// the throttle-prone `relay_url`. That proxy ONLY ever fetches profile/post
// PAGES with the crawler UA (no cookies, no /api/ endpoint), so it can never
// touch the rate-limited web_profile_info or burn an account. Cached ~60s so
// this adds at most ~1 DB read/min. Env IG_OG_RELAY is a static fallback.
const OG_RELAY_KEY = process.env.IG_OG_RELAY_KEY?.trim() ?? '';
let ogProxyCache: { at: number; url: string | undefined } | null = null;
async function ogProxyUrl(): Promise<string | undefined> {
  if (ogProxyCache && Date.now() - ogProxyCache.at < 60_000) return ogProxyCache.url;
  let url = process.env.IG_OG_RELAY?.trim() || undefined;
  try {
    const rows = await getBolticClient().query<{ value: string | null }>(
      `SELECT value FROM system_config WHERE key = 'og_proxy_url'`,
    );
    const dbUrl = rows[0]?.value?.trim();
    if (dbUrl) url = dbUrl; // DB wins (self-updates when the tunnel churns)
  } catch {
    /* DB down → keep env fallback */
  }
  ogProxyCache = { at: Date.now(), url };
  return url;
}

// Fetch an Instagram profile/post PAGE for its og: tags. Goes through the home-IP
// og proxy when configured (so it works from Vercel), else direct (works locally).
// Returns the HTML body on a 2xx, or null on any failure/non-2xx.
async function ogFetch(igUrl: string, timeoutMs: number): Promise<string | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const proxy = await ogProxyUrl();
    let res: Response;
    if (proxy) {
      res = await fetch(proxy, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'ngrok-skip-browser-warning': 'true',
          ...(OG_RELAY_KEY ? { 'x-relay-key': OG_RELAY_KEY } : {}),
        },
        body: JSON.stringify({ url: igUrl }),
        signal: ctrl.signal,
      });
    } else {
      res = await fetch(igUrl, { headers: { 'User-Agent': CRAWLER_UA, Accept: 'text/html' }, signal: ctrl.signal });
    }
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPublicProfile(handle: string): Promise<PublicProfile | null> {
  try {
    const body = await ogFetch(`https://www.instagram.com/${encodeURIComponent(handle)}/`, 10_000);
    if (!body) return null;
    const desc = ogMeta(body, 'og:description');
    if (!desc) return null;
    const m = desc.match(/([\d.,KMB]+)\s+Followers,\s+([\d.,KMB]+)\s+Following,\s+([\d.,KMB]+)\s+Posts/i);
    if (!m) return null;
    const title = ogMeta(body, 'og:title');
    // og:title = "NASA (@nasa) • Instagram photos and videos" → keep just the name.
    const full_name = title ? decodeEntities(title).replace(/\s*\(@[^)]+\).*$/, '').replace(/\s*[•·].*$/, '').trim() : '';
    return {
      full_name,
      followers: parseCountToken(m[1] ?? ''),
      following: parseCountToken(m[2] ?? ''),
      posts: parseCountToken(m[3] ?? ''),
      profile_pic_url: ogImage(body),
      grid: parsePublicGrid(body), // recent shortcodes from the SAME page fetch
    };
  } catch {
    return null;
  }
}

// Free per-post refresh: IG's post page (instagram.com/p/{code}/) exposes fresh
// likes/comments + a live thumbnail in its og: tags to the crawler UA — the same
// un-throttled path as the profile fetch. Used to top up the DB's stored grid
// during a throttle so engagement + thumbnails aren't stale/expired. Returns null
// on any failure so the stored values are kept.
interface PublicPost {
  likes: number;
  comments: number;
  thumbnail: string | null;
  caption: string;
  taken_at: number | null;
}
async function fetchPublicPost(shortcode: string): Promise<PublicPost | null> {
  const body = await ogFetch(`https://www.instagram.com/p/${encodeURIComponent(shortcode)}/`, 8_000);
  if (!body) return null;
  const desc = ogMeta(body, 'og:description');
  const m = desc?.match(/([\d.,KMB]+)\s+likes?,\s+([\d.,KMB]+)\s+comments?/i) ?? null;
  // og:description tail = "… - handle on September 9, 2026: \"caption…\"" — pull
  // the post date out of it. og:title = "Name on Instagram: \"caption…\"".
  let taken_at: number | null = null;
  const dm = desc?.match(/on ([A-Z][a-z]+ \d{1,2}, \d{4})/) ?? null;
  if (dm?.[1]) {
    const t = Math.floor(Date.parse(dm[1]) / 1000);
    if (Number.isFinite(t)) taken_at = t;
  }
  const title = ogMeta(body, 'og:title') ?? '';
  // og:title = `Name on Instagram: "caption…"`. Caption can be multi-line, so match
  // across newlines ([\s\S]) and strip the surrounding straight/curly quotes.
  const cm = decodeEntities(title).match(/on Instagram:\s*["\u201c\u201d]?([\s\S]+?)["\u201c\u201d]?\s*$/i);
  const caption = cm?.[1] ? cm[1].trim() : '';
  return {
    likes: m ? parseCountToken(m[1] ?? '') : 0,
    comments: m ? parseCountToken(m[2] ?? '') : 0,
    thumbnail: ogImage(body),
    caption,
    taken_at,
  };
}

// Refresh a batch of stored posts' engagement + thumbnails via the free post-page
// og: path, with a small concurrency cap so we don't fan out a huge burst. Only
// the shortcodes we already hold are fetched (no discovery). Mutates a shallow
// copy and returns the refreshed list; posts that fail keep their stored values.
async function refreshPostsViaOg<T extends { shortcode: string; likes: number; comments: number; thumbnail: string | null; caption?: string; taken_at?: number | null }>(
  posts: T[],
  limit = 12,
): Promise<T[]> {
  const targets = posts.slice(0, limit).filter((p) => p.shortcode);
  const CONCURRENCY = 4;
  const out = posts.map((p) => ({ ...p }));
  const byCode = new Map(out.map((p) => [p.shortcode, p]));
  let i = 0;
  async function worker() {
    while (i < targets.length) {
      const t = targets[i++]!;
      const fresh = await fetchPublicPost(t.shortcode);
      if (!fresh) continue;
      const row = byCode.get(t.shortcode);
      if (!row) continue;
      if (fresh.likes > 0) row.likes = fresh.likes;
      if (fresh.comments > 0) row.comments = fresh.comments;
      if (fresh.thumbnail) row.thumbnail = fresh.thumbnail;
      if (fresh.caption && (!row.caption || row.caption.trim() === '')) row.caption = fresh.caption;
      if (fresh.taken_at && (row.taken_at == null)) row.taken_at = fresh.taken_at;
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
  return out;
}

// A stub we couldn't verify at discovery time just came back DEFINITIVELY 404 on
// enrichment → it was an AI hallucination. Soft-delete it (is_active = false) so
// it drops out of search, but ONLY if it's a sparse, never-enriched scrape stub.
// A real creator (has reach, was scraped before, richer data, or is curated) is
// never touched — a transient 404 on them shouldn't wipe them.
async function pruneHallucinatedStub(handle: string): Promise<void> {
  try {
    await getBolticClient().query(
      `UPDATE creators SET is_active = false
       WHERE platform = 'instagram' AND lower(handle) = lower($1)
         AND is_active = true
         AND source = 'scrape'                    -- never curated / imported / icmp
         AND last_scraped_at IS NULL              -- never successfully enriched
         AND coalesce(follower_count, 0) = 0      -- no real reach on record
         AND coalesce(data_completeness, 0) <= 3  -- a sparse stub, not a full row`,
      [handle],
    );
  } catch {
    /* best-effort cleanup — never break the request */
  }
}

function captionOf(node: MediaNode): string {
  return node.edge_media_to_caption?.edges?.[0]?.node?.text ?? '';
}

// Coerce a loosely-typed stored value (number, or a NUMERIC/BIGINT string from
// pg, or undefined) into a finite number. Post engagement is sometimes persisted
// as a string, which silently reads as 0 under a `typeof === 'number'` check.
function coerceNum(v: unknown): number {
  const x = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(x) ? x : 0;
}

// ---- audience demographics --------------------------------------------------
// The drawer's "Audience demographics" panel. Reconciles the TWO shapes stored
// in creators.audience_demographics (a `json` column):
//   • vision_inference   → gender {male, female, other}          (confidence med)
//   • inferred_scraping   → gender {male_pct, female_pct, other_pct} (conf low)
// Both also carry age_bands, top_cities[{city,pct}], top_languages[{lang,pct}],
// country_india_pct, confidence, sample_size, source. We normalize to ONE shape
// so the UI renders identically, and drop rows that came back empty (failed
// scrapes with sample_size 0 and all-null values) → the panel simply hides.
export interface AudienceDemographics {
  available: boolean;
  source: string | null;
  confidence: string | null;
  sample_size: number | null;
  gender: { female: number; male: number; other: number } | null;
  age_bands: { label: string; pct: number }[];
  top_cities: { city: string; pct: number }[];
  top_languages: { lang: string; pct: number }[];
  country_india_pct: number | null;
}

function numOrNull(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

const AGE_LABELS: Record<string, string> = {
  '13_17': '13–17', '18_24': '18–24', '25_34': '25–34', '35_44': '35–44', '45_64': '45–64', '65_plus': '65+',
};

function normalizeDemographics(raw: unknown): AudienceDemographics | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const g = (d.gender ?? {}) as Record<string, unknown>;

  const female = numOrNull(g.female ?? g.female_pct);
  const male = numOrNull(g.male ?? g.male_pct);
  const other = numOrNull(g.other ?? g.other_pct);
  const gender = female != null || male != null
    ? { female: female ?? 0, male: male ?? 0, other: other ?? 0 }
    : null;

  const ageRaw = (d.age_bands ?? {}) as Record<string, unknown>;
  const age_bands = Object.entries(ageRaw)
    .map(([k, v]) => ({ label: AGE_LABELS[k] ?? k.replace(/_/g, '–'), pct: numOrNull(v) ?? 0 }))
    .filter((a) => a.pct > 0);

  const top_cities = Array.isArray(d.top_cities)
    ? (d.top_cities as Array<Record<string, unknown>>)
        .map((c) => ({ city: String(c.city ?? c.name ?? '').trim(), pct: numOrNull(c.pct ?? c.share_pct) ?? 0 }))
        .filter((c) => c.city && c.pct > 0)
        .slice(0, 6)
    : [];

  const top_languages = Array.isArray(d.top_languages)
    ? (d.top_languages as Array<Record<string, unknown>>)
        .map((l) => ({ lang: String(l.lang ?? l.name ?? '').trim(), pct: numOrNull(l.pct) ?? 0 }))
        .filter((l) => l.lang && l.pct > 0)
        .slice(0, 5)
    : [];

  const country_india_pct = numOrNull(d.country_india_pct);
  const sample_size = numOrNull(d.sample_size);

  // Hide rows that carry no real signal (failed/empty scrapes).
  if (!gender && top_cities.length === 0 && age_bands.length === 0) return null;

  return {
    available: true,
    source: typeof d.source === 'string' ? d.source : null,
    confidence: typeof d.confidence === 'string' ? d.confidence : null,
    sample_size,
    gender,
    age_bands,
    top_cities,
    top_languages,
    country_india_pct,
  };
}

// One indexed lookup by handle → normalized demographics (or null). Best-effort:
// a demographics hiccup must never break the drawer.
async function loadDemographics(handle: string): Promise<AudienceDemographics | null> {
  try {
    const rows = await getBolticClient().query<{ audience_demographics: unknown }>(
      `SELECT audience_demographics FROM creators
       WHERE platform = 'instagram' AND lower(handle) = lower($1) LIMIT 1`,
      [handle],
    );
    return normalizeDemographics(rows[0]?.audience_demographics ?? null);
  } catch {
    return null;
  }
}

// Cache an on-the-fly estimate back onto the creator row so the next open is
// instant and other surfaces (search, media kit) benefit. Guarded to NULL so an
// estimate NEVER clobbers a real vision/follower-sampled blob. No-op for a brand
// -new handle with no row yet — a later open persists it once the row exists.
async function persistDemographics(handle: string, blob: Record<string, unknown>): Promise<void> {
  try {
    await getBolticClient().query(
      `UPDATE creators SET audience_demographics = $1::json
       WHERE platform = 'instagram' AND lower(handle) = lower($2)
         AND audience_demographics IS NULL`,
      [JSON.stringify(blob), handle],
    );
  } catch {
    /* best-effort cache write */
  }
}

// The "mandatory demographics" path. If the DB already has a demographics blob
// (real follower-sampled or a prior estimate), use it. Otherwise ESTIMATE from
// the creator's own content (bio + niche + captions) via gpt-4o-mini — so EVERY
// profile opened shows an audience read, even a brand-new handle never saved.
// Content estimates are labelled source:'content_inference' + low/medium
// confidence so the UI badges them honestly. Never throws.
async function resolveDemographics(
  handle: string,
  existing: AudienceDemographics | null,
  content: {
    display_name?: string | null;
    bio?: string | null;
    category?: string | null;
    follower_count?: number | null;
    captions?: string[];
  },
): Promise<AudienceDemographics | null> {
  if (existing) return existing;
  const captions = (content.captions ?? []).filter((c) => (c ?? '').trim().length >= 4);
  const hasSignal = (content.bio ?? '').trim().length > 0 || captions.length > 0;
  if (!hasSignal) return null; // nothing to estimate from → hide rather than hallucinate
  try {
    const blob = await getOpenAIClient().inferAudienceFromContent({
      handle,
      display_name: content.display_name ?? null,
      bio: content.bio ?? null,
      category: content.category ?? null,
      follower_count: content.follower_count ?? null,
      captions,
    });
    if (!blob) return null;
    const normalized = normalizeDemographics(blob);
    if (normalized) after(() => persistDemographics(handle, blob));
    return normalized;
  } catch {
    return null;
  }
}

// ---- creator location ("Based in …") --------------------------------------
// Where the CREATOR is based — distinct from audience demographics. IG exposes
// no city field, so we use whatever the DB already knows, else infer it from the
// creator's own content signals (bio, captions, country-coded brand handles).
export interface CreatorLocation {
  country: string | null;
  country_code: string | null;
  city: string | null;
  confidence: 'low' | 'medium' | 'high' | null;
  source: 'stored' | 'content_inference';
  evidence: string[];
}

// Read the stored home-location columns (best-effort). Returns null when the
// creator has no row or no location on record → the caller then infers.
async function loadStoredLocation(handle: string): Promise<CreatorLocation | null> {
  try {
    const rows = await getBolticClient().query<{
      primary_city: string | null;
      primary_state: string | null;
      region: string | null;
    }>(
      `SELECT primary_city, primary_state, region FROM creators
       WHERE platform = 'instagram' AND lower(handle) = lower($1) LIMIT 1`,
      [handle],
    );
    const r = rows[0];
    if (!r) return null;
    const city = (r.primary_city ?? '').trim() || null;
    const region = (r.region ?? r.primary_state ?? '').trim() || null;
    if (!city && !region) return null; // nothing stored → infer instead
    return {
      country: region,
      country_code: null,
      city,
      confidence: 'high',
      source: 'stored',
      evidence: [],
    };
  } catch {
    return null;
  }
}

// Cache an inferred location back onto the creator row so the next open is
// instant. Only fills columns that are currently empty (never clobbers a
// human/curated value) and only writes a country/city we're reasonably sure of.
async function persistCreatorLocation(handle: string, loc: CreatorLocation): Promise<void> {
  if (loc.source !== 'content_inference' || loc.confidence === 'low') return;
  try {
    const db = getBolticClient();
    const isIndian = loc.country_code === 'IN' || /india/i.test(loc.country ?? '');
    await db.query(
      `UPDATE creators
          SET primary_city = COALESCE(NULLIF(primary_city, ''), $2),
              region       = COALESCE(NULLIF(region, ''), $3),
              is_indian    = $4
        WHERE platform = 'instagram' AND lower(handle) = lower($1)
          AND (primary_city IS NULL OR primary_city = '' OR region IS NULL OR region = '')`,
      [handle, loc.city ?? '', loc.country ?? '', isIndian],
    );
  } catch {
    /* best-effort cache write */
  }
}

// The "Based in …" resolver. Stored columns win; otherwise infer from the
// creator's own bio + captions + country-coded brand handles. Never throws.
async function resolveCreatorLocation(
  handle: string,
  stored: CreatorLocation | null,
  content: {
    display_name?: string | null;
    bio?: string | null;
    captions?: string[];
    brand_handles?: string[];
    external_url?: string | null;
  },
): Promise<CreatorLocation | null> {
  if (stored) return stored;
  try {
    const inferred = await getOpenAIClient().inferCreatorLocation({
      handle,
      display_name: content.display_name ?? null,
      bio: content.bio ?? null,
      captions: content.captions ?? [],
      brand_handles: content.brand_handles ?? [],
      external_url: content.external_url ?? null,
    });
    if (!inferred) return null;
    const loc: CreatorLocation = {
      country: inferred.country,
      country_code: inferred.country_code,
      city: inferred.city,
      confidence: inferred.confidence,
      source: 'content_inference',
      evidence: inferred.evidence,
    };
    after(() => persistCreatorLocation(handle, loc));
    return loc;
  } catch {
    return null;
  }
}

interface RecentPost {
  shortcode: string;
  thumbnail: string | null;
  likes: number;
  comments: number;
  is_video: boolean;
  taken_at: number | null;
  caption: string;
  likes_hidden?: boolean;
}

// Compute the deterministic analytics block the drawer renders — authenticity /
// fake-engagement, posting behaviour, top hashtags and a campaign-fit score — all
// from the raw recent posts we already fetched. Shared by the DB, live and Apify
// response paths so every drawer shows the same panels. nicheMatch is null here
// (a per-profile view has no brief), so campaign fit weights ER + reach +
// authenticity and treats niche as neutral.
function buildAnalytics(followers: number, recent: RecentPost[]) {
  // Hidden-like posts read as 0 likes; analysing them would understate ER and
  // flag a healthy creator as suspicious. Use only posts with visible counts.
  const samples = recent.filter((p) => !p.likes_hidden).map(toPostSample);
  const authenticity = analyzeAuthenticity(followers, samples);
  return {
    authenticity,
    posting: analyzePosting(samples),
    hashtags: topHashtags(samples),
    campaign_fit: campaignFit({
      followers,
      er: authenticity.er,
      nicheMatch: null,
      authenticityScore: authenticity.score,
    }),
  };
}

interface FeedItem {
  code?: string;
  media_type?: number; // 1 image, 2 video, 8 carousel
  taken_at?: number;
  like_count?: number;
  comment_count?: number;
  caption?: { text?: string } | null;
  image_versions2?: { candidates?: Array<{ url?: string }> };
  carousel_media?: Array<{ image_versions2?: { candidates?: Array<{ url?: string }> } }>;
}

// web_profile_info frequently returns the profile but an EMPTY posts array once a
// session is warmed/used — so when we get no post edges we pull them from the
// user-feed endpoint, which reliably returns the recent posts (likes, comments,
// thumbnails) for the reel forecast + posts grid.
async function fetchUserFeed(userId: string): Promise<RecentPost[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12_000);
  try {
    const res = await igFetch(
      `https://www.instagram.com/api/v1/feed/user/${encodeURIComponent(userId)}/?count=12`,
      { headers: REQUEST_HEADERS, signal: ctrl.signal },
    );
    if (!res.ok) return [];
    const j = (await res.json()) as { items?: FeedItem[] };
    return (j?.items ?? []).map((it) => {
      const cands = it.image_versions2?.candidates ?? it.carousel_media?.[0]?.image_versions2?.candidates ?? [];
      return {
        shortcode: it.code ?? '',
        thumbnail: cands[cands.length - 1]?.url ?? cands[0]?.url ?? null,
        likes: typeof it.like_count === 'number' ? it.like_count : 0,
        comments: typeof it.comment_count === 'number' ? it.comment_count : 0,
        is_video: it.media_type === 2,
        taken_at: typeof it.taken_at === 'number' ? it.taken_at : null,
        caption: (it.caption?.text ?? '').slice(0, 200),
      };
    });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

// Persist a live payload so the DB stays warm and the Lander's DB search can
// surface this creator later. Best-effort: never let a persist error break the
// drawer. We only UPDATE rows that already exist (discovery inserts the shell);
// for a brand-new handle we insert a minimal row with a CHECK-valid source.
async function persistLive(handle: string, u: LiveUser, er: number | null, geoPosts: unknown[]) {
  const db = getBolticClient();
  const patch: Record<string, unknown> = {
    display_name: u.full_name ?? '',
    bio: u.biography ?? '',
    follower_count: u.edge_followed_by?.count ?? 0,
    following_count: u.edge_follow?.count ?? 0,
    posts_count: u.edge_owner_to_timeline_media?.count ?? 0,
    is_verified: Boolean(u.is_verified),
    profile_photo_url: u.profile_pic_url_hd ?? u.profile_pic_url ?? null,
    engagement_rate: er != null ? er / 100 : null,
    raw_metadata: { geo: { posts: geoPosts } },
    last_scraped_at: new Date().toISOString(),
  };
  try {
    const rows = await db.query(
      `SELECT 1 FROM creators WHERE platform = 'instagram' AND lower(handle) = lower($1) LIMIT 1`,
      [handle],
    );
    if (rows.length > 0) {
      await db.update('creators', { handle, platform: 'instagram' }, patch);
    } else {
      await db.insert('creators', {
        handle,
        platform: 'instagram',
        is_active: true,
        source: 'scrape',
        ...patch,
      });
    }
  } catch {
    /* ignore — persistence is a nice-to-have, not required for the drawer */
  }
}

// Worker-discovered "similar" creators from the DB (same niche, nearby reach),
// used when the live payload has no related profiles.
interface RelatedRow {
  handle: string;
  display_name: string | null;
  is_verified: boolean | null;
  profile_photo_url: string | null;
}
async function dbRelated(handle: string, niche: string, followers: number) {
  if (!niche) return [];
  try {
    const rows = await getBolticClient().query<RelatedRow>(
      `SELECT handle, display_name, is_verified, profile_photo_url
       FROM creators
       WHERE platform = 'instagram' AND is_active = true
         AND lower(handle) <> lower($1)
         AND lower(coalesce(primary_category, niche, '')) = lower($2)
       ORDER BY abs(coalesce(follower_count, 0) - $3) ASC
       LIMIT 8`,
      [handle, niche, followers],
    );
    return rows
      .map((r) => ({
        handle: r.handle,
        full_name: r.display_name ?? '',
        is_verified: Boolean(r.is_verified),
        profile_pic_url: r.profile_photo_url ?? null,
      }))
      .filter((r) => r.handle);
  } catch {
    return [];
  }
}

// ---- DB fallback (what the worker discovered / a previous live persist) ------

// Cache freshness for the enriched recent-posts grid. Opening a drawer live-
// enriches up to 12 posts (~13 proxy fetches through the home-IP og proxy); we
// persist the enriched grid so repeat opens read straight from the DB instead of
// re-hammering the proxy. Engagement moves slowly, so a few hours is a safe
// staleness window; the "Refresh live" button (force=1) bypasses it on demand.
const RECENT_POSTS_TTL_MS = 6 * 60 * 60 * 1000;

// Write the freshly-enriched grid back to creators.recent_posts in the CLEAN
// shape (already round-trip readable by dbProfile below) and stamp
// recent_posts_cached_at, so the next open can skip the live enrichment.
// Best-effort — never throws, returns a promise the caller can hand to after().
function persistRecentPostsCache(
  handle: string,
  recent: Array<{ shortcode: string; thumbnail: string | null; likes: number; comments: number; is_video: boolean; taken_at: number | null; caption?: string }>,
  followers = 0,
): Promise<void> {
  const usable = recent.filter((p) => p.shortcode && (p.likes > 0 || p.comments > 0 || p.thumbnail));
  if (usable.length === 0) return Promise.resolve(); // nothing worth caching
  const payload = usable.map((p) => ({
    shortcode: p.shortcode,
    thumbnail: p.thumbnail,
    likes: p.likes,
    comments: p.comments,
    is_video: p.is_video,
    taken_at: p.taken_at,
    caption: p.caption ?? '',
  }));
  // Persist a real engagement_rate alongside the posts. Many rows have posts but a
  // NULL engagement_rate (this enrichment writes posts; the feed-derived rollup is
  // separate), so the discovery rows fell back to a read-time SQL compute or showed
  // "—". Store the ratio (avg per-post likes+comments / followers) here so it's
  // durable + sortable everywhere. COALESCE means we only FILL a NULL — never
  // downgrade an existing feed-derived value.
  const withEng = usable.filter((p) => p.likes > 0 || p.comments > 0);
  const erRatio =
    followers > 0 && withEng.length > 0
      ? withEng.reduce((s, p) => s + p.likes + p.comments, 0) / withEng.length / followers
      : null;
  return getBolticClient()
    .query(
      `UPDATE creators SET recent_posts = $2::json, recent_posts_cached_at = now(),
              engagement_rate = COALESCE(engagement_rate, $3::numeric), updated_at = now()
       WHERE platform = 'instagram' AND lower(handle) = lower($1)`,
      [handle, JSON.stringify(payload), erRatio],
    )
    .then(() => {})
    .catch(() => {});
}

async function dbProfile(handle: string, demographics: AudienceDemographics | null, pub: PublicProfile | null = null, force = false) {
  let rows: Record<string, unknown>[] = [];
  try {
    rows = await getBolticClient().query<Record<string, unknown>>(
      `SELECT handle, display_name, bio, primary_category, niche, follower_count,
              following_count, posts_count, engagement_rate, profile_photo_url,
              profile_url, is_verified, primary_city, raw_metadata, recent_posts,
              recent_posts_cached_at, last_scraped_at
       FROM creators WHERE platform = 'instagram' AND lower(handle) = lower($1) LIMIT 1`,
      [handle],
    );
  } catch {
    rows = [];
  }

  const c = rows[0];

  // Not in the DB and the live cookie fetch already failed (relay/proxy down or
  // IG throttled). If the free public (og:) path returned headline stats, serve
  // those — a real drawer with followers/following/posts + name + pic — instead of
  // an empty shell. Otherwise return the empty 'pending' shell for a manual retry.
  if (!c) {
    if (pub) {
      // Discover the recent grid from the public page and top up engagement via
      // the free per-post og: path — so a creator we've never scraped still gets a
      // real post grid + live ER, not just headline numbers.
      let recent = pub.grid.map((g) => ({
        shortcode: g.shortcode,
        thumbnail: g.thumbnail,
        likes: 0,
        comments: 0,
        is_video: g.is_video,
        taken_at: null as number | null,
        caption: '',
      }));
      let pubEr: number | null = null;
      if (recent.length > 0) {
        recent = await refreshPostsViaOg(recent);
        if (pub.followers > 0) {
          const withEng = recent.filter((p) => p.likes > 0 || p.comments > 0);
          if (withEng.length > 0) {
            const avg = withEng.reduce((s, p) => s + p.likes + p.comments, 0) / withEng.length;
            pubEr = Math.round((avg / pub.followers) * 1000) / 10;
          }
        }
      }
      return NextResponse.json({
        handle,
        full_name: pub.full_name,
        biography: '',
        category: '',
        followers: pub.followers,
        following: pub.following,
        posts: pub.posts,
        is_verified: false,
        is_private: false,
        profile_pic_url: pub.profile_pic_url,
        external_url: null,
        email: null,
        phone: null,
        recent,
        related: [],
        collabs: [],
        sponsored_posts: 0,
        engagement: pubEr,
        audience_demographics: demographics,
        creator_location: null,
        analytics: buildAnalytics(pub.followers, recent),
        source: 'public',
        refreshing: false,
        last_scraped_at: null,
      });
    }
    return NextResponse.json({
      handle,
      full_name: '',
      biography: '',
      category: '',
      followers: 0,
      following: 0,
      posts: 0,
      is_verified: false,
      is_private: false,
      profile_pic_url: null,
      external_url: null,
      email: null,
      phone: null,
      recent: [],
      related: [],
      collabs: [],
      sponsored_posts: 0,
      engagement: null,
      audience_demographics: demographics,
      creator_location: null,
      source: 'pending',
      refreshing: false,
      last_scraped_at: null,
    });
  }

  const bio = (c.bio as string) ?? '';
  const contact = extractContact(bio, { externalUrl: (c.profile_url as string) ?? null });
  const er = c.engagement_rate != null ? Math.round(Number(c.engagement_rate) * 1000) / 10 : null;
  const meta = (c.raw_metadata as Record<string, unknown> | null) ?? {};
  const geo = (meta.geo as Record<string, unknown> | null) ?? {};

  const geoPosts = Array.isArray(geo.posts) ? (geo.posts as Array<Record<string, unknown>>) : [];
  const gridPosts = Array.isArray(c.recent_posts) ? (c.recent_posts as Array<Record<string, unknown>>) : [];
  const thumbByCode = new Map<string, string>();
  for (const g of gridPosts) {
    const url = typeof g.post_url === 'string' ? g.post_url : '';
    const code = (g.platform_post_id as string) || url.match(/\/(?:p|reel|tv)\/([^/?#]+)/)?.[1] || '';
    const thumb = (g.thumbnail_url as string) || (g.thumbnail as string) || '';
    if (code && thumb) thumbByCode.set(code, thumb);
  }
  let recent = geoPosts.map((p) => {
    const ts = typeof p.timestamp === 'string' && p.timestamp ? Math.floor(Date.parse(p.timestamp as string) / 1000) : null;
    const code = (p.code as string) ?? '';
    return {
      shortcode: code,
      thumbnail: (typeof p.thumbnail === 'string' && p.thumbnail) ? p.thumbnail : (thumbByCode.get(code) ?? null),
      likes: coerceNum(p.likes),
      comments: coerceNum(p.comments),
      is_video: p.media_type === 'video',
      taken_at: Number.isFinite(ts) ? ts : null,
      caption: (p.caption_excerpt as string) ?? '',
    };
  });
  // geo.posts can exist but carry no engagement (older/partial writes). If it has
  // no likes anywhere but recent_posts does, prefer recent_posts so the drawer's
  // ER + authenticity aren't stuck at zero.
  const geoHasEngagement = recent.some((p) => p.likes > 0 || p.comments > 0);
  if ((recent.length === 0 || !geoHasEngagement) && gridPosts.length > 0) {
    recent = gridPosts.map((g) => {
      const url = typeof g.post_url === 'string' ? g.post_url : '';
      const code =
        (g.shortcode as string) ||
        (g.platform_post_id as string) ||
        url.match(/\/(?:p|reel|tv)\/([^/?#]+)/)?.[1] ||
        '';
      // recent_posts is stored in two shapes across historical writes:
      //   scraper/Apify shape → { like_count, comment_count, post_type, posted_at }
      //   clean/live shape     → { likes, comments, is_video, taken_at }
      // Read BOTH so DB-served drawers show real engagement instead of zeros.
      const likes = coerceNum(g.like_count ?? g.likes);
      const comments = coerceNum(g.comment_count ?? g.comments);
      const rawTs = g.taken_at ?? g.posted_at ?? g.timestamp;
      let ts: number | null = null;
      if (typeof rawTs === 'number' && Number.isFinite(rawTs)) ts = rawTs;
      else if (typeof rawTs === 'string' && rawTs) {
        const parsed = Math.floor(Date.parse(rawTs) / 1000);
        ts = Number.isFinite(parsed) ? parsed : null;
      }
      return {
        shortcode: code,
        thumbnail: (g.thumbnail_url as string) || (g.thumbnail as string) || null,
        likes,
        comments,
        is_video: g.post_type === 'reel' || g.post_type === 'video' || g.is_video === true,
        taken_at: ts,
        caption: (g.caption as string) ?? (g.caption_excerpt as string) ?? '',
      };
    });
  }

  const collabs = Array.isArray(geo.brand_mentions)
    ? (geo.brand_mentions as string[]).slice(0, 12).map((h) => ({ handle: h, count: 1 }))
    : Array.isArray(meta.collabs)
      ? (meta.collabs as Array<{ handle: string; count: number }>)
      : [];
  const sponsored = typeof meta.sponsored_posts === 'number' ? meta.sponsored_posts : 0;
  const niche = ((c.primary_category as string) || (c.niche as string)) ?? '';
  // Prefer the FRESH public (og:) count when we have one — it's pulled live this
  // request, vs a possibly-stale DB value. Guard on > 0 so a parse miss never
  // zeroes out a known creator's real follower count.
  const followers = pub && pub.followers > 0 ? pub.followers : Number(c.follower_count ?? 0);

  // Public-fallback mode (live API throttled): rebuild the post grid for FREE.
  //   1) If the DB has no usable posts (worker-discovery stub, or stored posts
  //      with zero engagement), seed `recent` from the recent shortcodes we
  //      discovered on the public profile page (pub.grid). This is the piece that
  //      lets an un-scraped creator's drawer show a real grid + engagement.
  //   2) Then top up EVERY post's likes/comments/thumbnail/caption from the free
  //      per-post og: path and recompute a live ER from the fresh numbers.
  // None of this touches the throttled feed API — only the un-throttled crawler
  // pages, through the residential og proxy. Skipped on the normal DB path.
  let liveEr: number | null = null;
  let postsFromCache = false;
  if (pub) {
    const cachedAt = c.recent_posts_cached_at ? new Date(c.recent_posts_cached_at as string).getTime() : 0;
    const cacheFresh = !force && cachedAt > 0 && Date.now() - cachedAt < RECENT_POSTS_TTL_MS;
    const haveUsable =
      recent.length > 0 && recent.some((p) => p.shortcode) && recent.some((p) => p.likes > 0 || p.comments > 0);

    if (cacheFresh && haveUsable) {
      // CACHE HIT — the DB already holds a fresh enriched grid (persisted on a
      // previous open, < TTL old), so skip the ~13 live per-post proxy fetches
      // entirely. The drawer fills instantly straight from the DB row.
      postsFromCache = true;
    } else {
      // CACHE MISS / STALE / force=1: seed the grid from the public page if the DB
      // has nothing usable, then live-enrich every post through the free og path
      // and persist the result so the NEXT open is a cache hit.
      if (!haveUsable && pub.grid.length > 0) {
        recent = pub.grid.map((g) => ({
          shortcode: g.shortcode,
          thumbnail: g.thumbnail,
          likes: 0,
          comments: 0,
          is_video: g.is_video,
          taken_at: null as number | null,
          caption: '',
        }));
      }
      if (recent.length > 0 && recent.some((p) => p.shortcode)) {
        recent = await refreshPostsViaOg(recent);
        const enriched = recent;
        after(() => persistRecentPostsCache(handle, enriched, followers)); // write-back after response
      }
    }

    if (followers > 0) {
      const withEng = recent.filter((p) => p.likes > 0 || p.comments > 0);
      if (withEng.length > 0) {
        const avg = withEng.reduce((s, p) => s + p.likes + p.comments, 0) / withEng.length;
        liveEr = Math.round((avg / followers) * 1000) / 10; // %
      }
    }
  }

  const related = await dbRelated(handle, niche, followers);

  // Mandatory audience read: stored blob if present, else estimate from the
  // creator's stored bio + post captions.
  const resolvedDemo = await resolveDemographics(handle, demographics, {
    display_name: (c.display_name as string) ?? '',
    bio,
    category: niche,
    follower_count: followers,
    captions: recent.map((p) => p.caption),
  });

  // "Based in …": stored columns win, else infer from bio + captions + collabs.
  const storedCity = ((c.primary_city as string) ?? '').trim() || null;
  const storedLoc: CreatorLocation | null = storedCity
    ? { country: null, country_code: null, city: storedCity, confidence: 'high', source: 'stored', evidence: [] }
    : null;
  const creatorLocation = await resolveCreatorLocation(handle, storedLoc, {
    display_name: (c.display_name as string) ?? '',
    bio,
    captions: recent.map((p) => p.caption),
    brand_handles: collabs.map((cb) => cb.handle),
    external_url: contact.link,
  });

  return NextResponse.json({
    handle: c.handle,
    full_name: (pub?.full_name || (c.display_name as string)) ?? '',
    biography: bio,
    category: niche,
    followers,
    following: pub && pub.following > 0 ? pub.following : Number(c.following_count ?? 0),
    posts: pub && pub.posts > 0 ? pub.posts : Number(c.posts_count ?? 0),
    is_verified: Boolean(c.is_verified),
    is_private: false,
    profile_pic_url: (pub?.profile_pic_url ?? (c.profile_photo_url as string)) ?? null,
    external_url: contact.link,
    email: contact.email,
    phone: contact.phone,
    recent,
    related,
    collabs,
    sponsored_posts: sponsored,
    engagement: liveEr ?? er,
    audience_demographics: resolvedDemo,
    creator_location: creatorLocation,
    analytics: buildAnalytics(followers, recent),
    source: pub ? 'public+db' : 'db',
    posts_from_cache: postsFromCache,
    last_scraped_at: (c.last_scraped_at as string) ?? null,
    refreshing: false,
  });
}

// Shape an Apify ScrapedProfile into the EXACT drawer response the live path
// returns, so the UI renders identically (photo + 12-tile grid with thumbnails).
async function apifyDrawerResponse(handle: string, sp: ScrapedProfile, demographics: AudienceDemographics | null): Promise<NextResponse> {
  const recent: RecentPost[] = sp.recent_posts.map((p) => ({
    shortcode: p.platform_post_id || (p.post_url.match(/\/(?:p|reel|tv)\/([^/?#]+)/)?.[1] ?? ''),
    thumbnail: p.thumbnail_url,
    likes: p.like_count,
    comments: p.comment_count,
    is_video: p.post_type === 'video',
    taken_at: p.posted_at ? (Math.floor(Date.parse(p.posted_at) / 1000) || null) : null,
    caption: (p.caption ?? '').slice(0, 200),
  }));

  const bio = sp.biography ?? '';
  const contact = extractContact(bio, { externalUrl: sp.external_url });
  // sp.engagement_rate is a fraction (e.g. 0.016); the drawer wants a percent.
  const er = sp.engagement_rate != null ? Math.round(sp.engagement_rate * 1000) / 10 : null;

  // brand mentions in captions → collabs panel (same derivation as the live path)
  const mentionCount = new Map<string, number>();
  for (const p of recent) {
    for (const m of p.caption.matchAll(/@([a-z0-9_.]{2,30})/gi)) {
      const h = m[1]!.toLowerCase();
      if (h !== handle.toLowerCase()) mentionCount.set(h, (mentionCount.get(h) ?? 0) + 1);
    }
  }
  const collabs = Array.from(mentionCount.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([h, count]) => ({ handle: h, count }));

  const related = await dbRelated(handle, sp.category ?? '', sp.follower_count);

  // Mandatory audience read: use the stored blob if present, else estimate from
  // this Apify profile's bio + captions.
  const resolvedDemo = await resolveDemographics(handle, demographics, {
    display_name: sp.display_name,
    bio,
    category: sp.category ?? '',
    follower_count: sp.follower_count,
    captions: recent.map((p) => p.caption),
  });

  const creatorLocation = await resolveCreatorLocation(handle, await loadStoredLocation(handle), {
    display_name: sp.display_name,
    bio,
    captions: recent.map((p) => p.caption),
    brand_handles: collabs.map((c) => c.handle),
    external_url: contact.link ?? sp.external_url,
  });

  // Warm the DB copy in the background so a later DB-serve still has the grid.
  after(() => persistApify(handle, sp, er));

  return NextResponse.json({
    handle: sp.handle,
    full_name: sp.display_name ?? '',
    biography: bio,
    category: sp.category ?? '',
    followers: sp.follower_count,
    following: sp.following_count,
    posts: sp.posts_count,
    is_verified: sp.is_verified,
    is_private: false,
    profile_pic_url: sp.profile_photo_url,
    external_url: contact.link ?? sp.external_url,
    email: contact.email,
    phone: contact.phone,
    recent,
    related,
    collabs,
    sponsored_posts: 0,
    engagement: er,
    audience_demographics: resolvedDemo,
    creator_location: creatorLocation,
    analytics: buildAnalytics(sp.follower_count, recent),
    source: 'live',
    last_scraped_at: new Date().toISOString(),
    refreshing: false,
  });
}

// Persist an Apify-sourced profile back into `creators` (best-effort). Mirrors
// persistLive's shape AND writes recent_posts (with thumbnail_url) so both the
// drawer grid AND the quality scorer have real per-post engagement to work with.
async function persistApify(handle: string, sp: ScrapedProfile, er: number | null): Promise<void> {
  const db = getBolticClient();
  const geoPosts = sp.recent_posts.map((p) => ({
    code: p.platform_post_id,
    thumbnail: p.thumbnail_url,
    likes: p.like_count,
    comments: p.comment_count,
    media_type: p.post_type === 'video' ? 'video' : 'image',
    timestamp: p.posted_at,
    caption_excerpt: (p.caption ?? '').slice(0, 200),
  }));
  const patch: Record<string, unknown> = {
    display_name: sp.display_name ?? '',
    bio: sp.biography ?? '',
    follower_count: sp.follower_count,
    following_count: sp.following_count,
    posts_count: sp.posts_count,
    is_verified: sp.is_verified,
    profile_photo_url: sp.profile_photo_url,
    engagement_rate: er != null ? er / 100 : sp.engagement_rate,
    recent_posts: sp.recent_posts,
    raw_metadata: { geo: { posts: geoPosts } },
    last_scraped_at: new Date().toISOString(),
  };
  try {
    const rows = await db.query(
      `SELECT 1 FROM creators WHERE platform = 'instagram' AND lower(handle) = lower($1) LIMIT 1`,
      [handle],
    );
    if (rows.length > 0) {
      await db.update('creators', { handle, platform: 'instagram' }, patch);
    } else {
      await db.insert('creators', {
        handle,
        platform: 'instagram',
        is_active: true,
        source: 'scrape',
        ...patch,
      });
    }
  } catch {
    /* best-effort — the response already went out */
  }
}

// Build the drawer response from an account-free public-page scrape. Mirrors the
// shape of the live (cookie) path so the drawer renders identically: grid, ER,
// collabs from captions, related from the DB, demographics + location.
async function publicDrawerResponse(
  p: ScrapedPublicProfile,
  storedDemo: AudienceDemographics | null,
  storedLoc: CreatorLocation | null,
): Promise<NextResponse> {
  const handle = p.handle;
  const recent: RecentPost[] = p.grid.map((g) => ({
    shortcode: g.shortcode,
    thumbnail: g.thumbnail,
    likes: g.likes,
    comments: g.comments,
    is_video: g.is_video,
    taken_at: g.taken_at,
    caption: g.caption.slice(0, 200),
    likes_hidden: g.likes_hidden || undefined,
  }));

  const mentionCount = new Map<string, number>();
  for (const post of recent) {
    for (const m of post.caption.matchAll(/@([a-z0-9_.]{2,30})/gi)) {
      const h = m[1]!.toLowerCase().replace(/\.+$/, '');
      if (h && h !== handle) mentionCount.set(h, (mentionCount.get(h) ?? 0) + 1);
    }
  }
  const collabs = Array.from(mentionCount.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([h, count]) => ({ handle: h, count }));

  let category = '';
  try {
    const rows = await getBolticClient().query<{ primary_category: string | null; niche: string | null }>(
      `SELECT primary_category, niche FROM creators WHERE platform = 'instagram' AND lower(handle) = lower($1) LIMIT 1`,
      [handle],
    );
    category = rows[0]?.primary_category || rows[0]?.niche || '';
  } catch { /* optional */ }

  const contact = extractContact(p.biography, { externalUrl: null });
  const [related, demographics, creatorLocation] = await Promise.all([
    dbRelated(handle, category, p.followers),
    resolveDemographics(handle, storedDemo, {
      display_name: p.full_name,
      bio: p.biography,
      category,
      follower_count: p.followers,
      captions: recent.map((r) => r.caption),
    }),
    resolveCreatorLocation(handle, storedLoc, {
      display_name: p.full_name,
      bio: p.biography,
      captions: recent.map((r) => r.caption),
      brand_handles: collabs.map((c) => c.handle),
      external_url: contact.link ?? null,
    }),
  ]);

  return NextResponse.json({
    handle,
    full_name: p.full_name,
    biography: p.biography,
    category,
    followers: p.followers,
    following: p.following,
    posts: p.posts,
    is_verified: p.is_verified,
    is_private: p.is_private,
    profile_pic_url: p.profile_pic_url,
    external_url: contact.link ?? null,
    email: contact.email ?? null,
    phone: contact.phone,
    recent,
    related,
    collabs,
    sponsored_posts: 0,
    engagement: p.engagement,
    audience_demographics: demographics,
    creator_location: creatorLocation,
    analytics: buildAnalytics(p.followers, recent),
    source: 'public',
    last_scraped_at: p.scraped_at,
    refreshing: false,
  });
}

export async function GET(req: NextRequest) {
  const handle = (req.nextUrl.searchParams.get('handle') ?? '').trim().replace(/^@/, '');
  if (!/^[a-z0-9._]{1,30}$/i.test(handle)) {
    return NextResponse.json({ error: 'bad handle' }, { status: 400 });
  }
  // "Refresh live" sends force=1 — bypass the persisted recent-posts cache and
  // re-enrich the grid from the live og path.
  const force = req.nextUrl.searchParams.get('force') === '1';

  // Audience demographics + the creator's stored home location live in the DB
  // regardless of which path serves the drawer, so load both in parallel with
  // the live fetch (no added latency).
  const demoPromise = loadDemographics(handle);
  const locPromise = loadStoredLocation(handle);

  // 0) PRIMARY: account-free public-page scraper (lib/public-profile.ts). Reads
  //    the logged-out profile page + each grid post's page through the home-IP og
  //    proxy — no cookies or service accounts, so nothing can be suspended.
  //    Cache-first (24h in `creators`); "Refresh live" (force=1) re-scrapes.
  const scraped = await scrapePublicProfileCached(handle, { force });
  if (scraped.status === 'ok' && scraped.profile.followers > 0) {
    return publicDrawerResponse(scraped.profile, await demoPromise, await locPromise);
  }

  // 1) LEGACY: the cookie scraper (through the residential relay/proxy). Only
  //    useful while service accounts are healthy; falls through to the DB if it
  //    fails. A public-page not_found also counts as confirmed-gone for pruning.
  const live =
    process.env.IG_ACCOUNT_POOL === 'on'
      ? await fetchLiveUser(handle)
      : { user: null as LiveUser | null, notFound: false };
  const u = live.user;
  const notFound = live.notFound || scraped.status === 'not_found';
  if (u && u.username) {
    const edges = u.edge_owner_to_timeline_media?.edges ?? [];
    const followers = u.edge_followed_by?.count ?? 0;

    // recent posts → drawer grid + reel forecast (forecast derives views from likes)
    let recent: RecentPost[] = edges.map((e) => {
      const n = e.node ?? {};
      const likes = n.edge_liked_by?.count ?? n.edge_media_preview_like?.count ?? 0;
      const comments = n.edge_media_to_comment?.count ?? 0;
      const cap = captionOf(n);
      return {
        shortcode: n.shortcode ?? '',
        thumbnail: n.thumbnail_src ?? n.display_url ?? null,
        likes,
        comments,
        is_video: Boolean(n.is_video),
        taken_at: typeof n.taken_at_timestamp === 'number' ? n.taken_at_timestamp : null,
        caption: cap.slice(0, 200),
      };
    });

    // web_profile_info often returns an empty posts array (esp. once the session
    // is warmed) — pull them from the user-feed endpoint so the grid + forecast
    // aren't blank.
    if (recent.length === 0 && u.id) {
      recent = await fetchUserFeed(u.id);
    }

    // live ER = avg((likes+comments)/followers) across recent posts, as a %
    let er: number | null = null;
    if (followers > 0 && recent.length > 0) {
      const avg = recent.reduce((s, p) => s + p.likes + p.comments, 0) / recent.length;
      er = Math.round((avg / followers) * 1000) / 10;
    }

    // brand mentions in captions → collabs panel
    const mentionCount = new Map<string, number>();
    for (const p of recent) {
      for (const m of p.caption.matchAll(/@([a-z0-9_.]{2,30})/gi)) {
        const h = m[1]!.toLowerCase();
        if (h !== handle.toLowerCase()) mentionCount.set(h, (mentionCount.get(h) ?? 0) + 1);
      }
    }
    const collabs = Array.from(mentionCount.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([h, count]) => ({ handle: h, count }));

    // IG's own related profiles; fall back to DB "similar" if none.
    const bio = u.biography ?? '';
    const niche = u.category_name ?? '';
    let related = (u.edge_related_profiles?.edges ?? [])
      .map((e) => e.node ?? {})
      .filter((n) => n.username)
      .map((n) => ({
        handle: n.username!,
        full_name: n.full_name ?? '',
        is_verified: Boolean(n.is_verified),
        profile_pic_url: n.profile_pic_url ?? null,
      }));
    if (related.length === 0) related = await dbRelated(handle, niche, followers);

    const contact = extractContact(bio, { externalUrl: u.external_url ?? null });

    // persist for the Lander's DB search + drawer warmth (best-effort)
    const geoPosts = recent.map((p) => ({
      code: p.shortcode,
      thumbnail: p.thumbnail,
      likes: p.likes,
      comments: p.comments,
      media_type: p.is_video ? 'video' : 'image',
      timestamp: p.taken_at ? new Date(p.taken_at * 1000).toISOString() : null,
      caption_excerpt: p.caption,
    }));
    await persistLive(handle, u, er, geoPosts);

    // Image-verify gender from the FRESH profile photo (runs after the response
    // is sent, so it adds no latency). Overrides any stale text-inferred label —
    // e.g. a female creator with a male-leaning name ("Mukul") gets corrected.
    const freshPic = u.profile_pic_url_hd ?? u.profile_pic_url ?? null;
    if (freshPic) {
      after(async () => {
        try {
          const g = await getOpenAIClient().inferGendersFromPhotos([{ handle, imageUrl: freshPic }]);
          const gender = g[handle.toLowerCase()];
          if (gender === 'female' || gender === 'male') {
            await getBolticClient().query(
              `UPDATE creators SET gender = $1 WHERE platform = 'instagram' AND lower(handle) = lower($2)`,
              [gender, handle],
            );
          }
        } catch {
          /* best-effort */
        }
      });
    }

    const demographics = await resolveDemographics(handle, await demoPromise, {
      display_name: u.full_name,
      bio,
      category: niche,
      follower_count: followers,
      captions: recent.map((p) => p.caption),
    });

    const creatorLocation = await resolveCreatorLocation(handle, await locPromise, {
      display_name: u.full_name,
      bio,
      captions: recent.map((p) => p.caption),
      brand_handles: collabs.map((c) => c.handle),
      external_url: contact.link ?? u.external_url ?? null,
    });

    return NextResponse.json({
      handle: u.username,
      full_name: u.full_name ?? '',
      biography: bio,
      category: niche,
      followers,
      following: u.edge_follow?.count ?? 0,
      posts: u.edge_owner_to_timeline_media?.count ?? 0,
      is_verified: Boolean(u.is_verified),
      is_private: Boolean(u.is_private),
      profile_pic_url: u.profile_pic_url_hd ?? u.profile_pic_url ?? null,
      external_url: contact.link ?? u.external_url ?? null,
      email: contact.email ?? u.business_email ?? u.public_email ?? null,
      phone: contact.phone,
      recent,
      related,
      collabs,
      sponsored_posts: 0,
      engagement: er,
      audience_demographics: demographics,
      creator_location: creatorLocation,
      analytics: buildAnalytics(followers, recent),
      source: 'live',
      last_scraped_at: new Date().toISOString(),
      refreshing: false,
    });
  }

  // 1b) The free cookie path failed but IG did NOT say the handle is gone (401/
  //     403/429/network → the pool is blocked/throttled, not a real 404). The
  //     account is almost certainly live, so we CAN fall through to the PAID Apify
  //     actor BEFORE dropping to the (possibly grid-less) DB row — that keeps the
  //     drawer's photo + full 12-post grid rendering during a throttle.
  //
  //     BUT this is a paid path, and during a sustained throttle EVERY live drawer
  //     load falls through here — silently billing Apify on every profile view.
  //     So it is GATED OFF by default: even with APIFY_TOKEN set, the fallback
  //     only fires when IG_APIFY_FALLBACK === 'true'. Off, the drawer degrades to
  //     the free DB row (partial data) instead of spending. Flip the flag on only
  //     when you deliberately want the paid grid-during-throttle behavior.
  const apifyFallbackEnabled = process.env.IG_APIFY_FALLBACK === 'true';
  if (!notFound && apifyFallbackEnabled) {
    const sp = await apifyProfileOrNull(handle);
    if (sp) return apifyDrawerResponse(handle, sp, await demoPromise);
  }

  // Live fetch DEFINITIVELY 404'd → if this was an un-enriched hallucinated stub,
  // retire it in the background so it stops polluting future searches.
  if (notFound) after(() => pruneHallucinatedStub(handle));

  // 2) FREE public fallback + DB fallback. The live API is throttled, but IG's
  //    un-throttled link-preview (og:) path still serves headline stats from the
  //    same IP with no login. Pull the fresh followers/following/posts + name +
  //    pic and merge them over whatever the DB has (recent-post grid, demographics)
  //    so the drawer shows real numbers instead of zeros during a throttle. Skip
  //    it on a confirmed 404 (nothing to show).
  const pub = notFound ? null : await fetchPublicProfile(handle);
  return dbProfile(handle, await demoPromise, pub, force);
}
