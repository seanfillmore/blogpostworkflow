#!/usr/bin/env node
/**
 * Render a pre-sell LANDING page's copy into its theme template.
 *
 *   data/presell/<page>/content.json  (copy, gated by tests/theme/presell-landing.test.js)
 *   data/presell/<page>/media.json    (Shopify CDN urls, posters, image sizes)
 *     -> theme/templates/page.presell-<suffix>.json  (section presell-landing)
 *
 * The landing layout follows the sales-page checklist Sean shared on
 * 2026-12-01: hero (headline, three points, live price, one button, guarantee
 * under it), trust strip, before/after, benefits with creator video, the label
 * comparison, a mid-page button, reviews, FAQ, then a closing headline over the
 * pack picker. The water cooler page still uses the older listicle
 * (build-cream-template.mjs); the cream and lotion pages use this one.
 *
 * Source of truth is content.json: an editor change made on the live theme is
 * overwritten by the next build, and the test fails if the template in git
 * differs from what this produces. Edit content.json and re-run.
 *
 * NEVER RENDERED: content.theirLabel.sourceUrl / manufacturerUrl / product /
 * sourceNote / checkedOn, and every review's judgemeId. They exist so the
 * comparison and the reviews can be re-checked.
 *
 * Output is serialised the way Shopify writes theme JSON (two-space indent,
 * "/" escaped as "\/", trailing newline), deterministic and local only.
 *
 * Usage: node scripts/presell/build-landing-template.mjs [--page <name>|--all] [--check]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectRun } from '../../lib/is-direct-run.js';
import { serialize } from './build-cream-template.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const LANDING_PAGES = {
  'coconut-lotion': { dir: 'data/presell/coconut-lotion', template: 'theme/templates/page.presell-lotion.json' },
  'coconut-cream': { dir: 'data/presell/coconut-cream', template: 'theme/templates/page.presell-cream.json' },
};

export { serialize };

function reasonBlock(content, media, r) {
  const m = media[r.media.key];
  if (!m) throw new Error(`media.json has no entry for ${r.media.key}`);
  const settings = { number: r.n, title: r.title, body: r.body, media_kind: r.media.kind, media_url: m.url };
  if (r.media.kind === 'video') {
    const v = content.videos[r.media.key];
    if (!m.poster) throw new Error(`video ${r.media.key} has no poster`);
    Object.assign(settings, { media_alt: v.alt, poster_url: m.poster, caption: v.caption, captions_burned_in: v.burnedInCaptions });
  } else {
    settings.media_alt = content.images[r.media.key].alt;
  }
  return { type: 'reason', settings };
}

/** Pure: content + media -> template object. */
export function buildLandingTemplate(content, media) {
  if (content.reasons.length !== 5) throw new Error('expected five reasons');
  if (content.heroPoints.length !== 3) throw new Error('the hero carries three points');
  if (content.trust.length < 2 || content.trust.length > 4) throw new Error('the trust strip has two to four items');
  if (content.steps.items.length !== 3) throw new Error('the before/after row has three steps');
  if (content.reviews.length > 3) throw new Error('the reviews block has three slots');
  if (content.faq.items.length < 3 || content.faq.items.length > 6) throw new Error('the FAQ has three to six questions');
  const hero = media[content.hero.key];
  if (!hero || hero.kind !== 'image' || !Number.isInteger(hero.width)) throw new Error('the hero must be a still image with a recorded size');
  const buyImage = media[content.buyBox.image.key];
  if (!buyImage || buyImage.kind !== 'image' || !Number.isInteger(buyImage.width)) throw new Error('the buy-box image must be a still with a recorded size');

  const p = content.product;
  if (p.tiers[0].units !== 1 || p.tiers[0].handle !== p.handle) throw new Error('the first tier is the single product');
  if (!p.tiers.some((t) => t.units === p.defaultUnits)) throw new Error('defaultUnits must be one of the tiers');

  const trust = {};
  content.trust.forEach((t, i) => { trust[`item_${i + 1}`] = t; });
  const steps = { heading: content.steps.heading };
  content.steps.items.forEach((s, i) => {
    steps[`label_${i + 1}`] = s.label;
    steps[`title_${i + 1}`] = s.title;
    steps[`body_${i + 1}`] = s.body;
  });
  const reviews = { heading: content.reviewsHeading };
  content.reviews.forEach((r, i) => {
    reviews[`quote_${i + 1}`] = r.quote;
    reviews[`name_${i + 1}`] = r.name;
    reviews[`verified_${i + 1}`] = r.verified === true;
  });
  const faq = { heading: content.faq.heading };
  content.faq.items.forEach((f, i) => { faq[`q_${i + 1}`] = f.q; faq[`a_${i + 1}`] = f.a; });

  const [r1, r2, r3, r4, r5] = content.reasons;
  const b = content.buyBox;
  const ordered = [
    ['trust', { type: 'trust', settings: trust }],
    ['steps', { type: 'steps', settings: steps }],
    ['reason-1', reasonBlock(content, media, r1)],
    ['label-compare', {
      type: 'label-compare',
      settings: {
        heading: content.labelCompare.heading,
        ours_title: content.labelCompare.oursTitle,
        ours_note: content.labelCompare.oursNote,
        ours_list: content.ourLabel.join('\n'),
        theirs_title: content.labelCompare.theirsTitle,
        theirs_list: content.theirLabel.ingredients.join('\n'),
      },
    }],
    ['reason-2', reasonBlock(content, media, r2)],
    ['reason-3', reasonBlock(content, media, r3)],
    ['cta', { type: 'cta', settings: { label: content.midCta } }],
    ['reviews', { type: 'reviews', settings: reviews }],
    ['reason-4', reasonBlock(content, media, r4)],
    ['reason-5', reasonBlock(content, media, r5)],
    ['faq', { type: 'faq', settings: faq }],
    ['buy-box', {
      type: 'buy-box',
      settings: {
        closing_heading: b.closingHeading,
        closing_body: b.closingBody,
        image_url: buyImage.url,
        image_alt: content.images[b.image.key].alt,
        image_width: buyImage.width,
        image_height: buyImage.height,
        title: b.title,
        scent_label: b.scentLabel,
        pack_label: b.packLabel,
        offer_free_template: b.offerFreeTemplate,
        offer_save_template: b.offerSaveTemplate,
        free_shipping_label: b.freeShippingLabel,
        cta_template: b.ctaTemplate,
        cta_fallback: b.ctaFallback,
        shipping: b.shipping,
        guarantee: content.guarantee,
      },
    }],
  ];

  return {
    sections: {
      main: {
        type: 'presell-landing',
        settings: {
          eyebrow: content.eyebrow,
          headline: content.headline,
          ...(content.headlineVariants?.length ? { headline_variants: content.headlineVariants.map((v) => [v.key, v.headline, v.scent || '', v.heroImage || '', v.buyImage || '', v.heroAlt || '', v.buyAlt || ''].join(' | ').replace(/( \| )+$/, '')).join('\n') } : {}),
          intro: content.intro,
          hero_image: hero.url,
          hero_alt: content.hero.alt,
          hero_width: hero.width,
          hero_height: hero.height,
          hero_points: content.heroPoints.join('\n'),
          price_per_label: content.pricePerLabel,
          hero_offer: content.heroOffer,
          cta: content.cta,
          hero_meta: content.heroMeta,
          product_handle: p.handle,
          default_scent: p.defaultScent,
          tier_handles: p.tiers.map((t) => t.handle).join(','),
          tier_units: p.tiers.map((t) => t.units).join(','),
          default_units: p.defaultUnits,
          unit_noun: p.unitNoun,
          unit_noun_plural: p.unitNounPlural,
          free_shipping_min: p.freeShippingMin,
        },
        blocks: Object.fromEntries(ordered),
        block_order: ordered.map(([id]) => id),
      },
    },
    order: ['main'],
  };
}

function buildOne(name, check) {
  const page = LANDING_PAGES[name];
  if (!page) { console.error(`unknown page ${name}; known: ${Object.keys(LANDING_PAGES).join(', ')}`); return 2; }
  const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
  const out = serialize(buildLandingTemplate(read(`${page.dir}/content.json`), read(`${page.dir}/media.json`)));
  const target = join(ROOT, page.template);
  let current = null;
  try { current = readFileSync(target, 'utf8'); } catch { /* first build */ }
  if (check) {
    if (current !== out) { console.error(`${page.template} is out of date; rebuild it`); return 1; }
    console.log(`${page.template} is up to date`);
    return 0;
  }
  if (current === out) { console.log(`${page.template} unchanged`); return 0; }
  writeFileSync(target, out);
  console.log(`wrote ${page.template}`);
  return 0;
}

function main() {
  const argv = process.argv.slice(2);
  const check = argv.includes('--check');
  const names = argv.includes('--page') ? [argv[argv.indexOf('--page') + 1]] : Object.keys(LANDING_PAGES);
  let code = 0;
  for (const n of names) code = Math.max(code, buildOne(n, check));
  process.exit(code);
}

if (isDirectRun(import.meta.url)) main();
