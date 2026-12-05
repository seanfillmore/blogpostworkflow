/* rsc-free-bars.js: puts the 3 free Pure Unscented bars in the cart automatically.

   The automatic discount "3 free Pure Unscented bars with any order" makes the bars
   $0 once they are in the cart, but Shopify never adds a discounted item by itself,
   so between Nov 27 and Dec 5 only 2 orders used the offer. This script adds them.

   Rules (Sean, 2026-12-05):
   - When the cart holds anything other than the Pure Unscented single bar and fewer
     than 3 of those bars, add the missing bars, marked with the hidden line property
     `_rsc_free_gift` so they can be told apart from bars the shopper chose.
   - Add them once per cart. If the shopper deletes or reduces them, leave it.
   - If the cart no longer holds anything else, take the added bars back out, so
     nobody checks out with only free bars (the discount needs one other item).
   - After the discount ends (Jan 5 23:59:59 PST) add nothing and take added bars
     out, because they would ring up at full price.

   How: every POST to /cart/add, /cart/change, /cart/update or /cart/clear made with
   fetch() is held until the bars are added or removed, and if the caller asked for
   rendered sections (the cart drawer does) they are replaced with sections rendered
   after the change, so the drawer the theme draws already shows the bars. The pre-sell
   page posts to /cart/add.js and goes straight to /checkout; holding the response is
   what gets the bars into that checkout. A full-page add (no-JS form, /cart/add?id=
   link) is covered by a check on page load. Any failure here returns the original
   response untouched: this script may never break add to cart. */
