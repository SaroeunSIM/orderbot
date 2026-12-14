// ==UserScript==
// @name         Order Bot — Fill cart (E-Get, Grab)
// @description  Adds the team's round to your E-Get or Grab cart. Runs only on links from the Order Bot (#ob=…). You still check the cart and pay yourself.
// @version      1.3
// @match        https://takeaway.e-gets.com/*
// @match        https://food.grab.com/*
// @run-at       document-idle
// @grant        GM.xmlHttpRequest
// @inject-into  content
// ==/UserScript==
/*
 * How it works
 *   The bot's "🛒 Fill cart" button opens the shop page with a marker:
 *     …/shop?shop_id=34777#ob=C-20261207.ab12cd34&api=https%3A%2F%2Fscript.google.com%2F…
 *   Only then does this script run. It asks the bot for the round's items
 *   (item names, size, sugar and quantity — no names of people), then for each
 *   one taps SELECT → the options → quantity → ADD TO CART (E-Get) or the
 *   quick-add + (Grab), like you would. It never taps Payment, ORDER NOW or
 *   Review Order.
 */
(function () {
  'use strict';
  var hash = location.hash || '';
  var mOb = hash.match(/[#&]ob=([^&]+)/);
  if (!mOb) return;                                   // normal browsing: do nothing
  var mApi = hash.match(/[#&]api=([^&]+)/);
  var rid = decodeURIComponent(mOb[1]).split('.')[0];
  var sig = decodeURIComponent(mOb[1]).split('.')[1] || '';
  var api = mApi ? decodeURIComponent(mApi[1]) : '';
  // Remove the marker at once, so reloading the page can't add everything twice.
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
  try { if (sessionStorage.getItem('ob_filled_' + rid)) return showDone('Already filled for this round. Reopen the link from Telegram to fill again.'); } catch (e) {}

  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var txt = function (e) { return (e && e.textContent || '').replace(/\s+/g, ' ').trim(); };
  var low = function (s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); };
  // Pop-ups are position:fixed, so offsetParent is always null for them — check size and place instead.
  var visible = function (e) {
    if (!e) return false;
    for (var n = e; n && n.nodeType === 1; n = n.parentElement) {
      var cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    }
    var r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top < innerHeight && r.bottom > 0;
  };
  var esc = function (s) { return String(s).replace(/[&<>]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }); };

  // ---- small panel at the top of the page -----------------------------------
  var panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;left:10px;right:10px;top:10px;z-index:2147483647;background:#17212b;color:#f5f5f5;' +
    'font:15px/1.45 -apple-system,system-ui,sans-serif;border-radius:14px;padding:12px 14px;box-shadow:0 10px 30px rgba(0,0,0,.35);max-height:70vh;overflow:auto';
  function say(html) { panel.innerHTML = html; if (!panel.parentNode) document.body.appendChild(panel); }
  function closeBtn() { return '<div style="text-align:right;margin-top:8px"><button id="ob-x" style="background:#2b5278;color:#fff;border:0;border-radius:9px;padding:7px 14px;font:inherit">OK</button></div>'; }
  function wireClose() { var b = document.getElementById('ob-x'); if (b) b.onclick = function () { panel.remove(); }; }
  function showDone(msg) { say('🛒 ' + esc(msg) + closeBtn()); wireClose(); }

  var GRAB = /(^|\.)food\.grab\.com$/.test(location.hostname);
  function cartCount() {
    if (GRAB) {
      // Wide screens show a number on the bag (FoodCartTip); the phone layout does not,
      // so also add up the numbers on the dish cards (each dish counted once).
      var tip = Number(txt(document.querySelector('[class*="FoodCartTip"]')) || 0), seen = {}, sum = 0;
      [].forEach.call(document.querySelectorAll('[class*="menuItem___"]'), function (mi) {
        var n = Number(txt(mi.querySelector('[class*="quickAdder"] .quantity')) || 0);
        var k = low(txt(mi.querySelector('[class*="itemNameTitle"]')));
        if (n && !(k in seen)) { seen[k] = 1; sum += n; }
      });
      return Math.max(tip, sum);
    }
    var m = (document.body.innerText || '').match(/(\d+)\s*Items?\s*Discount/i); return m ? Number(m[1]) : 0;
  }

  // ---- Grab (food.grab.com) ----------------------------------------------------
  // Every dish card has a quick-add button: tap once = 1 in the basket, then a
  // − n + stepper appears. Grab pages may be in English or Khmer, so the bot
  // sends every name it knows for the dish.
  function grabCard(names) {
    var want = (names || []).map(low).filter(Boolean);
    return [].filter.call(document.querySelectorAll('[class*="menuItem___"]'), function (mi) {
      return want.indexOf(low(txt(mi.querySelector('[class*="itemNameTitle"]')))) > -1;
    })[0] || null;
  }
  function grabCloseDialogs() {
    [].forEach.call(document.querySelectorAll('.ant-modal-close, [aria-label="Close"], [class*="closeButton"]'), function (b) { if (visible(b)) b.click(); });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
  }
  /** How many of this dish the page says are in the basket (all copies of the card). */
  function grabQty(names) {
    var want = (names || []).map(low).filter(Boolean), best = 0;
    [].forEach.call(document.querySelectorAll('[class*="menuItem___"]'), function (mi) {
      if (want.indexOf(low(txt(mi.querySelector('[class*="itemNameTitle"]')))) === -1) return;
      var n = Number(txt(mi.querySelector('[class*="quickAdder"] .quantity')) || 0);
      if (n > best) best = n;
    });
    return best;
  }
  function grabDialogOpen() {
    return [].some.call(document.querySelectorAll('[role="dialog"], .ant-modal-wrap, [class*="Modal___"], [class*="modal___"]'), visible);
  }
  /** Tap, then wait up to 2 s for the dish's number (or the basket) to go up. */
  async function grabTapAndWait(tap, names, before, cartBefore) {
    tap.click();
    for (var w = 0; w < 10; w++) {
      await sleep(200);
      if (grabQty(names) > before || cartCount() > cartBefore) return true;
    }
    return false;
  }
  async function grabAdd(line) {
    var warn = [];
    var names = (line.names && line.names.length ? line.names : [line.name]);
    var want = Number(line.qty) || 1;
    var card = grabCard(names);
    for (var t = 0; !card && t < 10; t++) {                   // long menus draw as you scroll
      window.scrollBy(0, innerHeight); await sleep(300); card = grabCard(names);
    }
    if (!card) return { ok: false, why: 'not found on this page' };
    if (/disable/i.test(String(card.className))) return { ok: false, why: 'sold out' };
    card.scrollIntoView({ block: 'center' });
    await sleep(350);
    var qa = card.querySelector('[class*="quickAdder"]');
    var btn = qa && qa.querySelector('[class*="quickAddButton"]');
    if (!btn) return { ok: false, why: 'no add button' };

    var start = grabQty(names), added = 0;
    // First one: the + button.
    if (!start) {
      var ok = await grabTapAndWait(btn, names, 0, cartCount());
      if (!ok) {
        if (grabDialogOpen()) { grabCloseDialogs(); return { ok: false, why: 'this dish asks for choices — add it yourself' }; }
        return { ok: false, why: 'Grab did not add it — try adding it yourself' };
      }
      added = 1;
    }
    // More: the + of the stepper (it opens when you tap the number).
    while (added < want) {
      var now = grabQty(names);
      var inc = [].filter.call(qa.querySelectorAll('.btn.inc'), visible)[0];
      if (!inc) { btn.click(); await sleep(600); inc = [].filter.call(qa.querySelectorAll('.btn.inc'), visible)[0]; }
      if (!inc) { if (grabDialogOpen()) grabCloseDialogs(); break; }
      if (!(await grabTapAndWait(inc, names, now, cartCount()))) break;
      added++;
    }
    if (!added) return { ok: false, why: 'Grab did not add it — try adding it yourself' };
    if (added < want) warn.push('added ' + added + ' of ' + want + ' — change it to ' + (start + want) + ' in the basket');
    if (line.opts || (line.sugar !== '' && line.sugar !== undefined && line.sugar !== null)) {
      warn.push('choices (' + [line.opts, line.sugar !== '' && line.sugar !== undefined ? 'sugar ' + line.sugar : ''].filter(Boolean).join(', ') + ') not set — check in the basket');
    }
    if (line.limit && want > line.limit) warn.push('promo price is for ' + line.limit + ' only — check the basket');
    return { ok: true, warn: warn, added: added };
  }
  function ask(html, yes, no) {
    return new Promise(function (done) {
      say(html + '<div style="text-align:right;margin-top:10px">' +
        '<button id="ob-no" style="background:transparent;color:#9fb0c0;border:0;padding:7px 12px;font:inherit">' + esc(no) + '</button>' +
        '<button id="ob-yes" style="background:#2b5278;color:#fff;border:0;border-radius:9px;padding:7px 14px;font:inherit">' + esc(yes) + '</button></div>');
      document.getElementById('ob-yes').onclick = function () { done(true); };
      document.getElementById('ob-no').onclick = function () { done(false); };
    });
  }

  // ---- ask the bot for the items ---------------------------------------------
  function getData() {
    var body = JSON.stringify({ ob_app: 1, op: 'cart', rid: rid, sig: sig });
    if (typeof GM !== 'undefined' && GM.xmlHttpRequest) {
      return new Promise(function (ok, bad) {
        GM.xmlHttpRequest({ method: 'POST', url: api, data: body, headers: { 'Content-Type': 'text/plain' },
          onload: function (r) { try { ok(JSON.parse(r.responseText)); } catch (e) { bad(new Error('Bad answer from the bot')); } },
          onerror: function () { bad(new Error('Could not reach the bot')); } });
      });
    }
    return fetch(api, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: body }).then(function (r) { return r.json(); });
  }

  // ---- find an item on the page (loads other tabs if needed) -----------------
  function cardNow(names) {
    var want = [].concat(names).map(low).filter(Boolean);
    return [].filter.call(document.querySelectorAll('.goods-item'), function (g) {
      return want.indexOf(low(txt(g.querySelector('.goods-title')))) > -1;
    })[0] || null;
  }
  async function findCard(name) {
    var c = cardNow(name);
    if (c) return c;
    var tabs = [].slice.call(document.querySelectorAll('.van-tab'));
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].click();
      await sleep(700);
      c = cardNow(name);
      if (c) return c;
      for (var k = 0; k < 6; k++) {                    // long lists load more as you scroll
        var all = document.querySelectorAll('.goods-item'), before = all.length;
        if (all.length) all[all.length - 1].scrollIntoView();
        await sleep(400);
        c = cardNow(name);
        if (c) return c;
        if (document.querySelectorAll('.goods-item').length === before) break;   // nothing more to load
      }
    }
    return null;
  }

  async function waitPop() {
    for (var i = 0; i < 20; i++) {
      var p = [].filter.call(document.querySelectorAll('.goods-sku-pop'), visible)[0];
      if (p) return p;
      await sleep(150);
    }
    return null;
  }

  // ---- pick the options in the SELECT pop-up ---------------------------------
  function chooseOptions(pop, line, warn) {
    var parts = String(line.opts || '').split(/\s*,\s*/).map(low).filter(Boolean);
    [].forEach.call(pop.querySelectorAll('.sku-type'), function (grp) {
      var gname = txt(grp.querySelector('h5'));
      var cells = [].slice.call(grp.querySelectorAll('.van-cell'));
      var label = function (c) { return txt(c.querySelector('.van-cell__title')); };
      var isOn = function (c) { return !!c.querySelector('.van-radio__icon--checked, .van-checkbox__icon--checked'); };
      var pickCell = function (c) { if (!isOn(c)) c.click(); };
      var hits = [];
      if (/sugar|sweet|ស្ករ/i.test(gname)) {
        if (line.sugar === '' || line.sugar === null || line.sugar === undefined) { warn.push('no sugar chosen — left as ' + (cells.filter(isOn).map(label)[0] || '?')); return; }
        hits = cells.filter(function (c) { var n = label(c).match(/\d+/); return n && Number(n[0]) === Number(line.sugar); });
        if (!hits.length) { warn.push('sugar ' + line.sugar + '% not offered here'); return; }
      } else if (/\bice\b|temp|hot|cold|ទឹកកក/i.test(gname)) {
        var ice = low(line.ice);
        if (!ice) return;
        hits = cells.filter(function (c) { return low(label(c)) === ice; });
        if (!hits.length) hits = cells.filter(function (c) { return low(label(c)).indexOf(ice) > -1 || ice.indexOf(low(label(c))) > -1; });
        if (!hits.length) { warn.push(gname + ' "' + line.ice + '" not offered'); return; }
      } else {
        var g = low(gname);
        hits = cells.filter(function (c) {
          var v = low(label(c));
          return parts.some(function (p) { return p === v || p === g + ' ' + v || (p.indexOf(g) === 0 && p.slice(g.length).trim() === v); });
        });
        if (!hits.length) return;                      // nothing asked: keep the shop's default
      }
      if (/checkbox/.test(grp.className)) hits.forEach(pickCell);
      else pickCell(hits[0]);
    });
  }

  // E-Get's ADD TO CART *sets* the quantity of that drink + choices (it does not
  // add to it), and the pop-up remembers the last quantity used. So we keep a
  // tally per drink + choices and set the pop-up to the exact running total.
  var skuDone = {};
  function popInput(pop) {
    var plus = pop.querySelector('.stepper-plus');
    for (var el = plus && plus.parentElement, up = 0; el && up < 3; el = el.parentElement, up++) {
      var i = el.querySelector('input:not([type="text"][placeholder]), .stepper-input, [class*="stepper"] input');
      if (i) return i;
      var n = [].filter.call(el.querySelectorAll('*'), function (e) { return !e.children.length && /^\d+$/.test(txt(e)); })[0];
      if (n) return n;
    }
    return null;
  }
  function popQty(pop) { var i = popInput(pop); if (!i) return null; var v = i.value !== undefined && i.tagName === 'INPUT' ? i.value : txt(i); return Number(v) || 0; }
  async function setPopQty(pop, target) {
    for (var k = 0; k < 40; k++) {
      var v = popQty(pop);
      if (v === null || v === target) return v;
      var b = pop.querySelector(v < target ? '.stepper-plus' : '.stepper-minus');
      if (!b) return v;
      b.click();
      await sleep(120);
    }
    return popQty(pop);
  }
  function popSig(pop, name) {
    var on = [].map.call(pop.querySelectorAll('.van-cell'), function (c) {
      return c.querySelector('.van-radio__icon--checked, .van-checkbox__icon--checked') ? low(txt(c.querySelector('.van-cell__title'))) : null;
    }).filter(Boolean).sort();
    return low(name) + '|' + on.join(',');
  }

  async function addLine(line) {
    if (GRAB) return grabAdd(line);
    var warn = [];
    var card = await findCard(line.names && line.names.length ? line.names : [line.name]);
    if (!card) return { ok: false, why: 'not found on this page' };
    card.scrollIntoView({ block: 'center' });
    await sleep(350);
    var select = [].filter.call(card.querySelectorAll('*'), function (e) { return !e.children.length && txt(e) === 'SELECT'; })[0];
    if (select) {
      select.click();
      var pop = await waitPop();
      if (!pop) return { ok: false, why: 'options did not open' };
      await sleep(250);
      chooseOptions(pop, line, warn);
      await sleep(200);
      var sig = popSig(pop, line.name);
      var target = (skuDone[sig] || 0) + (Number(line.qty) || 1);
      var got = await setPopQty(pop, target);
      if (got === null) {                              // no number box: fall back to tapping + from 1
        var plus = pop.querySelector('.stepper-plus');
        for (var q = 1; q < line.qty && plus; q++) { plus.click(); await sleep(150); }
      } else if (got !== target) {
        warn.push('quantity box shows ' + got + ', wanted ' + target + ' — check it in the cart');
      }
      var cartBefore = cartCount();
      var add = [].filter.call(pop.querySelectorAll('button'), function (b) { return /add.?to.?cart/i.test(txt(b)) || /add-cart/.test(b.className); })[0];
      if (!add) return { ok: false, why: 'no ADD TO CART button' };
      add.click();
      for (var w = 0; w < 15 && visible(pop); w++) await sleep(150);
      if (visible(pop)) {                              // still open: a required choice is missing
        var x = [].filter.call(document.querySelectorAll('.van-popup__close-icon'), visible)[0];
        if (x) x.click();
        return { ok: false, why: 'the shop needs a choice I could not make' };
      }
      skuDone[sig] = target;
      await sleep(600);
      var grew = cartCount() - cartBefore;
      if (cartBefore + grew > 0 && grew !== (Number(line.qty) || 1)) {
        warn.push('the cart went up by ' + grew + ', not ' + line.qty + ' — check this drink in the cart');
      }
    } else {
      var p2 = card.querySelector('.stepper-plus');
      if (!p2) return { ok: false, why: 'no add button' };
      for (var k = 0; k < line.qty; k++) { p2.click(); await sleep(450); }
      if (line.sugar !== '' && line.sugar !== undefined && line.sugar !== null) warn.push('this item has no sugar option — ask the shop in the note if needed');
    }
    await sleep(500);
    if (line.limit && line.qty > line.limit) warn.push('promo price is for ' + line.limit + ' only — check the cart charges the rest at full price');
    return { ok: true, warn: warn };
  }

  // ---- run ---------------------------------------------------------------------
  (async function () {
    say('🛒 <b>Filling your cart…</b><br>Getting the order from the bot.');
    var d;
    try { d = await getData(); } catch (e) { return showDone('Could not get the order: ' + e.message); }
    if (!d || !d.ok) return showDone((d && d.error) || 'The bot did not send the order.');
    var lines = d.lines || [];
    if (!lines.length) return showDone('Nothing to add — nobody ordered in this round.');
    for (var t = 0; t < 30 && !document.querySelector(GRAB ? '[class*="menuItem___"]' : '.goods-item'); t++) await sleep(300);   // page still loading
    await sleep(800);                                  // let the cart bar appear

    if (GRAB && /Login\s*\/\s*Sign Up/i.test(document.body.innerText || '')) {
      return showDone('Sign in to Grab first (Login/Sign Up at the top, and set your delivery address), then open the link from Telegram again.');
    }

    // Something already in the cart? Ask first, so nothing is ordered twice.
    var inCart = cartCount();
    if (inCart) {
      var go = await ask('🛒 Your cart already has <b>' + inCart + ' item' + (inCart === 1 ? '' : 's') + '</b>.<br>' +
                         'Add the round (' + lines.reduce(function (a, l) { return a + Number(l.qty || 1); }, 0) + ' items) on top?', 'Add anyway', 'Cancel');
      if (!go) return showDone('Nothing added. Empty the cart first (🗑 in the cart), then open the link from Telegram again.');
    }

    var done = [], bad = [];
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      say('🛒 <b>Filling your cart…</b> ' + (i + 1) + '/' + lines.length + '<br>' + esc(l.qty + '× ' + l.name));
      var r;
      try { r = await addLine(l); } catch (e) { r = { ok: false, why: String(e.message || e) }; }
      (r.ok ? done : bad).push({ l: l, r: r });
    }
    try { sessionStorage.setItem('ob_filled_' + rid, '1'); } catch (e) {}

    var desc = function (l) { return esc(l.qty + '× ' + l.name + (l.opts ? ' · ' + l.opts : '') + (l.sugar !== '' && l.sugar !== undefined ? ' · sugar ' + l.sugar : '')); };
    var html = '<b>' + (bad.length ? '⚠️' : '✅') + ' Added ' + done.length + ' of ' + lines.length + '</b> — ' + esc(d.shop || '') + '<div style="margin-top:6px;font-size:14px">' +
      done.map(function (x) { return '✓ ' + desc(x.l) + (x.r.warn.length ? '<br><span style="color:#f5b544">&nbsp;&nbsp;⚠️ ' + esc(x.r.warn.join('; ')) + '</span>' : ''); }).join('<br>') +
      (bad.length ? '<br>' + bad.map(function (x) { return '<span style="color:#ff8a80">✗ ' + desc(x.l) + ' — ' + esc(x.r.why) + '</span>'; }).join('<br>') : '') +
      (d.notes && d.notes.length ? '<br><br>📝 Notes for the shop: ' + esc(d.notes.join(' · ')) : '') +
      '</div><div style="margin-top:8px;color:#9fb0c0;font-size:13px">' + (GRAB ? 'Check the basket, then tap Review Order yourself.' : 'Check the cart, then tap Payment yourself.') + '</div>' + closeBtn();
    say(html);
    wireClose();
  })();
})();
