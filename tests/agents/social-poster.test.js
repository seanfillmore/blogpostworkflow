import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runOnce, renderRun, readConfig } from '../../agents/social-poster/index.js';
import { newItem, saveItem, readItem, approveItem, captionProblems } from '../../lib/social-queue.js';
import { planMigration } from '../../scripts/social-queue-migrate.mjs';

const OK = 'Our body cream starts from a 7-ingredient base.\n\nLink in bio.\n\n#realskincare #bodycream';
const NOW = Date.parse('2026-10-24T18:20:00Z');
const CONFIG = { postsPerDay: 1, platforms: ['instagram', 'facebook'] };

function queue(ids) {
  const dir = mkdtempSync(join(tmpdir(), 'social-poster-'));
  ids.forEach((id, i) => {
    const it = newItem({ id, kind: 'review', image_url: `https://cdn.shopify.com/s/files/${id}.jpg`, caption: `${id}: ${OK}` }, { now: NOW - 86_400_000 });
    saveItem(dir, approveItem(it, { now: NOW - 86_400_000 + i * 1000 }));
  });
  return dir;
}

function clients({ igFail = false, fbFail = false, igRecent = [], fbRecent = [], fbRecentThrows = false } = {}) {
  const calls = { ig: [], fb: [], insights: [] };
  return {
    calls,
    instagram: {
      recent: async () => igRecent,
      publish: async (a) => { calls.ig.push(a); if (igFail) throw new Error('ig down'); return { media_id: `m-${calls.ig.length}`, permalink: 'https://www.instagram.com/p/x/' }; },
      insights: async (id) => { calls.insights.push(['ig', id]); return { views: 10 }; },
    },
    facebook: {
      recent: async () => { if (fbRecentThrows) throw new Error('nope'); return fbRecent; },
      publish: async (a) => { calls.fb.push(a); if (fbFail) throw new Error('fb down'); return { post_id: `p_${calls.fb.length}`, photo_id: '9', permalink: 'https://www.facebook.com/x' }; },
      insights: async (id) => { calls.insights.push(['fb', id]); return { media_views: 5, reactions: 1 }; },
    },
  };
}

const quiet = () => {};

test('dry run posts nothing and writes nothing', async () => {
  const dir = queue(['a-1', 'b-1']);
  const c = clients();
  const run = await runOnce({ dir, clients: c, config: CONFIG, now: NOW, log: quiet });
  assert.equal(run.posts[0].id, 'a-1');
  assert.deepEqual(run.posts[0].results.map((r) => r.outcome), ['would-post', 'would-post']);
  assert.equal(c.calls.ig.length + c.calls.fb.length, 0);
  assert.equal(readItem(dir, 'a-1').instagram, null);
  assert.match(renderRun(run), /would post/);
});

test('apply posts the oldest approved item to both platforms, then respects posts_per_day', async () => {
  const dir = queue(['a-1', 'b-1']);
  const c = clients();
  const run = await runOnce({ apply: true, dir, clients: c, config: CONFIG, now: NOW, log: quiet });
  assert.deepEqual(run.posts[0].results.map((r) => r.outcome), ['posted', 'posted']);
  assert.equal(c.calls.ig[0].imageUrl, 'https://cdn.shopify.com/s/files/a-1.jpg');
  const a = readItem(dir, 'a-1');
  assert.equal(a.instagram.media_id, 'm-1');
  assert.equal(a.facebook.post_id, 'p_1');
  assert.equal(run.remaining, 1);
  const again = await runOnce({ apply: true, dir, clients: c, config: CONFIG, now: NOW + 3_600_000, log: quiet });
  assert.equal(again.posts.length, 0);
  assert.match(again.reason, /posts_per_day/);
});

