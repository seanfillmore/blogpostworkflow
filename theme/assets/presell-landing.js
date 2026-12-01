/* presell-landing.js: the pack picker on the pre-sell landing pages
   (sections/presell-landing.liquid). Each pack is its own product (single,
   2-pack, 4-pack), so the cart gets ONE unit of the chosen pack's variant for
   the chosen scent. Every price comes from the markup, which Liquid filled from
   all_products; nothing here is a hardcoded price. Uses presell-buy.js's
   createBuy (POST /cart/add.js, then /checkout) and formatMoney. Without JS the
   form still posts the selected scent's single to /cart/add. */
(function () {
  /** "id|id|" + "cents|cents|" -> [{ id, cents }], an empty id meaning "no pack for this scent". */
  function parseTiers(ids, cents) {
    var a = String(ids || '').split('|');
    var c = String(cents || '').split('|');
    var out = [];
    for (var i = 0; i < a.length; i++) {
      var n = parseInt(c[i], 10);
      out.push({ id: a[i] || '', cents: isFinite(n) ? n : null });
    }
    return out;
  }

  /** Button copy: "[qty] [unit] [price]" filled in, single pass, literal values. */
  function ctaLabel(template, qty, unit, price) {
    var map = { '[qty]': String(qty), '[unit]': unit, '[price]': price };
    return String(template || '').replace(/\[(qty|unit|price)\]/g, function (m) { return map[m]; });
  }

  /**
   * Which tier stays selected: the wanted one if this scent has it, else the
   * single (index 0) if available, else the first that is. -1 when none is.
   */
  function pickIndex(tiers, wanted) {
    if (tiers[wanted] && tiers[wanted].id) return wanted;
    if (tiers[0] && tiers[0].id) return 0;
    for (var i = 0; i < tiers.length; i++) if (tiers[i].id) return i;
    return -1;
  }

  function bind(doc, win, Buy) {
    win = win || window;
    Buy = Buy || win.PresellBuy;
    var form = doc.querySelector('form[data-presell-tiers]');
    if (!form || !Buy) return null;
    var select = form.querySelector('select[name=id]');
    var cards = form.querySelectorAll('[data-tier]');
    var button = form.querySelector('[data-presell-submit]');
    var label = form.querySelector('[data-presell-submit-label]') || button;
    var errorEl = form.querySelector('[data-presell-error]');
    var noun = form.getAttribute('data-noun') || '';
    var nouns = form.getAttribute('data-nouns') || noun;
    var template = form.getAttribute('data-cta-template') || '';
    var money = function (c) { return Buy.formatMoney(c, '$'); };
    var buy = Buy.createBuy({
      fetch: function (u, o) { return win.fetch(u, o); },
      navigate: function (u) { win.location.href = u; }
    });

    var selected = 0;
    for (var i = 0; i < cards.length; i++) {
      var r = cards[i].querySelector('input');
      if (r && r.checked) selected = parseInt(cards[i].getAttribute('data-index'), 10) || 0;
    }

    function tiersNow() {
      var opt = select && select.options ? select.options[select.selectedIndex] : null;
      return opt ? parseTiers(opt.getAttribute('data-tier-ids'), opt.getAttribute('data-tier-cents')) : [];
    }

    function refresh() {
      var tiers = tiersNow();
      if (!tiers.length) return;
      var base = tiers[0].cents;
      selected = pickIndex(tiers, selected);
      for (var i = 0; i < cards.length; i++) {
        var card = cards[i];
        var idx = parseInt(card.getAttribute('data-index'), 10);
        var units = parseInt(card.getAttribute('data-units'), 10) || 1;
        var t = tiers[idx] || { id: '', cents: null };
        var ok = !!t.id && t.cents !== null;
        var input = card.querySelector('input');
        if (input) { input.disabled = !ok; input.checked = idx === selected; }
        card.classList.toggle('is-disabled', !ok);
        card.classList.toggle('is-selected', idx === selected);
        if (!ok) continue;
        var priceEl = card.querySelector('[data-tier-price]');
        if (priceEl) priceEl.textContent = money(t.cents);
        var cmp = card.querySelector('[data-tier-compare]');
        if (cmp) {
          var singly = base === null ? null : base * units;
          cmp.hidden = !(singly !== null && singly > t.cents);
          cmp.textContent = singly !== null ? money(singly) : '';
        }
        var unitEl = card.querySelector('[data-tier-unit]');
        if (unitEl) unitEl.textContent = money(Math.floor(t.cents / units)) + '/' + noun;
      }
      var chosen = tiers[selected];
      var chosenCard = null;
      for (var j = 0; j < cards.length; j++) if (parseInt(cards[j].getAttribute('data-index'), 10) === selected) chosenCard = cards[j];
      var u = chosenCard ? parseInt(chosenCard.getAttribute('data-units'), 10) || 1 : 1;
      if (button) button.disabled = !chosen || !chosen.id;
      if (label && chosen && chosen.id) label.textContent = ctaLabel(template, u, u > 1 ? nouns : noun, money(chosen.cents));
    }

    for (var k = 0; k < cards.length; k++) {
      (function (card) {
        var input = card.querySelector('input');
        if (input && input.addEventListener) input.addEventListener('change', function () {
          selected = parseInt(card.getAttribute('data-index'), 10) || 0;
          refresh();
        });
      })(cards[k]);
    }
    if (select && select.addEventListener) select.addEventListener('change', refresh);
    refresh();

    if (win.addEventListener) win.addEventListener('pageshow', function (e) {
      if (e && e.persisted) { refresh(); if (errorEl) errorEl.hidden = true; }
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (button.disabled) return;
      var t = tiersNow()[selected];
      if (!t || !t.id) return;
      button.disabled = true;
      if (errorEl) errorEl.hidden = true;
      buy.submit(t.id, 1).then(function (res) {
        if (!res.ok) {
          if (errorEl) { errorEl.textContent = res.error; errorEl.hidden = false; }
          button.disabled = false;
        }
      });
    });

    // The cart-drawer app (Zipify OCU) hijacks any form posting to /cart/add.
    // The action is only the no-JS fallback; with JS bound it has done its job.
    if (form.removeAttribute) form.removeAttribute('action');
    return { refresh: refresh, selected: function () { return selected; } };
  }

  var api = { parseTiers: parseTiers, ctaLabel: ctaLabel, pickIndex: pickIndex, bind: bind };
  if (typeof window !== 'undefined') {
    window.PresellLanding = api;
    var init = function () { bind(document, window); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
