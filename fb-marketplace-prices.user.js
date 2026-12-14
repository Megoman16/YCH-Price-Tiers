// ==UserScript==
// @name         FB Marketplace Price Helper
// @namespace    https://github.com/Megoman16/YCH-Price-Tiers
// @version      3.6
// @description  Shows what a Facebook Marketplace item sells for new and used. Reads the listing you open (or press Check on a card), finds its retail price at Google Shopping, Best Buy, Walmart and Amazon plus used prices on eBay, and remembers them for revisits, search results and other listings of the same item.
// @author       Megoman16
// @match        https://www.facebook.com/*
// @match        https://web.facebook.com/*
// @match        https://www.walmart.ca/*
// @match        https://www.walmart.com/*
// @match        https://www.amazon.ca/*
// @match        https://www.amazon.com/*
// @match        https://www.amazon.co.uk/*
// @match        https://www.ebay.ca/*
// @match        https://www.ebay.com/*
// @match        https://www.ebay.co.uk/*
// @match        https://www.google.com/search*
// @match        https://www.google.ca/search*
// @match        https://www.google.co.uk/search*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_openInTab
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @connect      www.bestbuy.ca
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/Megoman16/YCH-Price-Tiers/main/fb-marketplace-prices.user.js
// @downloadURL  https://raw.githubusercontent.com/Megoman16/YCH-Price-Tiers/main/fb-marketplace-prices.user.js
// ==/UserScript==

/*
 * How it fits together
 * --------------------
 * On Facebook: reads the listing you open (never other listings), shows the price panel, adds
 *   badges and a Check button to listing cards. Check opens that one listing in a background tab.
 * Price sources: Best Buy is asked directly (its public search JSON). Google Shopping, Walmart,
 *   Amazon and eBay are opened as normal searches in background tabs; this same script runs there,
 *   reads the top results and reports back. Google Lens (optional) names the item from its photo.
 * Saved data lives in Tampermonkey storage, so it is shared by every tab and Facebook account
 *   in this browser profile.
 */