test('IG ok + FB failed: next run retries FB only; two FB failures skip FB and report it', async () => {
  const dir = queue(['a-1', 'b-1']);
  await runOnce({ apply: true, dir, clients: clients({ fbFail: true }), config: CONFIG, now: NOW, log: quiet });
  let a = readItem(dir, 'a-1');
  assert.ok(a.instagram.posted_at);
  assert.equal(a.failures.length, 1);

  const day2 = NOW + 86_400_000;
  const c2 = clients({ fbFail: true });
  const r2 = await runOnce({ apply: true, dir, clients: c2, config: CONFIG, now: day2, log: quiet });
  assert.equal(r2.posts[0].kind, 'retry');
  assert.deepEqual(r2.posts[0].results.map((r) => r.platform), ['facebook']);
  assert.equal(r2.posts[1].id, 'b-1', 'the retry does not cost the day its new post');
  assert.equal(c2.calls.ig.length, 1, 'only b-1 went to Instagram');

  const c3 = clients();
  const r3 = await runOnce({ apply: true, dir, clients: c3, config: CONFIG, now: day2 + 86_400_000, log: quiet });
  assert.ok(r3.skipped.some((s) => s.id === 'a-1' && s.platform === 'facebook'));
  assert.ok(!c3.calls.fb.some((x) => x.imageUrl.includes('a-1')));
});

test('a caption already live on a platform is recorded as detected, never posted again', async () => {
  const dir = queue(['a-1']);
  const c = clients({ fbRecent: [`a-1: ${OK}`] });
  const run = await runOnce({ apply: true, dir, clients: c, config: CONFIG, now: NOW, log: quiet });
  assert.deepEqual(run.posts[0].results.map((r) => r.outcome), ['posted', 'detected']);
  assert.equal(c.calls.fb.length, 0);
  assert.equal(readItem(dir, 'a-1').facebook.detected, true);
});

test('unreadable recent posts on one platform: that platform waits, the other posts, no failure recorded', async () => {
  const dir = queue(['a-1']);
  const c = clients({ fbRecentThrows: true });
  const run = await runOnce({ apply: true, dir, clients: c, config: CONFIG, now: NOW, log: quiet });
  assert.deepEqual(run.posts[0].results.map((r) => r.outcome), ['posted', 'unchecked']);
  const a = readItem(dir, 'a-1');
  assert.equal(a.facebook, null);
  assert.equal(a.failures.length, 0);
});

test('insights refresh for both platforms once due', async () => {
  const dir = queue(['a-1']);
  await runOnce({ apply: true, dir, clients: clients(), config: CONFIG, now: NOW, log: quiet });
  const c = clients();
  const run = await runOnce({ apply: true, dir, clients: c, config: CONFIG, now: NOW + 25 * 3_600_000, log: quiet });
  assert.equal(run.insightsRead, 2);
  const a = readItem(dir, 'a-1');
  assert.equal(a.instagram.insights.views, 10);
  assert.equal(a.facebook.insights.reactions, 1);
});

test('an approved ad image never posts under the default config', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'social-poster-ad-'));
  saveItem(dir, approveItem(newItem({ id: 'ad-1', image_url: 'https://cdn.shopify.com/s/files/ad-1.jpg', caption: `ad-1: ${OK}` }, { now: NOW - 86_400_000 }), { now: NOW - 3_600_000 }));
  const c = clients();
  const run = await runOnce({ apply: true, dir, clients: c, config: CONFIG, now: NOW, log: quiet });
  assert.equal(run.posts.length, 0);
  assert.equal(c.calls.ig.length + c.calls.fb.length, 0);
});