(function () {
  var BAR_VARIANT = 45828179951786; // Pure Unscented single bar
  var FREE_QTY = 3;
  var START_MS = Date.parse('2026-11-27T08:00:00Z');
  var END_MS = Date.parse('2027-01-06T07:59:59Z'); // Jan 5 23:59:59 PST, the discount's endsAt
  var PROP = '_rsc_free_gift';
  var STORE_KEY = 'rscFreeBars';
  var MUTATION = /\/cart\/(add|change|update|clear)(\.js)?$/;

  function isGift(line) {
    return !!(line && line.properties && line.properties[PROP]);
  }

  /** Pure. cart = /cart.js shape; memo = { token, added } from the last decision.
      Returns { action: 'add', quantity } | { action: 'remove', keys } | { action: 'none' },
      plus the memo to store. */
  function plan(cart, memo, now) {
    var items = (cart && cart.items) || [];
    var token = cart && cart.token;
    var m = memo && memo.token === token ? { token: token, added: !!memo.added } : { token: token, added: false };
    var gifts = [], bars = 0, other = false;
    for (var i = 0; i < items.length; i++) {
      var l = items[i];
      if (Number(l.variant_id) === BAR_VARIANT) {
        bars += Number(l.quantity) || 0;
        if (isGift(l)) gifts.push(l.key);
      } else {
        other = true;
      }
    }
    var live = now >= START_MS && now <= END_MS;
    if (!live || !other) {
      if (gifts.length) return { action: 'remove', keys: gifts, memo: { token: token, added: false } };
      return { action: 'none', memo: m };
    }
    if (bars >= FREE_QTY || m.added) return { action: 'none', memo: m };
    return { action: 'add', quantity: FREE_QTY - bars, memo: { token: token, added: true } };
  }

  function urlOf(input) {
    if (typeof input === 'string') return input;
    return (input && input.url) || '';
  }
  function pathOf(url) {
    try { return new URL(url, 'https://x.invalid').pathname; } catch (e) { return ''; }
  }
  function isMutation(input, init) {
    var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    return method === 'POST' && MUTATION.test(pathOf(urlOf(input)));
  }

  /** The `sections` (and `sections_url`) a cart request asked Shopify to render. */
  function requestedSections(init) {
    var body = init && init.body;
    var sections = null, sectionsUrl = null;
    try {
      if (typeof body === 'string') {
        var j = JSON.parse(body);
        sections = j.sections; sectionsUrl = j.sections_url;
      } else if (body && typeof body.get === 'function') {
        sections = body.get('sections'); sectionsUrl = body.get('sections_url');
      }
    } catch (e) { /* not JSON: nothing requested */ }
    if (typeof sections === 'string') sections = sections.split(',');
    if (!sections || !sections.length) return null;
    return { sections: sections, sections_url: sectionsUrl || undefined };
  }

  var api = { plan: plan, isMutation: isMutation, requestedSections: requestedSections, BAR_VARIANT: BAR_VARIANT, FREE_QTY: FREE_QTY, END_MS: END_MS, PROP: PROP };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window === 'undefined' || !window.fetch || window.__rscFreeBars) return;
  window.__rscFreeBars = api;

  var win = window;
  var origFetch = win.fetch.bind(win);
  var JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };
  var queue = Promise.resolve();

  function readMemo() {
    try { return JSON.parse(win.localStorage.getItem(STORE_KEY) || 'null'); } catch (e) { return null; }
  }
  function writeMemo(m) {
    try { win.localStorage.setItem(STORE_KEY, JSON.stringify(m)); } catch (e) { /* private mode */ }
  }

  /** Bring the cart in line with plan(). Resolves to { changed, cart?, sections? }. */
  function ensure(want) {
    return origFetch('/cart.js', { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (cart) {
        if (!cart) return { changed: false };
        var p = plan(cart, readMemo(), Date.now());
        writeMemo(p.memo);
        if (p.action === 'none') return { changed: false };
        var extra = want ? { sections: want.sections.join(','), sections_url: want.sections_url } : {};
        var req;
        if (p.action === 'add') {
          var props = {}; props[PROP] = 'Free gift';
          req = origFetch('/cart/add.js', { method: 'POST', headers: JSON_HEADERS, credentials: 'same-origin',
            body: JSON.stringify(Object.assign({ items: [{ id: BAR_VARIANT, quantity: p.quantity, properties: props }] }, extra)) });
        } else {
          var updates = {};
          p.keys.forEach(function (k) { updates[k] = 0; });
          req = origFetch('/cart/update.js', { method: 'POST', headers: JSON_HEADERS, credentials: 'same-origin',
            body: JSON.stringify(Object.assign({ updates: updates }, extra)) });
        }
        return req.then(function (r) { return r.ok ? r.json() : null; }).then(function (res) {
          if (!res) return { changed: false };
          return { changed: true, sections: res.sections || null };
        });
      })
      .catch(function () { return { changed: false }; });
  }

  function serial(fn) {
    var run = queue.then(fn, fn);
    queue = run.catch(function () {});
    return run;
  }

  /** Redraw the cart count and drawer when nothing else will (page load, a request
      that asked for no sections). On the cart page, reload once. */
  function refreshUI() {
    if (/\/cart\/?$/.test(win.location.pathname)) {
      try {
        if (win.sessionStorage.getItem('rscFreeBarsReloaded')) return;
        win.sessionStorage.setItem('rscFreeBarsReloaded', '1');
      } catch (e) { return; }
      win.location.reload();
      return;
    }
    var ids = ['mini-cart', 'cart-icon-bubble', 'mobile-cart-icon-bubble'];
    origFetch(win.location.pathname + '?sections=' + ids.join(','), { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) {
        if (!s) return;
        ids.forEach(function (id) {
          var el = document.getElementById(id);
          if (!el || !s[id]) return;
          var inner = new DOMParser().parseFromString(s[id], 'text/html').querySelector('.shopify-section');
          if (inner) el.innerHTML = inner.innerHTML;
        });
      })
      .catch(function () {});
  }

  win.fetch = function (input, init) {
    var p = origFetch(input, init);
    var mutating;
    try { mutating = isMutation(input, init); } catch (e) { mutating = false; }
    if (!mutating) return p;
    return p.then(function (res) {
      if (!res || !res.ok) return res;
      var want = null;
      try { want = requestedSections(init); } catch (e) { want = null; }
      return serial(function () { return ensure(want); }).then(function (out) {
        if (!out.changed) return res;
        if (!want || !out.sections) { refreshUI(); return res; }
        return res.clone().json().then(function (body) {
          // /cart/change and /cart/update answer with the whole cart: re-read it so
          // item_count and totals match the drawer. /cart/add answers with the item.
          var isAdd = /\/cart\/add/.test(pathOf(urlOf(input)));
          var next = isAdd ? Promise.resolve(body)
            : origFetch('/cart.js', { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
                .then(function (r) { return r.ok ? r.json() : body; });
          return next.then(function (b) {
            b = Object.assign({}, b, { sections: out.sections });
            return new Response(JSON.stringify(b), { status: res.status, statusText: res.statusText,
              headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json' } });
          });
        }).catch(function () { refreshUI(); return res; });
      }, function () { return res; });
    });
  };

  function onLoad() {
    try { if (!/\/cart\/?$/.test(win.location.pathname)) win.sessionStorage.removeItem('rscFreeBarsReloaded'); } catch (e) {}
    serial(function () { return ensure(null); }).then(function (out) { if (out.changed) refreshUI(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onLoad);
  else onLoad();
})();
