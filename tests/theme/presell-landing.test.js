// tests/theme/presell-landing.test.js
//
// Pins the pre-sell LANDING pages (sections/presell-landing.liquid), built from
// data/presell/{coconut-lotion,coconut-cream}/content.json by
// scripts/presell/build-landing-template.mjs (2026-12-01).
//
// Both pages are COMMERCIAL surfaces (they end in a buy box), so every string and
// every chosen creator transcript must clear the health-claim gate on the default
// commercial surface, carry no em dash, never name the comparison brand, never
// name a petroleum ingredient or call the product an antiperspirant, and state
// the ingredient base exactly as config/ingredients.json does. The ingredient
// count is the message of the ads that send this traffic, so it is pinned in the
// headline, the steps and the label comparison.
//
// It also pins the section contract presell-landing.js binds to, lazy video, the
// pack picker's honesty rules, and the script's behaviour on a fake DOM.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSeoCopyFields } from '../../lib/seo-copy-health-gate.js';
import { buildLandingTemplate, serialize, LANDING_PAGES } from '../../scripts/presell/build-landing-template.mjs';
import { TARGETS, LANDING_FILES } from '../../scripts/presell/publish-cream-presell.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SECTION = readFileSync(join(ROOT, 'theme/sections/presell-landing.liquid'), 'utf8');
const CSS = readFileSync(join(ROOT, 'theme/assets/presell-landing.css'), 'utf8');
const JS_PATH = join(ROOT, 'theme/assets/presell-landing.js');
const ING = JSON.parse(readFileSync(join(ROOT, 'config/ingredients.json'), 'utf8'));
const markup = SECTION.replace(/{%-?\s*comment\s*-?%}[\s\S]*?{%-?\s*endcomment\s*-?%}/g, ' ');
const schema = JSON.parse(SECTION.match(/{%\s*schema\s*%}([\s\S]*?){%\s*endschema\s*%}/)[1]);
const PROVENANCE_PATHS = new Set(['theirLabel.sourceUrl', 'theirLabel.manufacturerUrl']);
const FREE_SHIPPING_MIN = 45;
// Marvin Aboagye's video says the CREAM has "6 ingredients" (the lotion's
// count). It is right on the lotion page and must never be on the cream page.
const MARVIN = 'submission_1893685c-d2c4-4cca-808a-f7767f105f51';

const PAGE_FACTS = {
  'coconut-lotion': { ingredients: ING.lotion, count: 6, noun: 'bottle' },
  'coconut-cream': { ingredients: ING.cream, count: 7, noun: 'jar' },
};

function strings(value, path = '', out = []) {
  if (typeof value === 'string') out.push([path, value]);
  else if (Array.isArray(value)) value.forEach((v, i) => strings(v, `${path}[${i}]`, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) strings(v, path ? `${path}.${k}` : k, out);
  }
  return out;
}