test('config: defaults, and the cron line matches cron_utc', () => {
  const cfg = readConfig();
  assert.equal(cfg.postsPerDay, 1, 'one per run, three runs a week (Sean, 2026-11-03)');
  assert.equal(cfg.repeatHeadlineDays, 60);
  assert.deepEqual(cfg.platforms, ['facebook'], 'Instagram stopped 2026-12-20 (Sean)');
  assert.equal(cfg.enabled, false, 'all social posting stopped 2026-12-20 (Sean)');
  assert.equal(cfg.pageId, '113847674946808');
  const raw = JSON.parse(readFileSync(new URL('../../config/social-queue.json', import.meta.url), 'utf8'));
  const cron = readFileSync(new URL('../../scripts/setup-cron.sh', import.meta.url), 'utf8');
  const line = cron.split('\n').find((l) => l.startsWith('DAILY_SOCIAL_POSTER='));
  assert.ok(line, 'DAILY_SOCIAL_POSTER is in setup-cron.sh');
  assert.ok(line.includes(`"${raw.cron_utc[0]} `), 'cron slot matches config');
  // One new item per run, so the cron must fire once per daily post: fewer runs would
  // quietly post less than posts_per_day, more would be runs that can only no-op.
  assert.equal(raw.cron_utc[0].split(' ')[1].split(',').length, raw.posts_per_day, 'one cron run per daily post');
  assert.equal(raw.cron_utc[0].split(' ')[4], '1,3,5', 'Mon/Wed/Fri: three statics a week');
  assert.ok(line.includes('agents/social-poster/index.js --apply'));
  assert.ok(cron.includes('\n$DAILY_SOCIAL_POSTER\n'), 'installed in the crontab body');
  assert.ok(!/ig-statics\/index\.js/.test(cron), 'the old agent is retired');
});

test('migration: 8 approved items in order; ledger posts carried over as Instagram-posted', () => {
  const { items } = JSON.parse(readFileSync(new URL('../../scripts/social-queue-migrate-ig-statics.json', import.meta.url), 'utf8'));
  assert.equal(items.length, 8);
  for (const i of items) assert.deepEqual(captionProblems(i.caption), [], i.id);
  assert.equal(new Set(items.map((i) => i.caption)).size, 8, 'captions are unique (the duplicate check keys on them)');
  const ledger = { posts: [{ id: items[0].id, media_id: '111', permalink: 'https://www.instagram.com/p/a/', posted_at: '2026-10-24T18:20:05Z' }], failures: [] };
  const plan = planMigration({ items, ledger, now: NOW });
  assert.ok(plan.every((w) => w.action === 'create' && w.item.status === 'approved'));
  const order = plan.map((w) => w.item).sort((a, b) => a.approved_at.localeCompare(b.approved_at)).map((i) => i.id);
  assert.deepEqual(order, items.map((i) => i.id));
  assert.equal(plan[0].item.instagram.media_id, '111');
  assert.equal(plan[0].item.facebook, null, 'still owes Facebook');
  assert.ok(plan.every((w) => w.item.source.startsWith('2026-10-19 Coconut Moisturizer - coconut-breeze/')));
  // Idempotent: existing items are left alone, but a missing IG post is filled in.
  const existing = { [items[0].id]: { ...plan[0].item, instagram: null }, [items[1].id]: plan[1].item };
  const again = planMigration({ items, ledger, existing, now: NOW });
  assert.equal(again[0].action, 'fill-instagram');
  assert.equal(again[1].action, 'exists');
});

test('carousel items publish every slide, in order, on both platforms', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { newItem, saveItem, approveItem } = await import('../../lib/social-queue.js');
  const dir = mkdtempSync(join(tmpdir(), 'social-car-'));
  const imgs = ['https://cdn.shopify.com/1.jpg', 'https://cdn.shopify.com/2.jpg', 'https://cdn.shopify.com/3.jpg'];
  saveItem(dir, approveItem({ ...newItem({ id: 'organic-carousel-a', kind: 'carousel', image_url: imgs[0], images: imgs, caption: 'Useful. What do you think?\nLink in bio.\n#realskincare' }) }));
  const got = {};
  const fake = (p) => ({ recent: async () => [], publish: async (a) => { got[p] = a; return p === 'instagram' ? { media_id: 'm' } : { post_id: 'f' }; }, insights: async () => ({}) });
  await runOnce({ apply: true, dir, clients: { instagram: fake('instagram'), facebook: fake('facebook') }, config: { postsPerDay: 1, platforms: ['instagram', 'facebook'], postAds: false }, log: () => {} });
  assert.deepEqual(got.instagram.imageUrls, imgs);
  assert.deepEqual(got.facebook.imageUrls, imgs);
});

