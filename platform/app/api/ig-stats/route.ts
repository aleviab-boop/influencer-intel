import { NextRequest, NextResponse } from 'next/server';
import { scrapePublicProfileCached } from '@/lib/public-profile';

export const runtime = 'nodejs';
export const maxDuration = 20;

// GET /api/ig-stats?handle=X
//   Headline stats — fresh followers, engagement %, and profile photo — used to
//   lazily enrich search result rows as they scroll into view. Served by the
//   account-free public-page scraper (lib/public-profile.ts), cache-first: a
//   creator scraped in the last 24h comes straight from the DB, so scrolling a
//   result list doesn't fan out a burst of Instagram fetches. Only 6 posts are
//   opened for ER (enough for a stable average, half the cost of a full grid).
//   404 on failure so the row keeps its DB values.
export async function GET(req: NextRequest) {
  const handle = (req.nextUrl.searchParams.get('handle') ?? '').trim().replace(/^@/, '');
  if (!/^[a-z0-9._]{1,30}$/i.test(handle)) {
    return NextResponse.json({ error: 'bad handle' }, { status: 400 });
  }
  const res = await scrapePublicProfileCached(handle, { posts: 6, concurrency: 2 });
  if (res.status === 'not_found') return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (res.status !== 'ok' || res.profile.followers <= 0) {
    return NextResponse.json({ error: 'unavailable' }, { status: 404 });
  }
  const p = res.profile;
  return NextResponse.json({
    handle: p.handle,
    followers: p.followers,
    engagement: p.engagement,
    is_verified: p.is_verified,
    profile_pic_url: p.profile_pic_url,
  });
}
