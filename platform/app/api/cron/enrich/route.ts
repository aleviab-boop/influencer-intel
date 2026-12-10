import { NextRequest, NextResponse } from 'next/server';
import { getBolticClient } from '@influencer-intel/shared/db';
import { completenessScore } from '@/lib/live-discovery';
import { scrapePublicProfile, persistPublicProfile } from '@/lib/public-profile';

export const runtime = 'nodejs';
export const maxDuration = 60;

// GET /api/cron/enrich
//   Background enrichment via the ACCOUNT-FREE public-page scraper
//   (lib/public-profile.ts). Picks a small batch of active creators with no
//   follower count (or never scraped), scrapes their public profile page + post
//   grid through the home-IP og proxy, and saves followers, bio, photo, the 12-post
//   grid and engagement rate.
//
//   No service accounts are involved, so there is no ">= 3 healthy accounts" gate
//   any more. The only shared resource is the home IP, so we stay gentle:
//     - small batches, paced, posts fetched 2 at a time
//     - stop the batch on the first 'unavailable' (proxy down / IG pushing back)
//   Only a creator that IG answers with its generic not-found page, and that has
//   never had real data, is retired.
//   Triggered by the og/relay keepers every ~2 min + a daily Vercel cron.

const BATCH = 4;
const DELAY_MS = 1500; // pause between creators

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const db = getBolticClient();

  // Missing reach first (what shows as blank in search), oldest-scraped first, so
  // the whole backlog is worked through and nothing is retried in a tight loop.
  let batch: Array<{ id: string; handle: string; follower_count: string | number | null }> = [];
  try {
    batch = await db.query(
      `SELECT id, handle, follower_count FROM creators
       WHERE platform = 'instagram' AND is_active = true
         AND (coalesce(follower_count, 0) = 0 OR last_scraped_at IS NULL)
         AND (last_scraped_at IS NULL OR last_scraped_at < now() - interval '3 days')
       ORDER BY (coalesce(follower_count, 0) = 0) DESC, last_scraped_at ASC NULLS FIRST, first_indexed_at DESC NULLS LAST
       LIMIT ${BATCH}`,
    );
  } catch {
    return NextResponse.json({ error: 'query' }, { status: 500 });
  }
  if (batch.length === 0) return NextResponse.json({ picked: 0, enriched: 0, pruned: 0 });

  let enriched = 0, pruned = 0, skipped = 0, stopped = false;
  for (const c of batch) {
    const res = await scrapePublicProfile(c.handle, { posts: 12, concurrency: 2 });

    if (res.status === 'unavailable') {
      stopped = true; // proxy down or IG pushing back → leave the rest for later
      break;
    }

    if (res.status === 'not_found') {
      // Retire only rows that never had real reach, so a bad read can't hide a
      // real creator. Stamp last_scraped_at either way so it isn't retried soon.
      try {
        const r = await db.query<{ is_active: boolean }>(
          `UPDATE creators SET
             is_active = CASE WHEN coalesce(follower_count, 0) = 0 THEN false ELSE is_active END,
             last_scraped_at = now(), updated_at = now()
           WHERE id = $1 RETURNING is_active`,
          [c.id],
        );
        if (r[0]?.is_active === false) pruned++;
      } catch { /* skip */ }
      await sleep(DELAY_MS);
      continue;
    }

    const p = res.profile;
    if (p.followers <= 0) {
      // Real page but no count (brand-new or private-ish): don't save a 0 over
      // anything, just mark it scraped so it waits 3 days.
      await db.query(`UPDATE creators SET last_scraped_at = now() WHERE id = $1`, [c.id]).catch(() => {});
      skipped++;
      await sleep(DELAY_MS);
      continue;
    }

    try {
      await persistPublicProfile(p);
      const score = completenessScore({
        full_name: p.full_name,
        biography: p.biography,
        profile_pic_url: p.profile_pic_url,
        followers: p.followers,
        engagement: p.engagement ?? 0,
      });
      await db.query(`UPDATE creators SET data_completeness = GREATEST(coalesce(data_completeness, 0), $2) WHERE id = $1`, [c.id, score]);
      enriched++;
    } catch { /* skip a bad row */ }
    await sleep(DELAY_MS);
  }

  return NextResponse.json({ picked: batch.length, enriched, pruned, skipped, stopped });
}