test('publishCarousel and publishPagePhotos: children first, then one post naming them', async () => {
  const { publishCarousel } = await import('../../lib/instagram-reels.js');
  const { publishPagePhotos } = await import('../../lib/facebook-page.js');
  const posts = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (init.method === 'POST') {
      const b = Object.fromEntries(new URLSearchParams(init.body));
      delete b.access_token;
      posts.push({ path: u.pathname.split('/').slice(2).join('/'), ...b });
      if (u.pathname.endsWith('/media_publish')) return { ok: true, json: async () => ({ id: 'MEDIA' }) };
      if (u.pathname.endsWith('/feed')) return { ok: true, json: async () => ({ id: 'PAGE_POST' }) };
      return { ok: true, json: async () => ({ id: `c${++n}` }) };
    }
    return { ok: true, json: async () => ({ status_code: 'FINISHED', permalink: 'p', permalink_url: 'p' }) };
  };
  const r = await publishCarousel({ igUserId: 'ig', imageUrls: ['u1', 'u2'], caption: 'cap' }, { token: 't', fetchImpl, sleep: async () => {} });
  assert.equal(r.mediaId, 'MEDIA');
  assert.deepEqual(posts.slice(0, 3).map((p) => [p.is_carousel_item, p.media_type, p.children]), [['true', undefined, undefined], ['true', undefined, undefined], [undefined, 'CAROUSEL', 'c1,c2']]);
  await assert.rejects(publishCarousel({ imageUrls: ['u1'], caption: 'c' }, { token: 't', fetchImpl }), /2 to 10/);
  posts.length = 0;
  const f = await publishPagePhotos({ pageId: 'pg', imageUrls: ['u1', 'u2'], caption: 'cap' }, { token: 't', fetchImpl });
  assert.equal(f.postId, 'PAGE_POST');
  assert.deepEqual(posts.map((p) => p.published), ['false', 'false', undefined]);
  assert.equal(posts[2].attached_media, JSON.stringify([{ media_fbid: 'c4' }, { media_fbid: 'c5' }]));
});