(function () {
  'use strict';

  /* =====================================================================
   * 1. Settings, storage, small helpers
   * =================================================================== */

  const VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '?';
  const log = (...a) => console.debug('[FB price helper]', ...a);

  const K = {                        // storage keys (unchanged from 1.x/2.x so saved data carries over)
    listings: 'fbm_listings',        // listing id -> what was read from it
    items: 'fbm_items',              // products and the prices found for them
    autoLens: 'fbm_autoLens',
    minimized: 'fbm_min',
    region: 'fbm_region',
    lookups: 'fbm_lookups',          // store searches started from the panel (read by the store tabs)
    lensPending: 'fbm_lens_pending',
    lensResult: 'fbm_lens_result',
    checkPending: 'fbm_pending',     // listings being read by a Check tab
    checked: 'fbm_checked',
    progress: 'fbm_progress',
    result: site => 'fbm_result_' + site,
  };
  const LIMIT = {
    listings: 3000, items: 2000,
    storeTabMs: 45000, lensTabMs: 30000, lensManualMs: 60000, checkTabMs: 25000, bestBuyMs: 40000,
    bestBuyCacheMs: 7 * 864e5, lookupMs: 30 * 60000,
  };

  const get = (k, d) => { try { const v = GM_getValue(k); return v == null ? d : v; } catch (e) { return d; } };
  const set = (k, v) => { try { GM_setValue(k, v); } catch (e) { log('could not save', k, e); } };
  const listen = (k, fn) => { try { GM_addValueChangeListener(k, (key, oldV, newV, remote) => fn(newV, remote)); } catch (e) {} };
  const openTab = url => GM_openInTab(url, { active: false, insert: true, setParent: true });

  // Money: "CA$1,234", "$80", "1 234 $" (French), "£50", "Free"
  const CUR = String.raw`(?:CA|C|US|A|NZ)?\$|£|€`;
  const AMT = String.raw`(?:\d{1,3}(?:[,   ]\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)`;
  const MONEY = String.raw`(?:(?:${CUR})\s?${AMT}|${AMT}\s?(?:\$|£|€))`;
  const PRICE_LINE = new RegExp(String.raw`^${MONEY}(?:\s*·?\s*${MONEY})?(?:\s*/\s*\S+)?$|^(?:free|gratuit)$`, 'i');
  const num = s => {
    const m = String(s == null ? '' : s).replace(/(\d)[,   ](?=\d{3}(?!\d))/g, '$1').match(/\d+(?:\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  };
  const avg = a => a && a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length * 100) / 100 : null;
  const money = n => n == null ? '?' : '$' + (Math.round(n * 100) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });
  const pct = (a, b) => Math.round(a / b * 100);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const short = (s, n) => (s = String(s || '')).length > n ? s.slice(0, n - 1) + '…' : s;
  const normQ = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const textLines = el => ((el && el.innerText) || '').split('\n').map(s => s.trim()).filter(Boolean);
  const itemIdOf = href => { const m = String(href || '').match(/\/marketplace\/item\/(\d+)/); return m ? m[1] : null; };
  const day = t => new Date(t).toLocaleDateString();

  // Which kind of page is this? (the same script also runs on the store/search tabs it opens)
  function pageRole() {
    const h = location.hostname;
    if (/(^|\.)facebook\.com$/.test(h)) return 'facebook';
    if (/(^|\.)walmart\.(ca|com)$/.test(h)) return 'Walmart';
    if (/(^|\.)amazon\.(ca|com|co\.uk)$/.test(h)) return 'Amazon';
    if (/(^|\.)ebay\.(ca|com|co\.uk)$/.test(h)) return 'eBay';
    if (/(^|\.)google\.(ca|com|co\.uk)$/.test(h)) return /[?&](udm=28|tbm=shop)\b/.test(location.search) ? 'Shopping' : 'lens';
    return null;
  }
  const ROLE = pageRole();

  /* =====================================================================
   * 2. Item names and matching store results to them
   * =================================================================== */

  const FILLER = new Set(('new used brand mint excellent good great condition like works working perfect sealed unopened ' +
    'box boxed obo firm negotiable sale selling sell for with and the a an in of only pickup pick up delivery cheap must go ' +
    'price drop dropped reduced asap barely lightly gently clean nice awesome amazing original authentic genuine ' +
    'w/ w included includes comes or best offer offers lot bundle set').split(' '));
  const VARIANT = new Set('pro max mini plus ultra lite air se xl xxl slim oled digital disc s e fe deluxe standard'.split(' '));
  const STRONG_VAR = new Set(['pro', 'max', 'mini', 'plus', 'ultra', 'lite']);       // iPhone 12 ≠ iPhone 12 Pro
  const UNIT = 'k|m|b|mp|x|p|fps|gb|tb|mb|mah|hr|hrs|hour|hours|min|mins|w|v|mm|cm|in|inch|ft|hz|khz|pcs|pc|pack|st|nd|rd|th|yr|yrs|lb|lbs|kg|g|oz|ml|l';
  const COUNTISH = new RegExp(`^\\d+(?:\\.\\d+)?(?:${UNIT})$`);                        // 25k, 64gb, 2nd, 13in: not models
  const isYear = w => /^(19|20)\d\d$/.test(w);
  const isModelWord = w => {
    const k = String(w).toLowerCase().replace(/[^a-z0-9.]/g, '').replace(/\.$/, '');
    return /\d/.test(k) && !isYear(k) && !COUNTISH.test(k) && !/["”]$/.test(w);
  };
  const ACCESSORY = /\b(cases?|cover|protector|charger|charging|cable|cord|replacement|compatible|skin|mount|strap|band|ear ?pads?|cushions?|adapter|sticker|decal|parts?|batter(?:y|ies)|bag|pouch|sleeve|lens ?cap|cap|tripod|memory ?card|sd ?card|film|filter|hood|grip|dock|remote|manual|holster|shell|glass|tempered)\b/i;
  const NOT_NEW = /\b(refurb\w*|restored|renewed|open[- ]?box|pre-?owned|used)\b/i;

  // "Brand new Sony WH-1000XM4!! OBO $200" -> "Sony WH-1000XM4"
  function cleanName(title) {
    let s = String(title || '')
      .replace(new RegExp(MONEY, 'gi'), ' ')
      .replace(/\b(?:obo|firm|negotiable|or best offer|price drop|must go)\b/gi, ' ')
      .replace(/[\p{Extended_Pictographic}☀-➿!?*~|•★]+/gu, ' ')
      .replace(/\(\s*\)|\[\s*\]/g, ' ')
      .replace(/\s{2,}/g, ' ').trim();
    s = s.replace(/^(?:(?:brand\s+new|new|used|like\s+new|mint|barely\s+used|sealed|wts|fs|for sale)\b[\s,:-]*)+/i, '');
    return s.replace(/^[\s,:;-]+|[\s,:;-]+$/g, '');
  }

  // Short text for store searches: brand + model ("Sennheiser RS 175 Wireless Digital TV…" -> "Sennheiser RS 175")
  function searchQuery(name) {
    const ws = cleanName(name).replace(/[()[\]]/g, ' ').split(/\s+/).filter(w => w && !/^[&+/-]$/.test(w));
    if (ws.length <= 4) return ws.join(' ');
    if (!ws.some(isModelWord)) return ws.filter(w => !FILLER.has(w.toLowerCase())).slice(0, 4).join(' ');
    const keep = new Set([0]);
    ws.forEach((w, i) => {
      if (!isModelWord(w)) return;
      keep.add(i);
      const p = ws[i - 1];   // a bare number needs its word: "RS 175", "Kamvas 13"
      if (/^\d+(\.\d+)?$/.test(w) && i > 0 && /^[A-Za-z][A-Za-z\-]{0,11}$/.test(p) && !FILLER.has(p.toLowerCase())) keep.add(i - 1);
      const n = ws[i + 1];
      if (n && STRONG_VAR.has(n.toLowerCase())) keep.add(i + 1);
    });
    return [...keep].sort((a, b) => a - b).map(i => ws[i]).join(' ');
  }

  function tokens(name) {
    return String(name || '').toLowerCase()
      .replace(/(\d)\s+(gb|tb|mb|in|inch|"|mm|cm|hz|w|v|mah)\b/g, '$1$2')
      .replace(/[^a-z0-9.+\- ]/g, ' ')
      .split(/\s+/).map(t => t.replace(/^[-.+]+|[-.+]+$/g, ''))
      .map(t => /\d/.test(t) ? t.replace(/-/g, '') : t)
      .filter(t => t && !FILLER.has(t));
  }

  // "Same item" across listings: same model numbers + variant words, and a word in common
  function sig(name) {
    const t = tokens(name);
    return {
      digits: [...new Set(t.filter(x => /\d/.test(x)))].sort(),
      vars: [...new Set(t.filter(x => VARIANT.has(x)))].sort(),
      words: [...new Set(t.filter(x => !/\d/.test(x) && !VARIANT.has(x)))].sort(),
    };
  }
  function sameItem(a, b) {
    if (!a || !b || a.vars.join() !== b.vars.join()) return false;
    if (a.digits.length || b.digits.length) return a.digits.join() === b.digits.join() && a.words.some(w => b.words.includes(w));
    return a.words.length > 0 && a.words.join() === b.words.join();
  }

  // Does a store result title describe this item (and not an accessory or a different model)?
  function resultMatches(name, title) {
    const q = tokens(name), r0 = tokens(title);
    const r = r0.concat(r0.slice(0, -1).map((t, i) => t + r0[i + 1]));   // "rs" + "175" also counts as "rs175"
    const q2 = q.concat(q.slice(0, -1).map((t, i) => t + q[i + 1]));
    const qd = q.filter(x => /\d/.test(x) && !isYear(x));
    const qw = q.filter(x => !/\d/.test(x) && !VARIANT.has(x));
    // a bare number needs the word in front of it: "RS 175" must not match "HDR 175" or "RS 195"
    for (let i = 1; i < q.length; i++) {
      if (!/^\d+$/.test(q[i]) || !/^[a-z][a-z\-]*$/.test(q[i - 1])) continue;
      const pd = q[i - 1] + q[i];
      if (!r.includes(q[i - 1]) && !r.some(t => t === pd || (t.startsWith(pd) && /^[a-z]$/.test(t.slice(pd.length))))) return false;
    }
    if (qd.length) {
      // every model number must appear (one extra trailing letter allowed: WH-1000XM4 ~ WH-1000XM4C)
      const hasD = d => r.some(t => t === d || (t.startsWith(d) && /^[a-z]$/.test(t.slice(d.length))) ||
        (/^\d+$/.test(d) && /^[a-z]{1,4}\d+$/.test(t) && t.endsWith(d) && q2.includes(t)));
      if (!qd.every(hasD)) return false;
      if (qw.length && !qw.some(w => r.includes(w))) return false;
    } else {
      const need = qw.filter(w => w.length > 2).slice(0, 5);
      if (!need.length) return false;
      const hit = need.filter(w => r.includes(w) || r.includes(w.replace(/s$/, '')) || r.includes(w + 's')).length;
      if (hit < Math.max(need.length === 1 ? 1 : 2, Math.ceil(need.length * 0.6))) return false;
    }
    for (const v of STRONG_VAR) if (r.includes(v) !== q.includes(v)) return false;
    const T = String(title);
    if (/\b(compatible|replacement|fits|designed for|works with)\b/i.test(T) && !/\b(compatible|replacement)\b/i.test(name)) return false;
    // "Battery for Nikon Coolpix S9900": a "for" before the model means it's for the item, not the item
    if (qd.length && !/\bfor\b/i.test(name)) {
      const words = T.split(/\s+/);
      const mi = words.findIndex(w => { const k = w.toLowerCase().replace(/[^a-z0-9]/g, ''); return k && qd.some(d => k === d || k.endsWith(d) || k.startsWith(d)); });
      if (mi > 0 && words.slice(0, mi).some(w => /^for$/i.test(w))) return false;
    }
    // accessories, unless they come "with" the item ("headphones with case")
    const re = new RegExp(ACCESSORY.source, 'gi');
    let m;
    while ((m = re.exec(T))) {
      if (q.includes(m[1].toLowerCase().replace(/\s/g, ''))) continue;
      if (/(?:\bwith|\bw\/?|\band|\bincl\w*|\bplus|\+|&)\s*(?:\S+\s+){0,2}$/i.test(T.slice(0, m.index))) continue;
      return false;
    }
    return true;
  }

  function pickResults(name, list, n, newOnly) {
    let out = list.filter(x => x && x.price > 0 && x.title && resultMatches(name, x.title) && !(newOnly && NOT_NEW.test(x.title))).slice(0, n);
    if (out.length >= 3) {                                          // drop outliers
      const m = out.map(x => x.price).sort((a, b) => a - b)[Math.floor(out.length / 2)];
      out = out.filter(x => x.price >= m * 0.4 && x.price <= m * 2.5);
    }
    return out;
  }

  /* =====================================================================
   * 3. Regions and price sources
   * =================================================================== */

  const REGIONS = {
    ca: { google: 'www.google.ca', amazon: 'www.amazon.ca', ebay: 'www.ebay.ca', walmart: 'www.walmart.ca', bestBuyApi: true,
          bestBuy: q => `https://www.bestbuy.ca/en-ca/search?search=${q}` },
    us: { google: 'www.google.com', amazon: 'www.amazon.com', ebay: 'www.ebay.com', walmart: 'www.walmart.com', bestBuyApi: false,
          bestBuy: q => `https://www.bestbuy.com/site/searchpage.jsp?st=${q}` },
    uk: { google: 'www.google.co.uk', amazon: 'www.amazon.co.uk', ebay: 'www.ebay.co.uk', walmart: null, bestBuyApi: false, bestBuy: null },
  };
  // From the listing's currency: "CA$80" / "80 $" = Canada, "$80" = US, "£80" = UK. Remembered for pages without a price.
  function regionOf(priceText) {
    const t = String(priceText || '');
    const r = /\bC(?:A)?\$|\d\s?\$/.test(t) ? 'ca' : /£/.test(t) ? 'uk' : /(?:^|[^A-Z])\$\s?\d|US\$/.test(t) ? 'us' : null;
    if (r) { if (get(K.region) !== r) set(K.region, r); return r; }
    return get(K.region, 'ca');
  }

  // via: 'api' = asked directly, 'tab' = search opened in a background tab, 'lens' = Google Lens on the photo
  const SOURCES = [
    { key: 'Google', label: 'Google Lens', chip: 'Google Lens', kind: 'new', via: 'lens' },
    { key: 'Shopping', label: 'Google Shopping', chip: 'Google Shopping', kind: 'new', via: 'tab', take: 5,
      url: (q, R) => `https://${R.google}/search?udm=28&q=${q}` },
    { key: 'Amazon', label: 'Amazon', chip: 'Amazon', kind: 'new', via: 'tab', take: 3, url: (q, R) => `https://${R.amazon}/s?k=${q}` },
    { key: 'Best Buy', label: 'Best Buy', chip: 'Best Buy', kind: 'new', via: 'api', take: 3, url: (q, R) => R.bestBuy && R.bestBuy(q) },
    { key: 'Walmart', label: 'Walmart', chip: 'Walmart', kind: 'new', via: 'tab', take: 3, url: (q, R) => R.walmart && `https://${R.walmart}/search?q=${q}` },
    { key: 'eBay', label: 'eBay', chip: 'eBay sold', kind: 'used', via: 'tab', take: 6,
      url: (q, R) => `https://${R.ebay}/sch/i.html?_nkw=${q}&LH_Sold=1&LH_Complete=1`,     // sold needs an eBay sign-in
      autoUrl: (q, R) => `https://${R.ebay}/sch/i.html?_nkw=${q}` },                        // background tabs use current listings
  ];
  const SRC = Object.fromEntries(SOURCES.map(s => [s.key, s]));
  const NEW_KEYS = SOURCES.filter(s => s.kind === 'new').map(s => s.key);
  const TAB_KEYS = SOURCES.filter(s => s.via === 'tab').map(s => s.key);
  const STEP_ORDER = ['Google', 'Shopping', 'Best Buy', 'Walmart', 'Amazon', 'eBay'];
  // Lens gets the photo plus a short text ("Sony WH-1000XM4 retail price"): results focus on that product,
  // and Google's AI overview usually states the original retail price
  const lensText = name => { const q = searchQuery(name || ''); return q.split(/\s+/).length >= 2 ? q + ' retail price' : 'retail price'; };
  const lensUrl = (img, name) => 'https://lens.google.com/uploadbyurl?url=' + encodeURIComponent(img) + (name != null ? '&q=' + encodeURIComponent(lensText(name)) : '');

  /* =====================================================================
   * 4. Saved data: listings you've seen, items and their prices
   * =================================================================== */

  let listings = ROLE === 'facebook' ? get(K.listings, {}) : {};   // id -> {title, name, nameManual, lensName, prices:[{p,t}], first, last, cond, desc, img, ...}
  let items = ROLE === 'facebook' ? get(K.items, []) : [];         // [{name, sig, retail, src, t, found:{site:{prices,titles,t,url,...}}, autoRetail, autoUsed}]
  let dataVer = 0;                      // bumps whenever saved data changes, so the panel/badges know to redraw

  function saveListings() {
    const ids = Object.keys(listings);
    if (ids.length > LIMIT.listings) {
      ids.sort((a, b) => (listings[a].last || 0) - (listings[b].last || 0));
      ids.slice(0, ids.length - LIMIT.listings).forEach(id => delete listings[id]);
    }
    set(K.listings, listings);
    dataVer++;
  }
  function saveItems() {
    if (items.length > LIMIT.items) { items.sort((a, b) => (b.t || 0) - (a.t || 0)); items.length = LIMIT.items; }
    set(K.items, items);
    dataVer++;
  }
  const lastPrice = r => r && r.prices && r.prices.length ? r.prices[r.prices.length - 1].p : null;
  function listingRec(id, title) {
    return listings[id] || (listings[id] = { title: title || '', prices: [], first: Date.now() });
  }
  function findItem(name) {
    const s = sig(name);
    let best = null;
    for (const it of items) if (sameItem(s, it.sig) && (!best || (it.t || 0) > (best.t || 0))) best = it;
    return best;
  }
  function upsertItem(name) {
    const s = sig(name);
    let it = items.find(x => sameItem(s, x.sig));
    if (!it) { it = { name, sig: s, t: Date.now() }; items.push(it); }
    return it;
  }

  // Work out the automatic retail (new) and used averages from what each source found
  function recompute(it) {
    const f = it.found || {};
    it.autoUsed = f.eBay && f.eBay.prices.length ? avg(f.eBay.prices) : null;
    // a "new" price far below what it sells for used is almost always an accessory (battery, case…): ignore it
    const tooLow = p => it.autoUsed && p < it.autoUsed * 0.35;
    for (const k of NEW_KEYS) if (f[k]) f[k].ignored = !!(f[k].prices.length && tooLow(avg(f[k].prices)));
    const newP = NEW_KEYS.flatMap(k => (f[k] && !f[k].ignored && f[k].prices) || []).filter(p => !tooLow(p));
    it.autoRetail = newP.length ? avg(newP) : null;
    it.autoN = newP.length;
    const isAuto = !it.src || /^auto/.test(it.src);
    const ai = f.Google && f.Google.aiRetail;
    if (isAuto && !newP.length) { it.retail = null; it.src = ''; }
    if (isAuto && it.autoRetail) { it.retail = it.autoRetail; it.src = `auto · avg of ${newP.length}`; it.t = Date.now(); }
    else if (isAuto && ai && !tooLow(ai)) { it.retail = ai; it.src = 'auto · Google AI overview'; it.t = Date.now(); }
  }
  function recordFound(name, site, list, url, extra) {
    items = get(K.items, items);                     // newest copy before writing
    const it = upsertItem(name);
    it.found = it.found || {};
    it.found[site] = Object.assign({ prices: list.map(x => x.price), titles: list.map(x => short(x.title, 90)), t: Date.now(), url }, extra || {});
    recompute(it);
    saveItems();
    return it;
  }
  function setRetail(name, value, src) {
    if (!(value > 0)) return;
    items = get(K.items, items);
    const it = upsertItem(name);
    Object.assign(it, { name, sig: sig(name), retail: value, src: src || 'manual', t: Date.now() });
    saveItems();
  }
  function setListingName(id, title, name, manual) {
    listings = get(K.listings, listings);
    const r = listingRec(id, title);
    r.name = name; r.nameManual = !!manual; r.last = Date.now();
    saveListings();
  }

  /* =====================================================================
   * 5. Looking up prices (Facebook side): jobs, Best Buy, store tabs, Lens
   * =================================================================== */

  const jobs = {};     // 'Site|query' or 'lens|listingId' -> {t, tab, timer, then}
  const jobErr = {};   // same key -> why it failed
  const qkey = name => normQ(searchQuery(name));
  const jk = (site, name) => site + '|' + qkey(name);
  const busy = (site, name) => !!jobs[jk(site, name)];

  function jobStart(key, tab, ms, onTimeout) {
    jobEnd(key);
    delete jobErr[key];
    const j = jobs[key] = { t: Date.now(), tab };
    j.timer = setTimeout(() => { if (jobs[key] === j) jobEnd(key, onTimeout ? onTimeout(j) : 'timed out'); }, ms);
    changed();
    return j;
  }
  function jobEnd(key, err) {
    const j = jobs[key];
    if (j) {
      clearTimeout(j.timer);
      try { if (j.tab && j.tab.close) j.tab.close(); } catch (e) {}
      delete jobs[key];
    }
    if (err) jobErr[key] = err;
    changed();
  }

  // Store tabs find their lookup by the search text in their URL
  function registerLookup(name) {
    const L = get(K.lookups, {});
    const now = Date.now();
    for (const k in L) if (now - L[k].t > LIMIT.lookupMs) delete L[k];
    L[qkey(name)] = { name, t: now };
    set(K.lookups, L);
  }
  function searchStores(name, region, keys) {
    registerLookup(name);
    const R = REGIONS[region] || REGIONS.ca;
    const q = encodeURIComponent(searchQuery(name));
    for (const key of keys || TAB_KEYS) {
      const s = SRC[key];
      const url = (s.autoUrl || s.url)(q, R);
      if (!url) { jobErr[jk(key, name)] = 'not sold in your region'; continue; }
      let tab = null;
      try { tab = openTab(url); } catch (e) {}
      if (!tab) { jobErr[jk(key, name)] = 'couldn’t open a tab'; continue; }
      jobStart(jk(key, name), tab, LIMIT.storeTabMs, () => 'timed out (sign-in or “are you a robot” page?)');
    }
    changed();
  }
  function onStoreResult(site, n) {
    if (!n || !n.name) return;
    const key = jk(site, n.name);
    const j = jobs[key];
    if (!j || n.t < j.t) return;
    jobEnd(key);
    recordFound(n.name, site, n.list || [], n.url, n.extra);
  }

  // Best Buy Canada's public search JSON (no tab needed). Cached for a week per item.
  function bestBuy(name, region, force) {
    const R = REGIONS[region] || REGIONS.ca;
    const key = jk('Best Buy', name);
    if (!name || !R.bestBuyApi || jobs[key]) return;
    const it = findItem(name);
    const old = it && it.found && it.found['Best Buy'];
    if (!force && (jobErr[key] || (old && Date.now() - old.t < LIMIT.bestBuyCacheMs))) return;
    jobStart(key, null, LIMIT.bestBuyMs, () => 'timed out');
    const q = encodeURIComponent(searchQuery(name));
    let tries = 0;
    const fail = why => {
      if (!jobs[key]) return;
      if (tries++ < 1) { setTimeout(send, 1500); return; }            // one automatic retry
      jobEnd(key, why);
    };
    const send = () => {
      try {
        GM_xmlhttpRequest({
          method: 'GET', timeout: 15000, headers: { Accept: 'application/json' },
          url: `https://www.bestbuy.ca/api/v2/json/search?lang=en-CA&page=1&pageSize=16&query=${q}`,
          onload: r => {
            if (r.status && r.status !== 200) return fail('HTTP ' + r.status);
            let j;
            try { j = JSON.parse(r.responseText); } catch (e) { return fail(/<html/i.test(r.responseText || '') ? 'got a bot-check page' : 'unexpected reply'); }
            const list = (j.products || []).map(p => ({ title: p.name, price: p.regularPrice || p.salePrice, sale: p.salePrice }));
            const got = pickResults(name, list, SRC['Best Buy'].take, true);
            const sale = got.filter(x => x.sale && x.sale < x.price).map(x => x.sale);
            jobEnd(key);
            recordFound(name, 'Best Buy', got, R.bestBuy(q), sale.length ? { sale: avg(sale) } : null);
          },
          onerror: r => fail(r && r.error ? String(r.error).slice(0, 80) : 'blocked or offline (allow bestbuy.ca in Tampermonkey)'),
          ontimeout: () => fail('timed out'),
        });
      } catch (e) { fail('Tampermonkey: ' + String(e.message || e).slice(0, 60)); }
    };
    send();
  }

  // Google Lens names the item from the listing photo. `then(name|null)` runs when it's done.
  function lensLookup(id, img, title, then, manual, name) {
    const key = 'lens|' + id;
    if (jobs[key] || !img) return;
    const nm = name || (listings[id] && listings[id].name) || cleanName(title);
    set(K.lensPending, { id, img, title, name: nm, t: Date.now() });
    let tab = null;
    if (!manual) { try { tab = openTab(lensUrl(img, nm)); } catch (e) {} }
    const j = jobStart(key, tab, manual ? LIMIT.lensManualMs : LIMIT.lensTabMs, () => {
      if (then) then(null);
      return manual ? null : 'timed out (Google check page?)';
    });
    j.then = then;
  }
  function onLensResult(n) {
    if (!n) return;
    const key = 'lens|' + n.id;
    const j = jobs[key];
    if (!j || n.t < j.t) return;
    const then = j.then;
    jobEnd(key, n.name || n.aiRetail ? null : 'couldn’t tell what it is');
    listings = get(K.listings, listings);
    const r = listings[n.id];
    let name = (r && r.name) || n.listingName || null;
    if (n.name && r) {
      // rename only when Lens agrees with the listing (same model number), or the listing gave no model to go on
      if (!r.nameManual && n.agree) { r.name = n.name; r.lensName = n.name; delete r.lensSuggest; }
      else if (!n.agree) { r.lensSuggest = n.name; }
      else { r.lensName = n.name; }
      r.last = Date.now();
      saveListings();
      name = r.name;
    } else if (n.name && !name) name = n.name;
    // Lens's prices belong to whatever Lens saw: the listing's item if it agreed, otherwise its suggestion
    const owner = n.name && !n.agree ? n.name : name;
    if (owner && ((n.list && n.list.length) || n.aiRetail)) {
      recordFound(owner, 'Google', pickResults(owner, n.list || [], 6, true), lensUrl(n.img || '', owner), n.aiRetail ? { aiRetail: n.aiRetail, aiText: n.aiText } : null);
    }
    if (then) then(name);
  }

  // Everything: (Lens if on) -> Best Buy + all store tabs
  function checkAll(id, name, img, region) {
    const go = nm => { const n2 = nm || name; bestBuy(n2, region, true); searchStores(n2, region); };
    const r = listings[id] || {};
    if (img && get(K.autoLens, false) && !r.nameManual) lensLookup(id, img, r.title || name, go, false, name);
    else go(name);
  }
  function pendingFor(id, name) {           // how many lookups are still running for this listing
    let n = jobs['lens|' + id] ? 1 : 0;
    for (const k of ['Best Buy', ...TAB_KEYS]) if (busy(k, name)) n++;
    return n;
  }

  /* =====================================================================
   * 6. Reading Facebook pages
   * =================================================================== */

  const NAV_H1 = /^(marketplace|notifications|chats|facebook|menu|create new listing|your account)$/i;
  const DETAIL_KEYS = { condition: 'cond', 'état': 'cond', brand: 'brand', marque: 'brand', model: 'model', 'modèle': 'model' };
  const OTHER_DETAIL = /^(colou?r|couleur|size|taille|storage capacity|capacité de stockage|carrier|material|matériau|type)$/i;
  const DESC_START = /^(details|description|seller'?s description|détails|description du vendeur)$/i;
  const DESC_STOP = /location is approximate|emplacement est approximatif|^(seller information|seller details|informations sur le vendeur|today'?s picks|send seller a message|envoyer un message au vendeur|similar items|articles similaires|sponsored|commandité|more from this seller|see less|voir moins|message|send|envoyer)$/i;
  const TAGS_START = /^(tags|étiquettes|mots-clés)$/i;
  const SEE_MORE = /^(see more|voir plus|afficher plus)$/i;
  const NO_BRAND = /^(other|others|autre|unbranded|generic|no brand|n\/a|none|-)$/i;

  // The listing pop-up (opened from search) or the full listing page
  function listingRoot() {
    const dialogs = [...document.querySelectorAll('div[role="dialog"]')].filter(d => d.querySelector('h1') && d.offsetParent !== null);
    return dialogs[dialogs.length - 1] || document.querySelector('div[role="main"]') || document.body;
  }

  function readListing() {
    const id = itemIdOf(location.pathname);
    if (!id) return null;
    const root = listingRoot();
    const L = textLines(root);
    let title = null;
    for (const h of root.querySelectorAll('h1')) {
      const s = (h.innerText || '').trim();
      if (s && !NAV_H1.test(s)) { title = s; break; }
    }
    if (!title) {
      const m = document.title.replace(/^\(\d+\)\s*/, '').match(/^Marketplace\s*[-–—]\s*(.+?)\s*\|\s*Facebook$/i);
      if (m) title = m[1];
    }
    if (!title) return null;
    const ti = Math.max(0, L.indexOf(title));

    // price line right under the title: "CA$100CA$150" = price + crossed-out old price
    let price = null, priceText = null, oldPrice = null;
    for (let i = ti; i < Math.min(L.length, ti + 6); i++) {
      if (!PRICE_LINE.test(L[i])) continue;
      if (/^(free|gratuit)$/i.test(L[i])) { price = 0; priceText = L[i]; break; }
      const ms = L[i].match(new RegExp(MONEY, 'gi')) || [];
      priceText = ms[0].trim(); price = num(ms[0]);
      if (ms[1]) oldPrice = num(ms[1]);
      break;
    }

    // "Details": condition/brand/model rows, the seller's description, then tags
    const desc = [], tags = [];
    let cond = null, brand = null, model = null;
    const di = L.findIndex((s, i) => i > ti && DESC_START.test(s));
    if (di >= 0) {
      let inTags = false;
      for (let i = di + 1; i < L.length && desc.length < 80; i++) {
        const s = L[i];
        if (DESC_STOP.test(s)) break;
        if (SEE_MORE.test(s) || DESC_START.test(s)) continue;
        if (TAGS_START.test(s)) { inTags = true; continue; }
        if (inTags) { if (s.length <= 40) tags.push(s); continue; }
        const dk = DETAIL_KEYS[s.toLowerCase()];
        if (dk && L[i + 1]) {
          const v = L[++i];
          if (dk === 'cond') cond = v; else if (dk === 'brand') brand = v; else model = v;
          continue;
        }
        if (OTHER_DETAIL.test(s) && L[i + 1] && L[i + 1].length < 40) { i++; continue; }
        desc.push(s);
      }
    }

    // main photo: the biggest Facebook-hosted image
    let img = null, best = 0;
    for (const im of root.querySelectorAll('img')) {
      const src = im.currentSrc || im.src || '';
      if (!/^https:\/\/[^/]*(fbcdn\.net|facebook\.com)\//.test(src)) continue;
      const w = im.naturalWidth || im.width || 0, h = im.naturalHeight || im.height || 0;
      if (w >= 150 && w * h > best) { best = w * h; img = src; }
    }
    return { id, title, price, priceText, oldPrice, desc: desc.join('\n'), cond, brand, model, tags: tags.slice(0, 12), img, region: regionOf(priceText) };
  }

  // Best starting name: the title, plus Facebook's Brand/Model/Tags when the title leaves them out
  function guessName(info) {
    let n = cleanName(info.title);
    const brand = info.brand && !NO_BRAND.test(info.brand.trim()) ? info.brand.trim() : null;
    if (brand && !tokens(brand).every(w => tokens(n).includes(w))) n = brand + ' ' + n;
    if (!n.split(/\s+/).some(isModelWord)) {
      const m = (info.model && !NO_BRAND.test(info.model)) ? info.model : (info.tags || []).find(t => isModelWord(t) && /[a-z]/i.test(t) && t.length >= 3);
      if (m && !tokens(m).every(w => tokens(n).includes(w))) n += ' ' + m;
    }
    return n.trim() || String(info.title || '').trim();
  }

  // The seller's terms, read line by line so "❌ No trades" isn't taken as "open to trades".
  // Each tag: {label, tone: good|bad|info, tip}
  function readTerms(text) {
    const tags = [];
    const SHORT = { 'No trades': 'No trades', 'Open to trades': 'Trades OK', 'Firm price': 'Firm', 'Open to offers': 'Offers OK',
      'Open to offers · no lowballs': 'Offers OK', 'No lowballs': 'No lowballs', 'Sealed / unopened': 'Sealed', 'Open box': 'Open box',
      'No box': 'No box', 'Original box': 'Box', 'Issues mentioned': 'Issues', 'Sold as is': 'As is', 'Bundle': 'Bundle',
      'Pickup only': 'Pickup only', 'Can deliver / ship': 'Delivers', 'Pending / sold?': 'Pending?' };
    let lastHit = '';
    const add = (label, tone, tip, src) => {
      if (!tags.some(x => x.label === label)) tags.push({ label, short: SHORT[label] || label, tone, tip: tip || '', src: typeof src === 'string' ? src : lastHit });
    };
    const lines = String(text || '').split(/\n|(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
    const find = re => { const l = lines.find(x => re.test(x)) || null; if (l) lastHit = l; return l; };   // the line it came from (shown on hover)
    const NEG = String.raw`(?:\b(?:no|not|never|without|nope)\b|w\/o|❌|🚫|⛔|✖|✗)`;

    // Trades
    const noTrade = find(new RegExp(String.raw`${NEG}\s*(?:[\w']+\s+){0,3}(?:trades?|trading|swaps?|échanges?)\b|\btrades?\s*[:=\-]?\s*(?:no|none|❌|n\/a)\b|\bpas d['’]\s?échanges?\b|\baucun échange\b`, 'i'));
    const yesTrade = find(/\b(?:open to|will(?:ing to)? (?:consider|look at)|accept(?:ing|s)?|consider(?:ing)?|interested in|or)\s+(?:some\s+|any\s+|possible\s+|partial\s+)?(?:trades?|swaps?)\b|\btrades?\s*(?:welcome|ok|okay|accepted|considered|possible|[:=]\s*(?:yes|ok))\b|\bwill (?:trade|swap)\b|\bup for trade\b|✅\s*trades?/i);
    if (noTrade) add('No trades', 'bad', 'The seller says no trades', noTrade);
    else if (yesTrade) add('Open to trades', 'good', 'The seller mentions accepting trades', yesTrade);

    // Price flexibility
    const firm = find(/(?:price(?:\s+is)?|\$\s?\d[\d,.]*\s*(?:cad|usd)?|^)\s*[-–(,:]?\s*firm\b(?!\s*(?:ware|mattress|foam|support|cushion|grip))|\bfirm (?:on|at) (?:the )?(?:price|\$)|\bnon[- ]?negotiable\b|\bnot negotiable\b|\bno (?:negotiat\w*|offers|haggling)\b|\bprice is final\b|\bprix ferme\b/i);
    const lowball = find(/\bno\s+low[- ]?ball(?:s|ers|ing)?\b|\blow[- ]?ball(?:s|ers)? (?:will be )?ignored\b/i);
    const nego = find(/\bobo\b|\bo\.b\.o\b|\bor best offer\b|\bbest offer\b|(?<!non[- ]|not )\bnegotiable\b|\bneg\b|\bopen to (?:reasonable |fair )?offers\b|\b(?:reasonable |fair |all |any )?offers? (?:welcome|considered|accepted|appreciated)\b|\bmake (?:me )?an? offer\b|\bnégociable\b/i);
    if (firm && !nego) add('Firm price', 'bad', 'The seller says the price is firm', firm);
    else if (nego) add(lowball ? 'Open to offers · no lowballs' : 'Open to offers', 'good', 'OBO / negotiable / offers welcome', nego);
    else if (lowball) add('No lowballs', 'bad', '', lowball);

    // Box
    const sealedL = find(/\b(?:factory[- ])?sealed\b|\bunopened\b|\bnever (?:been )?opened\b|\b(?:brand )?new in (?:the )?box\b|\bb?nib\b|\bbnwt\b|\bnwt\b/i);
    const sealed = sealedL && !find(/\bunsealed\b|\bnot sealed\b|\bseal (?:is |was )?(?:broken|opened)\b/i) ? sealedL : null;
    const openBox = find(/\bopen(?:ed)?[- ]box\b|\bbox (?:has been |was )?opened\b|\bopened (?:but|to test|once|only)\b/i);
    const noBox = find(new RegExp(String.raw`${NEG}\s*(?:[\w'’.]+\s+){0,3}(?:box|packaging)\b|\bbox not included\b|\bdon'?t have (?:the )?(?:original )?box\b`, 'i'));
    const hasBox = find(/\b(?:original|orig\.?|retail)\s+(?:[a-z]+\s+)?(?:box|packaging)\b|\b(?:includes?|including|incl\.?|comes? with|with|in|has|have|still in)\s+(?:the\s+|its\s+|it'?s\s+)?(?:original\s+)?(?:box|packaging)\b|\bbox included\b|\bboxed\b/i);
    if (sealed) add('Sealed / unopened', 'good', '', sealed);
    else if (openBox) add('Open box', 'info', '', openBox);
    else if (noBox) add('No box', 'bad', '', noBox);
    else if (hasBox) add('Original box', 'good', '', hasBox);

    // Condition problems
    if (find(/\bfor parts\b|\bparts only\b|\bnot working\b|\bdoes(?:n'?t| not) work\b|\bwon'?t (?:turn|power|boot) on\b|\bneeds? (?:repair|fixing|a new)\b|\bbroken\b(?!\s+in)|\bdead pixels?\b|\bcracked\b|\bwater damage/i)) add('Issues mentioned', 'bad', 'The description mentions damage or something not working');
    if (find(/\bsold as[- ]is\b|\bas[- ]is\b(?!\s+(?:the|a|it)\b)/i)) add('Sold as is', 'bad');

    // More than one item for the price
    if (find(/\bfor (?:both|all (?:\w+ )?(?:items|pieces|of (?:it|them))?|the (?:lot|set|pair|bundle)|everything)\b|\bbundle\b|\bas a (?:set|lot|bundle|package)\b|\bsold together\b|\bwhole (?:set|lot)\b|\bcombo\b|\bboth\b(?=[^.!?]*\$)|\$[\d,.]+\s+(?:for\s+)?(?:both|the pair)\b/i)) {
      add('Bundle', 'info', 'The price covers more than one item, so compare it with the items added together');
    }

    // Pickup / delivery
    if (find(/\bpick ?up only\b|\bno deliver(?:y|ies)\b|\bno shipping\b|\bwill not (?:ship|deliver)\b|\bwon'?t (?:ship|deliver)\b/i)) add('Pickup only', 'info');
    else if (find(/\b(?:can|will|able to|happy to|could) (?:deliver|drop (?:it )?off|ship)\b|\bdelivery (?:available|possible|ok|is available)\b|\bfree delivery\b|\bshipping (?:available|possible|ok)\b|\bwill ship\b|\blivraison\b/i)) add('Can deliver / ship', 'good');

    // Already gone?
    if (find(/\b(?:sale )?pending\b|\bon hold\b|^\s*sold\b(?!\s+(?:as|together|separately|individually|with|for|in|by|out))|\b(?:is|been|already) sold\b|\bppu\b|\bspf\b|\bvendu\b/i)) add('Pending / sold?', 'bad');
    return tags;
  }

  // What the seller wrote: OBO/firm/etc., extra prices, "paid $449", "was $120\"
  function readDescription(text) {
    const out = { prices: [], tags: [], retailHint: null, wasPrice: null };
    if (!text) return out;
    const t = text.replace(/ /g, ' ');
    out.tags = readTerms(t);

    const P2 = '(?:[$]\\s?(\\d[\\d,]*(?:\\.\\d{1,2})?)|(\\d[\\d,]*(?:\\.\\d{1,2})?)\\s?(?:\\$|dollars|bucks))';
    const grab = m => num(m[1] || m[2]);
    let m;
    const retailRes = [
      new RegExp('(?:retail(?:s|ed)?|msrp|rrp|list price|originally|original(?:ly)? price|new (?:price|cost)|(?:costs?|sells?|goes|is|was|paid|bought (?:it )?)\\s+(?:for\\s+)?' + P2 + '\\s+new|brand new (?:is|costs?|for|they(?:\'re| are))|paid|bought (?:it )?(?:for|at)|payé)\\D{0,20}?' + P2, 'i'),
      new RegExp(P2 + '\\s+(?:new|retail|brand new|in stores?|at (?:best buy|walmart|costco|amazon|the store)|neuf)\\b', 'i'),
    ];
    for (const re of retailRes) {
      m = t.match(re);
      if (m) { const v = num(m.slice(1).find(x => x)); if (v && v >= 5) { out.retailHint = { value: v, text: m[0].trim().slice(0, 60) }; break; } }
    }
    m = t.match(new RegExp('(?:was|reduced from|dropped from|price drop from|down from|originally listed (?:at|for))\\s*' + P2, 'i'));
    if (m) out.wasPrice = grab(m);

    // prices in the text, as short phrases: "$35 for both or one for $20" -> "$35 for both", "one for $20"
    for (const raw of t.split(/\n|;|•|(?<=[.!?])\s+/)) {
      const line = raw.trim();
      if (!line || line.length > 200) continue;
      const count = (line.match(new RegExp(P2, 'gi')) || []).length;
      if (!count) continue;
      const parts = count > 1 ? line.split(/\s+or\s+|\s*,(?!\d{3}\b)\s*|\s+\/\s+|\s+and\s+(?=[^$]*\$)|\s+[-–—]\s+(?=[^$]*\$)/i) : [line];
      for (const part of parts) {
        const mm = part.match(new RegExp(P2, 'i'));
        if (!mm) continue;
        const v = grab(mm);
        if (v == null || (out.retailHint && v === out.retailHint.value) || v === out.wasPrice) continue;
        const clause = part.replace(/[\p{Extended_Pictographic}☀-➿️]/gu, ' ')
          .replace(/\b(?:CAD|USD|dollars?|bucks)\b/gi, ' ')
          .replace(/^\s*(?:or|and|but|also)\s+/i, '')
          .replace(/^\s*(?:the\s+)?(?:price|asking(?: price)?|cost|prix|selling)\s*(?:is\s*)?[:=\-]?\s*/i, '')
          .replace(/\s{2,}/g, ' ').replace(/\s+([.!?,])/g, '$1').replace(/^[\s:=\-–—,.!]+|[\s:=\-–—,.!]+$/g, '').slice(0, 70);
        const label = clause.replace(mm[0], ' ').replace(/\s{2,}/g, ' ').replace(/^[\s:=\-–—,.!]+|[\s:=\-–—,.!]+$/g, '');
        out.prices.push({ value: v, raw: mm[0], clause, label: label || 'mentioned' });
      }
    }
    const seen = new Set();
    out.prices = out.prices.filter(p => { const k = p.value + '|' + p.clause; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 8);
    return out;
  }

  // A description price as HTML, the price in bold where the seller wrote it
  function clauseHtml(p) {
    const c = esc(p.clause || ''), r = esc(p.raw || '');
    return r && c.includes(r) ? c.replace(r, `<b>${r}</b>`) : `<b>${money(p.value)}</b> ${esc(p.label)}`;
  }
  // Hover text for a tag: what it means, the seller's own words, and for Bundle the individual/bundle prices
  function tagTipHtml(t, d) {
    let h = `<div class="tt-h">${esc(t.label)}</div>`;
    if (t.tip) h += `<div>${esc(t.tip)}</div>`;
    if (t.label === 'Bundle' && d && d.prices.length) h += `<div class="tt-sub">Prices in the description</div><ul>${d.prices.map(p => `<li>${clauseHtml(p)}</li>`).join('')}</ul>`;
    if (t.src && !(t.label === 'Bundle' && d && d.prices.some(p => t.src.includes(p.raw)))) h += `<div class="tt-q">“${esc(short(t.src, 140))}”</div>`;
    return h;
  }
  // One floating hover box for every [data-fbmtip] element (panel tags and card tags)
  function setupTips() {
    let box = null, cur = null;
    const hide = () => { if (box) box.style.display = 'none'; cur = null; };
    document.addEventListener('mouseover', e => {
      const el = e.target && e.target.closest ? e.target.closest('[data-fbmtip]') : null;
      if (el === cur) return;
      if (!el) { hide(); return; }
      cur = el;
      if (!box) { box = document.createElement('div'); box.id = 'fbm-tip'; document.body.appendChild(box); }
      box.innerHTML = el.getAttribute('data-fbmtip');
      box.style.display = 'block';
      const r = el.getBoundingClientRect(), w = box.offsetWidth, h = box.offsetHeight;
      const x = Math.min(Math.max(8, r.left), innerWidth - w - 8);
      const y = r.bottom + 6 + h > innerHeight - 8 ? r.top - h - 6 : r.bottom + 6;
      box.style.left = x + 'px';
      box.style.top = Math.max(8, y) + 'px';
    }, true);
    document.addEventListener('scroll', hide, true);
  }

  // Remember what we read (price history keeps the last 10 changes)
  function remember(info, name) {
    const now = Date.now();
    const r = listingRec(info.id, info.title);
    let dirty = false;
    const put = (k, v) => { if (v != null && v !== '' && r[k] !== v) { r[k] = v; dirty = true; } };
    put('title', info.title);
    put('cond', info.cond);
    put('img', info.img);
    put('desc', (info.desc || '').slice(0, 2000));
    put('priceText', info.priceText);
    put('region', info.region);
    if ((info.oldPrice || null) !== (r.oldPrice || null)) { r.oldPrice = info.oldPrice || null; dirty = true; }
    if (!r.name || (!r.nameManual && !r.lensName)) put('name', name);   // follows the best guess until you or Lens name it
    if (info.price != null && lastPrice(r) !== info.price) { r.prices.push({ p: info.price, t: now }); r.prices = r.prices.slice(-10); dirty = true; }
    if (!r.last || now - r.last > 60000) { r.last = now; dirty = true; }
    if (dirty) saveListings();
  }

  /* =====================================================================
   * 7. On-page UI: styles, price panel, card badges, Check button
   * =================================================================== */

  const CSS = `
  #fbm-panel{position:fixed;right:16px;bottom:16px;z-index:2147483000;width:330px;max-height:72vh;overflow:auto;
    background:#1c1e21;color:#e4e6eb;border:1px solid #3a3b3c;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.45);
    font:13px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  #fbm-panel *{box-sizing:border-box}
  #fbm-panel .h{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #3a3b3c;cursor:pointer;font-weight:600}
  #fbm-panel .h span{flex:1}
  #fbm-panel .b{padding:10px 12px;display:grid;gap:8px}
  #fbm-panel.min .b{display:none}
  #fbm-panel label{font-size:11px;color:#b0b3b8;text-transform:uppercase;letter-spacing:.04em}
  #fbm-panel input{width:100%;background:#242526;color:#e4e6eb;border:1px solid #3a3b3c;border-radius:8px;padding:6px 8px;font:inherit}
  #fbm-panel .row{display:flex;gap:6px;align-items:center}
  #fbm-panel button{background:#2d88ff;color:#fff;border:0;border-radius:8px;padding:6px 10px;font:inherit;font-weight:600;cursor:pointer;white-space:nowrap}
  #fbm-panel button.g{background:#3a3b3c}
  #fbm-panel button.g:hover{background:#4e4f50}
  #fbm-panel .chips{display:flex;flex-wrap:wrap;gap:6px}
  #fbm-panel .chips a{color:#e4e6eb;background:#3a3b3c;border-radius:999px;padding:3px 9px;text-decoration:none;font-size:12px}
  #fbm-panel .chips a:hover{background:#4e4f50}
  #fbm-panel .chips a.has{background:#1f3b2a}
  #fbm-panel .chips a.has:hover{background:#285036}
  #fbm-panel .chips .v{color:#7bd88f}
  #fbm-panel .chips .n{color:#b0b3b8;font-size:11px;margin-left:2px}
  #fbm-panel .big{font-size:16px;font-weight:700}
  #fbm-panel .muted{color:#b0b3b8;font-size:12px}
  #fbm-panel .good{color:#45bd62}
  #fbm-panel .bad{color:#f3425f}
  #fbm-panel ul{margin:0;padding-left:18px}
  #fbm-panel .tag{display:inline-block;background:#263951;color:#8ab4f8;border-radius:6px;padding:1px 6px;margin:0 4px 4px 0;font-size:12px}
  #fbm-panel .tag.good{background:#1f3b2a;color:#7bd88f}
  #fbm-panel .tag.bad{background:#3b1f24;color:#f3a5b1}
  #fbm-panel .steps{list-style:none;padding:0;margin:4px 0 0;display:grid;gap:3px}
  #fbm-panel .steps li{display:flex;gap:6px;align-items:baseline}
  #fbm-panel .steps .i{width:16px;text-align:center;flex:none}
  #fbm-panel .steps .k{min-width:96px;color:#b0b3b8}
  #fbm-panel .steps .t{flex:1}
  #fbm-panel .steps .use{padding:1px 8px;font-size:11px;border-radius:6px;background:#3a3b3c;align-self:center}
  #fbm-panel .steps .use:hover{background:#2d88ff}
  #fbm-panel .spin,.fbm-spin{display:inline-block;width:10px;height:10px;border:2px solid #4e4f50;border-top-color:#2d88ff;border-radius:50%;animation:fbmspin .8s linear infinite;vertical-align:-1px}
  @keyframes fbmspin{to{transform:rotate(360deg)}}
  .fbm-strip{display:block;height:44px;margin-top:4px;overflow:hidden}
  .fbm-strip.has{cursor:pointer}
  .fbm-strip .fbm-badge{margin-top:0}
  .fbm-strip .fbm-badge:empty{display:none}
  .fbm-tags{display:flex;gap:4px;margin-top:3px;white-space:nowrap;overflow:hidden}
  .fbm-tags span{flex:none;font:600 10.5px/1.6 system-ui,sans-serif;padding:0 5px;border-radius:5px;background:#263951;color:#8ab4f8}
  .fbm-tags .good{background:#1f3b2a;color:#7bd88f}
  .fbm-tags .bad{background:#3b1f24;color:#f3a5b1}
  .fbm-badge{display:block;margin-top:4px;padding:2px 6px;border-radius:6px;font:600 11px/1.4 system-ui,sans-serif;
    background:#263951;color:#8ab4f8;width:max-content;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .fbm-badge.seen{background:#1f3b2a;color:#7bd88f;cursor:pointer}
  .fbm-card{position:relative}
  .fbm-check{position:absolute;top:6px;right:6px;z-index:5;border:0;border-radius:999px;padding:3px 9px;cursor:pointer;
    font:600 12px/1.4 system-ui,sans-serif;background:rgba(28,30,33,.88);color:#fff;opacity:0;transition:opacity .15s}
  .fbm-card:hover .fbm-check,.fbm-check.busy,.fbm-check.ok,.fbm-check.err{opacity:1}
  .fbm-check:hover{background:#2d88ff}
  .fbm-check.busy{background:linear-gradient(90deg,#2d88ff var(--p,0%),rgba(28,30,33,.92) var(--p,0%));min-width:150px;text-align:left}
  .fbm-check.ok{background:#1f7a3a}
  .fbm-check.err{background:#a3243b}
  #fbm-tip{position:fixed;z-index:2147483647;display:none;max-width:300px;pointer-events:none;background:#242526;color:#e4e6eb;
    border:1px solid #3a3b3c;border-radius:8px;padding:8px 10px;font:12px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.45)}
  #fbm-tip .tt-h{font-weight:700;margin-bottom:2px}
  #fbm-tip .tt-sub{color:#b0b3b8;margin-top:6px;font-size:11px;text-transform:uppercase;letter-spacing:.04em}
  #fbm-tip ul{margin:2px 0 0;padding-left:16px}
  #fbm-tip .tt-q{color:#b0b3b8;margin-top:6px;font-style:italic}
  #fbm-toast{position:fixed;right:16px;bottom:16px;z-index:2147483000;background:#1c1e21;color:#e4e6eb;border:1px solid #3a3b3c;
    border-radius:10px;padding:10px 12px;font:13px/1.4 system-ui,sans-serif;max-width:320px;box-shadow:0 8px 28px rgba(0,0,0,.45)}`;
  function addStyle() {
    if (document.getElementById('fbm-style')) return;
    const s = document.createElement('style');
    s.id = 'fbm-style';
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  // Facebook listens for clicks/keys on the whole page (focus trap of the listing pop-up, shortcuts, link clicks).
  // Keep events from our own controls away from it.
  const PAGE_EVENTS = ['focusin', 'focusout', 'keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste', 'cut', 'copy',
    'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'click', 'touchstart', 'wheel'];
  function shield(el) { PAGE_EVENTS.forEach(ev => el.addEventListener(ev, e => e.stopPropagation())); }
  // A control inside a Facebook link (card): stop the link from opening
  function ownClick(el, fn) {
    const stop = e => { e.preventDefault(); e.stopPropagation(); };
    ['pointerdown', 'mousedown', 'mouseup', 'pointerup'].forEach(ev => el.addEventListener(ev, stop, true));
    el.addEventListener('click', e => { stop(e); fn(e); }, true);
  }

  // ---------- the price panel ----------
  const ui = { panel: null, forId: null, key: '', pinned: null, pinnedFrom: null, typing: false };
  const cardSeen = {};   // listing id -> {title, price, priceText, img, failed} from the card you pressed Check on

  function pin(id) {                       // show this listing in the panel now (no waiting for the next update)
    ui.pinned = id; ui.pinnedFrom = location.pathname; ui.key = ''; dataVer++;
    clearTimeout(timer); timer = null;
    run();
  }
  function removePanel() {
    if (ui.panel) ui.panel.remove();
    Object.assign(ui, { panel: null, forId: null, key: '', typing: false });
  }
  function infoFromRecord(id) {
    const r = listings[id], c = cardSeen[id];
    const reading = !!checks[id];
    if (!r && !c) return null;
    if (!r) {                              // only the card so far: the listing is still being read
      return { id, title: c.title || 'Listing', price: c.price, priceText: c.priceText, oldPrice: null, desc: '', cond: null,
        img: c.img || null, region: c.priceText ? regionOf(c.priceText) : get(K.region, 'ca'), tags: [], pinned: true, reading, failed: !!c.failed };
    }
    return { id, title: r.title || '', price: lastPrice(r), priceText: r.priceText || null, oldPrice: r.oldPrice || null,
      desc: r.desc || '', cond: r.cond || null, img: r.img || null, region: r.region || get(K.region, 'ca'), tags: [], pinned: true,
      reading, failed: !!(c && c.failed) };
  }

  const ICON = { ok: '<span class="good">✓</span>', busy: '<span class="spin"></span>', none: '<span class="muted">✕</span>',
    err: '<span class="bad">⚠</span>', todo: '<span class="muted">○</span>' };
  const tipFor = x => x && x.titles && x.titles.length ? x.titles.map((t, i) => `${money(x.prices[i])}  ${t}`).join('\n') : '';

  // One line per source: what it found, or what it's doing
  function sourceState(key, it, name, info) {
    const s = SRC[key], x = it && it.found && it.found[key];
    const R = REGIONS[info.region] || REGIONS.ca;
    const has = x && x.prices.length;
    const used = has ? avg(x.prices) : null;
    if (key === 'Google') {
      const r = listings[info.id] || {};
      const err = jobErr['lens|' + info.id];
      if (jobs['lens|' + info.id]) return { st: 'busy', txt: 'identifying the photo…' };
      const pricesTxt = has ? ` · ${money(used)} <span class="muted">avg of ${x.prices.length}</span>` : '';
      if (r.lensSuggest && r.lensSuggest !== r.name) {
        return { st: 'err', use: used, txt: `<span class="muted">suggests</span> <b>${esc(r.lensSuggest)}</b>${pricesTxt} ` +
          `<button type="button" class="use" data-act="usename" title="Lens's name doesn't match the listing's model. Use it anyway?">Use name</button>` };
      }
      if (r.lensName) return { st: 'ok', use: used, txt: `<b>${esc(r.lensName)}</b>${pricesTxt}` };
      if (has) return { st: 'ok', use: used, txt: `<b>${money(used)}</b> <span class="muted">avg of ${x.prices.length}</span>` };
      if (err) return { st: 'err', txt: `<span class="muted">${esc(err)}</span>` };
      return { st: 'todo', txt: `<span class="muted">${!info.img ? 'no photo found' : get(K.autoLens, false) ? 'runs on Check / ↻ Recheck all' : 'off'}</span>` };
    }
    const err = jobErr[jk(key, name)];
    if (busy(key, name)) return { st: 'busy', txt: key === 'Best Buy' ? 'searching…' : 'checking…' };
    if (has && x.ignored) return { st: 'err', use: used, txt: `<s class="muted">${money(used)}</s> <span class="muted">ignored · far below used price, probably accessories</span>` };
    if (has) return { st: 'ok', use: used, txt: `<b>${money(used)}</b> <span class="muted">avg of ${x.prices.length}${s.kind === 'used' ? ' · used' : ''}${x.sale ? ' · on sale ' + money(x.sale) : ''}</span>` };
    if (x) return { st: 'none', txt: '<span class="muted">no matching results</span>' };
    if (err) return { st: 'err', txt: `<span class="muted">${key === 'Best Buy' ? 'couldn’t reach Best Buy: ' : ''}${esc(err)}</span>` };
    if (key === 'Best Buy' && !R.bestBuyApi) return { st: 'todo', txt: `<span class="muted">${R.bestBuy ? 'link only in your region' : 'not in your region'}</span>` };
    return { st: 'todo', txt: '<span class="muted">not checked yet</span>' };
  }
  function stepsHtml(it, name, info) {
    const rows = [['Listing', info.reading ? { st: 'busy', txt: 'reading the listing…' }
      : info.failed && !listings[info.id] ? { st: 'err', txt: '<span class="muted">couldn’t read the listing</span>' } : { st: 'ok', txt: 'read' }]];
    for (const key of STEP_ORDER) {
      const x = it && it.found && it.found[key];
      const label = key === 'eBay' ? (x && x.kind === 'listed' ? 'eBay listed' : 'eBay sold') : SRC[key].label;
      rows.push([label, sourceState(key, it, name, info), tipFor(x)]);
      if (key === 'Google' && x && x.aiRetail) {
        rows.push(['Google AI', { st: 'ok', use: x.aiRetail, txt: `<span class="muted">says it retails for</span> <b>${money(x.aiRetail)}</b>` }, x.aiText || '']);
      }
    }
    return `<ul class="steps">${rows.map(([label, s, tip]) => `<li${tip ? ` title="${esc(tip)}"` : ''}><span class="i">${ICON[s.st]}</span>` +
      `<span class="k">${esc(label)}</span><span class="t">${s.txt}</span>` +
      (s.use ? `<button type="button" class="use" data-act="use" data-use="${s.use}" data-src="${esc(label)}" title="Use ${money(s.use)} as the price">Use</button>` : '') +
      '</li>').join('')}</ul>`;
  }
  function chipsHtml(name, info, it) {
    const R = REGIONS[info.region] || REGIONS.ca;
    const q = encodeURIComponent(searchQuery(name));
    const f = (it && it.found) || {};
    return SOURCES.map(s => {
      const url = s.via === 'lens' ? (info.img && lensUrl(info.img, name)) : s.url(q, R);
      if (!url) return '';
      const x = f[s.key];
      const working = s.via === 'lens' ? !!jobs['lens|' + info.id] : busy(s.key, name);
      const err = s.via === 'lens' ? null : jobErr[jk(s.key, name)];
      let val = '';
      if (x && x.prices.length && x.ignored) val = ` <s class="n">${money(avg(x.prices))}</s><span class="n" title="Ignored: far below the used price, probably accessories">⚠</span>`;
      else if (x && x.prices.length) val = ` <b class="v">${money(avg(x.prices))}</b>` + (x.prices.length > 1 ? `<span class="n">×${x.prices.length}</span>` : '');
      else if (working) val = '';
      else if (x) val = ' <span class="n">no match</span>';
      else if (err) val = ` <span class="n" title="${esc(err)}">⚠</span>`;
      else if (s.via === 'tab') val = ' <span class="n">+</span>';
      if (working) val += ' <span class="spin" style="width:9px;height:9px"></span>';
      const tip = tipFor(x) || (s.via === 'lens' ? 'Search by the listing photo. If Lens names the exact product, its name and prices are added'
        : s.via === 'tab' ? 'Opens the search; its top matching results are added to the average automatically' : 'Opens the search');
      return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-src="${esc(s.key)}" title="${esc(tip)}"${x && x.prices.length && !x.ignored ? ' class="has"' : ''}>${esc(s.chip)}${val} ↗</a>`;
    }).join('');
  }

  function renderPanel(info) {
    addStyle();
    const rec = listings[info.id] || {};
    const name = rec.name || guessName(info);
    const it = findItem(name);
    const d = readDescription(info.desc);
    const lensBusy = !!jobs['lens|' + info.id];
    const key = [info.id, info.title, info.price, info.desc.length, info.img || '', dataVer, JSON.stringify(Object.keys(jobs)), JSON.stringify(jobErr), info.pinned ? 1 : 0, info.reading ? 1 : 0, info.failed ? 1 : 0].join('|');
    if (ui.panel && ui.forId === info.id) {
      if (ui.key === key) return;
      const ae = document.activeElement;
      if (ui.typing || (ae && ui.panel.contains(ae) && ae.tagName === 'INPUT')) return;   // redraw after you leave the box
    }
    const minimized = info.pinned && ui.forId !== info.id ? false : ui.panel ? ui.panel.classList.contains('min') : get(K.minimized, false);
    if (ui.panel) ui.panel.remove();

    // compare the asking price with the retail and used prices
    let compare = '';
    const ask = info.price;
    if (it && it.retail && ask > 0 && it.retail < ask * 0.4) {
      compare = `<div class="bad">⚠ This looks too low for this item (asking ${money(ask)}). Stores may only be selling accessories for it. Check the store results or type the real price.</div>`;
    } else if (it && it.retail && ask > 0) {
      const r = ask / it.retail;
      compare = `<div class="${r <= 0.6 ? 'good' : r >= 0.9 ? 'bad' : ''}">Asking is <b>${pct(ask, it.retail)}%</b> of retail` +
        (r < 1 ? ` (saves ${money(it.retail - ask)})` : ` (${money(ask - it.retail)} over)`) + '</div>';
    }
    if (it && it.autoUsed && ask > 0) {
      const u = ask / it.autoUsed;
      compare += `<div class="${u <= 0.85 ? 'good' : u >= 1.15 ? 'bad' : ''}">vs used on eBay (${money(it.autoUsed)}): <b>${pct(ask, it.autoUsed)}%</b>` +
        (u < 0.85 ? ' · good deal' : u > 1.15 ? ' · above usual used price' : ' · about normal') + '</div>';
    }
    const firstP = rec.prices && rec.prices.length ? rec.prices[0].p : null;
    const history = rec.first ? `<div class="muted">First seen ${day(rec.first)}` +
      (firstP != null && ask != null && firstP !== ask ? ` at ${money(firstP)} → now ${money(ask)} <span class="${ask < firstP ? 'good' : 'bad'}">(${ask < firstP ? '▼' : '▲'} ${money(Math.abs(firstP - ask))})</span>` : '') +
      '</div>' : '';
    const boxValue = it && it.retail ? it.retail : it && it.autoUsed ? it.autoUsed : '';
    const extraPrices = d.prices.filter(x => !(x.value === ask && /^(mentioned|asking|price|firm|obo|or best offer)?$/i.test(x.label.trim())));
    const autoLensOn = get(K.autoLens, false);

    const p = document.createElement('div');
    p.id = 'fbm-panel';
    if (minimized) p.classList.add('min');
    p.innerHTML = `
      <div class="h" data-act="toggle"><span>${info.pinned ? esc(short(info.title, 36)) : 'Price helper'} <small class="muted" style="font-weight:400">v${esc(VERSION)}</small></span>
        <small class="muted">${it && it.retail ? 'Retail ' + money(it.retail) : 'tap to ' + (minimized ? 'open' : 'hide')}</small></div>
      <div class="b">
        <div>
          <label>Asking</label>
          <div class="big">${ask == null ? '?' : ask === 0 ? 'Free' : esc(info.priceText || money(ask))}
            ${info.oldPrice ? `<span class="muted" style="text-decoration:line-through;font-weight:400">${money(info.oldPrice)}</span>` : ''}
            ${d.wasPrice && !info.oldPrice ? `<span class="muted" style="font-weight:400">(was ${money(d.wasPrice)})</span>` : ''}</div>
          ${info.cond ? `<div class="muted">${esc(info.cond)}</div>` : ''}
          ${history}
        </div>
        ${d.tags.length ? `<div>${d.tags.map(t => `<span class="tag ${t.tone}" data-fbmtip="${esc(tagTipHtml(t, d))}">${esc(t.label)}</span>`).join('')}</div>` : ''}
        ${extraPrices.length ? `<div><label>Prices in description</label><ul>${extraPrices.map(x => `<li>${clauseHtml(x)}</li>`).join('')}</ul></div>` : ''}
        <div>
          <label>Item</label>
          <div class="row">${info.img ? `<img src="${esc(info.img)}" alt="" referrerpolicy="no-referrer" style="width:34px;height:34px;object-fit:cover;border-radius:6px;flex:none">` : ''}
            <input id="fbm-name" value="${esc(name)}" title="Edit if the item name is wrong. Prices are looked up for this name">
            <button type="button" class="g" id="fbm-editname" data-act="editname" title="Edit the item name in a pop-up box">✎</button></div>
        </div>
        <div>
          <label>Original / retail price</label>
          ${it && it.retail ? `<div class="big">${money(it.retail)} <span class="muted" style="font-weight:400">${esc(it.src || '')} · ${day(it.t)}</span></div>${compare}`
            : `<div class="muted">${info.reading || pendingFor(info.id, name) ? 'Finding prices…' : 'No retail price yet. Press ↻ Recheck all to search the stores.'}</div>${compare}`}
          ${stepsHtml(it, name, info)}
          ${it && it.autoRetail && it.retail && it.autoRetail !== it.retail ? `<div class="row" style="margin-top:4px"><span class="muted" style="flex:1">Store average: <b>${money(it.autoRetail)}</b></span><button type="button" class="g" id="fbm-useavg" data-act="useavg">Use average</button></div>` : ''}
          ${it && !it.retail && it.autoUsed ? '<div class="muted">No new price found, so the box has the eBay used average. Press ✓ Confirm to keep it.</div>' : ''}
          ${d.retailHint ? `<div class="muted">Seller says: “${esc(d.retailHint.text)}”</div>` : ''}
          <div class="row" style="margin-top:6px">
            <input id="fbm-retail" inputmode="decimal" placeholder="Price, e.g. 349.99" value="${esc(boxValue)}">
            <button type="button" id="fbm-save" data-act="save">${info.pinned ? '✓ Confirm' : 'Save'}</button>
            ${d.retailHint && !(it && it.retail) ? `<button type="button" class="g" id="fbm-hint" data-act="hint" title="Use the seller's number">Use ${money(d.retailHint.value)}</button>` : ''}
          </div>
        </div>
        ${info.pinned ? `<div class="row"><a href="/marketplace/item/${esc(info.id)}/" style="color:#8ab4f8">Open listing ↗</a><span style="flex:1"></span><button type="button" class="g" id="fbm-close" data-act="close">Close</button></div>` : ''}
        <div><label>Look it up <span style="text-transform:none;letter-spacing:0">(+ = adds to the average)</span></label>
          <div class="chips" id="fbm-chips">${chipsHtml(name, info, it)}</div>
          <div class="row" style="margin-top:6px;flex-wrap:wrap">
            <button type="button" class="g" id="fbm-refresh" data-act="recheck" title="${autoLensOn ? 'Identify with Google Lens, then search' : 'Search'} Best Buy, Google Shopping, Walmart, Amazon and eBay again (they open briefly in background tabs)">↻ Recheck all</button>
            <button type="button" class="g" id="fbm-autolens" data-act="autolens" title="When on, Check and ↻ Recheck all first identify the item from its photo with Google Lens (opens briefly in a background tab)">Auto Lens: ${autoLensOn ? '<b class="good">On</b>' : '<b>Off</b>'}</button>
          </div></div>
      </div>`;
    document.body.appendChild(p);
    Object.assign(ui, { panel: p, forId: info.id, key, typing: false });
    shield(p);
    p.addEventListener('focusout', () => setTimeout(() => { if (ui.panel === p && !p.contains(document.activeElement)) { ui.typing = false; schedule(); } }, 50));

    const nameIn = p.querySelector('#fbm-name');
    const boxIn = p.querySelector('#fbm-retail');
    const curName = () => nameIn.value.trim() || name;
    let lastSite = '';

    const applyName = v => {
      v = String(v || '').trim();
      setListingName(info.id, info.title, v || guessName(info), !!v);
      ui.typing = false;
      bestBuy(v || guessName(info), info.region);
      schedule();
    };
    nameIn.addEventListener('input', () => { ui.typing = true; });
    nameIn.addEventListener('change', () => applyName(nameIn.value));
    nameIn.addEventListener('keydown', e => { if (e.key === 'Enter') nameIn.blur(); });
    boxIn.addEventListener('keydown', e => { if (e.key === 'Enter') p.querySelector('[data-act="save"]').click(); });

    p.addEventListener('click', e => {
      const a = e.target.closest('.chips a');
      if (a) {                                           // a store/lens link: let it open, and read its results
        const k = a.dataset.src;
        lastSite = SRC[k] ? SRC[k].label : '';
        if (k === 'Google') lensLookup(info.id, info.img, info.title, nm => { if (nm) bestBuy(nm, info.region, true); }, true, curName());
        else if (SRC[k] && SRC[k].via === 'tab') { registerLookup(curName()); jobStart(jk(k, curName()), null, LIMIT.storeTabMs, () => null); }
        return;
      }
      const b = e.target.closest('[data-act]');
      if (!b) return;
      e.preventDefault();
      switch (b.dataset.act) {
        case 'toggle': p.classList.toggle('min'); set(K.minimized, p.classList.contains('min')); break;
        case 'close': ui.pinned = null; removePanel(); schedule(); break;   // on a listing page its own panel comes back
        case 'editname': {
          const v = window.prompt('Item name (prices are looked up for this name):', nameIn.value);
          if (v != null && v.trim()) { nameIn.value = v.trim(); applyName(v); }
          break;
        }
        case 'save': {
          const v = num(boxIn.value);
          if (!(v > 0)) { boxIn.focus(); break; }
          const cur = findItem(curName());
          const same = cur && cur.retail && v === cur.retail;
          setRetail(curName(), v, same ? (cur.src || '').replace(/^auto/, 'confirmed') : lastSite ? 'from ' + lastSite : 'manual');
          if (info.pinned) { ui.pinned = null; removePanel(); }
          schedule();
          break;
        }
        case 'use': boxIn.value = b.dataset.use; setRetail(curName(), parseFloat(b.dataset.use), 'from ' + b.dataset.src); schedule(); break;
        case 'useavg': if (it && it.autoRetail) { setRetail(curName(), it.autoRetail, `auto · avg of ${it.autoN}`); schedule(); } break;
        case 'hint': setRetail(curName(), d.retailHint.value, 'seller says'); schedule(); break;
        case 'recheck': checkAll(info.id, curName(), info.img, info.region); break;
        case 'usename': {
          const sug = (listings[info.id] || {}).lensSuggest;
          if (sug) {
            nameIn.value = sug;
            applyName(sug);
            listings[info.id].lensName = sug;
            bestBuy(sug, info.region, true);
            searchStores(sug, info.region);      // look the stores up again under Lens's name
          }
          break;
        }
        case 'autolens': set(K.autoLens, !get(K.autoLens, false)); changed(); break;
      }
    });

    // Best Buy is cheap (no tab), so it runs as soon as a listing is shown, unless Lens is about to rename it
    if (!isCheckTab(info.id) && !lensBusy && !info.reading) bestBuy(name, info.region);
  }

  // ---------- badges + 💲 Check on listing cards (from saved data only) ----------
  const OUR_TEXT = /^(💲 Check|\d\/5 .*|✓ .*|✕ .*|Retail \$.*|Used ~.*|No trades|Trades OK|Firm|Offers OK|No lowballs|Sealed|Open box|No box|Box|Issues|As is|Bundle|Pickup only|Delivers|Pending\?)$/;
  function cardInfo(a) {
    const strip = a.querySelector(':scope > .fbm-strip');
    const ours = new Set(strip ? textLines(strip) : []);
    const L = textLines(a).filter(s => !OUR_TEXT.test(s) && !ours.has(s));
    const priceLine = L.find(s => PRICE_LINE.test(s));
    const rest = L.filter(s => !PRICE_LINE.test(s) && !/^(just listed|sponsored|partner listing|free shipping|ships to you|shipping|new|·)$/i.test(s));
    return { title: rest[0] || null, priceText: priceLine || null,
      price: priceLine ? (/^(free|gratuit)$/i.test(priceLine) ? 0 : num(priceLine)) : null };
  }
  function decorateCards() {
    const openId = itemIdOf(location.pathname);
    for (const a of document.querySelectorAll('a[href*="/marketplace/item/"]')) {
      if (ui.panel && ui.panel.contains(a)) continue;
      const id = itemIdOf(a.getAttribute('href'));
      if (!id) continue;

      if (id !== openId && !a.querySelector(':scope > .fbm-check')) {
        a.classList.add('fbm-card');
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'fbm-check'; btn.textContent = '💲 Check';
        btn.title = 'Read this listing in a background tab and look up its prices, without opening it here';
        ownClick(btn, () => startCheck(id, btn, a));
        a.appendChild(btn);
      }

      // every card gets the same-height strip (empty until there's something to show), so rows stay even
      let strip = a.querySelector(':scope > .fbm-strip');
      if (!strip) {
        strip = document.createElement('div');
        strip.className = 'fbm-strip';
        strip.innerHTML = '<span class="fbm-badge"></span><div class="fbm-tags"></div>';
        // clicks on a checked listing's strip open its panel; on an empty strip the card works as normal
        const guard = e => { if (!listings[id]) return; e.preventDefault(); e.stopPropagation(); if (e.type === 'click') pin(id); };
        ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'click'].forEach(ev => strip.addEventListener(ev, guard, true));
        a.appendChild(strip);
        a.dataset.fbmVer = '';
      }
      const oldBadge = a.querySelector(':scope > .fbm-badge');           // from older versions
      if (oldBadge) oldBadge.remove();

      if (a.dataset.fbmVer === String(dataVer)) continue;
      a.dataset.fbmVer = String(dataVer);
      const rec = listings[id];
      const ci = cardInfo(a);
      const name = rec ? rec.name || cleanName(rec.title) : ci.title ? cleanName(ci.title) : null;
      const it = name ? findItem(name) : null;
      const price = ci.price != null ? ci.price : lastPrice(rec);
      const bits = [];
      if (rec) {
        bits.push('✓ Checked');
        const fp = rec.prices && rec.prices.length ? rec.prices[0].p : null;
        if (fp != null && price != null && price < fp) bits.push(`▼ from ${money(fp)}`);
      }
      if (it && it.retail) bits.push(`Retail ${money(it.retail)}` + (price > 0 ? ` · ${pct(price, it.retail)}%` : ''));
      else if (it && it.autoUsed) bits.push(`Used ~${money(it.autoUsed)}` + (price > 0 ? ` · ${pct(price, it.autoUsed)}%` : ''));
      const b = strip.querySelector('.fbm-badge');
      b.className = 'fbm-badge' + (rec ? ' seen' : '');
      b.textContent = bits.join(' · ');
      b.title = (rec ? 'Click for price details. ' : '') + (it ? `Saved prices for “${it.name}”` : '');
      // the seller's terms (from the saved description), most important first
      const ORDER = ['Pending / sold?', 'Issues mentioned', 'Sold as is', 'No trades', 'Open to trades', 'Firm price', 'No lowballs',
        'Open to offers', 'Open to offers · no lowballs', 'Sealed / unopened', 'Open box', 'No box', 'Original box', 'Bundle', 'Pickup only', 'Can deliver / ship'];
      const dd = rec && rec.desc ? readDescription(rec.desc) : null;
      const terms = dd ? dd.tags.slice().sort((x, y) => ORDER.indexOf(x.label) - ORDER.indexOf(y.label)) : [];
      const tagBox = strip.querySelector('.fbm-tags');
      tagBox.innerHTML = terms.map(t => `<span class="${t.tone}" data-fbmtip="${esc(tagTipHtml(t, dd))}">${esc(t.short)}</span>`).join('');
      strip.classList.toggle('has', !!rec);
    }
  }

  // ---------- Check: read one listing in a background tab, then look up its prices ----------
  const STEPS = { opening: [1, 'Opening listing…'], reading: [2, 'Reading details…'], expanding: [3, 'Getting full description…'], retail: [4, 'Finding prices…'] };
  const checks = {};   // listing id -> {btn, tab, timer, done}
  function setStep(btn, step, text, p) {
    const s = STEPS[step];
    btn.classList.add('busy'); btn.classList.remove('ok', 'err');
    btn.style.setProperty('--p', (p != null ? p : Math.round(s[0] / 5 * 100)) + '%');
    btn.textContent = text || `${s[0]}/5 ${s[1]}`;
  }
  function finishBtn(btn, cls, text) {
    btn.classList.remove('busy'); btn.classList.add(cls); btn.style.removeProperty('--p'); btn.textContent = text;
    setTimeout(() => { btn.classList.remove('ok', 'err'); btn.textContent = '💲 Check'; }, 4000);
  }
  function isCheckTab(id) {
    const p = get(K.checkPending, {});
    return !!(p[id] && Date.now() - p[id] < 60000) || isCheckTab.mine === id;
  }

  function startCheck(id, btn, card) {
    if (checks[id]) { pin(id); return; }
    if (card) {
      const ci = cardInfo(card);
      const im = card.querySelector('img');
      cardSeen[id] = { title: ci.title, price: ci.price, priceText: ci.priceText, img: im && (im.currentSrc || im.src) };
    }
    const pend = get(K.checkPending, {});
    pend[id] = Date.now();
    set(K.checkPending, pend);
    setStep(btn, 'opening');
    let tab = null;
    try { tab = openTab(location.origin + '/marketplace/item/' + id + '/'); } catch (e) {}
    const c = checks[id] = { btn, tab };
    pin(id);                               // the panel opens now with what the card shows; details fill in once read
    c.done = ok => {
      if (checks[id] !== c) return;
      clearTimeout(c.timer);
      delete checks[id];
      try { if (c.tab && c.tab.close) c.tab.close(); } catch (e) {}
      if (!ok) {
        const p2 = get(K.checkPending, {}); delete p2[id]; set(K.checkPending, p2);
        if (cardSeen[id]) cardSeen[id].failed = true;
        finishBtn(btn, 'err', '✕ Couldn’t read listing');
        changed();
        return;
      }
      listings = get(K.listings, listings);
      const r = listings[id] || {};
      setStep(btn, 'retail');
      checkAll(id, r.name || cleanName(r.title || ''), r.img, r.region || get(K.region, 'ca'));
      pin(id);
      const t0 = Date.now();
      const watch = () => {
        const nm = (listings[id] && listings[id].name) || r.name || cleanName(r.title || '');
        if (jobs['lens|' + id]) {
          setStep(btn, 'retail', '4/5 Identifying with Google Lens…', 75);
        } else {
          const left = pendingFor(id, nm), total = 1 + TAB_KEYS.length;
          if (left) setStep(btn, 'retail', `4/5 Checking stores… (${total - left}/${total} done)`, 80 + Math.round((total - left) / total * 16));
          else if (Date.now() - t0 > 1500) {
            const it = findItem(nm), lp = lastPrice(listings[id]);
            finishBtn(btn, 'ok', it && it.retail ? `5/5 ✓ Retail ${money(it.retail)}` + (lp > 0 ? ` · ${pct(lp, it.retail)}%` : '')
              : it && it.autoUsed ? `5/5 ✓ Used ~${money(it.autoUsed)}` : '5/5 ✓ Checked (no prices found)');
            return;
          }
        }
        if (Date.now() - t0 < 90000) setTimeout(watch, 400); else finishBtn(btn, 'ok', '5/5 ✓ Checked');
      };
      watch();
    };
    c.timer = setTimeout(() => c.done(false), LIMIT.checkTabMs);
  }

  // Runs in the background Check tab: once the listing is readable, open "See more", save it, tell the opener
  const loadedAt = Date.now();
  function sendStep(id, step) {
    if (sendStep.last === id + step) return;
    sendStep.last = id + step;
    set(K.progress, { id, step, t: Date.now() });
  }
  function finishCheckTab(info) {
    const pend = get(K.checkPending, {});
    if (!pend[info.id] || Date.now() - pend[info.id] > 60000) return;
    isCheckTab.mine = info.id;
    sendStep(info.id, 'reading');
    if (info.price == null || (!info.desc && Date.now() - loadedAt < 6000)) { setTimeout(schedule, 1000); return; }
    if (!finishCheckTab.expanded) {
      finishCheckTab.expanded = true;
      const more = [...listingRoot().querySelectorAll('div[role="button"], span[role="button"]')].find(b => SEE_MORE.test((b.innerText || '').trim()));
      if (more) { sendStep(info.id, 'expanding'); more.click(); setTimeout(schedule, 900); return; }
    }
    delete pend[info.id];
    set(K.checkPending, pend);
    set(K.checked, { id: info.id, t: Date.now() });
  }

  /* =====================================================================
   * 8. Facebook: main loop
   * =================================================================== */

  let timer = null;
  // Throttled (not debounced): Facebook changes the page constantly, and a debounce could wait forever
  function schedule(ms) { if (!timer) timer = setTimeout(run, ms == null ? 300 : ms); }
  function changed() { dataVer++; schedule(60); }

  function run() {
    timer = null;
    try {
      if (!/^\/marketplace/.test(location.pathname)) { removePanel(); return; }
      addStyle();
      const info = readListing();
      if (info) {
        remember(info, guessName(info));
        finishCheckTab(info);
        if (isCheckTab.mine === info.id) return;          // background Check tab: no panel needed
        // a listing you Checked from this page stays in the panel until you close it or move on
        const pi = ui.pinned && ui.pinnedFrom === location.pathname && ui.pinned !== info.id && infoFromRecord(ui.pinned);
        if (pi) renderPanel(pi);
        else { ui.pinned = null; renderPanel(info); }
      } else if (!itemIdOf(location.pathname)) {
        const pi = ui.pinned && infoFromRecord(ui.pinned);
        if (pi) renderPanel(pi); else removePanel();
      }
      decorateCards();
    } catch (e) { log('error', e); }
  }

  function startFacebook() {
    listen(K.listings, (v, remote) => { if (remote) { listings = v || {}; changed(); } });
    listen(K.items, (v, remote) => { if (remote) { items = v || []; changed(); } });
    listen(K.autoLens, () => changed());
    listen(K.lensResult, onLensResult);
    listen(K.checked, n => { if (n && checks[n.id]) checks[n.id].done(true); });
    listen(K.progress, n => { if (n && checks[n.id]) setStep(checks[n.id].btn, n.step); });
    for (const key of TAB_KEYS) listen(K.result(key), n => onStoreResult(key, n));

    const ours = n => n && n.nodeType === 1 && (n.id === 'fbm-panel' || n.id === 'fbm-style' || n.id === 'fbm-tip' || !!(n.closest && n.closest('#fbm-tip')) ||
      n.classList.contains('fbm-check') || n.classList.contains('fbm-badge') || !!(n.closest && n.closest('.fbm-strip')));
    new MutationObserver(muts => {
      if (muts.every(m => (ui.panel && ui.panel.contains(m.target)) || ours(m.target) || [...m.addedNodes, ...m.removedNodes].every(ours) && m.addedNodes.length + m.removedNodes.length > 0)) return;
      schedule();
    }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    window.addEventListener('popstate', () => schedule(50));
    setupTips();
    schedule(0);
  }

  /* =====================================================================
   * 9. Helper tabs: store searches, Google Shopping and Google Lens
   *    (opened by the panel; they read the page and report back)
   * =================================================================== */

  function readStore(site) {
    const out = [];
    if (site === 'Walmart') {
      const el = document.getElementById('__NEXT_DATA__');
      if (!el) return out;
      try {
        const sr = (((JSON.parse(el.textContent).props || {}).pageProps || {}).initialData || {}).searchResult;
        for (const i of ((sr && sr.itemStacks) || []).flatMap(s => s.items || [])) {
          if (!i || !i.name || i.isSponsoredFlag) continue;
          const pi = i.priceInfo || {};
          const was = pi.wasPrice && num(pi.wasPrice.price || pi.wasPrice);
          const cur = typeof i.price === 'number' ? i.price : num(pi.linePrice || (pi.currentPrice && pi.currentPrice.price));
          out.push({ title: i.name, price: was && was > (cur || 0) ? was : cur });
        }
      } catch (e) {}
    } else if (site === 'Amazon') {
      for (const c of document.querySelectorAll('div[data-component-type="s-search-result"]')) {
        if (c.classList.contains('AdHolder') || /\bSponsored\b/.test((c.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text') || {}).textContent || '')) continue;
        const t = (c.querySelector('h2') || {}).textContent;
        const list = c.querySelector('.a-price.a-text-price .a-offscreen');          // "List:" price, if shown
        const p = c.querySelector('.a-price:not(.a-text-price) .a-offscreen');
        const price = list && num(list.textContent) > num(p && p.textContent) ? num(list.textContent) : num(p && p.textContent);
        if (t && price) out.push({ title: t.trim(), price });
      }
    } else if (site === 'eBay') {
      for (const c of document.querySelectorAll('li.s-card, li.s-item')) {
        const t = ((c.querySelector('.s-card__title, .s-item__title') || {}).textContent || '')
          .replace(/Opens in a new window or tab/i, '').replace(/^New Listing/i, '').trim();
        if (!t || /^shop on ebay$/i.test(t)) continue;
        const p = (c.querySelector('.s-card__price, .s-item__price') || {}).textContent;
        if (p) out.push({ title: t, price: num(p) });
      }
    } else if (site === 'Shopping') {
      // Google Shopping cards: [badges] title, price, [old price], store
      const seen = new Set();
      const PRICE_ONLY = new RegExp(`^${MONEY}\\*?$`, 'i');
      for (const el of document.querySelectorAll('div, li')) {
        if (el.children.length < 2) continue;
        const t = (el.innerText || '').trim();
        if (t.length < 15 || t.length > 400) continue;
        const L = t.split('\n').map(x => x.trim()).filter(Boolean);
        const pi = L.findIndex(l => PRICE_ONLY.test(l));
        if (pi < 1 || pi > 4) continue;
        const title = L.slice(0, pi).filter(l => !/^(sale|\d+% off|low price|nearby.*|also nearby|in store|.*\bkm)$/i.test(l)).sort((a, b) => b.length - a.length)[0];
        if (!title || title.length < 8) continue;
        let j = pi + 1;
        while (j < L.length && (PRICE_ONLY.test(L[j]) || /^usually|^was\b/i.test(L[j]))) j++;
        const store = L[j] || '';
        const price = num(L[pi]);
        const key = title + '|' + price + '|' + store;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ title: title + (store ? ' — ' + store : ''), price });
      }
    }
    return out;
  }

  function toast(html) {
    addStyle();
    let d = document.getElementById('fbm-toast');
    if (!d) { d = document.createElement('div'); d.id = 'fbm-toast'; document.body.appendChild(d); }
    d.innerHTML = html;
    clearTimeout(d._t);
    d._t = setTimeout(() => d.remove(), 9000);
  }

  // Store/Shopping tab: only acts on searches started from the panel (matched by the search text)
  function storeMain(site) {
    const u = new URL(location.href);
    const q = u.searchParams.get('q') || u.searchParams.get('k') || u.searchParams.get('_nkw') || u.searchParams.get('field-keywords');
    if (!q) return;
    const lk = get(K.lookups, {})[normQ(q)];
    if (!lk || !lk.name || Date.now() - lk.t > LIMIT.lookupMs) return;
    const doneKey = 'fbm_done:' + site + ':' + location.href;
    if (sessionStorage.getItem(doneKey)) return;
    let tries = 0;
    const attempt = () => {
      const all = readStore(site);
      if (!all.length && tries++ < 15) { setTimeout(attempt, 1000); return; }
      sessionStorage.setItem(doneKey, '1');
      const isUsed = SRC[site].kind === 'used';
      const got = pickResults(lk.name, all, SRC[site].take, !isUsed);
      const extra = site === 'eBay' ? { kind: u.searchParams.get('LH_Sold') === '1' ? 'sold' : 'listed' } : null;
      set(K.result(site), { site, name: lk.name, list: got.map(x => ({ title: short(x.title, 90), price: x.price })), url: location.href, extra, t: Date.now() });
      toast(got.length
        ? `<b>Price helper:</b> sent ${got.length} ${esc(SRC[site].label)} price${got.length > 1 ? 's' : ''} for <b>${esc(lk.name)}</b> (avg ${money(avg(got.map(x => x.price)))}) to the Marketplace panel.<br><span style="color:#b0b3b8">You can close this tab.</span>`
        : `<b>Price helper:</b> no ${esc(SRC[site].label)} results matched <b>${esc(lk.name)}</b> closely enough. Try editing the item name in the panel.`);
    };
    setTimeout(attempt, 1200);
  }

  // Google Lens results: product names + store prices
  const COLORS = 'black|white|silver|grey|gray|blue|red|green|pink|gold|beige|brown|purple|navy|rose';
  // "The headphones in the image are the Sony WH-1000XM4 (…)"; only phrases that clearly name the pictured item
  const AI_NAME = new RegExp(String.raw`(?:in (?:the|this|your) (?:image|photo|picture)|(?:the |this )?(?:item|product|device) (?:shown|pictured))\s+(?:is|are|appears? to be|looks? like|seems? to be)\s+(?:an?\s+|the\s+|a pair of\s+)?([^.,;:()]{4,80}?)(?=\s*(?:\(|,|\.|;|:|\swhich\b|\sthat\b|\swith\b|\sin\s+(?:${COLORS})\b))`, 'i');
  // "typically retail for $429.99", "The official retail price (MSRP) … is $429.99", "originally priced at $349"
  const AI_RETAIL = new RegExp(String.raw`(?:retail(?:s|ed)?\b|msrp|list price|original(?:ly)?\s+(?:priced|price[ds]?|sold)|launch(?:ed)?\s+(?:at|price))[^$£€]{0,120}?(${MONEY})`, 'i');
  const STOPW = /^(the|a|an|for|new|and|with|of|by|in|on|to|from|canada|ca|com|buy|best|sale|genuine|original|free|shipping|views?|sold|reviews?|stars?|inch|pack|set|size|model|version|gen|edition|item|only|used|like)$/i;
  function readLens() {
    const texts = [], cards = [], seen = new Set();
    const CARD = new RegExp(`^(${MONEY})\\*?\\s+(.{8,220})$`, 'i');
    document.querySelectorAll('[role="heading"], h3').forEach(h => { const t = (h.innerText || '').trim(); if (t.length > 8 && t.length < 200) texts.push(t); });
    for (const a of document.querySelectorAll('a[href^="http"]')) {
      let host;
      try { host = new URL(a.href).hostname; } catch (e) { continue; }
      if (/(^|\.)google\./.test(host)) continue;
      const lbl = (a.getAttribute('aria-label') || a.innerText || '').replace(/\s+/g, ' ').trim();
      if (lbl.length > 15) texts.push(lbl);
      let c = a;
      for (let k = 0; k < 3 && c.parentElement; k++) c = c.parentElement;
      const ct = (c.innerText || '').replace(/\s+/g, ' ').trim();
      const m = ct.match(CARD);
      if (m && !seen.has(ct)) { seen.add(ct); cards.push({ price: num(m[1]), title: m[2].replace(/\s*(?:In stock|Out of stock).*$/i, '') }); }
    }
    // Google's AI overview, if shown: "The headphones in the image are the Sony WH-1000XM4 (…), which typically retail for $429.99"
    const body = document.body.innerText || '';
    const at = body.search(/AI Overview/i);
    const aiText = (at >= 0 ? body.slice(at + 11, at + 900) : body.slice(0, 3000)).replace(/\s+/g, ' ').trim();
    let ai = (aiText.match(AI_NAME) || [])[1] || null;
    if (ai && !/[A-Z0-9]/.test(ai)) ai = null;
    const rm = at >= 0 ? aiText.match(AI_RETAIL) : null;
    const aiRetail = rm ? num(rm[1]) : null;
    return { texts, cards, ai, aiRetail, aiText: at >= 0 ? short(aiText, 240) : '', hasAiBlock: at >= 0 };
  }
  // Pick the product name, combining what Lens found with what the listing says.
  //  - candidates: model numbers (WH-1000XM4) and word+number names (Kamvas 13) seen across the Lens results,
  //    plus the name in Google's AI overview (counts double)
  //  - a candidate with the listing's own model number scores 3x; one sharing a word (brand) 2x;
  //    one with a different model number than the listing gets 0.4x
  //  - agree = Lens's pick has the listing's model, or the listing had none (then Lens is trusted)
  function lensName(r, title, listingName) {
    const ref = `${listingName || ''} ${title || ''}`;
    const refTok = tokens(ref);
    const tw = new Set(refTok.filter(w => w.length > 2 && !/\d/.test(w)));
    const refDigits = refTok.filter(w => /\d/.test(w) && !isYear(w) && !COUNTISH.test(w));
    const near = (a, b) => a === b || (a.startsWith(b) && a.length - b.length <= 1 && /[a-z]$/.test(a)) || (b.startsWith(a) && b.length - a.length <= 1 && /[a-z]$/.test(b));
    const digitsOf = text => tokens(text).filter(w => /\d/.test(w) && !isYear(w) && !COUNTISH.test(w));
    const agrees = c => { const d = digitsOf(c.text); return d.length > 0 && refDigits.length > 0 && d.every(x => refDigits.some(y => near(x, y))); };
    const overlap = c => tokens(c.text).some(w => tw.has(w));

    const cand = {};
    const add = (key, text, kind, seen, w) => { if (seen.has(key)) return; seen.add(key); (cand[key] = cand[key] || { n: 0, text, kind }).n += w; };
    const texts = r.ai ? [...r.texts, r.ai] : r.texts;
    texts.forEach((t, idx) => {
      const w = r.ai && idx === texts.length - 1 ? 2 : 1;          // the AI overview's name counts double
      const seen = new Set();
      const ws = t.split(/[\s,()|/:;"]+/).filter(Boolean);
      for (let i = 0; i < ws.length; i++) {
        const word = ws[i];
        const kk = word.toLowerCase().replace(/[^a-z0-9.]/g, '').replace(/\.$/, '').replace(/\./g, '');
        if (kk.length >= 3 && /[a-z]/.test(kk) && isModelWord(word)) add('m:' + kk, word.replace(/[^A-Za-z0-9\-+]/g, '').replace(/^-+|-+$/g, ''), 'model', seen, w);
        const nx = ws[i + 1] && ws[i + 1].replace(/[^0-9.]/g, '');
        if (/^[A-Za-z][A-Za-z\-]{2,}$/.test(word) && !STOPW.test(word) && nx && /^\d{1,4}$/.test(nx) && nx === ws[i + 1].replace(/[^0-9A-Za-z.]/g, '') && !isYear(nx)) {
          let text = word + ' ' + nx, key = 'p:' + word.toLowerCase() + ' ' + nx;
          const v = ws[i + 2] && ws[i + 2].toLowerCase().replace(/[^a-z]/g, '');
          if (v && STRONG_VAR.has(v)) { text += ' ' + ws[i + 2].replace(/[^A-Za-z]/g, ''); key += ' ' + v; }
          add(key, text, 'phrase', seen, w);
        }
      }
    });
    const score = c => c.n * (agrees(c) ? 3 : overlap(c) ? 2 : 1) * (refDigits.length && !agrees(c) ? 0.4 : 1) + (c.kind === 'model' ? 0.5 : 0);
    const top = Object.values(cand).sort((a, b) => score(b) - score(a) || b.text.length - a.text.length)[0];
    if (top && (top.n >= 3 || (top.n >= 2 && (overlap(top) || agrees(top))) || agrees(top))) {
      const bc = {};                                    // brand = the word usually right before it
      const first = top.text.split(' ')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
      for (const t of texts) {
        const ws = t.split(/\s+/);
        for (let i = 1; i < ws.length; i++) {
          if (ws[i].toLowerCase().replace(/[^a-z0-9]/g, '') !== first) continue;
          const b = ws[i - 1].replace(/[^A-Za-z&]/g, '');
          if (b.length < 2 || STOPW.test(b)) continue;
          (bc[b.toLowerCase()] = bc[b.toLowerCase()] || { n: 0, w: b }).n++;
        }
      }
      const br = Object.values(bc).sort((a, b) => b.n - a.n)[0];
      let brand = br && br.n >= 2 ? (br.w === br.w.toUpperCase() && br.w.length > 3 ? br.w[0] + br.w.slice(1).toLowerCase() : br.w) + ' ' : '';
      if (!brand && agrees(top)) {                      // Lens confirmed the seller's model: keep the seller's brand word
        const lw = cleanName(listingName || title).split(/\s+/)[0] || '';
        if (/^[A-Za-z][A-Za-z&\-]{1,}$/.test(lw) && !FILLER.has(lw.toLowerCase()) && !tokens(top.text).includes(lw.toLowerCase())) brand = lw + ' ';
      }
      return { name: brand + top.text, conf: top.n >= 3 ? 'high' : 'medium', agree: agrees(top) || !refDigits.length };
    }
    if (r.ai) {
      const n = r.ai.trim().replace(/^(?:an?|the)\s+/i, '').replace(/^(?:pair of|set of)\s+/i, '');
      return { name: n, conf: 'ai', agree: !refDigits.length || agrees({ text: n }) };
    }
    return null;
  }
  function lensMain() {
    const pend = get(K.lensPending, null);
    if (!pend || Date.now() - pend.t > LIMIT.lensManualMs) return;
    if (!/[?&](udm=26|vsrid=)|lns_/.test(location.href)) return;           // a Lens results page
    if (sessionStorage.getItem('fbm_lens:' + pend.t)) return;
    let tries = 0;
    const attempt = () => {
      const r = readLens();
      if (r.texts.length < 3 && tries++ < 12) { setTimeout(attempt, 1000); return; }
      // the AI overview writes itself in; give it a few more seconds to reach the name/price
      if (r.hasAiBlock && !r.aiRetail && tries++ < 16) { setTimeout(attempt, 1000); return; }
      sessionStorage.setItem('fbm_lens:' + pend.t, '1');
      const found = lensName(r, pend.title, pend.name);
      set(K.lensResult, { id: pend.id, img: pend.img, listingName: pend.name, name: found && found.name, agree: !!(found && found.agree),
        conf: found && found.conf, list: r.cards.slice(0, 30), aiRetail: r.aiRetail, aiText: r.aiText, t: Date.now() });
      toast((found ? `<b>Price helper:</b> Lens thinks this is <b>${esc(found.name)}</b>${found.agree ? '' : ' (doesn’t match the listing, so it’s only a suggestion)'}.` : '<b>Price helper:</b> Lens couldn’t name a specific product.') +
        (r.aiRetail ? ` Google says it retails for ${money(r.aiRetail)}.` : '') + ' Sent to the Marketplace panel.');
    };
    setTimeout(attempt, 1500);
  }

  /* =====================================================================
   * 10. Start
   * =================================================================== */
  if (ROLE === 'facebook') startFacebook();
  else if (ROLE === 'lens') lensMain();
  else if (ROLE && SRC[ROLE]) storeMain(ROLE);

})();