for (const [name, page] of Object.entries(LANDING_PAGES)) {
  const load = () => JSON.parse(readFileSync(join(ROOT, page.dir, 'content.json'), 'utf8'));
  const loadMedia = () => JSON.parse(readFileSync(join(ROOT, page.dir, 'media.json'), 'utf8'));
  const facts = PAGE_FACTS[name];
  // Rendered copy only: transcripts, notes and provenance never reach the page.
  const rendered = (c) => strings(c).filter(([p]) => !/^(videos\..*\.transcript|images\..*\.note|theirLabel\.|_|page$|reviews\[\d\]\.judgeme)/.test(p));

  test(`${name}: every string and every chosen transcript clears the commercial health gate`, () => {
    const c = load();
    const res = checkSeoCopyFields(Object.fromEntries(strings(c)));
    assert.equal(res.ok, true, JSON.stringify(res.blocking, null, 1));
    for (const [key, v] of Object.entries(c.videos)) {
      assert.ok(v.transcript && v.transcript.length > 40, `transcript for ${key}`);
      assert.equal(checkSeoCopyFields({ transcript: v.transcript }).ok, true, key);
    }
  });

  test(`${name}: no em dash, no comparison brand, no petroleum names, never antiperspirant`, () => {
    for (const [p, s] of strings(load())) {
      assert.ok(!s.includes('—'), `em dash at ${p}`);
      if (!PROVENANCE_PATHS.has(p)) assert.ok(!/palmer/i.test(s), `brand name at ${p}`);
      assert.ok(!/mineral oil|petrolatum|paraffin|antiperspirant/i.test(s), `forbidden term at ${p}: ${s}`);
    }
  });

  test(`${name}: the ingredient count is the through line and it is true`, () => {
    const c = load();
    const n = facts.count;
    assert.deepEqual(c.ourLabel, facts.ingredients.base_ingredients);
    assert.equal(c.ourLabel.length, n);
    assert.match(c.headline, new RegExp(`built on ${n} simple ingredients`));
    assert.match(c.labelCompare.oursTitle, new RegExp(`${n}-ingredient base`));
    assert.match(c.steps.items[1].title, new RegExp(['', '', '', '', '', '', 'Six', 'Seven'][n]));
    // A bare "N ingredients" total is only true for Pure Unscented; the copy says "base" or "built on".
    // A search headline that preselects Pure Unscented may state the total: it IS the base.
    const unscentedOnly = new Set((c.headlineVariants || []).map((v, i) => (v.scent === 'Pure Unscented' ? `headlineVariants[${i}].headline` : null)));
    for (const [p, s] of rendered(c)) {
      if (unscentedOnly.has(p) || /Pure Unscented/.test(s)) continue; // the total IS the base for Pure Unscented
      const img = p.match(/^images\.([^.]+)\.imageText/);
      if (img && /Pure Unscented/.test(c.images[img[1]].alt)) continue; // text baked into a Pure Unscented photo
      for (const m of s.matchAll(/\b(\d+) ingredients\b/g)) {
        if (Number(m[1]) === n) assert.match(s, /base|built on|starts from|Ours starts/, `bare ingredient total at ${p}: ${s}`);
      }
    }
    // Any count quoted for the comparison label is its real length.
    const copy = rendered(c).map(([, s]) => s).join(' ');
    for (const m of copy.matchAll(/lists (\d+) ingredients/g)) assert.equal(Number(m[1]), c.theirLabel.ingredients.length);
    assert.ok(c.theirLabel.ingredients.length >= 20);
    assert.match(c.theirLabel.checkedOn, /^\d{4}-\d{2}-\d{2}$/);
  });

  test(`${name}: reviews are verbatim 5-star Judge.me reviews, and "verified" means Judge.me says buyer`, () => {
    const c = load();
    assert.ok(c.reviews.length >= 2 && c.reviews.length <= 3);
    for (const r of c.reviews) {
      assert.match(r.name, /^\S+ [A-Z]\.$/, r.name);
      assert.ok(Number.isInteger(r.judgemeId), `judgemeId for ${r.name}`);
      assert.equal(r.verified, ['verified-purchase', 'buyer'].includes(r.judgemeVerified), `verified flag for ${r.name}`);
    }
  });

  test(`${name}: packs are the PDP ladder, and the static shipping and offer copy is true at the recorded prices`, () => {
    const c = load();
    const p = c.product;
    assert.deepEqual(p.tiers.map((t) => t.units), [1, 2, 4]);
    assert.equal(p.tiers[0].handle, facts.ingredients.shopify_handle);
    assert.equal(p.unitNoun, facts.noun);
    assert.ok(p.tiers.some((t) => t.units === p.defaultUnits));
    assert.ok(facts.ingredients.variations.some((v) => v.name === p.defaultScent), 'default scent is a real scent');
    const pr = p.recordedPrices;
    assert.match(pr.checkedOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(p.freeShippingMin, FREE_SHIPPING_MIN);
    assert.ok(pr['1'] < FREE_SHIPPING_MIN && pr['2'] >= FREE_SHIPPING_MIN && pr['4'] >= FREE_SHIPPING_MIN);
    assert.match(c.buyBox.closingBody, /Two or more/);
    assert.equal(pr['4'], pr['1'] * 3, '"Buy 3, get the 4th free" is the 4-pack price');
    assert.match(c.heroOffer, /4th free/);
    for (const k of ['offerFreeTemplate', 'offerSaveTemplate', 'ctaTemplate']) assert.equal(typeof c.buyBox[k], 'string');
    assert.match(c.buyBox.offerFreeTemplate, /\[paid\].*\[free\]/);
    assert.match(c.buyBox.ctaTemplate, /\[qty\] \[unit\].*\[price\]/);
    assert.ok(!/\$\d/.test(c.buyBox.ctaTemplate + c.pricePerLabel + c.heroOffer), 'no hardcoded price in live-priced copy');
  });

  test(`${name}: every static image shows Pure Unscented, the scent that IS the stated base (Sean, 2026-12-01)`, () => {
    const c = load();
    assert.equal(c.product.defaultScent, 'Pure Unscented', 'the preselected scent matches the photos');
    const keys = [c.hero.key, c.buyBox.image.key, ...c.reasons.filter((r) => r.media.kind === 'image').map((r) => r.media.key)];
    for (const k of keys) assert.match(c.images[k].alt, /Pure Unscented/, `${k} alt must name Pure Unscented: ${c.images[k].alt}`);
    assert.match(c.labelCompare.oursNote, /Pure Unscented is this base alone/);
    assert.ok(!/^From Real Skin Care/.test(c.intro), 'Sean removed the "From Real Skin Care." opener');
  });

  test(`${name}: media keys resolve to CDN files; Marvin's video is never on the cream page`, () => {
    const c = load();
    const m = loadMedia();
    const used = [c.hero.key, c.buyBox.image.key, ...c.reasons.map((r) => r.media.key)];
    for (const k of used) {
      assert.ok(m[k], `media.json missing ${k}`);
      assert.match(m[k].url, /^https:\/\/cdn\.shopify\.com\//, `${k} url`);
      if (m[k].kind === 'video') assert.match(m[k].poster || '', /^https:\/\/cdn\.shopify\.com\//, `${k} poster`);
      else assert.ok(Number.isInteger(m[k].width) && Number.isInteger(m[k].height), `${k} size`);
    }
    for (const r of c.reasons) assert.equal(r.media.kind === 'video', r.media.key in c.videos, `${r.media.key} kind`);
    assert.equal(c.hero.kind, 'image', 'the first screen keeps a still');
    if (name === 'coconut-cream') {
      assert.ok(!JSON.stringify(c).includes(MARVIN));
      assert.ok(!JSON.stringify(m).includes('1893685c'));
    }
  });

  test(`${name}: the committed template is exactly what the build produces`, () => {
    const built = serialize(buildLandingTemplate(load(), loadMedia()));
    assert.equal(readFileSync(join(ROOT, page.template), 'utf8'), built);
    const t = JSON.parse(built);
    assert.equal(t.sections.main.type, 'presell-landing');
    assert.ok(!built.includes('vitacost') && !built.includes('palmers.com'), 'comparison provenance rendered');
    assert.ok(!/judgeme/i.test(built), 'review ids rendered');
  });

  test(`${name}: every template setting is declared in the section schema`, () => {
    const t = JSON.parse(readFileSync(join(ROOT, page.template), 'utf8'));
    const main = t.sections.main;
    const declared = new Set(schema.settings.map((s) => s.id).filter(Boolean));
    for (const k of Object.keys(main.settings)) assert.ok(declared.has(k), `section setting ${k}`);
    for (const b of Object.values(main.blocks)) {
      const def = schema.blocks.find((d) => d.type === b.type);
      assert.ok(def, `block type ${b.type}`);
      const ids = new Set(def.settings.map((s) => s.id));
      for (const k of Object.keys(b.settings)) assert.ok(ids.has(k), `${b.type}.${k}`);
    }
  });
}

// ── Section ─────────────────────────────────────────────────────────────────

test('schema labels fit Shopify limits (70 per label, 50 per header)', () => {
  const all = [...schema.settings, ...schema.blocks.flatMap((b) => b.settings)];
  for (const s of all) {
    if (s.label) assert.ok(s.label.length <= 70, `label ${s.label}`);
    if (s.type === 'header') assert.ok(s.content.length <= 50, `header ${s.content}`);
  }
});

test('hero is one still with fetchpriority high; every <video> is lazy (data-src, no src, preload none)', () => {
  const hero = markup.match(/<header class="presell-hero[\s\S]*?<\/header>/)[0];
  assert.ok(!/<video/.test(hero));
  assert.match(hero, /fetchpriority="high"/);
  const vids = markup.match(/<video\b[^>]*>/g) || [];
  assert.ok(vids.length >= 1);
  for (const v of vids) {
    assert.match(v, /data-src=/);
    assert.ok(!/\ssrc=/.test(v), 'eager src on a video');
    assert.match(v, /preload="none"/);
    assert.match(v, /muted/);
    assert.match(v, /playsinline/);
  }
  assert.ok(!/<source\b/.test(markup));
  assert.match(markup, /addEventListener\('scroll', startVideos, \{ passive: true, once: true \}\)/);
});

test('buy-box contract presell-landing.js binds to', () => {
  for (const a of ['form data-presell-tiers id="presell-buy"', 'name="id"', 'data-tier-ids=', 'data-tier-cents=', 'name="presell-tier"', 'data-tier data-units=', 'data-index=', 'data-tier-price', 'data-tier-compare', 'data-tier-unit', 'data-presell-submit', 'data-presell-submit-label', 'data-presell-error', 'data-cta-template=', 'data-noun=', 'data-nouns=']) {
    assert.ok(markup.includes(a), a);
  }
  // Prices come from all_products, never a setting.
  const bb = markup.match(/{%-?\s*when 'buy-box'\s*-?%}([\s\S]*?){%-?\s*endcase\s*-?%}/)[1];
  assert.ok(!/\$\d/.test(bb.replace(/{[{%][\s\S]*?[}%]}/g, '')), 'hardcoded price in the buy box');
  assert.match(SECTION, /all_products\[th\]/);
  // The free-unit offer prints only on an exact whole number of singles.
  assert.match(SECTION, /paid_r == 0 and paid_x < units and paid_x > 0/);
  // Free shipping only on a multi-unit tier at or over the minimum when one unit is under.
  assert.match(SECTION, /units > 1 and t_cents >= free_ship_cents and base_cents < free_ship_cents/);
});

test('"Verified buyer" prints only on a review flagged verified', () => {
  assert.match(markup, /{% if s\[vk\] %} <span>Verified buyer<\/span>{% endif %}/);
  assert.equal((markup.match(/Verified buyer/g) || []).length, 1);
});

test('no third-party scripts; no robots meta; the Klaviyo popup is still blocked through presell-buy.js', () => {
  for (const m of markup.matchAll(/<script\b[^>]*\bsrc=[^>]*>/g)) assert.match(m[0], /\| asset_url/, m[0]);
  assert.ok(!/name="robots"/.test(markup));
  assert.match(markup, /'presell.css' \| asset_url/);
  assert.match(markup, /'presell-buy.js' \| asset_url/);
  assert.ok(markup.indexOf("'presell-buy.js'") < markup.indexOf("'presell-landing.js'"), 'createBuy must exist before the landing script binds');
  assert.ok(!/display:\s*none/.test(CSS.match(/kl-teaser[\s\S]*?}/)[0]), 'display:none breaks Klaviyo\'s close');
});

test('a Klaviyo popup the script fails to close can never swallow taps: every descendant is pointer-events none', () => {
  // 2026-12-02: the dialog matched, its children (pointer-events:auto from
  // Klaviyo's reset) did not, and an invisible popup blocked every tap.
  for (const t of ['POPUP', 'FLYOUT']) {
    assert.match(CSS, new RegExp(`div\\[role="dialog"\\]:has\\(\\[data-testid="${t}"\\]\\) \\*`), `${t} descendants`);
  }
  assert.match(CSS, /\[class\*="kl-teaser"\] \*/);
  const rule = CSS.match(/div\[role="dialog"\]:has\(\[data-testid="POPUP"\]\),[\s\S]*?\{([^}]*)\}/)[1];
  assert.match(rule, /pointer-events:\s*none\s*!important/);
  assert.doesNotMatch(rule, /display:\s*none/);
});

test('the search-headline swap uses textContent and an allowlisted ?v= key', () => {
  assert.match(SECTION, /\[\?&\]v=\(\[a-z0-9-\]\{1,32\}\)/);
  assert.match(SECTION, /textContent = f\[1\]/);
  assert.doesNotMatch(SECTION, /innerHTML/);
  assert.ok(SECTION.indexOf('window.__presellScent) {') < SECTION.indexOf("'presell-landing.js' | asset_url"));
});

test('copy hardcoded in the section is clean', () => {
  const literal = markup.replace(/{%[\s\S]*?%}|{{[\s\S]*?}}/g, ' ').replace(/<[^>]+>/g, ' ').replace(/<script>[\s\S]*?<\/script>/g, ' ');
  assert.equal(checkSeoCopyFields({ section: literal }).ok, true);
  assert.ok(!SECTION.includes('—'));
});

// ── Publish targets ─────────────────────────────────────────────────────────

test('publish targets ship the landing section and assets before either template', () => {
  for (const name of ['coconut-cream', 'coconut-lotion']) {
    const keys = TARGETS[name].files.map((f) => f.key);
    const tpl = name === 'coconut-cream' ? 'templates/page.presell-cream.json' : 'templates/page.presell-lotion.json';
    for (const f of LANDING_FILES) assert.ok(keys.indexOf(f.key) >= 0 && keys.indexOf(f.key) < keys.indexOf(tpl), `${name}: ${f.key} before ${tpl}`);
    assert.ok(!keys.includes('templates/page.presell-water-cooler.json'));
  }
  assert.equal(TARGETS['coconut-lotion'].page.handle, 'coconut-body-lotion');
  assert.equal(TARGETS['coconut-lotion'].page.template_suffix, 'presell-lotion');
  // Live since PR #1226 (2026-12-01): every landing file's expected "before" is main.
  assert.equal(TARGETS['coconut-lotion'].files.find((f) => f.key === 'templates/page.presell-lotion.json').before, 'origin/main');
  assert.equal(TARGETS['coconut-cream'].files.find((f) => f.key === 'templates/page.presell-cream.json').before, 'origin/main');
  for (const f of LANDING_FILES) assert.equal(f.before, 'origin/main');
});

// ── presell-landing.js ──────────────────────────────────────────────────────

// The package is ESM, so a .js asset cannot be require()d. Evaluate it the way a
// classic script runs, with a CommonJS `module` in scope (as presell-buy.test.js does).
const loadAsset = (p) => { const mod = { exports: {} }; new Function('module', readFileSync(p, 'utf8'))(mod); return mod.exports; };
const L = loadAsset(JS_PATH);
const Buy = loadAsset(join(ROOT, 'theme/assets/presell-buy.js'));

test('parseTiers / ctaLabel / pickIndex', () => {
  assert.deepEqual(L.parseTiers('11|22|', '3000|5600|'), [{ id: '11', cents: 3000 }, { id: '22', cents: 5600 }, { id: '', cents: null }]);
  assert.equal(L.ctaLabel('Add [qty] [unit] to cart · [price]', 2, 'bottles', '$56'), 'Add 2 bottles to cart · $56');
  assert.equal(L.ctaLabel('[price] [price]', 1, 'x', '$1'), '$1 $1');
  const t = L.parseTiers('1|2|', '3000|5600|');
  assert.equal(L.pickIndex(t, 2), 0, 'no 4-pack for this scent falls back to the single');
  assert.equal(L.pickIndex(t, 1), 1);
  assert.equal(L.pickIndex(L.parseTiers('||', '||'), 1), -1);
});

// Minimal fake DOM for bind().
function el(attrs = {}) {
  const node = {
    attrs: { ...attrs }, children: [], listeners: {}, textContent: '', hidden: false, disabled: false, checked: false,
    classes: new Set(),
    getAttribute(n) { return this.attrs[n] ?? null; },
    setAttribute(n, v) { this.attrs[n] = String(v); },
    removeAttribute(n) { delete this.attrs[n]; },
    hasAttribute(n) { return n in this.attrs; },
    addEventListener(t, fn) { this.listeners[t] = fn; },
    classList: { toggle(c, on) { on ? node.classes.add(c) : node.classes.delete(c); }, contains(c) { return node.classes.has(c); } },
    querySelector(sel) { return this.find(sel)[0] || null; },
    querySelectorAll(sel) { return this.find(sel); },
    find(sel) {
      const out = [];
      const match = (n) => {
        if (sel === 'input') return n.tag === 'input';
        const m = sel.match(/^\[([\w-]+)\]$/);
        if (m) return m[1] in n.attrs;
        if (sel === 'select[name=id]') return n.tag === 'select';
        if (sel === 'form[data-presell-tiers]') return n.tag === 'form';
        return false;
      };
      const walk = (n) => { for (const c of n.children) { if (match(c)) out.push(c); walk(c); } };
      walk(this);
      return out;
    },
  };
  return node;
}

function fakePage() {
  const form = el({ 'data-presell-tiers': '', 'data-noun': 'bottle', 'data-nouns': 'bottles', 'data-cta-template': 'Add [qty] [unit] to cart · [price]', action: '/cart/add' });
  form.tag = 'form';
  const options = [
    Object.assign(el({ 'data-scent': 'Coconut Breeze', 'data-tier-ids': '101|201|401', 'data-tier-cents': '3000|5600|9000' }), { value: '101' }),
    Object.assign(el({ 'data-scent': 'Lavender & Rose', 'data-tier-ids': '102||', 'data-tier-cents': '3000||' }), { value: '102' }),
  ];
  const select = el(); select.tag = 'select'; select.options = options; select.selectedIndex = 0;
  form.children.push(select);
  const cards = [1, 2, 4].map((u, i) => {
    const card = el({ 'data-tier': '', 'data-units': String(u), 'data-index': String(i) });
    const input = el(); input.tag = 'input'; input.checked = u === 2;
    const price = el({ 'data-tier-price': '' }), cmp = el({ 'data-tier-compare': '' }), unit = el({ 'data-tier-unit': '' });
    card.children.push(input, price, cmp, unit);
    return card;
  });
  form.children.push(...cards);
  const button = el({ 'data-presell-submit': '' }); const label = el({ 'data-presell-submit-label': '' });
  button.children.push(label);
  const error = el({ 'data-presell-error': '' }); error.hidden = true;
  form.children.push(button, error);
  const doc = { querySelector: (s) => (s === 'form[data-presell-tiers]' ? form : null) };
  const calls = [];
  const win = {
    fetch: (u, o) => { calls.push({ u, body: JSON.parse(o.body) }); return Promise.resolve({ ok: true }); },
    location: { href: '' }, addEventListener() {},
  };
  return { form, select, cards, button, label, error, doc, win, calls };
}

test('bind: the default 2-pack is selected, cards are priced, the button names the pack and price', () => {
  const pg = fakePage();
  L.bind(pg.doc, pg.win, Buy);
  assert.equal(pg.label.textContent, 'Add 2 bottles to cart · $56');
  assert.equal(pg.cards[2].querySelector('[data-tier-price]').textContent, '$90');
  assert.equal(pg.cards[2].querySelector('[data-tier-compare]').textContent, '$120');
  assert.equal(pg.cards[2].querySelector('[data-tier-compare]').hidden, false);
  assert.equal(pg.cards[2].querySelector('[data-tier-unit]').textContent, '$22.50/bottle');
  assert.ok(pg.cards[1].classList.contains('is-selected'));
  assert.equal(pg.form.getAttribute('action'), null, 'action dropped so the cart-drawer app cannot hijack the add');
});

test('bind: a scent with no packs disables them and falls back to the single', () => {
  const pg = fakePage();
  L.bind(pg.doc, pg.win, Buy);
  pg.select.selectedIndex = 1;
  pg.select.listeners.change();
  assert.equal(pg.cards[1].querySelector('input').disabled, true);
  assert.equal(pg.cards[2].querySelector('input').disabled, true);
  assert.ok(pg.cards[0].classList.contains('is-selected'));
  assert.equal(pg.label.textContent, 'Add 1 bottle to cart · $30');
});

test('bind: submit adds ONE unit of the chosen pack variant, then goes to checkout', async () => {
  const pg = fakePage();
  L.bind(pg.doc, pg.win, Buy);
  pg.cards[2].querySelector('input').listeners.change();
  pg.form.listeners.submit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(pg.calls.map((c) => c.body), [{ items: [{ id: 401, quantity: 1 }] }]);
  assert.equal(pg.calls[0].u, '/cart/add.js');
  assert.equal(pg.win.location.href, '/checkout');
});

test('the lotion page and cream page exist as LANDING_PAGES; water cooler is not one', () => {
  assert.deepEqual(Object.keys(LANDING_PAGES).sort(), ['coconut-cream', 'coconut-lotion']);
  assert.ok(existsSync(join(ROOT, 'theme/templates/page.presell-water-cooler.json')));
});