// 2026-11-06: Instagram refused slide 3 of 7 with "The media could not be fetched
// from this URI" while the same Shopify URL served a JPEG to every other fetcher,
// including Facebook a moment later. A slide Meta could not fetch is warmed and
// retried; any other refusal still throws at once.
test('publishCarousel retries a slide Meta could not fetch, and only that error', async () => {
  const { publishCarousel, publishImage, freshFetchUrl } = await import('../../lib/instagram-reels.js');
  assert.equal(freshFetchUrl('https://cdn.shopify.com/a.jpg?v=9', 0), 'https://cdn.shopify.com/a.jpg?v=9', 'first try is the stored URL, untouched');
  assert.equal(freshFetchUrl('https://cdn.shopify.com/a.jpg?v=9', 2), 'https://cdn.shopify.com/a.jpg?v=9&rsc_fetch=2');
  const FETCH_ERR = { error: { message: 'Only photo or video can be accepted as media type.', error_user_msg: 'The media could not be fetched from this URI: https://cdn.shopify.com/x-3.jpg' } };
  const make = (failures, err = FETCH_ERR) => {
    const seen = { warmed: [], creates: [], sleeps: [] };
    let n = 0;
    const fetchImpl = async (url, init) => {
      const s = String(url);
      if (s.startsWith('https://cdn.shopify.com/')) { seen.warmed.push(s); return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }; }
      const u = new URL(s);
      if (init.method === 'POST') {
        const b = Object.fromEntries(new URLSearchParams(init.body));
        if (u.pathname.endsWith('/media_publish')) return { ok: true, json: async () => ({ id: 'MEDIA' }) };
        if (b.image_url) {
          seen.creates.push(b.image_url);
          if (new URL(b.image_url).pathname.endsWith('-3.jpg') && failures.left > 0) { failures.left--; return { ok: false, status: 400, json: async () => err }; }
        }
        return { ok: true, json: async () => ({ id: `c${++n}` }) };
      }
      return { ok: true, json: async () => ({ status_code: 'FINISHED', permalink: 'p' }) };
    };
    return { seen, opts: { token: 't', fetchImpl, sleep: async (ms) => { seen.sleeps.push(ms); } } };
  };
  const urls = [1, 2, 3].map((i) => `https://cdn.shopify.com/x-${i}.jpg`);

  const a = make({ left: 1 });
  const r = await publishCarousel({ igUserId: 'ig', imageUrls: urls, caption: 'c' }, a.opts);
  assert.equal(r.mediaId, 'MEDIA');
  // 2026-11-09: retrying the IDENTICAL URL failed three times in a row, so each
  // retry asks for the same file under a fresh query string Meta has not seen.
  assert.deepEqual(a.seen.creates, [urls[0], urls[1], urls[2], `${urls[2]}?rsc_fetch=1`]);
  assert.deepEqual(a.seen.warmed, urls.concat(`${urls[2]}?rsc_fetch=1`), 'every slide warmed up front, the retry URL again before its retry');
  assert.ok(a.seen.sleeps.some((ms) => ms >= 10_000), 'waits before retrying');

  const b = make({ left: 99 });
  await assert.rejects(publishCarousel({ igUserId: 'ig', imageUrls: urls, caption: 'c' }, b.opts), /could not be fetched/);
  const tries = b.seen.creates.filter((u) => u.startsWith(urls[2]));
  assert.equal(tries.length, 4, 'gives up after three retries');
  assert.equal(new Set(tries).size, 4, 'every retry is a URL Meta has not tried before');

  const c = make({ left: 1 }, { error: { message: 'Invalid aspect ratio' } });
  await assert.rejects(publishCarousel({ igUserId: 'ig', imageUrls: urls, caption: 'c' }, c.opts), /aspect ratio/);
  assert.equal(c.seen.creates.filter((u) => u.startsWith(urls[2])).length, 1, 'no retry on any other refusal');

  const d = make({ left: 1 });
  const img = await publishImage({ igUserId: 'ig', imageUrl: urls[2], caption: 'c' }, d.opts);
  assert.equal(img.mediaId, 'MEDIA');
  assert.equal(d.seen.creates.length, 2, 'single images get the same retry');
});

// 2026-11-09: from cdn.shopify.com Instagram refused 6 of 7 slides on the first
// try; the same files through the storefront host were accepted 4 of 4 at once.
test('Instagram fetches Shopify files through the storefront host', async () => {
  const { storefrontImageUrl, publishImage } = await import('../../lib/instagram-reels.js');
  const cdn = 'https://cdn.shopify.com/s/files/1/0270/1911/6579/files/slide-2.jpg?v=1793796242';
  const shop = 'https://www.realskincare.com/cdn/shop/files/slide-2.jpg?v=1793796242';
  assert.equal(storefrontImageUrl(cdn), shop);
  assert.equal(storefrontImageUrl('https://example.com/a.jpg'), 'https://example.com/a.jpg', 'other hosts untouched');
  const created = [];
  const fetchImpl = async (url, init) => {
    if (init?.method === 'POST') {
      const b = Object.fromEntries(new URLSearchParams(init.body));
      if (b.image_url) created.push(b.image_url);
      return { ok: true, json: async () => ({ id: new URL(String(url)).pathname.endsWith('/media_publish') ? 'MEDIA' : 'c1' }) };
    }
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({ status_code: 'FINISHED', permalink: 'p' }) };
  };
  await publishImage({ igUserId: 'ig', imageUrl: cdn, caption: 'c' }, { token: 't', fetchImpl, sleep: async () => {} });
  assert.deepEqual(created, [shop]);
});
