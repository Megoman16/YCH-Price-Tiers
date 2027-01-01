// ==UserScript==
// @name         FB Marketplace Price Helper
// @namespace    https://github.com/Megoman16/YCH-Price-Tiers
// @version      5.0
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
// @match        https://www.canadacomputers.com/*
// @match        https://www.newegg.ca/*
// @match        https://www.newegg.com/*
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
    books: 'fbm_books',              // book series -> its list (cover) price, from a web search
    bookLens: 'fbm_book_lens',       // a book listing's photo being read by Google Lens
    bookLensResult: 'fbm_book_lens_result',
    bookResult: 'fbm_book_result',
    autoBooks: 'fbm_autoBooks',      // book listings: find the books and their list prices by themselves
  };
  const LIMIT = {
    listings: 3000, items: 2000,
    storeTabMs: 45000, lensTabMs: 30000, lensManualMs: 60000, checkTabMs: 25000, bestBuyMs: 40000,
    bestBuyCacheMs: 7 * 864e5, lookupMs: 30 * 60000,
    books: 1500, bookMs: 30 * 864e5, bookLensMs: 45000,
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
    if (/(^|\.)canadacomputers\.com$/.test(h)) return 'CC';
    if (/(^|\.)newegg\.(ca|com)$/.test(h)) return 'Newegg';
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
  const STRONG_VAR = new Set(['pro', 'max', 'mini', 'plus', 'ultra', 'lite', 'ti', 'super', 'xt', 'xtx']);   // iPhone 12 ≠ 12 Pro, RTX 3070 ≠ 3070 Ti
  const UNIT = 'k|m|b|mp|x|p|fps|gb|tb|mb|mah|hr|hrs|hour|hours|min|mins|w|v|mm|cm|in|inch|ft|hz|khz|pcs|pc|pack|st|nd|rd|th|yr|yrs|lb|lbs|kg|g|oz|ml|l';
  const COUNTISH = new RegExp(`^\\d+(?:\\.\\d+)?(?:${UNIT})$`);                        // 25k, 64gb, 2nd, 13in: not models
  const isYear = w => /^(19|20)\d\d$/.test(w);
  const isModelWord = w => {
    const k = String(w).toLowerCase().replace(/[^a-z0-9.]/g, '').replace(/\.$/, '');
    return /\d/.test(k) && !isYear(k) && !COUNTISH.test(k) && !/["”]$/.test(w);
  };
  const ACCESSORY = /\b(cases?|cover|protector|charger|charging|cable|cord|replacement|compatible|skin|mount|strap|band|ear ?pads?|cushions?|adapter|sticker|decal|parts?|batter(?:y|ies)|bag|pouch|sleeve|lens ?cap|cap|tripod|memory ?card|sd ?card|screen film|protective film|filter|hood|grip|dock|remote|manual|holster|shell|tempered|warranty|protection|lamp|dial|guide|instructions?|poign[ée]e|piles?|batteries?|batterie|chargeur|[ée]tui|sacoche|sangle|courroie|c[âa]ble|adaptateur|filtre|bouchon|pare-soleil|tr[ée]pied|housse|protecteur|digital nc|longue dur[ée]e)\b/i;
  // What a listed piece is when its last word is one of these: an extra (battery, strap, SD card…), not something to price
  const EXTRA_HEAD = /\b(?:batter(?:y|ies)|chargers?|(?:neck\s?)?straps?|bags?|backpacks?|cases?|pouch(?:es)?|(?:sd|cf|memory)\s?cards?|cards?|tripods?|monopods?|filters?|caps?|hoods?|cables?|cords?|adapters?|(?:battery\s)?grips?|remotes?|manuals?|box(?:es)?|cloths?|protectors?|readers?|blowers?|sleeves?|stands?|plates?|accessories|extras|dummy\s+battery)\s*$/i;
  // Generations: "5D Mark II", "A7 III", "430EX II" are other products than the plain "5D" / "A7" / "430EX"
  const ROMAN = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7 };
  function generation(text, models) {
    const t = ' ' + tokens(text).join(' ') + ' ';
    for (const m of models) {
      const e = m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const r = t.match(new RegExp(`\\s${e}\\s?(?:[a-z]{2}\\s?)?(?:(?:mark|mk)\\.?\\s?)?(ii|iii|iv)(?=\\s)|\\s${e}\\s?(?:mark|mk)\\.?\\s?(ii|iii|iv|v|vi|vii|[2-7])(?=\\s)`));
      if (r) { const g = r[1] || r[2]; return ROMAN[g] || +g; }
    }
    return 1;
  }
  const NOT_CODE = /^(?:AF|MF|HD|UK|US|USA|CA|OBO|NEW|THE|AND|FOR|USB|LED|LCD|SET|KIT|LOT|PC|TV|BNIB|NIB|EUC|VGC|ASAP)$/;
  // broken / as-is / "read the description" listings say nothing about the working price
  const BROKEN = /\b(?:as[- ]is|for parts|parts only|not working|untested|broken|spares)\b|\*\s*read\s*\*|\(\s*read\s*\)/i;
  const NOT_NEW = /\b(refurb\w*|restored|renewed|open[- ]?box|pre-?owned|used|tested|usag[ée]e?|d'occasion|occasion|reconditionn[ée]e?|remis à neuf)\b|bo[îi]te ouverte|—\s*(?:keh|mpb|ebay|hard to find camera|[^—]*\bthrift|camera concepts)|—\s*\((?:A|US|NZ|HK|S)?\$|—\s*\([£€¥]/i;      // used shops; overseas stores "(A$595)"
  // "+ pouch + 16GB card", "Lens Bundle 4": a store bundle isn't the item's own new price
  const BUNDLED = /\bbundle\b|\bpackage\b|\bkit\s*\d\b|\bw(?:ith|\/)\s*(?:pouch|bag|case|accessor\w*|\d+\s?gb)|\+\s*(?:pouch|pochette|bag|sac|case|[ée]tui|\d+\s?gb|accessor\w*|filters?|cards?|cleaning)/i;

  // "Brand new Sony WH-1000XM4!! OBO $200" -> "Sony WH-1000XM4"
  function cleanName(title) {
    let s = String(title || '').replace(/(\d)\s?[–—]\s?(\d)/g, '$1-$2')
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
    // "Nikon D800 with MB-D12 Battery Grip" -> "Nikon D800": what comes with it is left out when it's an accessory
    const segs = cleanName(name).replace(/^\s*(?:\d+\s*x|x\s*\d+)\s+/i, '').split(/\s+(?:with|plus|incl\.?|including)\s+|\s+(?:w\/|\+|&)\s*/i);
    const base = [segs[0], ...segs.slice(1).filter(x => !EXTRA_HEAD.test(x.replace(/[^\w\s-]+$/, '').replace(/\s+body$/i, '').trim()))].join(' ');
    const ws = base.replace(/[()[\]]/g, ' ').split(/\s+/).filter(w => w && !/^[&+/-]$/.test(w));
    if (ws.length <= 4) return ws.join(' ');
    const isQ = (w, i) => (isModelWord(w) && !(/^\d+(?:\.\d+)?$/.test(w) && /^(?:mp|megapixels?|gb|tb|inch|in|hz|fps|w|mah|k)$/i.test(ws[i + 1] || ''))) ||
      /^\d+(?:-\d+)?mm$/i.test(w);                                       // models, plus focal lengths (28mm, 70-200mm); not "20 MP"
    if (!ws.some(isQ)) return ws.filter(w => !FILLER.has(w.toLowerCase())).slice(0, 5).join(' ');
    const keep = new Set([0]);
    if (!/^[A-Za-z]/.test(ws[0])) { const b = ws.findIndex(w => /^[A-Za-z][A-Za-z\-]{2,}$/.test(w) && !FILLER.has(w.toLowerCase())); if (b > 0) keep.add(b); }
    ws.forEach((w, i) => {
      if (!isQ(w, i)) return;
      keep.add(i);
      const p = ws[i - 1];   // a bare number needs its word: "RS 175", "Kamvas 13"
      if (/^\d+(\.\d+)?$/.test(w) && i > 0 && /^[A-Za-z][A-Za-z\-]{0,11}$/.test(p) && !FILLER.has(p.toLowerCase())) keep.add(i - 1);
      const n = ws[i + 1];
      if (n && STRONG_VAR.has(n.toLowerCase())) keep.add(i + 1);
      // a short code after it, and the generation after that: "430 EX II", "600 RT"
      if (/^[A-Z]{2,3}$/.test(n || '') && !NOT_CODE.test(n) && !/^(?:EF|EFS|DX|FX|VR|IS|USM|STM|ED|DG|DC|HSM|OS|OIS|SLR|MP)$/.test(n)) {
        keep.add(i + 1);
        if (/^(?:ii|iii|iv)$/i.test(ws[i + 2] || '')) keep.add(i + 2);
      }
      // its generation: "5D Mark II", "A7 III", "5D MkIII"
      if (/^(?:mark|mk)\.?$/i.test(n || '') && /^(?:i{1,3}|iv|v|vi|vii|[1-7])$/i.test(ws[i + 2] || '')) { keep.add(i + 1); keep.add(i + 2); }
      else if (/^(?:ii|iii|iv|mk\.?(?:i{1,3}|iv|[1-7])|mark(?:i{1,3}|iv|[1-7]))$/i.test(n || '')) keep.add(i + 1);
    });
    return [...keep].sort((a, b) => a - b).map(i => ws[i]).join(' ');
  }

  function tokens(name) {
    return String(name || '').toLowerCase().replace(/(\w)[–—](?=\w)/g, '$1-')      // "70–300mm" = "70-300mm"
      .replace(/\bf\s*\/\s*(\d)/g, 'f$1').replace(/\bf\s+(\d)/g, 'f$1')          // f/2.8, F 2.8 -> f2.8
      .replace(/(^|\s)(\d+(?:\.\d+)?)\s+(gb|tb|mb|in|inch|"|mm|cm|hz|w|v|mah)\b/g, '$1$2$3')   // "27 in", "1 TB" (not "AE-1 in great shape")
      .replace(/[^a-z0-9.+\- ]/g, ' ')
      .split(/\s+/).map(t => t.replace(/^[-.+]+|[-.+]+$/g, ''))
      .map(t => /\d/.test(t) ? t.replace(/-/g, '').replace(/^(\d+)g$/, '$1gb') : t)          // "8G" = "8GB"
      .flatMap(t => /-/.test(t) ? [t, ...t.split('-').filter(x => x.length > 1)] : [t])   // "pentax-m" also counts as "pentax"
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

  // Same word, allowing plurals and small typos in longer words ("takumara" ~ "takumar", "lenses" ~ "lens")
  function sameWord(a, b) {
    if (a === b || a.replace(/e?s$/, '') === b.replace(/e?s$/, '')) return true;
    if (a.length < 5 || b.length < 5 || /\d/.test(a + b)) return false;
    if ((a.startsWith(b) || b.startsWith(a)) && Math.abs(a.length - b.length) <= 2) return true;
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0, edits = 0;                        // at most one letter different
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; continue; }
      if (++edits > 1) return false;
      if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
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
      const hasD = d => r.some(t => t === d || (t.startsWith(d) && (t.slice(d.length) === 'mm' || (/^[a-z]$/.test(t.slice(d.length)) && d.length >= 6))) ||
        (/^\d+$/.test(d) && t.startsWith(d) && q2.includes(t)) ||                                   // "430 EX" = "430EX"
        (/^\d+$/.test(d) && /^[a-z]{1,4}\d+$/.test(t) && t.endsWith(d) && q2.includes(t)));
      if (!qd.every(hasD)) return false;
      if (generation(name, qd) !== generation(title, qd)) return false;          // 5D Mark II is not a 5D or a 5D Mark III
      if (qw.length && !qw.some(w => r.some(t => sameWord(w, t)))) return false;
    } else {
      const need = qw.filter(w => w.length > 2).slice(0, 5);
      if (!need.length) return false;
      // a short model code in capitals must be there too: "Pentax ME Super" is not a "Pentax Super Program"
      const codes = String(name).split(/[\s,/]+/).filter(w => /^[A-Z]{2,3}$/.test(w) && !NOT_CODE.test(w)).map(w => w.toLowerCase());
      const rawT = String(title).toLowerCase().split(/[^a-z0-9]+/);
      if (codes.some(c => !rawT.includes(c))) return false;
      const hit = need.filter(w => r.some(t => sameWord(w, t))).length;
      if (hit < Math.max(need.length === 1 ? 1 : 2, Math.ceil(need.length * 0.6))) return false;
    }
    for (const v of STRONG_VAR) if (r.includes(v) !== q.includes(v)) return false;
    const T = String(title).split(/\s—\s/)[0];        // Google Shopping adds " — store": "Hard to Find Camera Store" isn't a camera
    if (/\b(compatible|replacement|fits|designed for|works with)\b/i.test(T) && !/\b(compatible|replacement)\b/i.test(name)) return false;
    // "Battery for Nikon Coolpix S9900": a "for" before the model means it's for the item, not the item
    if (qd.length && !/\bfor\b/i.test(name)) {
      const words = T.split(/\s+/);
      const mi = words.findIndex(w => { const k = w.toLowerCase().replace(/[^a-z0-9]/g, ''); return k && qd.some(d => k === d || k.endsWith(d) || k.startsWith(d)); });
      if (mi > 0 && words.slice(0, mi).some(w => /^for$/i.test(w))) return false;
    }
    // a lens search shouldn't count a camera that comes with that lens ("Pentax P30T + Sigma 70-300mm Kit, SLR")
    if (/\b\d{2,3}(?:-\d{2,3})?\s?mm\b/i.test(name) && !/\b(?:camera|slr|dslr|body|kit)\b/i.test(name)) {
      const own = T.split(/\b(?:for|fits|works|compatible|mount)\b/i)[0];     // the part before "for Pentax K camera"
      if (/\b(?:camera|slr|dslr|kit|body)\b/i.test(own) && !/\bbody\s+cap\b/i.test(own)) return false;
    }
    // accessories, unless they come "with" the item ("headphones with case")
    const re = new RegExp(ACCESSORY.source, 'gi');
    let m;
    while ((m = re.exec(T))) {
      if (q.includes(m[1].toLowerCase().replace(/\s/g, ''))) continue;
      if (/^mount$/i.test(m[1]) && (/\b\d{2,3}(?:-\d{2,3})?\s?mm\b/i.test(T) ||                    // a lens's "K mount", not a mount
        /\b(?:k|pk|e|ef|ef-s|fd|fx|x|z|rf|l|a|m42|om|pentax|nikon|canon|sony|fuji|fujifilm|minolta|olympus|leica)[\s-]?$/i.test(T.slice(0, m.index)))) continue;
      if (/(?:\bwith|\bw\/?|\band|\bincl\w*|\bplus|\+|&)\s*(?:\S+\s+){0,2}$/i.test(T.slice(0, m.index))) continue;
      return false;
    }
    return true;
  }

  // A camera body is priced from bodies, not kits with a lens
  const LENS_IN = /\b\d{1,3}(?:[-–]\d{1,3})?\s?mm\b|\b\d{2,3}[-–]\d{2,3}\b|\bkit\b|(?:\bw\/|\bwith\b|\+|&)\s*(?:[\w-]+\s+){0,3}lens(?:es)?\b|\blens(?:es)?\s+(?:kit|bundle|included)\b/i;
  const bodyOnly = name => /\bbody\b/i.test(name) && !/\b\d{2,3}(?:-\d{2,3})?\s?mm\b/i.test(name);
  // Lens versions that are other products: a mirrorless version ("DG DN", "RF", "EF-M") of an SLR lens, or another Sigma line (EX vs Art)
  const MIRRORLESS = /\b(?:dg\s?dn|dn|rf|fe|ef-m|nikkor z|z[- ]mount|e[- ]mount|sony e|for sony e|l[- ]mount|x[- ]mount|for fuji(?:film)? x)\b/i;
  function otherVersion(name, title) {
    const n = String(name).toLowerCase(), t = String(title).split(/\s—\s/)[0].toLowerCase().replace(/\bartistique\b/g, 'art');
    if (/\b(?:ir|infrared|full[- ]spectrum)[- ]?convert/.test(t) && !/\bconvert/.test(n)) return true;          // an IR-converted camera is another thing
    if (!/\d{2,3}(?:-\d{2,3})?\s?mm\b/.test(n)) return false;
    if (!MIRRORLESS.test(n) && MIRRORLESS.test(t)) return true;
    const line = x => x.match(/\b(?:ex|art|contemporary|sports)\b/g) || [];
    const a = line(n), b = line(t);
    return /\bsigma\b/.test(n) && a.length > 0 && b.length > 0 && !b.some(x => a.includes(x));
  }
  function pickResults(name, list, n, newOnly) {
    const want = searchQuery(name) || name;          // what was searched: "Nikon D800 with MB-D12 Battery Grip" is matched as "Nikon D800"
    const body = bodyOnly(name);
    const matched = list.filter(x => x && x.price > 0 && x.title && !BROKEN.test(x.title) && resultMatches(want, x.title) &&
      !otherVersion(name, x.title) && !(body && LENS_IN.test(String(x.title).split(/\s—\s/)[0].replace(/\b35\s?mm\b/gi, ' '))));
    // looking for a new price, but most matches are used ("Pre-owned"): it isn't sold new anymore (vintage, discontinued)
    if (newOnly && matched.length >= 4 && matched.filter(x => NOT_NEW.test(x.title)).length >= matched.length * 0.6) {
      const none = [];
      none.usedOnly = true;
      return none;
    }
    let out = matched.filter(x => !(newOnly && (NOT_NEW.test(x.title) || (BUNDLED.test(x.title) && !BUNDLED.test(name))))).slice(0, n);
    if (out.length >= 3) {                                          // drop outliers
      const m = out.map(x => x.price).sort((a, b) => a - b)[Math.floor(out.length / 2)];
      out = out.filter(x => x.price >= m * 0.5 && x.price <= m * 1.8);          // used listings run high ("mint, from Japan"): keep the middle
    }
    // two results far apart ($27 and $258 for "Pentax extender") say nothing: no average beats a made-up one
    if (out.length === 2 && Math.max(out[0].price, out[1].price) > 3 * Math.min(out[0].price, out[1].price)) return [];
    return out;
  }

  /* =====================================================================
   * 3. Regions and price sources
   * =================================================================== */

  const REGIONS = {
    ca: { google: 'www.google.ca', amazon: 'www.amazon.ca', ebay: 'www.ebay.ca', walmart: 'www.walmart.ca', bestBuyApi: true,
          newegg: 'www.newegg.ca', pcpp: 'ca.pcpartpicker.com', canadian: true,
          bestBuy: q => `https://www.bestbuy.ca/en-ca/search?search=${q}` },
    us: { google: 'www.google.com', amazon: 'www.amazon.com', ebay: 'www.ebay.com', walmart: 'www.walmart.com', bestBuyApi: false,
          newegg: 'www.newegg.com', pcpp: 'pcpartpicker.com',
          bestBuy: q => `https://www.bestbuy.com/site/searchpage.jsp?st=${q}` },
    uk: { google: 'www.google.co.uk', amazon: 'www.amazon.co.uk', ebay: 'www.ebay.co.uk', walmart: null, bestBuyApi: false, bestBuy: null,
          newegg: null, pcpp: 'uk.pcpartpicker.com' },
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
    // computer stores: only for PC parts (see isPcPart). Memory Express and PCPartPicker block automated reading: links only
    { key: 'CC', label: 'Canada Computers', chip: 'Canada Computers', kind: 'new', via: 'tab', take: 3, pc: true,
      url: (q, R) => R.canadian ? `https://www.canadacomputers.com/en/search?s=${q}` : null },
    { key: 'Newegg', label: 'Newegg', chip: 'Newegg', kind: 'new', via: 'tab', take: 3, pc: true,
      url: (q, R) => R.newegg && `https://${R.newegg}/p/pl?d=${q}` },
    { key: 'MemEx', label: 'Memory Express', chip: 'Memory Express', kind: 'new', via: 'link', pc: true,
      url: (q, R) => R.canadian ? `https://www.memoryexpress.com/Search/Products?Search=${q}` : null },
    { key: 'PCPP', label: 'PCPartPicker', chip: 'PCPartPicker', kind: 'new', via: 'link', pc: true,
      url: (q, R) => R.pcpp && `https://${R.pcpp}/search/?q=${q}` },
    { key: 'eBay', label: 'eBay', chip: 'eBay sold', kind: 'used', via: 'tab', take: 6,
      url: (q, R) => `https://${R.ebay}/sch/i.html?_nkw=${q}&LH_Sold=1&LH_Complete=1`,     // sold needs an eBay sign-in
      autoUrl: (q, R) => `https://${R.ebay}/sch/i.html?_nkw=${q}` },                        // background tabs use current listings
  ];
  const SRC = Object.fromEntries(SOURCES.map(s => [s.key, s]));
  const NEW_KEYS = SOURCES.filter(s => s.kind === 'new').map(s => s.key);
  const TAB_KEYS = SOURCES.filter(s => s.via === 'tab').map(s => s.key);
  const STEP_ORDER = ['Google', 'Shopping', 'Best Buy', 'CC', 'Newegg', 'Walmart', 'Amazon', 'eBay'];
  // Computer parts and gear: GPUs, CPUs, RAM, storage, motherboards, power supplies, coolers, cases, monitors
  const PC_PART = /\b(?:rtx|gtx|geforce|quadro|radeon|rx\s?\d{3,4}|arc\s?[ab]\d{3}|graphics card|video card|gpu|ryzen|threadripper|athlon|core\s?(?:i[3579]|ultra)|i[3579][-\s]?\d{4,5}[a-z]{0,2}|xeon|cpu|processor|ddr[345]|so-?dimm|dimm|ram kit|memory kit|\d{1,3}\s?gb ram|nvme|m\.2|ssd|hdd|hard drive|motherboard|mobo|(?:asus|msi|gigabyte|asrock)\b[^.\n]{0,30}\b[abhxz]\d{3}[em]?|psu|power supply|80\+|cpu cooler|aio cooler|noctua|nzxt|lian li|fractal design|be quiet|cooler master|thermaltake|pc case|computer case|mini-?itx|micro-?atx|gaming monitor|monitor|gaming pc|desktop pc|wifi card|network card|sound card)\b/i;
  const isPcPart = (...texts) => PC_PART.test(texts.filter(Boolean).join(' '));
  // which background-tab stores to search for this item (computer stores only for PC parts, only where they exist)
  function keysFor(name, region, context) {
    const R = REGIONS[region] || REGIONS.ca, pc = isPcPart(name, context);
    return TAB_KEYS.filter(k => (!SRC[k].pc || pc) && (SRC[k].autoUrl || SRC[k].url)('x', R));
  }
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
    // when Google Shopping only finds used ones, it isn't sold new: a "new" price under the used one is something else
    const tooLow = p => it.autoUsed && p < it.autoUsed * (f.Shopping && f.Shopping.usedOnly ? 1 : 0.5);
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
    for (const key of keys || keysFor(name, region)) {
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
  // Searches for several items (Look up all): at most 3 store tabs open at a time
  const queue = [];
  function queueSearch(name, region, keys) {
    for (const k of keys) { const key = jk(k, name); if (!queue.some(q => q.key === key)) { queue.push({ key, name, region, site: k }); jobErr[key] = null; delete jobErr[key]; } }
    pumpQueue();
    changed();
  }
  function pumpQueue() {
    const open = Object.keys(jobs).filter(k => !k.startsWith('lens|') && !k.startsWith('Best Buy|') && jobs[k].tab).length;
    for (let n = open; n < 3 && queue.length; n++) { const q = queue.shift(); searchStores(q.name, q.region, [q.site]); }
    if (queue.length) setTimeout(pumpQueue, 1000);
  }
  const queued = (site, name) => queue.some(q => q.key === jk(site, name));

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
    const r = listings[id] || {};
    const ctx = `${r.title || ''} ${(r.desc || '').slice(0, 400)}`;
    const go = nm => { const n2 = nm || name; bestBuy(n2, region, true); searchStores(n2, region, keysFor(n2, region, ctx)); };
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
    let price = null, priceText = null, oldPrice = null, pl = -1;
    for (let i = ti; i < Math.min(L.length, ti + 6); i++) {
      if (!PRICE_LINE.test(L[i])) continue;
      pl = i;
      if (/^(free|gratuit)$/i.test(L[i])) { price = 0; priceText = L[i]; break; }
      const ms = L[i].match(new RegExp(MONEY, 'gi')) || [];
      priceText = ms[0].trim(); price = num(ms[0]);
      if (ms[1]) oldPrice = num(ms[1]);
      break;
    }

    // the category under the price: "Entertainment › Books"
    let category = '';
    for (let i = (pl >= 0 ? pl : ti) + 1; i < Math.min(L.length, (pl >= 0 ? pl : ti) + 8); i++) {
      if (/^(listed|publiée?|mis en vente|annonce)/i.test(L[i]) || DESC_START.test(L[i])) break;
      category += ' ' + L[i];
    }
    category = /›|>/.test(category) ? category.replace(/\s+/g, ' ').trim() : '';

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
    return { id, title, price, priceText, oldPrice, desc: desc.join('\n'), cond, brand, model, tags: tags.slice(0, 12), img, region: regionOf(priceText), category };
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
    const all = `${info.title || ''}\n${info.desc || ''}`;
    if (!/\bbody\b/i.test(n) && /\bbody\b(?!\s*cap)/i.test(all) && /\b(?:camera|dslr|slr|mirrorless)\b/i.test(all) &&
      !/\b\d{2,3}(?:[-–]\d{2,3})?\s?mm\b|\blens\b/i.test(all.replace(/\b35\s?mm\b/gi, ' ').replace(/\blens\s+caps?\b/gi, ' '))) {     // "camera body", no lens
      const w = n.search(/\s+(?:with|w\/|\+|&|plus)\s+/i);
      n = w > 0 ? n.slice(0, w) + ' body' + n.slice(w) : n + ' body';                                         // "Nikon D800 body with MB-D12 grip"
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

  // ---------- lots and sets ----------
  // Lot: a list of items with their own prices ("- Zoom F4 Field Recorder - $300", "[SOLD]- Lightstands - $10 ea").
  // Set: one price for several things listed without prices ("Lenses are: - 28mm f/2.8 - 50mm f/2").
  const SOLD_LEAD = /^\s*(?:\[\s*sold\s*\]|\(\s*sold\s*\)|sold\s*[:\-–—!]|~~|❌|✖|✗)\s*/i;
  const SOLD_ANY = /\[\s*sold\s*\]|\(\s*sold\s*\)|[-–—]\s*sold\s*$|\bSOLD\b|\bsold out\b|̶/;
  const ITEM_LINE = new RegExp(String.raw`^(.{2,140}?)\s*([-–—:=|]|\.{2,})?\s*(${MONEY})(.*)$`, 'i');
  const NOT_AN_ITEM = /^(?:price|asking|total|firm|obo|cost|all|everything|bundle|both|the lot|whole lot|selling|paid|retail|new|originally|was|now)\b/i;
  const NOT_A_PART = /^(?:local|feel|prefer|please|thanks|thank|dm|text|call|serious|price|firm|no lowball|used|works?|working|excellent|great|good|like new|mint|perfect|clean|tested|no\b|never|comes?|includes?|including|with|has|have|in\b|minor|some|light|barely|only|smoke|pet|all\b|very|super|brand new|new\b|condition|shipping|pick ?up|cash|e-?transfer|message|price|located|available)/i;
  const BULLET = /^\s*(?:\[\s*sold\s*\]\s*|\(\s*sold\s*\)\s*)?(?:[-–—*•·>]|\d{1,2}[.)]|bullet\s)\s*/i;    // "Bullet": how some bullet icons read as text
  const PENDING_ANY = /\[\s*pending\s*\]|\(\s*pending\s*\)|\bpending\b|\bon hold\b/i;
  const singular = w => /(?:ss|us|is|ns|ws)$/i.test(w) || w.length <= 3 ? w : /(?:ses|xes|ches|shes)$/i.test(w) ? w.slice(0, -2) : /ies$/i.test(w) ? w.slice(0, -3) + 'y' : w.replace(/s$/i, '');
  // A piece with no brand or model ("Tripod", "3 camera cases") is listed but not looked up
  const genericPiece = n => {
    const w = n.replace(/^\d+\s+/, '').trim().split(/\s+/);
    if (w.some(x => isModelWord(x) || /^\d+(?:-\d+)?mm$/i.test(x))) return false;   // has a model / focal length
    return /^\d+\s+[a-z]/.test(n) || w.length === 1;                                // "3 camera cases", "Tripod"
  };
  // A heading over a list of selling points, not of things in the sale: "✨ Features:", "Specs:", "Highlights:"
  const FEATURE_HEAD = /\b(?:(?:key\s+)?features?|specs?|specifications?|tech(?:nical)? details|highlights?|benefits?|pros|cons|perks|details|description|overview|about(?: (?:this|the) \w+)?|why (?:buy|you'll love it|choose)|notes?|condition|info(?:rmation)?|perfect for|great for|ideal for|good for|reasons? to buy)\s*$/i;
  // A bullet that is a selling point: no model number, no product word, and two or more feature words
  // ("Premium Sennheiser sound quality", "Active Noise Cancellation (ANC)", "Wireless Bluetooth connectivity")
  const FEATURE_WORD = /\b(?:sound|audio|bass|treble|vocals?|quality|noise|cancell?(?:ation|ing)|anc|connectivity|bluetooth|wi-?fi|wireless|battery|life|long[- ]lasting|hours?|comfort(?:able)?|design|lightweight|portable|durable|waterproof|water[- ]resistant|performance|technology|compatible|compatibility|support(?:s|ed)?|resolution|charging|built[- ]in|hands[- ]free|crystal|clear|immersive|premium|detail(?:ed)?|travel|commut\w*|everyday|ergonomic|adjustable|foldable|touch|controls?|voice|assistant|app|multipoint|stereo|hi-?fi|ultra|smooth|powerful|stylish|sleek|responsive|fast|high|excellent|deep|rich|active|passive|transparency|mode|pairing|range|seamless|intuitive)\b/gi;
  const PRODUCT_WORD = /\b(?:case|cover|charger|cable|cord|adapter|dongle|receiver|stand|mount|bag|pouch|strap|pads?|tips?|remote|manual|box|lens|camera|body|battery pack|speaker|headphones?|earbuds?|headset|mic|microphone|controller|console|keyboard|mouse|monitor|tablet|laptop|phone|watch|dock|hub|drive|card|kit)\b/i;
  const FEATURE_ONE = new RegExp(FEATURE_WORD.source, 'i');
  function featureLine(l) {
    const t = String(l).replace(/\([^)]*\)/g, ' ').replace(/[\p{Extended_Pictographic}\ufe0f]/gu, ' ');
    const ws = t.split(/[\s,/]+/).filter(Boolean);
    // a model has letters and digits ("WH-1000XM5", "T7"); "30 hours" or "Bluetooth 5.1" is a spec, not a model
    if (ws.some(w => (isModelWord(w) && /[a-z]/i.test(w)) || /^\d+(?:-\d+)?mm$/i.test(w))) return false;
    if (PRODUCT_WORD.test(t) || PIECE_NOUN.test(t)) return false;
    const nf = (t.match(FEATURE_WORD) || []).length;
    if (nf >= 2) return true;
    const rest = ws.filter(w => !FEATURE_ONE.test(w) && !/^[\d.,+%×x]+[a-z]{0,3}$/i.test(w) && !/^(?:up|to|with|for|and|of|the|a|an|in|on|all|day|over|plus|&|-|–)$/i.test(w));
    return nf >= 1 && !rest.length;                 // "Bluetooth 5.1", "Up to 24h battery"
  }
  function readItems(text) {
    const items = [];
    let featureList = false;                          // under "Features:": the lines are selling points, not items
    let noun = '';                                    // "Lenses are:" -> the bullets below are lenses
    let run = [];                                     // short plain lines in a row: "Nikon D70" / "Pentax ME Super" / "Tamron 28-300"
    const endRun = () => { if (run.length >= 3) items.push(...run); run = []; };
    const plainPiece = l => l.length <= 60 && !/[.!?]\s*\S/.test(l) && l.split(/\s+/).length <= 7 && !NOT_A_PART.test(l) &&
      !(/[.!?]$/.test(l) && !l.split(/\s+/).some(w => isModelWord(w) || /\d+(?:[-–]\d+)?mm$/i.test(w))) &&      // "Local pickup only." is a sentence
      !new RegExp(MONEY).test(l) && (/\d/.test(l) || /^[A-Z]/.test(l)) && !/:\s*$/.test(l);
    for (const raw of String(text || '').split('\n')) {
      let line = raw.trim();
      if (!line) continue;                           // "Nikon D50 body" / (blank) / "Nikon 18-55mm lens": still one list
      if (!BULLET.test(line) && plainPiece(line)) {
        const nm = line.replace(/[.;,]+$/, '').replace(/[\p{Extended_Pictographic}\ufe0f]/gu, ' ').trim();
        if (featureList || featureLine(nm)) continue;
        run.push({ name: nm, price: null, sold: SOLD_ANY.test(nm), noun: '', part: true, misc: genericPiece(nm) });
        continue;
      }
      endRun();
      if (/:\s*$/.test(line) && line.length < 60 && !BULLET.test(line)) {
        featureList = FEATURE_HEAD.test(line.replace(/:\s*$/, '').replace(/[\p{Extended_Pictographic}\ufe0f*_#]/gu, ' ').trim());
        if (featureList) { noun = ''; continue; }
        const w = line.replace(/:\s*$/, '').replace(/\b(?:are|is|include[sd]?|the|my|this|set|of|following|listed|here)\b/gi, ' ').trim().split(/\s+/).pop() || '';
        noun = /^[a-z]{3,}$/i.test(w) ? singular(w.toLowerCase()) : '';
        continue;
      }
      if (line.length > 180) { noun = ''; continue; }
      const bullet = BULLET.test(line);
      if (!bullet) { noun = ''; featureList = false; }
      else if (featureList) continue;
      const sold = SOLD_LEAD.test(line) || SOLD_ANY.test(line);
      const pending = PENDING_ANY.test(line);
      line = line.replace(/̶/g, '').replace(SOLD_LEAD, '').replace(/\(\s*sold\s*\)|\[\s*sold\s*\]|[-–—]\s*sold\s*$/ig, '')
        .replace(/\[\s*pending\s*\]|\(\s*pending\s*\)/ig, '')
        .replace(/^(?:[\s\-–—*•·>~]+|\d{1,2}[.)]\s+|bullet\s+)/i, '').replace(/[\p{Extended_Pictographic}️]/gu, ' ').trim();
      // "18–55mm Lens: Perfect for everyday photography…" -> "18–55mm Lens"; "Includes: camera body, 18-105mm lens, battery" -> each one
      const colon = bullet && !new RegExp(MONEY).test(line) ? line.match(/^([^:]{2,60}?):\s+(.{3,})$/) : null;
      if (colon && /^(?:includes?|including|included|comes with|what'?s included|kit|bundle|contents?|in the box)$/i.test(colon[1].trim())) {
        for (const x of colon[2].replace(/[.]+$/, '').split(/\s*,\s*(?:and\s+)?|\s+and\s+/i)) {
          const nm = x.replace(/^(?:a|an|the)\s+/i, '').trim();
          if (nm.length >= 3 && nm.length <= 90) items.push({ name: nm, price: null, sold: false, noun, part: true, misc: genericPiece(nm) });
        }
        continue;
      }
      if (colon && colon[2].length >= 15 && !NOT_A_PART.test(colon[1])) line = colon[1].trim();
      if (!new RegExp(MONEY).test(line) && featureLine(line)) continue;   // a selling point, not a piece
      const m = line.match(ITEM_LINE);
      if (m) {                                         // priced line
        const nm = m[1].replace(/\s+(?:is|are|for|at|only)\s*$/i, '').replace(/\s{2,}/g, ' ').trim();
        if (!bullet && !m[2]) continue;               // a sentence with a price in it, not a list line
        if (nm.length < 2 || NOT_AN_ITEM.test(nm) || !/[a-z]/i.test(nm)) continue;
        const rest = m[4] || '';
        const nb = rest.match(new RegExp(String.raw`\bor\s+(${MONEY})\s+(?:for\s+)?(.{2,30})$`, 'i'));
        items.push({
          name: nm, price: num(m[3]), sold: sold || pending, pending: pending && !sold, noun,
          each: /\b(?:ea|each|per|apiece|a piece)\b|\/\s*ea\b/i.test(rest),
          note: nb ? nb[0].trim().replace(/[.!]+$/, '') : '',
          misc: /\b(?:anything|everything) else\b|\bother (?:items|stuff)\b|\bnot listed\b|^misc\b|^assorted\b|^various\b/i.test(nm),
        });
      } else if (bullet && line.length <= 90 && !NOT_A_PART.test(line) && (/\d/.test(line) || /\b[A-Z][a-z]+[A-Z]?\w*\b/.test(line.replace(/^\S+\s*/, '')))) {
        const nm = line.replace(/[.;,]+$/, '');
        items.push({ name: nm, price: null, sold, noun, part: true, misc: genericPiece(nm) && !noun });   // unpriced piece of a set
      }
    }
    endRun();
    return items;
  }
  // A lot item's search name: "Go Pro Hero 7 w/ Chest, Head… Attachments" -> "Go Pro Hero 7"
  const itemQuery = name => cleanName(String(name).replace(/^\s*(?:\d+\s*x|x\s*\d+)\s+/i, '').split(/\s+(?:w\/|with|incl\.?|including|plus|\+)\s+|\s*\(/i)[0]) || cleanName(name);
  // Pieces written in a sentence: "Pentax ME Super 35mm SLR film camera with a prime lens. Includes Sigma DG 70-300mm …,
  // Pentax extender, and Pentax 1.4/150 mm lens." -> each branded piece. Unbranded bits ("a prime lens", "lens hood") are skipped.
  const CAP_SKIP = /^(?:Vintage|Includes?|Including|Great|Estate|The|A|An|Used|New|Brand|Excellent|Good|Like|Comes?|Works?|Working|Manual|Black|Silver|White|Grey|Gray|Red|Blue|Green|Original|Selling|Asking|Price|Pickup|Located|Message|All|Both|This|These|Those|It|Its|I|We|My|Our|Please|Thanks|Also|Plus|And|With|Set|Lot|Kit|Bundle|Camera|Lens|Lenses|Film|Digital|Mint|Near|Perfect|Clean|Tested|Sold|Cash|Only|No|Never|Barely|Lightly|Gently|Some|Minor|Has|Have|Will|Can|Not|Very|Nice|Awesome|Beautiful|Rare|Classic|Fully|Functional|Condition|Each|Everything|Free|Moving|Downsizing|Retired|Owned|Bought|Paid|Selling|Text|Call|Email|Contact|Local|Delivery|Shipping|Serious|First|Comes)$/;
  const PIECE_NOUN = /\b(?:camera|body|lens|lenses|zoom|flash|speedlite|speedlight|extender|teleconverter|converter|adapter|tripod|grip|charger|monitor|recorder|mic|microphone|speaker|amp|amplifier|receiver|turntable|console|controller|headphones|keyboard|guitar|pedal|drone|projector|printer|router|tablet|laptop|phone|watch|mixer|interface|subwoofer|player)\b/i;
  function proseParts(text) {
    const out = [];
    for (const sentence of String(text || '').split(/(?<=[.!?])\s+|\n/)) {
      for (let frag of sentence.split(/\s*[,;]\s*|\s+(?:and|with|plus|includes?|including|also|as well as|w\/)\s+/i)) {
        frag = frag.replace(/^(?:includes?|including|and|with|plus|also)\s+/i, '').replace(/[.!?]+$/, '').trim();
        const ws = frag.split(/\s+/);
        const start = ws.findIndex((w, i) => (/^[A-Z][A-Za-z\-]{1,}$/.test(w) && !CAP_SKIP.test(w)) ||
          (/^\d{2,3}(?:[-–]\d{2,3})?mm$/i.test(w) && !/^(?:film|slr|camera|format|rangefinder)$/i.test(ws[i + 1] || '')));
        if (start < 0) continue;
        const piece = ws.slice(start).join(' ');
        const pw = piece.split(/\s+/);
        if (pw.length < 2 || pw.length > 12) continue;                  // a lone brand word, or a whole sentence
        const hasModel = pw.some(w => isModelWord(w) || /^\d+(?:-\d+)?mm$/i.test(w) || /\d\/\d/.test(w));
        if (!hasModel && !PIECE_NOUN.test(piece)) continue;
        out.push({ name: piece, price: null, sold: false, noun: '', part: true, misc: false, prose: true });
      }
    }
    return out.filter((p, i) => out.findIndex(q => q.name.toLowerCase() === p.name.toLowerCase()) === i);
  }
  // A piece's search name without the description around it:
  // "Pentax ME Super 35mm SLR film camera" -> "Pentax ME Super", "Sigma DG 70-300mm f/4-5.6 Macro telephoto zoom camera lens" -> "Sigma DG 70-300mm f/4-5.6",
  // "Pentax 1.4/150 mm lens" -> "Pentax 150mm f/1.4"
  const DESCRIPTOR = /^(?:slr|dslr|film|camera|lens|lenses|telephoto|macro|digital|body|kit|compact|mirrorless|prime|manual|focus|autofocus|af|mf|with|for|in|and|the|vintage|black|silver|chrome)$/i;
  // A fast lens that doesn't exist ("150mm f/1.4"): old lenses are marked "1:1.4/50", so a stray 1 makes 50mm read as 150mm
  function lensTypo(n) {
    const m = String(n).match(/\b(\d{3})mm f\/(\d(?:\.\d+)?)\b/i);
    if (!m) return null;
    const mm = +m[1], f = +m[2];
    if (!(f <= 1.4 && mm >= 140) && !(f < 2 && mm >= 210)) return null;       // 105mm f/1.4 and 135mm f/1.8 are real; these aren't
    const alt = m[1].startsWith('1') ? +m[1].slice(1) : 0;
    if (![24, 28, 35, 40, 43, 50, 55, 58, 85].includes(alt)) return null;
    return { from: `${mm}mm f/${m[2]}`, to: `${alt}mm f/${m[2]}` };
  }
  const lensSpec = n => String(n).replace(/(\d(?:\.\d+)?)\s*\/\s*(\d{2,4})\s*mm\b/gi, '$2mm f/$1').replace(/(\d)\s+mm\b/gi, '$1mm');   // "1.4/150 mm" -> "150mm f/1.4"
  const lensNote = n => {
    const t = lensTypo(lensSpec(n));
    if (t) return `no ${t.from} lens exists, so it's probably a ${t.to}`;
    // pro zooms come in very different versions: a 70-200mm f/4 is about half the price of the f/2.8
    const z = String(n).match(/\b(70-200|24-70|16-35|24-105|100-400|14-24|17-55|17-50|12-24|11-16)\s?mm\b/i);
    if (z && !/\bf\s?\/?\s?\d|\b1:\d|\b\d(?:\.\d)?\s?\/\s?\d/i.test(n)) return `no aperture given: ${z[1]}mm versions (f/2.8, f/4, IS…) sell for very different prices, so ask which one`;
    return '';
  };
  function pieceQuery(n) {
    n = lensSpec(n).replace(/^(?:(?:professional|original|genuine|authentic|spare|official|oem|brand new|new|used)\s+)+/i, '');
    const ty = lensTypo(n);
    if (ty) n = n.replace(ty.from, ty.to);
    const ws = n.split(/\s+/).filter(Boolean), out = [];
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i];
      if (/^\d+mm$/i.test(w) && /^(?:slr|film|camera|format|rangefinder)$/i.test(ws[i + 1] || '')) break;   // "35mm SLR" is the film format
      if (DESCRIPTOR.test(w)) { if (out.length >= 2) break; continue; }
      out.push(w);
    }
    return out.join(' ') || n;
  }
  // The search name for one item: "28mm f/2.8" under "Lenses are:" in a Pentax listing -> "Pentax 28mm f/2.8 lens"
  function partName(i, brand) {
    let n = pieceQuery(itemQuery(i.name));
    const ws = n.split(/\s+/);
    const bi = ws.findIndex(w => /^[a-z][a-z\-]{3,}$/i.test(w) && !isModelWord(w) && !FILLER.has(w.toLowerCase()) &&
      !/^(lens|lenses|camera|body|series|flash|mount|zoom|prime|kit|with|and|black|silver|white|case|bag|grip|strap|battery|charger|cable|stand|light|kit)$/i.test(w));
    if (bi > 0) { const b = ws.splice(bi, 1)[0]; ws.unshift(b[0].toUpperCase() + b.slice(1)); n = ws.join(' '); }   // its own brand goes first
    else if (bi < 0 && brand && !tokens(n).includes(brand.toLowerCase())) n = brand + ' ' + n;
    if (i.noun && !tokens(n).some(w => w.startsWith(i.noun))) n += ' ' + i.noun;
    return n.trim();
  }
  // In a set with lenses, the camera is priced as a body (its lenses are priced on their own)
  const NOT_BODY = /\b(?:flash|speedlite|speedlight|extender|converter|teleconverter|grip|adapter|tripod|mic|microphone|recorder|monitor|light|filter|lens|lenses|zoom)\b/i;
  function markBodies(list) {
    const lensy = q => /\b\d{2,3}(?:[-–]\d{2,3})?\s?mm\b|\b\d{2,3}[-–]\d{2,3}\b/i.test(q);      // "28mm", "Tamron 28-300"
    if (!list.some(p => lensy(p.q))) return list;
    return list.map(p => !lensy(p.q) && !NOT_BODY.test(p.q) && !/\bbody\b/i.test(p.q) && p.q.split(/\s+/).some(isModelWord) ? Object.assign({}, p, { q: p.q + ' body' }) : p);
  }
  function setBrand(info, d) {
    const b = info.brand && !NO_BRAND.test(info.brand) ? info.brand : cleanName(info.title).split(/\s+/)[0] || '';
    return /^[A-Za-z][A-Za-z\-&]{1,}$/.test(b) && !FILLER.has(b.toLowerCase()) ? b : '';
  }
  // Titles that describe a pile of things, not one product ("Various Camera Stuff", "Moving sale", "Photo gear lot")
  const GENERIC_TITLE = /\b(?:various|stuff|lot|lots|bundle|misc|miscellaneous|assorted|collection|gear|equipment|items|things|bunch|moving sale|garage sale|everything|clear ?out|job lot)\b/i;
  // Old things ("Vintage …", film cameras): a new price is for today's version (Pentax still sells an autofocus 50mm f/1.4,
  // not the 1980s manual one), so these listings are compared with used prices. A price you set yourself always stays.
  const VINTAGE = /\b(?:vintage|antique|film cameras?|film slr|slr film|35\s?mm (?:slr|film|rangefinder)|19[2-9]0s)\b/i;
  const isVintage = (title, desc) => VINTAGE.test(`${title || ''}\n${desc || ''}`);
  const asListed = (it, vintage) => vintage && it && it.retail && /^auto/.test(it.src || '')
    ? Object.assign({}, it, { retail: null, src: '', newToday: it.retail }) : it;
  // The main item of a set, from the title: "Pentax ME camera set - near mint" -> "Pentax ME camera"
  const mainName = title => cleanName(String(title || '').split(/\s[-–—|]\s/)[0].split(/\s+(?:\+|&|w\/|with|plus)\s+/i)[0]).replace(/\b(?:set|kit|bundle|lot|package|combo|collection|w\/.*|with .*|\+.*)$/i, '').replace(/\s{2,}/g, ' ').trim();
  // "CA$1" on a listing that lists its own prices is a placeholder, not the price
  function isPlaceholder(ask, d) {
    if (ask == null || !d) return false;
    if (!d.items.some(i => i.price != null) && !d.prices.length) return false;
    if (ask <= 1) return true;
    return [111, 123, 1111, 1234, 12345, 123456, 99999, 999999].includes(ask) && !d.prices.some(p => p.value === ask);
  }

  // Set pieces worth pricing: extras (battery, strap, SD card…) set aside, headings and "Camera body" (the title's item) dropped,
  // the title's item named again dropped, and the same piece listed twice kept once
  function tidyPieces(parts, title, hasMain) {
    const mn = title ? mainName(title) : '';
    const models = n => tokens(n).filter(x => isModelWord(x) && !/mm$/.test(x));
    const mainModels = models(mn);
    const pieces = [], extras = [];
    let mainAgain = false;
    for (const p of parts) {
      const name = String(p.name).replace(/\([^)]*\)?/g, ' ').replace(/^\s*(?:\d+\s*x|x\s*\d+)\s+/i, '').replace(/\s{2,}/g, ' ').replace(/[.,;]+$/, '').trim();
      if (!name || /:\s*$/.test(name) || /^(?:bullet|includes?|including|included|what'?s included)\b/i.test(name)) continue;   // a heading
      const core = itemQuery(name);
      if (EXTRA_HEAD.test(core) || /^(?:extra|accessor|bonus)/i.test(p.noun || '')) { extras.push(name); continue; }
      const q = pieceQuery(core);
      const qm = models(q), lens = /\d+(?:[-–]\d+)?mm\b/i.test(q);
      const hasModel = qm.length || lens;
      if (!hasModel && q.split(/\s+/).every(w => DESCRIPTOR.test(w) || FILLER.has(w.toLowerCase()) || /^(?:dslr|slr)$/i.test(w))) { mainAgain = true; continue; }   // "Camera body"
      if (hasMain && qm.length && !lens && qm.every(x => mainModels.includes(x))) continue;      // "Nikon D3500" in a Nikon D3500 listing
      const key = normQ(searchQuery(q));
      if (pieces.some(o => { const oq = pieceQuery(itemQuery(o.name)), om = models(oq);
        return normQ(searchQuery(oq)) === key || (!lens && qm.length && om.length && !/\d+(?:[-–]\d+)?mm\b/i.test(oq) && qm.join() === om.join()); })) continue;   // listed twice
      pieces.push(Object.assign({}, p, { name }));
    }
    return { pieces, extras, mainAgain };
  }

  // What the seller wrote: OBO/firm/etc., extra prices, "paid $449", "was $120"
  function readDescription(text, title) {
    const out = { prices: [], tags: title ? readTerms(title) : [], items: [], extras: [], kind: '', count: 0, hasMain: false, retailHint: null, wasPrice: null };
    if (!text) return out;
    const t = text.replace(/ /g, ' ');
    out.tags = readTerms((title ? title + '\n' : '') + t);
    out.items = readItems(t);
    out.hasMain = !!title && !GENERIC_TITLE.test(title);
    let priced = out.items.filter(i => i.price != null), parts = out.items.filter(i => i.part);
    // no list? pieces written in a sentence, when the listing reads like a set (and isn't a "fits/compatible with" list)
    if (priced.length < 3 && parts.length < 2) {
      const setLike = (title && GENERIC_TITLE.test(title)) || /\b(?:set|kit|bundle|includes?|including|comes with|along with|plus|lenses|assorted)\b/i.test(`${title || ''} ${t}`);
      const fitsList = /\b(?:compatible|fits|works with|for use with|designed for)\b/i.test(t);
      const prose = setLike && !fitsList ? proseParts(t) : [];
      if (prose.length >= 2) {
        parts = prose;
        out.items = prose;
        // the title's item is only added when the sentence doesn't already name it
        if (out.hasMain) { const mn = mainName(title); out.hasMain = !prose.some(p => tokens(p.name).filter(x => /\d/.test(x)).some(x => tokens(mn).includes(x)) || sameItem(sig(p.name), sig(mn))); }
      }
    }
    // a set's pieces without the extras (batteries, straps…), headings, the title's item again, or the same piece twice
    let extras = [];
    if (priced.length < 3 && parts.length) {
      const tidy = tidyPieces(parts, title, out.hasMain);
      extras = tidy.extras;
      parts = tidy.pieces;
      if (tidy.mainAgain && !out.hasMain && title && !GENERIC_TITLE.test(title)) out.hasMain = true;
    }
    out.extras = extras;
    out.kind = priced.length >= 3 ? 'lot' : parts.length + (out.hasMain ? 1 : 0) >= 2 && parts.length >= 1 ? 'set' : '';
    if (!out.kind && title && !GENERIC_TITLE.test(title)) {
      const k = String(title).match(/^(.*?)\s+(?:\+|&|with|w\/)\s*((?:an?\s+)?(?:[\w-]+\s+){0,3}\d{2,3}(?:[-–]\d{2,3})?\s?mm\b[^,|(\-–—]*)/i);
      if (k && k[1].split(/\s+/).some(isModelWord) && /\b(?:camera|dslr|slr|body|mirrorless)\b|\b[a-z]{1,3}\d{1,4}[a-z]?\b/i.test(k[1])) {
        parts = [{ name: k[2].trim(), price: null, sold: false, noun: '', part: true, misc: false }];
        out.hasMain = true;
        out.kind = 'set';
      }
    }
    if (out.kind === 'lot') {                          // replace Bundle/Pending with what the list says
      out.items = priced;
      const sold = priced.filter(i => i.sold).length;
      out.tags = out.tags.filter(x => x.label !== 'Bundle' && x.label !== 'Pending / sold?');
      out.tags.unshift({ label: `Lot · ${priced.length} items`, short: `Lot ${priced.length}`, tone: 'info',
        tip: 'Several items with their own prices. Press Look up next to an item to price it.', src: '' });
      const pend = priced.filter(i => i.pending).length;
      if (sold) out.tags.splice(1, 0, { label: pend === sold ? `${sold} pending` : pend ? `${sold - pend} sold · ${pend} pending` : `${sold} sold`,
        short: pend === sold ? `${sold} pending` : `${sold} sold`, tone: 'bad', tip: 'Items marked sold or pending in the description', src: '' });
      const sep = t.match(/[^\n]*\b(?:individual(?:ly)?|separately|priced separately|in pieces|take all or)\b[^\n]*/i);
      if (sep || priced.some(i => i.each)) out.tags.push({ label: 'Sold separately too', short: 'Separately', tone: 'good', tip: 'You can buy single items', src: sep ? sep[0].trim() : '' });
    } else if (out.kind === 'set') {
      out.items = parts;
      out.tags = out.tags.filter(x => x.label !== 'Bundle');
      const n = parts.length + (out.hasMain ? 1 : 0);
      out.count = n;
      out.tags.unshift({ label: `Set · ${n} pieces`, short: `Set ${n}`, tone: 'info',
        tip: 'One price for several things. Press Look up all to price each piece and add them up.', src: '' });
      const sep = t.match(/[^\n]*\b(?:individual(?:ly)?|separately|in pieces|piece by piece|take all or|or buy (?:them )?(?:individually|separately|in pieces))\b[^\n]*/i);
      if (sep) out.tags.push({ label: 'Sold separately too', short: 'Separately', tone: 'good', tip: 'You can buy single pieces', src: sep[0].trim() });
    } else out.items = [];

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
    if (/^(?:Lot|Set) · /.test(t.label) && d && d.items.length) {
      h += `<div class="tt-sub">${d.kind === 'set' ? 'Pieces' : 'Items'}</div><ul>${d.items.slice(0, 25).map(i => `<li${i.sold ? ' style="opacity:.55;text-decoration:line-through"' : ''}>${esc(short(i.name, 60))}${i.price != null ? `: <b>${money(i.price)}</b>${i.each ? ' ea' : ''}` : ''}</li>`).join('')}${d.items.length > 25 ? `<li>…and ${d.items.length - 25} more</li>` : ''}</ul>`;
    }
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
    put('category', info.category);
    if ((info.oldPrice || null) !== (r.oldPrice || null)) { r.oldPrice = info.oldPrice || null; dirty = true; }
    if (!r.name || (!r.nameManual && !r.lensName)) put('name', name);   // follows the best guess until you or Lens name it
    if (info.price != null && lastPrice(r) !== info.price) { r.prices.push({ p: info.price, t: now }); r.prices = r.prices.slice(-10); dirty = true; }
    if (!r.last || now - r.last > 60000) { r.last = now; dirty = true; }
    if (dirty) saveListings();
  }


  /* =====================================================================
   * 6b. Books (manga, novels, comics): which books are in the listing, and their list (cover) prices
   *     - from the description when it names them ("Alice in Borderland Vol 1 … $10", "SOLD Tokyo Ghoul Vol 1")
   *     - otherwise from the photo: Google Lens is asked to list every book and volume in it
   *     - each series' list price: one web search (bookstores and publishers), saved for a month
   * =================================================================== */

  // Book listings only: Facebook's "Books" category, or a title that says manga / novel / paperback / Vol. 3…
  const BOOK_WORDS = /\b(?:manga|manhwa|manhua|light novels?|novels?|paperbacks?|hardcovers?|hardbacks?|graphic novels?|comic books?|comics|books?|box ?set|omnibus|vol(?:ume)?s?\.?\s*\d|tome\s*\d|isbn)\b/i;
  const NOT_BOOK = /\b(?:book ?(?:shelf|shelves|case|cases|ends?|light|stand|bag)|bookshelf|bookcase|notebook|macbook|chromebook|e-?reader|kindle|kobo|booking)\b/i;
  const MEDIA_NOT_BOOK = /\b(?:dvds?|blu-?rays?|vinyl|records?|lps?|cds?|movies?|video games?|cassettes?|vhs)\b/i;
  function isBookListing(info) {
    const t = (info && info.title) || '', cat = (info && info.category) || '';
    if (NOT_BOOK.test(t) || MEDIA_NOT_BOOK.test(t)) return false;
    return /\b(?:books?|livres?)\b/i.test(cat) || BOOK_WORDS.test(t);
  }

  // a list of volumes: "0–8, 10–15, 17–23, 25–29", "1, 2, 5 & 7", "1-3"
  const VOL_LIST = String.raw`#?\d{1,3}(?:\s*(?:-|–|—|to|thru|through)\s*#?\d{1,3})?(?:\s*(?:,|&|\+|and|\/)\s*#?\d{1,3}(?:\s*(?:-|–|—|to|thru|through)\s*#?\d{1,3})?)*`;
  function volList(text) {
    const out = [];
    for (const m of String(text).matchAll(/#?(\d{1,3})(?:\s*(?:-|–|—|to|thru|through)\s*#?(\d{1,3}))?/gi)) {
      const a = +m[1], b = m[2] != null ? +m[2] : a;
      if (b >= a && b - a < 200) for (let v = a; v <= b; v++) out.push(v);
    }
    return out;
  }
  const VOL_RE = new RegExp(String.raw`\b(?:vol(?:ume)?s?\.?|v\.|tome|books?|#)\s*(${VOL_LIST})(?![\d.])`, 'i');
  // "Jujutsu Kaisen Manga Lot" -> "Jujutsu Kaisen"; "SOLD Tokyo Ghoul" -> "Tokyo Ghoul"
  const SERIES_JUNK = /(?:\s+(?:manga|mangas|lot|lots|set|sets|collection|books?|volumes?|vols?\.?|series|english|en|viz(?: media)?|kodansha|yen press|complete|full|whole|entire|bundle|box ?set|comics?|novels?|light novels?|graphic novels?|paperbacks?|hardcovers?|of))+\s*$/i;
  const tidySeries = x => {
    let t = String(x || '').replace(/\s*[([].*?[)\]]\s*/g, ' ')
      .replace(/^[\s\-–•*·]+|^\d+[.)]\s+/g, '').replace(/^(?:sold|pending|available|brand new|new|used)\b[\s:\-–]*/i, '')
      .replace(/^(?:(?:first in (?:the )?series|manga|books?|light novels?|novels?|comics?|graphic novels?|(?:lot|set|collection) of|complete)\b[\s:\-–]*)+/i, '')
      .replace(/[\s,:;\-–—]+$/, '').replace(/\s{2,}/g, ' ').trim();
    for (let i = 0; i < 4 && SERIES_JUNK.test(t); i++) t = t.replace(SERIES_JUNK, '').replace(/[\s,:;\-–—]+$/, '').trim();
    return t;
  };
  const INC_RE = new RegExp(String.raw`\b(?:included|includes|including|contains|comes with|you get|in (?:this|the) (?:lot|set))\b\s*:?\s*(?:vol(?:ume)?s?\.?\s*|#)?(${VOL_LIST})`, 'i');
  const VOLS_LINE = new RegExp(String.raw`^\s*(?:vol(?:ume)?s?\.?|books?|#)\s*:?\s*(${VOL_LIST})\s*\.?\s*$`, 'i');
  const MISS_RE = new RegExp(String.raw`\b(?:missing|except|excluding|without|not included|minus|lacking)\b\s*:?\s*(?:vol(?:ume)?s?\.?\s*|books?\s*|#)?(${VOL_LIST})`, 'i');
  const DUP_RE = /\b(?:(?:a\s+)?(?:second|2nd|extra|duplicate|spare|another)|two|2)\s+cop(?:y|ies)\s+of\s+(?:vol(?:ume)?\.?\s*|#)?(\d{1,3})|\b(?:vol(?:ume)?\.?\s*|#)(\d{1,3})\s*(?:x\s?2|×\s?2|\(x2\)|twice)/gi;
  // "20th Century Boys (12–16) — $100", "Mob Psycho 100 (1–10 + Reigen) — $100": the volumes in brackets, one price for them
  const GROUP_LINE = /^(.{2,90}?)\s*\(([^()]{1,60})\)\s*(?:[-–—:=|]+\s*)?(?:CA?\$|\$)\s?(\d{1,5}(?:\.\d{1,2})?)\b(.*)$/i;
  const VOL_GROUP = new RegExp(String.raw`^\s*(?:vol(?:ume)?s?\.?\s*)?(${VOL_LIST})\s*(?:(?:\+|&|,|and|plus)\s*([A-Za-z][\w'’ .:-]{1,40}?))?\s*$`, 'i');
  // "Giganto Maxia — $18": a one-book title (no volume number) with its own price
  const SINGLE_LINE = /^(.{3,90}?)\s+[-–—:=|]+\s*(?:CA?\$|\$)\s?(\d{1,5}(?:\.\d{1,2})?)\s*(?:CAD|cad)?\s*[.!]?\s*$/;
  const NOT_A_BOOK_LINE = /\b(?:shipping|delivery|deposit|each|all|everything|bundle|lot|total|obo|firm|price|asking|paid|retail|cash|e-?transfer|pick ?up)\b/i;
  // the listing's one series when it doesn't say "Vol." next to it: "Jujutsu Kaisen manga, 28 books (English, VIZ)"
  const seriesFromText = x => tidySeries(String(x || '').split(/\s[-–—|]\s|,|\bmanga\b|\bbooks?\b|\blot\b|\bset\b|\bvol(?:ume)?s?\b|\bcomplete\b|\bcollection\b|\bseries\b/i)[0]);
  // books named in the description or title: [{series, vol, copies, ask, sold, pending}]
  //  - "Alice in Borderland Vol 1, Haru ASU $10", "SOLD Tokyo Ghoul Vol 1", "Naruto Vol. 1-3, 5"
  //  - a lot: "Included: 0–8, 10–15, 17–23, 25–29, plus a second copy of 12" / "Missing: 9, 16, 24 and 30"
  function readBooks(title, desc) {
    const out = [], seen = new Map();
    const lines = String(desc || '').split(/\n|;|•|\s\|\s/).map(x => x.trim()).filter(Boolean);
    const add = (series, v, extra) => {
      const k = normQ(series) + '|' + v;
      if (seen.has(k)) return;
      const b = Object.assign({ series, vol: v, copies: 1, ask: null, sold: false, pending: false }, extra);
      seen.set(k, b);
      out.push(b);
    };
    let inc = null, miss = [], dups = [], grp = 0;
    for (const line of lines.concat([title || ''])) {
      const isTitle = line === title;
      // what's in a lot ("Included: 0–8, 10–15…", "Volumes: 1-5, 7"), what's missing ("Missing: 9, 16"), extra copies
      const im = !isTitle && (line.match(INC_RE) || line.match(VOLS_LINE));
      const mm = line.match(MISS_RE);
      if (mm) miss = miss.concat(volList(mm[1]));
      for (const dm of line.matchAll(DUP_RE)) dups.push(+(dm[1] || dm[2]));
      if (im) { inc = (inc || []).concat(volList(im[1])); continue; }
      if (mm && !VOL_RE.test(line.slice(0, mm.index))) continue;
      const m = line.match(VOL_RE);
      if (!m) {
        if (isTitle) continue;
        const clean = line.replace(/[\p{Extended_Pictographic}\ufe0f]/gu, ' ').replace(/^[\s\-–—*•·>]+/, '').replace(/\s{2,}/g, ' ').trim();
        const sold = /\bsold\b/i.test(clean), pending = /\bpending\b/i.test(clean);
        const g = clean.match(GROUP_LINE), gv = g && g[2].match(VOL_GROUP);
        if (g && gv) {
          const series = tidySeries(g[1]);
          const vols = volList(gv[1]);
          if (series.length < 2 || !/[a-z]{2}/i.test(series) || !vols.length || vols.length > 200) continue;
          const extra = gv[2] ? gv[2].trim() : '';
          const price = +g[3], n = vols.length + (extra ? 1 : 0);
          const each = /^\s*(?:each|ea\.?|apiece|per (?:book|volume|vol))\b/i.test(g[4] || '');
          const id = ++grp;
          for (const v of vols) add(series, v, { ask: each ? price : price / n, grp: each ? 0 : id, grpAsk: each ? null : price, grpN: n, sold, pending });
          if (extra) add(series, 1000 + id, { ask: each ? price : price / n, grp: each ? 0 : id, grpAsk: each ? null : price, grpN: n, extra, note: '+ ' + extra, sold, pending });
          continue;
        }
        const s1 = clean.match(SINGLE_LINE);
        if (s1 && !/\(|\d{1,3}\s*$/.test(s1[1]) && !NOT_A_BOOK_LINE.test(s1[1]) && !NOT_AN_ITEM.test(s1[1])) {
          // a one-book title keeps its words ("… Story Collection" is the book's name); only bullets, "SOLD" and trailing marks go
          const series = s1[1].replace(/^(?:sold|pending|available)\b[\s:\-–]*/i, '').replace(/[\s,:;\-–—]+$/, '').trim();
          if (series.length >= 2 && /[a-z]{2}/i.test(series) && series.split(/\s+/).length <= 12) add(series, 1, { ask: +s1[2], standalone: true, sold, pending });
        }
        continue;
      }
      const series = tidySeries(line.slice(0, m.index));
      if (series.length < 2 || !/[a-z]{2}/i.test(series) || series.split(/\s+/).length > 10) continue;
      const vols = volList(m[1]);
      if (!vols.length || vols.length > 200) continue;
      const pm = line.slice(m.index).match(/\$\s?(\d+(?:\.\d{1,2})?)/) || line.match(/\$\s?(\d+(?:\.\d{1,2})?)/);
      const each = /\b(?:each|ea\.?|apiece|per (?:book|volume|vol))\b/i.test(line);
      const sold = /\bsold\b/i.test(line) && !isTitle, pending = /\bpending\b/i.test(line) && !isTitle;
      for (const v of vols) add(series, v, { ask: pm && (vols.length === 1 || each) && !isTitle ? +pm[1] : null, sold, pending, fromTitle: isTitle });
    }
    // a lot's own list of volumes wins over a "Vol. 0-29" in the title
    const named = [...new Set(out.map(b => seriesKey(b.series)))];
    const main = named.length === 1 ? out[0].series : seriesFromText(title) || seriesFromText(lines[0]);
    if (inc && inc.length && main && named.length <= 1) {
      out.length = 0; seen.clear();
      for (const v of inc) add(main, v);
    }
    if (miss.length) for (let i = out.length - 1; i >= 0; i--) if (seriesKey(out[i].series) === seriesKey(main || out[i].series) && miss.includes(out[i].vol) && !out[i].ask) { seen.delete(normQ(out[i].series) + '|' + out[i].vol); out.splice(i, 1); }
    for (const v of dups) { const b = out.find(x => x.vol === v && (!main || seriesKey(x.series) === seriesKey(main))); if (b) b.copies = Math.max(b.copies, 2); }
    if (out.length) out.missing = [...new Set(miss)].sort((x, y) => x - y);
    return out;
  }
  // "0–8, 10–15, 17–23" from [0..8, 10..15, 17..23]
  function volRanges(vols) {
    const v = [...new Set(vols)].sort((a, b) => a - b), out = [];
    for (let i = 0; i < v.length; i++) {
      let j = i;
      while (j + 1 < v.length && v[j + 1] === v[j] + 1) j++;
      out.push(j > i + 1 ? `${v[i]}–${v[j]}` : j === i + 1 ? `${v[i]}, ${v[j]}` : `${v[i]}`);
      i = j;
    }
    return out.join(', ');
  }
  // "$3 each or all for $17"
  function bookAsks(desc) {
    const t = String(desc || '');
    const e = t.match(/\$\s?(\d+(?:\.\d{1,2})?)\s*(?:each|ea\b|apiece|a book|per (?:book|volume))/i) || t.match(/\b(?:each|per book)\s*(?:for|:|=)?\s*\$\s?(\d+(?:\.\d{1,2})?)/i);
    const a = t.match(/\b(?:all|everything|the (?:lot|set|bundle)|whole (?:lot|set))\b\s*(?:\w+\s){0,3}?(?:for|:|=)\s*\$\s?(\d+(?:\.\d{1,2})?)/i) || t.match(/\$\s?(\d+(?:\.\d{1,2})?)\s*(?:for (?:all|everything|the lot|the set))/i) ||
      t.match(/\b(?:do|take|want|asking|for)\s+\$?(\d{2,5}(?:\.\d{1,2})?)\s*\$?\s+for (?:all|everything|the (?:lot|whole lot|set))\b/i);
    return { each: e ? +e[1] : null, all: a ? +a[1] : null };
  }
  // the books of a listing: named in the text first, else what Lens read off the photo
  function booksFor(info) {
    const fromText = readBooks(info.title, info.desc);
    if (fromText.length) return { list: fromText, src: 'description', missing: fromText.missing || [] };
    const r = listings[info.id];
    const bl = r && r.books;
    if (bl && bl.list && bl.list.length) return { list: bl.list, src: bl.src || 'photo', t: bl.t };
    return { list: [], src: null, tried: !!bl, err: bl && bl.err };
  }

  let books = ROLE === 'facebook' ? get(K.books, {}) : {};    // series key -> {series, vol, ca, us, srcCa, srcUs, text, t, v, none}
  const BOOK_VER = 1;
  const seriesKey = x => normQ(x).replace(/\b(?:the|a|an)\b/g, ' ').replace(/\s+/g, ' ').trim();
  // Canadian ÷ US cover price of English manga and novels (VIZ US$9.99 = C$12.99, US$14.99 = C$19.99, Kodansha US$10.99 = C$14.99)
  const CA_PER_US = 1.32;
  // Two prices that can't both be one book's cover price (C$7.99 vs US$10.95, C$31.95 vs US$9.99): keep the one more results agreed
  // on (US$ on a tie: English manga is priced in US$ first). A missing or dropped C$ is worked out from the US$ (marked ≈).
  function bookPriceFix(b) {
    if (!b || b.none) return b;
    let ca = b.ca, us = b.us, caEst = false, odd = false;
    if (ca && us && (ca / us < 1.05 || ca / us > 1.75)) { odd = true; if ((b.nCa || 0) > (b.nUs || 0)) us = null; else ca = null; }
    if (!ca && us) { ca = Math.round(us * CA_PER_US * 100) / 100; caEst = true; }
    return Object.assign({}, b, { ca, us, caEst, odd });
  }
  const bookPriceOf = series => { const b = books[seriesKey(series)]; return b && b.v === BOOK_VER && Date.now() - b.t < LIMIT.bookMs ? bookPriceFix(b) : null; };
  const twoDp = n => (Math.round(n * 100) / 100).toFixed(2);
  // "C$19.99 (US$14.99)": your region's price first
  function bookMoney(pr, region) {
    if (!pr) return '';
    const ca = pr.ca ? (pr.caEst ? '≈C$' : 'C$') + twoDp(pr.ca) : '', us = pr.us ? 'US$' + twoDp(pr.us) : '';
    const [a, b] = region === 'us' ? [us, ca] : [ca, us];
    return a ? a + (b ? ` <span class="muted">(${b})</span>` : '') : b;
  }
  const localBookPrice = (pr, region) => pr ? (region === 'us' ? pr.us : pr.ca) || null : null;

  // Google Lens, asked to list the books in the photo (its AI overview answers with one line per book)
  const BOOK_LENS_Q = 'list every book title and volume number in this photo';
  const bookLensUrl = img => 'https://lens.google.com/uploadbyurl?url=' + encodeURIComponent(img) + '&q=' + encodeURIComponent(BOOK_LENS_Q);
  function bookLens(info) {
    const key = 'blens|' + info.id;
    if (jobs[key] || !info.img) return;
    set(K.bookLens, { id: info.id, img: info.img, region: info.region, t: Date.now() });
    let tab = null;
    try { tab = openTab(bookLensUrl(info.img)); } catch (e) {}
    if (!tab) { jobErr[key] = 'couldn’t open a tab'; changed(); return; }
    jobStart(key, tab, LIMIT.bookLensMs, () => { saveBookList(info.id, [], 'photo', 'Lens timed out (Google check page?)'); return 'timed out (Google check page?)'; });
  }
  function saveBookList(id, list, src, err, text) {
    listings = get(K.listings, listings);
    const r = listings[id] || (listings[id] = { title: '', prices: [], first: Date.now() });
    r.books = { list: list.map(b => b.note ? { series: b.series, vol: b.vol, note: b.note } : { series: b.series, vol: b.vol }), src, t: Date.now(), err: err || null, text: text ? short(text, 400) : '' };
    r.last = Date.now();
    saveListings();
  }
  function onBookLensResult(n) {
    if (!n) return;
    const key = 'blens|' + n.id, j = jobs[key];
    if (!j || n.t < j.t) return;
    jobEnd(key, n.list && n.list.length ? null : 'Lens couldn’t list the books');
    saveBookList(n.id, n.list || [], n.how || 'photo', n.list && n.list.length ? null : 'Lens couldn’t list the books', n.text);
    for (const b of seriesOf(n.list || [])) bookPrice(b.series, b.vol, n.region);
  }

  // one web search per series ("Hell's Paradise: Jigokuraku Vol. 1 paperback list price"), 3 tabs at a time
  const bookQuery = (series, vol) => vol == null ? `${series} paperback list price` : `${series} Vol. ${vol} paperback list price`;
  const bookQueue = [];
  const bookBusy = series => !!jobs['book|' + seriesKey(series)] || bookQueue.some(q => q.key === 'book|' + seriesKey(series));
  function bookPrice(series, vol, region, force) {
    const key = 'book|' + seriesKey(series);
    if (!series || jobs[key] || bookQueue.some(q => q.key === key)) return;
    if (!force && bookPriceOf(series)) return;
    bookQueue.push({ key, series, vol, region });
    pumpBooks();
  }
  function pumpBooks() {
    const open = Object.keys(jobs).filter(k => k.startsWith('book|')).length;
    for (let n = open; n < 3 && bookQueue.length; n++) {
      const q = bookQueue.shift();
      const R = REGIONS[q.region] || REGIONS.ca;
      const text = bookQuery(q.series, q.vol);
      const L = get(K.lookups, {});
      L[normQ(text)] = { name: q.series, vol: q.vol, kind: 'book', region: q.region || 'ca', t: Date.now() };
      set(K.lookups, L);
      let tab = null;
      try { tab = openTab(`https://${R.google}/search?q=${encodeURIComponent(text)}`); } catch (e) {}
      if (!tab) { jobErr[q.key] = 'couldn’t open a tab'; continue; }
      jobStart(q.key, tab, LIMIT.storeTabMs, () => 'timed out (Google check page?)');
    }
    if (bookQueue.length) setTimeout(pumpBooks, 1500);
    changed();
  }
  function onBookResult(n) {
    if (!n || !n.series) return;
    const key = 'book|' + seriesKey(n.series), j = jobs[key];
    if (!j || n.t < j.t) return;
    jobEnd(key, n.ca || n.us ? null : 'no list price found');
    books = get(K.books, books);
    books[seriesKey(n.series)] = { series: n.series, vol: n.vol, ca: n.ca || null, us: n.us || null, srcCa: n.srcCa || '', srcUs: n.srcUs || '',
      nCa: n.nCa || 0, nUs: n.nUs || 0, text: n.text || '', url: n.url || '', t: Date.now(), v: BOOK_VER, none: !(n.ca || n.us) };
    const ks = Object.keys(books);
    if (ks.length > LIMIT.books) ks.sort((a, b) => books[a].t - books[b].t).slice(0, ks.length - LIMIT.books).forEach(k => delete books[k]);
    set(K.books, books);
    changed();
  }
  // each series once, at its lowest volume in the listing (volumes of a series nearly always share a cover price)
  // (Vol. 1 or the lowest after it: a "Vol. 0" is usually a separate prequel)
  const seriesOf = list => { const m = new Map(), rank = v => v >= 1 ? v : 999; for (const b of list) if (!b.sold) { const k = seriesKey(b.series); if (!m.has(k) || rank(b.vol) < rank(m.get(k).vol)) m.set(k, b); } return [...m.values()]; };
  // find the books (text, else Lens on the photo) and their list prices
  function findBooks(info, force) {
    const bf = booksFor(info);
    if (info.img && (force ? bf.src !== 'description' : !bf.list.length && !bf.tried)) { bookLens(info); return; }   // prices follow Lens's answer
    for (const b of seriesOf(bf.list)) bookPrice(b.series, b.standalone ? null : b.vol, info.region, force);
  }
  const booksAutoDone = {};
  function autoBooks(info) {
    if (!get(K.autoBooks, true) || booksAutoDone[info.id] || isCheckTab(info.id)) return;
    booksAutoDone[info.id] = true;
    findBooks(info, false);
  }

  // the panel's "Books in this listing"
  // what the listing asks for all the books: "all for $17", the books' own prices added up, or (a lot with no per-book prices) the listing price
  const bookAllAsk = (asks, avail, sumAsk, nAsk, price) => asks.all != null ? asks.all : nAsk && nAsk === avail ? sumAsk
    : asks.each == null && price > 0 && (avail === 1 || !nAsk) ? price : null;
  function booksBlockHtml(info) {
    const bf = booksFor(info), region = info.region || 'ca';
    const asks = bookAsks(info.desc);
    const lensJob = !!jobs['blens|' + info.id];
    const avail = bf.list.filter(b => !b.sold);
    const nBooks = avail.reduce((a, b) => a + (b.copies || 1), 0);
    let sum = 0, nKnown = 0, sumAsk = 0, nAsk = 0;
    for (const b of avail) {
      const lp = localBookPrice(bookPriceOf(b.series), region), c = b.copies || 1;
      const ask = b.ask != null ? b.ask : asks.each;
      if (lp) { sum += lp * c; nKnown += c; }
      if (ask != null) { sumAsk += ask * c; nAsk += c; }
    }
    const askTone = (ask, lp) => `<b class="${ask / lp <= 0.5 ? 'good' : ask / lp >= 0.9 ? 'bad' : ''}">${pct(ask, lp)}%</b>`;
    const tipOf = pr => pr && pr.text ? `List price from ${[pr.srcCa, pr.srcUs].filter(Boolean).join(' / ')}: “${pr.text}”` +
      (pr.odd ? ' (the C$ and US$ prices found didn’t match each other, so the better-supported one is used)' : '') +
      (pr.caEst ? ` (C$ worked out from the US$ × ${CA_PER_US})` : '') : '';
    // a series with several volumes on one line ("Vol. 0–8, 10–15, 17–23, 25–29"); single books one per line
    const groups = new Map();
    for (const b of bf.list) {
      const k = (b.sold ? 'sold|' : '') + seriesKey(b.series) + (b.grp ? '|g' + b.grp : b.ask != null ? '|' + b.vol : '');
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(b);
    }
    const rows = [...groups.values()].map(g => {
      const b = g[0], pr = bookPriceOf(b.series), working = !b.sold && bookBusy(b.series);
      const lp = localBookPrice(pr, region);
      const n = g.reduce((a, x) => a + (x.copies || 1), 0);
      const ask = b.ask != null ? b.ask : !b.sold && asks.each != null ? asks.each : null;
      const dup = g.filter(x => (x.copies || 1) > 1);
      const main = g.filter(x => !x.extra);
      const vols = b.standalone ? '' : (main.length > 1 ? `Vol. ${volRanges(main.map(x => x.vol))}` : main.length ? `Vol. ${main[0].vol}` : '') +
        g.filter(x => x.extra).map(x => ` + ${x.extra}`).join('');
      const missing = g.length > 1 && bf.missing && bf.missing.length ? ` · missing ${bf.missing.join(', ')}` : '';
      const what = pr && !pr.none
        ? `new ${bookMoney(pr, region)}${n > 1 ? ' each' : ''}${n > 1 && lp ? ` = <b>${region === 'us' ? 'US$' : 'C$'}${twoDp(lp * n)}</b>` : ''}${ask != null && lp ? ` · asking ${askTone(ask, lp)}` : ''}`
        : pr && pr.none ? 'no list price found' : working ? 'finding the list price…' : b.sold ? '' : 'list price not looked up yet';
      return `<li class="${b.sold ? 'sold' : ''}"><span class="nm" title="${esc(tipOf(pr))}">${esc(b.series)}${vols ? ` <b>${esc(vols)}</b>` : ''}` +
        (n > 1 || dup.length || (b.note && !b.extra) ? `<br><span class="muted">${n} book${n === 1 ? '' : 's'}${g.some(x => x.note && !x.extra) ? ` (${g.filter(x => !x.extra).map(x => x.note).filter(Boolean).join(', ')})` : ''}${dup.length ? ` (2 copies of Vol. ${dup.map(x => x.vol).join(', ')})` : ''}${missing}</span>` : '') +
        (what ? `<br><span class="muted">${what}</span>` : '') + '</span>' +
        (ask != null && !b.sold ? (b.grpAsk != null ? `<b class="pr">${money(b.grpAsk)}${n > 1 ? `<small> for ${n}</small>` : ''}</b>` : `<b class="pr">${money(ask)}${b.ask == null || n > 1 ? '<small> ea</small>' : ''}</b>`) : '') +
        (b.sold ? `<span class="muted sd">${b.pending ? 'pending' : 'sold'}</span>` : working ? '<span class="sd"><span class="spin"></span></span>' : '') + '</li>';
    }).join('');
    const from = bf.src === 'description' ? 'named in the description' : bf.src === 'photo' ? 'read from the photo by Google Lens' : bf.src === 'photo matches' ? 'Google Lens matches for the photo (check them)' : '';
    let head;
    if (bf.list.length) head = `${nBooks} book${nBooks === 1 ? '' : 's'}${bf.list.length - avail.length ? ` · ${bf.list.length - avail.length} sold` : ''} · ${from}`;
    else if (lensJob) head = '<span class="spin"></span> Google Lens is reading the photo…';
    else if (bf.tried) head = `Couldn’t tell which books these are${bf.err ? ` (${esc(bf.err)})` : ''}. Press Find books to try again.`;
    else head = info.img ? 'Not looked at yet. Press Find books: Google Lens reads the photo (opens briefly in a background tab).' : 'No photo or book names to go on.';
    let tot = '';
    if (nKnown) {
      const cur = region === 'us' ? 'US$' : 'C$';
      tot = `<div style="margin-top:4px">New (list price): <b>${cur}${twoDp(sum)}</b>${nKnown < nBooks ? ` <span class="muted">for ${nKnown} of ${nBooks}</span>` : ` for ${nKnown === 1 ? 'it' : `all ${nKnown}`}`}</div>`;
      const all = bookAllAsk(asks, nBooks, sumAsk, nAsk, info.price);
      if (all != null && nKnown === nBooks && sum > 0) {
        const r = all / sum;
        tot += `<div class="${r <= 0.5 ? 'good' : r >= 0.9 ? 'bad' : ''}">Asking ${money(all)}${nBooks > 1 ? ' for all' : ''} is <b>${pct(all, sum)}%</b> of buying ${nBooks === 1 ? 'it' : 'them'} new` +
          (nBooks > 1 ? ` <span class="muted">(${money(all / nBooks)} a book)</span>` : '') + '</div>';
      }
      const other = bf.list.filter(b => !b.sold && !localBookPrice(bookPriceOf(b.series), region) && bookPriceOf(b.series) && !bookPriceOf(b.series).none);
      if (other.length) tot += `<div class="muted">${other.length} only had a ${region === 'us' ? 'Canadian' : 'US'} price, so ${other.length === 1 ? 'it isn’t' : 'they aren’t'} in the total.</div>`;
      if (region !== 'us' && avail.some(b => (bookPriceOf(b.series) || {}).caEst)) tot += `<div class="muted">≈ = worked out from the US price (about ×${CA_PER_US}), when no Canadian one was found or the two didn’t match.</div>`;
    }
    // the seller's own count ("31 book manga lot") vs what was found: the rest may be in the other photos
    const said = (`${info.title}\n${info.desc}`.match(/\b(\d{1,3})\s*(?:[- ]?(?:books?|manga|mangas|volumes?|vols?)\b)/i) || [])[1];
    if (said && bf.list.length && +said !== nBooks && +said > 1)
      tot += `<div class="muted">The listing says ${said} books; ${nBooks} ${bf.src === 'description' ? 'are named in the description' : 'were found in the main photo'}${+said > nBooks && bf.src !== 'description' ? ' (the rest may only be in the other photos)' : ''}.</div>`;
    // "31 book manga lot + funkos": the price covers more than the books
    const ownText = `${info.title} ${String(info.desc || '').split(/(?<=[.!?\n])\s*/).filter(x => !/\b(?:other|more) (?:listings?|items?|posts?|ads?)\b|\bmy (?:profile|page|shop|store)\b|\bcheck out my\b/i.test(x)).join(' ')}`;
    const extras = [...new Set((ownText.match(/\b(?:funko(?: pops?)?s?|figures?|figurines?|statues?|plush(?:ies)?|posters?|dvds?|blu-?rays?|video games?|trading cards?|keychains?|shirts?)\b/gi) || []).map(x => x.toLowerCase()))];
    if (extras.length && bf.list.length) tot += `<div class="muted">The price also covers ${esc(extras.slice(0, 4).join(', '))}: not in the list or the total, so the book deal is better than this.</div>`;
    const autoOn = get(K.autoBooks, true);
    return `<div><label>Books in this listing</label>
      <div class="row"><span class="muted" style="flex:1">${head}</span><button type="button" class="g" data-act="findbooks" title="Find which books these are (the description, else Google Lens on the photo) and look up each series' list price">${lensJob || bf.list.some(b => bookBusy(b.series)) ? '<span class="spin"></span>' : '↻'} Find books</button></div>
      ${rows ? `<ul class="items">${rows}</ul>` : ''}${tot}
      <div class="row" style="margin-top:4px"><span class="muted" style="flex:1">List price = the cover price new. Hover a book for where it came from.</span>
        <button type="button" class="g" data-act="autobooks" title="Book listings only: find the books and their list prices by themselves when you open one">Auto: ${autoOn ? '<b class="good">On</b>' : '<b>Off</b>'}</button></div></div>`;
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
  #fbm-panel .items{list-style:none;padding:4px 0 0;margin:4px 0 0;max-height:240px;overflow:auto;display:grid;gap:2px;border-top:1px solid #3a3b3c}
  #fbm-panel .items li{display:flex;gap:8px;align-items:center;padding:2px 4px;border-radius:6px}
  #fbm-panel .items li.on{background:#263951}
  #fbm-panel .items li.sold{opacity:.5}
  #fbm-panel .items li.sold .nm{text-decoration:line-through}
  #fbm-panel .items .nm{flex:1;min-width:0;font-size:12px;line-height:1.3}
  #fbm-panel .items .pr{white-space:nowrap}
  #fbm-panel .items .sd{font-size:11px;width:58px;text-align:center}
  #fbm-panel .items .use{padding:1px 6px;font-size:11px;border-radius:6px;background:#3a3b3c;width:58px}
  #fbm-panel .items .use:hover{background:#2d88ff}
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
      desc: r.desc || '', cond: r.cond || null, img: r.img || null, region: r.region || get(K.region, 'ca'), tags: [], pinned: true, category: r.category || '',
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
    if (x && x.usedOnly) return { st: 'none', txt: '<span class="muted">only used listings: probably not sold new anymore</span>' };
    if (x) return { st: 'none', txt: '<span class="muted">no matching results</span>' };
    if (err) return { st: 'err', txt: `<span class="muted">${key === 'Best Buy' ? 'couldn’t reach Best Buy: ' : ''}${esc(err)}</span>` };
    if (key === 'Best Buy' && !R.bestBuyApi) return { st: 'todo', txt: `<span class="muted">${R.bestBuy ? 'link only in your region' : 'not in your region'}</span>` };
    return { st: 'todo', txt: '<span class="muted">not checked yet</span>' };
  }
  const pcFor = (name, info) => isPcPart(name, info.title, (info.desc || '').slice(0, 400));
  function stepsHtml(it, name, info) {
    const pc = pcFor(name, info), R = REGIONS[info.region] || REGIONS.ca;
    const rows = [['Listing', info.reading ? { st: 'busy', txt: 'reading the listing…' }
      : info.failed && !listings[info.id] ? { st: 'err', txt: '<span class="muted">couldn’t read the listing</span>' } : { st: 'ok', txt: 'read' }]];
    for (const key of STEP_ORDER) {
      if (SRC[key].pc && (!pc || !SRC[key].url('x', R))) continue;            // computer stores: PC parts only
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
    const pc = pcFor(name, info);
    return SOURCES.map(s => {
      if (s.pc && !pc) return '';
      const url = s.via === 'lens' ? (info.img && lensUrl(info.img, name)) : s.url(q, R);
      if (!url) return '';
      const x = f[s.key];
      const working = s.via === 'lens' ? !!jobs['lens|' + info.id] : busy(s.key, name);
      const err = s.via === 'lens' ? null : jobErr[jk(s.key, name)];
      let val = '';
      if (x && x.prices.length && x.ignored) val = ` <s class="n">${money(avg(x.prices))}</s><span class="n" title="Ignored: far below the used price, probably accessories">⚠</span>`;
      else if (x && x.prices.length) val = ` <b class="v">${money(avg(x.prices))}</b>` + (x.prices.length > 1 ? `<span class="n">×${x.prices.length}</span>` : '');
      else if (working) val = '';
      else if (x) val = x.usedOnly ? ' <span class="n">used only</span>' : ' <span class="n">no match</span>';
      else if (err) val = ` <span class="n" title="${esc(err)}">⚠</span>`;
      else if (s.via === 'tab') val = ' <span class="n">+</span>';
      if (working) val += ' <span class="spin" style="width:9px;height:9px"></span>';
      const tip = tipFor(x) || (s.via === 'lens' ? 'Search by the listing photo. If Lens names the exact product, its name and prices are added'
        : s.via === 'tab' ? 'Opens the search; its top matching results are added to the average automatically'
        : s.via === 'link' ? 'Opens the search (this store can’t be read automatically)' : 'Opens the search');
      return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-src="${esc(s.key)}" title="${esc(tip)}"${x && x.prices.length && !x.ignored ? ' class="has"' : ''}>${esc(s.chip)}${val} ↗</a>`;
    }).join('');
  }

  function renderPanel(info) {
    addStyle();
    const rec = listings[info.id] || {};
    const d = readDescription(info.desc, info.title);
    const generic = GENERIC_TITLE.test(info.title) && !d.kind;      // "Various Camera Stuff" with no readable list
    const brand = d.kind === 'set' ? setBrand(info, d) : '';
    // what each listed item is searched as (a set also counts its main item, from the title)
    const typed = rec.pieceNames || {};                // names you typed for pieces (original search name -> yours)
    const pieces = (d.kind === 'lot' ? markBodies(d.items.map((i, n) => ({ i, n, q: itemQuery(i.name) })))
      : d.kind === 'set' ? markBodies([...(d.hasMain ? [{ i: { name: mainName(info.title), price: null, part: true, main: true }, n: -1, q: mainName(info.title) }] : []),
        ...d.items.map((i, n) => ({ i, n, q: partName(i, brand) }))]) : [])
      .map(p => ({ ...p, o: p.q, q: typed[p.q] || p.q, typed: !!typed[p.q] }));
    // the item of a lot/set you pressed Look up on (forgotten if no piece has that name anymore)
    const focus = d.kind && rec.focus && pieces.some(x => x.q === rec.focus.name || x.o === (rec.focus.orig || rec.focus.name)) ? rec.focus : null;
    const name = focus ? (pieces.find(x => x.o === (focus.orig || focus.name)) || {}).q || focus.name : rec.name || guessName(info);
    // a lot/set as a whole isn't one product: its title's saved prices (from older versions, or a typed search) aren't shown as its retail
    const vintage = isVintage(info.title, info.desc);
    const it = asListed(d.kind && !focus ? null : findItem(name), vintage);
    const placeholder = isPlaceholder(info.price, d);
    const lensBusy = !!jobs['lens|' + info.id];
    const key = [info.id, info.title, info.price, info.desc.length, focus ? name : '', JSON.stringify(typed), queue.length, info.img || '', dataVer, JSON.stringify(Object.keys(jobs)), JSON.stringify(jobErr), bookQueue.length, info.pinned ? 1 : 0, info.reading ? 1 : 0, info.failed ? 1 : 0].join('|');
    if (ui.panel && ui.forId === info.id) {
      if (ui.key === key) return;
      const ae = document.activeElement;
      if (ui.typing || (ae && ui.panel.contains(ae) && ae.tagName === 'INPUT')) return;   // redraw after you leave the box
    }
    const minimized = info.pinned && ui.forId !== info.id ? false : ui.panel ? ui.panel.classList.contains('min') : get(K.minimized, false);
    if (ui.panel) ui.panel.remove();

    // compare the asking price with the retail and used prices
    let compare = '';
    const ask = focus ? focus.price : placeholder ? null : info.price;   // what's compared with store prices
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
      (!focus && firstP != null && ask != null && firstP !== ask ? ` at ${money(firstP)} → now ${money(ask)} <span class="${ask < firstP ? 'good' : 'bad'}">(${ask < firstP ? '▼' : '▲'} ${money(Math.abs(firstP - ask))})</span>` : '') +
      '</div>' : '';
    const boxValue = it && it.retail ? it.retail : it && it.autoUsed ? it.autoUsed : '';
    const extraPrices = d.kind === 'lot' ? [] : d.prices.filter(x => !(x.value === info.price && /^(mentioned|asking|price|firm|obo|or best offer)?$/i.test(x.label.trim())));
    // lot / set: every item with its price, what it sells for (once looked up), and Look up buttons
    let itemsBlock = '';
    if (d.kind) {
      const valueOf = x => x && (x.autoUsed || x.retail) || null;
      let sumUsed = 0, sumNew = 0, nUsed = 0, nNew = 0, nAvail = 0;
      const rows = pieces.map(({ i, n, q, o, typed: mine }) => {
        const known = !i.sold && !i.misc ? asListed(findItem(q), vintage) : null;
        const working = !i.sold && !i.misc && ['Best Buy', ...TAB_KEYS].some(k => busy(k, q) || queued(k, q));
        if (!i.sold && !i.misc) {
          nAvail++;
          if (known && known.autoUsed) { sumUsed += known.autoUsed; nUsed++; }
          if (known && known.retail) { sumNew += known.retail; nNew++; }
        }
        const vs = i.price != null && valueOf(known) ? ` · ${pct(i.price, valueOf(known))}%` : '';
        const kn = known && (known.autoUsed || known.retail) ? [known.autoUsed ? `used ~${money(known.autoUsed)}` : '', known.retail ? `new ${money(known.retail)}` : ''].filter(Boolean).join(' · ') + vs : '';
        const none = !kn && !working && known && known.found && Object.keys(known.found).length
          ? `no clear match at ${Object.keys(known.found).length === 1 ? Object.keys(known.found)[0] : 'the stores'} · press Look up, then type a better name in the Item box` : '';
        const on = focus && name === q;
        return `<li class="${i.sold ? 'sold' : ''}${on ? ' on' : ''}"><span class="nm">${esc(i.main ? q + ' (main item)' : i.name)}${i.note ? ` <span class="muted">(${esc(i.note)})</span>` : ''}` +
          `${mine ? `<br><span class="muted">searched as “${esc(q)}” (your name)</span>` : d.kind === 'set' && q !== cleanName(i.name) && !i.main && !i.misc ? `<br><span class="muted">searched as “${esc(q)}”</span>` : ''}` +
          `${!mine && lensNote(i.name) ? `<br><span class="muted">${esc(lensNote(i.name))}</span>` : ''}` +
          `${kn ? `<br><span class="muted">${kn}</span>` : working ? '<br><span class="muted">looking up…</span>' : none ? `<br><span class="muted">${none}</span>` : ''}</span>` +
          (i.price != null ? `<b class="pr">${money(i.price)}${i.each ? '<small> ea</small>' : ''}</b>` : '') +
          (i.sold ? `<span class="muted sd">${i.pending ? 'pending' : 'sold'}</span>` : i.misc ? '' : working ? '<span class="sd"><span class="spin"></span></span>'
            : `<button type="button" class="use" data-act="focus" data-q="${esc(q)}" data-o="${esc(o)}" data-p="${i.price != null ? i.price : ''}" title="Look this up at the stores">${on ? 'Showing' : 'Look up'}</button>`) + '</li>';
      }).join('');
      const avail = d.items.filter(i => !i.sold);
      const head = d.kind === 'lot'
        ? `${avail.length} available${d.items.length - avail.length ? ` · ${d.items.length - avail.length} sold` : ''} · ${money(avail.filter(i => !i.misc).reduce((a, i) => a + i.price, 0))} for one of each`
        : `${pieces.length} pieces for ${esc(info.priceText || money(info.price))}${pieces.some(p => p.i.misc) ? ` · ${pieces.filter(p => p.i.misc).length} without a brand/model aren't looked up` : ''}`;
      let sum = '';
      if (nUsed || nNew) {
        const parts = [nUsed ? `used ~<b>${money(sumUsed)}</b>${nUsed < nAvail ? ` <span class="muted">(${nUsed} of ${nAvail})</span>` : ''}` : '',
          nNew ? `new ~<b>${money(sumNew)}</b>${nNew < nAvail ? ` <span class="muted">(${nNew} of ${nAvail})</span>` : ''}` : ''].filter(Boolean).join(' · ');
        sum = `<div style="margin-top:4px">Adds up to: ${parts}</div>`;
        if (vintage && pieces.some(x => { const k = findItem(x.q); return k && k.retail && /^auto/.test(k.src || ''); }))
          sum += `<div class="muted">Vintage listing: compared with used prices only. New prices are for today's versions, which are different products.</div>`;
        if (d.kind === 'set' && info.price > 0 && nUsed) {
          const r = info.price / sumUsed;
          sum += `<div class="${r <= 0.85 ? 'good' : r >= 1.15 ? 'bad' : ''}">Asking ${money(info.price)} is <b>${pct(info.price, sumUsed)}%</b> of the pieces' used value${nUsed < nAvail ? ' found so far' : ''}</div>`;
        }
      }
      itemsBlock = `<div><label>${d.kind === 'set' ? 'Pieces in this set' : 'Items in this listing'}</label>
        <div class="row"><span class="muted" style="flex:1">${head}</span><button type="button" class="g" data-act="lookall" title="Search every item (used and new). Store tabs open a few at a time.">Look up all</button></div>
        <ul class="items">${rows}</ul>${d.extras && d.extras.length ? `<div class="muted" style="margin-top:3px">Also included, not priced: ${esc(d.extras.slice(0, 8).map(x => short(x, 40)).join(' · '))}${d.extras.length > 8 ? ` · and ${d.extras.length - 8} more` : ''}</div>` : ''}${sum}</div>`;
    }
    const autoLensOn = get(K.autoLens, false);
    // book listings: which books, and their list prices
    const isBook = isBookListing(info);
    const booksBlock = isBook ? booksBlockHtml(info) : '';
    if (isBook && booksFor(info).list.length) itemsBlock = '';            // the books list already shows each one (and sold ones)

    const p = document.createElement('div');
    p.id = 'fbm-panel';
    if (minimized) p.classList.add('min');
    p.innerHTML = `
      <div class="h" data-act="toggle"><span>${info.pinned ? esc(short(info.title, 36)) : 'Price helper'} <small class="muted" style="font-weight:400">v${esc(VERSION)}</small></span>
        <small class="muted">${it && it.retail ? 'Retail ' + money(it.retail) : 'tap to ' + (minimized ? 'open' : 'hide')}</small></div>
      <div class="b">
        <div>
          <label>Asking${focus ? ` · ${focus.price != null ? 'one item from the list' : 'one piece of the set'}` : ''}</label>
          ${focus ? `<div class="big">${focus.price != null ? money(focus.price) + ' ' : ''}<span class="muted" style="font-weight:400">${esc(short(name, 44))}</span></div>
            <div class="row"><span class="muted" style="flex:1">Whole listing: ${esc(info.priceText || money(info.price))}</span><button type="button" class="g" data-act="unfocus">Whole listing</button></div>` : ''}
          <div class="big"${focus ? ' style="display:none"' : ''}>${info.price == null ? '?' : info.price === 0 ? 'Free' : esc(info.priceText || money(info.price))}
            ${placeholder ? '<span class="muted" style="font-weight:400" title="The real prices are in the description">placeholder price</span>' : ''}
            ${info.oldPrice ? `<span class="muted" style="text-decoration:line-through;font-weight:400">${money(info.oldPrice)}</span>` : ''}
            ${d.wasPrice && !info.oldPrice ? `<span class="muted" style="font-weight:400">(was ${money(d.wasPrice)})</span>` : ''}</div>
          ${info.cond ? `<div class="muted">${esc(info.cond)}</div>` : ''}
          ${history}
        </div>
        ${d.tags.length ? `<div>${d.tags.map(t => `<span class="tag ${t.tone}" data-fbmtip="${esc(tagTipHtml(t, d))}">${esc(t.label)}</span>`).join('')}</div>` : ''}
        ${booksBlock}
        ${itemsBlock}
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
            : `<div class="muted">${info.reading || pendingFor(info.id, name) ? 'Finding prices…' : d.kind ? 'This listing is several things: see the list above, and use Look up / Look up all there.' : generic ? 'This listing is several things, so it isn’t searched as one product. Type one item into the Item box to look it up.' : 'No retail price yet. Press ↻ Recheck all to search the stores.'}</div>${compare}`}
          ${stepsHtml(it, name, info)}
          ${it && it.autoRetail && it.retail && it.autoRetail !== it.retail ? `<div class="row" style="margin-top:4px"><span class="muted" style="flex:1">Store average: <b>${money(it.autoRetail)}</b></span><button type="button" class="g" id="fbm-useavg" data-act="useavg">Use average</button></div>` : ''}
          ${it && !it.retail && it.autoUsed ? `<div class="muted">${it.newToday ? `Vintage listing: the new price (${money(it.newToday)}) is for today's version, so the box has the eBay used average.` : 'No new price found, so the box has the eBay used average.'} Press ✓ Confirm to keep it.</div>` : ''}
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
            <button type="button" class="g" id="fbm-refresh" data-act="recheck" title="${d.kind && !focus ? 'Look up every piece of this listing (same as Look up all)' : (autoLensOn ? 'Identify with Google Lens, then search' : 'Search') + ' Best Buy, Google Shopping, Walmart, Amazon and eBay again (they open briefly in background tabs)'}">↻ Recheck all</button>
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
      if (focus) {                                     // one piece of a lot/set: rename just that piece and search it
        listings = get(K.listings, listings);
        const r = listingRec(info.id, info.title), o = focus.orig || focus.name;
        for (const k of ['Best Buy', ...TAB_KEYS]) if (busy(k, name)) jobEnd(jk(k, name));       // stop the search for the old name
        r.pieceNames = r.pieceNames || {};
        if (v && v !== o) r.pieceNames[o] = v; else delete r.pieceNames[o];
        r.focus = Object.assign({}, focus, { name: v || o, orig: o });
        saveListings();
        ui.typing = false;
        bestBuy(v || o, info.region, true);
        searchStores(v || o, info.region, keysFor(v || o, info.region));
        schedule();
        return;
      }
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
        case 'recheck':
          if (d.kind && !focus) { const lb = p.querySelector('[data-act="lookall"]'); if (lb) lb.click(); }     // a lot/set: look up its pieces
          else checkAll(info.id, curName(), focus ? null : info.img, info.region);
          break;
        case 'focus': {                                  // look up one item of the lot/set
          const q = b.dataset.q;
          if (!q) break;
          listings = get(K.listings, listings);
          const r = listingRec(info.id, info.title);
          r.focus = { name: q, orig: b.dataset.o || q, price: b.dataset.p !== '' ? parseFloat(b.dataset.p) : null };
          saveListings();
          bestBuy(q, info.region, true);
          searchStores(q, info.region, keysFor(q, info.region));
          schedule();
          break;
        }
        case 'unfocus': {
          listings = get(K.listings, listings);
          if (listings[info.id]) { delete listings[info.id].focus; saveListings(); }
          schedule();
          break;
        }
        case 'lookall': {                                // every item: Best Buy now, eBay + Google Shopping a few tabs at a time
          for (const { i, q } of pieces) {
            if (i.sold || i.misc) continue;
            bestBuy(q, info.region);
            queueSearch(q, info.region, ['eBay', 'Shopping']);
          }
          schedule();
          break;
        }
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
        case 'findbooks': findBooks(info, true); break;
        case 'autobooks': set(K.autoBooks, !get(K.autoBooks, true)); changed(); break;
      }
    });

    // Best Buy is cheap (no tab), so it runs as soon as a listing is shown, unless Lens is about to rename it
    if (!isCheckTab(info.id) && !lensBusy && !info.reading && ((!d.kind && !generic) || focus)) bestBuy(name, info.region);   // lots/sets: per item
    if (isBook && !info.reading && !info.failed) autoBooks(info);
  }

  // ---------- badges + 💲 Check on listing cards (from saved data only) ----------
  const OUR_TEXT = /^(Lot \d+|Set \d+|\d+ sold|Separately|💲 Check|\d\/5 .*|✓ .*|✕ .*|Retail \$.*|Used ~.*|No trades|Trades OK|Firm|Offers OK|No lowballs|Sealed|Open box|No box|Box|Issues|As is|Bundle|Pickup only|Delivers|Pending\?)$/;
  function cardInfo(a) {
    const strip = a.querySelector(':scope > .fbm-strip');
    const ours = new Set(strip ? textLines(strip) : []);
    const L = textLines(a).filter(s => !OUR_TEXT.test(s) && !ours.has(s));
    const priceLine = L.find(s => PRICE_LINE.test(s));
    const rest = L.filter(s => !PRICE_LINE.test(s) && !/^(just listed|sponsored|partner listing|free shipping|ships to you|shipping|new|·)$/i.test(s));
    return { title: rest[0] || null, priceText: priceLine || null,
      price: priceLine ? (/^(free|gratuit)$/i.test(priceLine) ? 0 : num(priceLine)) : null };
  }
  // The element around the card's main photo (the biggest picture in the card)
  function photoBox(a) {
    let best = null, area = 0;
    for (const im of a.querySelectorAll('img')) {
      const r = im.getBoundingClientRect();
      if (r.width * r.height > area) { area = r.width * r.height; best = im; }
    }
    if (!best || area < 40 * 40) return a;
    let box = best.parentElement;
    // climb to the wrapper that's the same size as the photo (Facebook nests a few)
    while (box && box !== a && box.parentElement && box.parentElement !== a) {
      const r = box.parentElement.getBoundingClientRect(), ir = best.getBoundingClientRect();
      if (Math.abs(r.width - ir.width) > 4 || Math.abs(r.height - ir.height) > 4) break;
      box = box.parentElement;
    }
    return box || a;
  }
  function decorateCards() {
    const openId = itemIdOf(location.pathname);
    for (const a of document.querySelectorAll('a[href*="/marketplace/item/"]')) {
      if (ui.panel && ui.panel.contains(a)) continue;
      const id = itemIdOf(a.getAttribute('href'));
      if (!id) continue;

      // the Check button sits in the top-right corner of the card's photo (the link itself isn't always a box)
      const host = photoBox(a);
      const old = a.querySelector('.fbm-check');
      if (old && old.parentElement !== host) old.remove();               // photo was swapped or moved: re-attach
      if (id !== openId && host && !host.querySelector(':scope > .fbm-check')) {
        a.classList.add('fbm-card');
        if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'fbm-check'; btn.textContent = '💲 Check';
        btn.title = 'Read this listing in a background tab and look up its prices, without opening it here';
        ownClick(btn, () => startCheck(id, btn, a));
        host.appendChild(btn);
        if (checks[id]) checks[id].btn = btn;                             // keep showing progress on the new button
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
      const it = name ? asListed(findItem(name), isVintage(rec ? rec.title : ci.title, rec && rec.desc)) : null;
      const price = ci.price != null ? ci.price : lastPrice(rec);
      const bits = [];
      if (rec) {
        bits.push('✓ Checked');
        const fp = rec.prices && rec.prices.length ? rec.prices[0].p : null;
        if (fp != null && price != null && price < fp) bits.push(`▼ from ${money(fp)}`);
      }
      const cd = rec && (rec.desc || rec.title) ? readDescription(rec.desc || '', rec.title) : null;
      const bk = rec && isBookListing({ title: rec.title, category: rec.category }) ? booksFor({ id, title: rec.title, desc: rec.desc || '' }) : null;
      if (bk && bk.list.length) {
        const av = bk.list.filter(x => !x.sold), rg = rec.region || 'ca';
        const nb = av.reduce((a2, x) => a2 + (x.copies || 1), 0);
        const known = av.filter(x => localBookPrice(bookPriceOf(x.series), rg));
        const total = known.reduce((a2, x) => a2 + localBookPrice(bookPriceOf(x.series), rg) * (x.copies || 1), 0);
        const asks = bookAsks(rec.desc);
        const own = av.filter(x => x.ask != null || asks.each != null);
        const all = bookAllAsk(asks, nb, own.reduce((a2, x) => a2 + (x.ask != null ? x.ask : asks.each) * (x.copies || 1), 0), own.reduce((a2, x) => a2 + (x.copies || 1), 0), price);
        bits.push(`${nb} book${nb === 1 ? '' : 's'}` + (known.length === av.length && total ? ` · new ${rg === 'us' ? 'US$' : 'C$'}${Math.round(total)}` + (all ? ` · ${pct(all, total)}%` : '') : ''));
      } else if (cd && cd.kind === 'lot') {
        const sold = cd.items.filter(i => i.sold).length;
        bits.push(`Lot of ${cd.items.length}` + (sold ? ` · ${sold} sold` : ''));
      } else if (cd && cd.kind === 'set') bits.push(`Set of ${cd.count || cd.items.length}`);
      else if (cd && isPlaceholder(price, cd)) bits.push('see prices inside');
      else if (it && it.retail) bits.push(`Retail ${money(it.retail)}` + (price > 0 ? ` · ${pct(price, it.retail)}%` : ''));
      else if (it && it.autoUsed) bits.push(`Used ~${money(it.autoUsed)}` + (price > 0 ? ` · ${pct(price, it.autoUsed)}%` : ''));
      const b = strip.querySelector('.fbm-badge');
      b.className = 'fbm-badge' + (rec ? ' seen' : '');
      b.textContent = bits.join(' · ');
      b.title = (rec ? 'Click for price details. ' : '') + (it ? `Saved prices for “${it.name}”` : '');
      // the seller's terms (from the saved description), most important first
      const ORDER = ['Pending / sold?', 'Issues mentioned', 'Sold as is', 'No trades', 'Open to trades', 'Firm price', 'No lowballs',
        'Open to offers', 'Open to offers · no lowballs', 'Sealed / unopened', 'Open box', 'No box', 'Original box', 'Bundle', 'Pickup only', 'Can deliver / ship'];
      const dd = cd;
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
        finishBtn(c.btn, 'err', '✕ Couldn’t read listing');
        changed();
        return;
      }
      listings = get(K.listings, listings);
      const r = listings[id] || {};
      const rd = readDescription(r.desc || '', r.title);
      if (rd.kind || GENERIC_TITLE.test(r.title || '')) {                                   // a lot or set: show its items; they're looked up from the panel
        pin(id);
        const sold = rd.items.filter(i => i.sold).length;
        finishBtn(c.btn, 'ok', rd.kind === 'lot' ? `5/5 ✓ Lot of ${rd.items.length}` + (sold ? ` · ${sold} sold` : '') : rd.kind === 'set' ? `5/5 ✓ Set of ${rd.count}` : '5/5 ✓ Several items');
        return;
      }
      setStep(c.btn, 'retail');
      checkAll(id, r.name || cleanName(r.title || ''), r.img, r.region || get(K.region, 'ca'));
      pin(id);
      const t0 = Date.now();
      const watch = () => {
        const nm = (listings[id] && listings[id].name) || r.name || cleanName(r.title || '');
        if (jobs['lens|' + id]) {
          setStep(c.btn, 'retail', '4/5 Identifying with Google Lens…', 75);
        } else {
          const left = pendingFor(id, nm), total = 1 + keysFor(nm, r.region || get(K.region, 'ca'), `${r.title || ''} ${(r.desc || '').slice(0, 400)}`).length;
          if (left) setStep(c.btn, 'retail', `4/5 Checking stores… (${total - left}/${total} done)`, 80 + Math.round((total - left) / total * 16));
          else if (Date.now() - t0 > 1500) {
            const it = asListed(findItem(nm), isVintage(r.title, r.desc)), lp = lastPrice(listings[id]);
            finishBtn(c.btn, 'ok', it && it.retail ? `5/5 ✓ Retail ${money(it.retail)}` + (lp > 0 ? ` · ${pct(lp, it.retail)}%` : '')
              : it && it.autoUsed ? `5/5 ✓ Used ~${money(it.autoUsed)}` : '5/5 ✓ Checked (no prices found)');
            return;
          }
        }
        if (Date.now() - t0 < 90000) setTimeout(watch, 400); else finishBtn(c.btn, 'ok', '5/5 ✓ Checked');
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
    listen(K.bookLensResult, onBookLensResult);
    listen(K.bookResult, onBookResult);
    listen(K.books, (v, remote) => { if (remote) { books = v || {}; changed(); } });
    listen(K.autoBooks, () => changed());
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
    } else if (site === 'CC') {
      // Canada Computers: product tiles with a title and a price (and a crossed-out regular price when on sale)
      for (const c of document.querySelectorAll('.product-miniature, .js-product-miniature')) {
        const t = (c.querySelector('.product-title a, .product-title') || {}).textContent;
        const cur = num((c.querySelector('.price') || {}).textContent);
        const reg = num((c.querySelector('.regular-price') || {}).textContent);
        if (t && (cur || reg)) out.push({ title: t.trim(), price: reg && reg > (cur || 0) ? reg : cur });
      }
    } else if (site === 'Newegg') {
      // Newegg: new layout (.goods-container) and the older one (.item-cell); sponsored tiles skipped
      for (const c of document.querySelectorAll('.goods-container, .item-cell, .item-container')) {
        if (/^\s*(?:sponsored|ad)\b/i.test((c.innerText || '').slice(0, 30))) continue;
        const t = (c.querySelector('.goods-title, .item-title') || {}).textContent;
        const cur = num((c.querySelector('.goods-price-current, .price-current') || {}).textContent);
        const was = num((c.querySelector('.goods-price-was, .price-was-data, .price-was') || {}).textContent);
        if (t && (cur || was)) out.push({ title: t.trim(), price: was && was > (cur || 0) ? was : cur });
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
    const q = u.searchParams.get('q') || u.searchParams.get('k') || u.searchParams.get('_nkw') || u.searchParams.get('field-keywords') ||
      u.searchParams.get('s') || u.searchParams.get('d');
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
      const extra = site === 'eBay' ? { kind: u.searchParams.get('LH_Sold') === '1' ? 'sold' : 'listed' } : got.usedOnly ? { usedOnly: true } : null;
      set(K.result(site), { site, name: lk.name, list: got.map(x => ({ title: short(x.title, 90), price: x.price })), url: location.href, extra, t: Date.now() });
      toast(got.length
        ? `<b>Price helper:</b> sent ${got.length} ${esc(SRC[site].label)} price${got.length > 1 ? 's' : ''} for <b>${esc(lk.name)}</b> (avg ${money(avg(got.map(x => x.price)))}) to the Marketplace panel.<br><span style="color:#b0b3b8">You can close this tab.</span>`
        : got.usedOnly ? `<b>Price helper:</b> ${esc(SRC[site].label)} only has used ones of <b>${esc(lk.name)}</b>, so it probably isn't sold new anymore.<br><span style="color:#b0b3b8">You can close this tab.</span>`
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

  // ---------- books: Lens's list of the books in a photo, and a series' list price from a web search ----------
  function googleMain() {
    let q = '';
    try { q = new URL(location.href).searchParams.get('q') || ''; } catch (e) {}
    if (q === BOOK_LENS_Q) return bookLensMain();
    const lk = get(K.lookups, {})[normQ(q)];
    if (lk && lk.kind === 'book' && Date.now() - lk.t < LIMIT.lookupMs) return bookPriceMain(lk);
    lensMain();
  }
  // Lens's list of books, in either layout Google uses:
  //   "Hell's Paradise: Jigokuraku – Volume 1", "Fire Punch, Vol. 1 | Book by…"   (title and volume on one line)
  //   "One Piece" / "Vol. 101" / "Vol. 100" …                                    (a series, then its volumes under it)
  //   "Bleach" / "3-in-1 Edition: Volumes 1-2-3"                                (an omnibus: one book holding volumes 1–3)
  const NOT_HEADING = /\b(?:there (?:are|is)|here (?:is|are)|listed|below|above|would you|photo|image|picture|stack(?:ed)?|shown|total|from (?:top|left)|includes?|row)\b/i;
  function parseBookLines(lines) {
    const out = [], seen = new Set();
    let cur = null;                                  // the series the next "Vol. 3" lines belong to
    const push = (series, vol, note) => {
      const k = seriesKey(series) + '|' + vol;
      if (seen.has(k)) return;
      seen.add(k);
      out.push(note ? { series, vol, note } : { series, vol });
    };
    for (let x of lines) {
      x = String(x).replace(/\s+/g, ' ').trim().replace(/^\s*(?:\d+[.)]|[-•*·])\s+/, '');
      if (x.length < 2 || x.length > 180) continue;
      const m = x.match(VOL_RE);
      if (m) {
        const om = x.match(/\b(\d)\s*-?\s*in\s*-?\s*1\b/i);
        let series = tidySeries(x.slice(0, m.index).replace(/\s*\|.*$/, '').replace(/\b\d\s*-?\s*in\s*-?\s*1\b.*$/i, ''));
        if (series.length < 2 || NOT_HEADING.test(series)) series = cur;
        if (!series) continue;
        // just the numbers right after "Vol." ("1-2-3", "0–8, 10–15"), not a year further on
        const listStr = (x.slice(m.index + m[0].length - m[1].length).match(/^[\d\s,&+–—\-#]+/) || [m[1]])[0];
        const vols = volList(listStr);
        if (!vols.length) continue;
        if (om) {                                    // one omnibus book: "Bleach (3-in-1 Edition) Vol. 1" = volumes 1–3
          const k = +om[1], first = Math.min(...vols);
          push(`${series} (${k}-in-1 Edition)`, Math.floor((first - 1) / k) + 1, `volumes ${volRanges(vols)}`);
          continue;
        }
        for (const v of vols) if (v <= 300) push(series, v);
        continue;
      }
      // a heading on its own: a short title, not a sentence
      if (x.split(/\s+/).length <= 8 && /[a-z]/i.test(x) && !/[.?!]$/.test(x) && !NOT_HEADING.test(x)) cur = tidySeries(x.replace(/:$/, '')) || cur;
    }
    return out;
  }
  function readBookLens(final) {
    const L = textLines(document.body);
    const at = L.findIndex(x => /^AI Overview$/i.test(x));
    if (at >= 0) {
      const end = L.findIndex((x, i) => i > at && /^(Visual matches|AI can make mistakes|Exact matches|Products|Related searches|People also|Try without)/i.test(x));
      const lines = L.slice(at + 1, end > 0 ? end : at + 60);
      const list = parseBookLines(lines);
      if (list.length) return { list, how: 'photo', text: lines.join(' · ') };
    }
    if (!final) return { list: [] };
    // no AI overview: the visual matches' titles, if one book turns up more than once
    const titles = [...document.querySelectorAll('a[href^="http"]')].map(a => (a.getAttribute('aria-label') || a.innerText || '').replace(/\s+/g, ' ').trim()).filter(t => t.length > 8);
    const count = {};
    for (const t of titles) for (const b of parseBookLines([t])) { const k = seriesKey(b.series) + '|' + b.vol; (count[k] = count[k] || { b, n: 0 }).n++; }
    const top = Object.values(count).filter(c => c.n >= 2 && !/complete|collection|box ?set|\bset\b/i.test(c.b.series)).sort((a, b) => b.n - a.n).slice(0, 1).map(c => c.b);
    return { list: top, how: 'photo matches', text: '' };
  }
  function bookLensMain() {
    const pend = get(K.bookLens, null);
    if (!pend || Date.now() - pend.t > LIMIT.bookLensMs) return;
    if (sessionStorage.getItem('fbm_blens:' + pend.t)) return;
    let tries = 0;
    const attempt = () => {
      const r = readBookLens(tries >= 20);
      if (!r.list.length && tries++ < 20) { setTimeout(attempt, 1000); return; }     // the AI overview writes itself in
      sessionStorage.setItem('fbm_blens:' + pend.t, '1');
      set(K.bookLensResult, { id: pend.id, region: pend.region, list: r.list, how: r.how, text: r.text, t: Date.now() });
      toast(r.list.length ? `<b>Price helper:</b> found ${r.list.length} book${r.list.length === 1 ? '' : 's'}: ${esc(r.list.slice(0, 8).map(b => `${b.series} ${b.vol}`).join(', '))}${r.list.length > 8 ? '…' : ''}. Sent to the Marketplace panel.`
        : '<b>Price helper:</b> Lens couldn’t list the books in this photo.');
    };
    setTimeout(attempt, 1500);
  }
  // Google's results, one block per result (lines Google adds about missing words removed)
  function readWebResults() {
    const out = [], seen = new Set();
    for (const h of document.querySelectorAll('#search h3, #rso h3, #main h3')) {
      const b = h.closest('div.g, div.MjjYud, div[data-hveid], div[data-sokoban-container]') || h.parentElement;
      if (!b || seen.has(b)) continue;
      seen.add(b);
      const text = (b.innerText || '').replace(/^.*\b(?:Missing|Must include|Show results with|Did you mean)\b.*$/gim, '').trim();
      if (text.length < 30 || text.length > 2500) continue;
      const a = h.closest('a') || b.querySelector('a[href^="http"]');
      let host = '';
      try { host = new URL(a.href).hostname.replace(/^www\./, ''); } catch (e) {}
      out.push({ title: (h.innerText || '').trim(), text, url: a ? a.href : '', host });
    }
    return out;
  }
  // a book's list price in the results: "Regular price $19.99" (Indigo), "List Price: $14.99", "$19.99 · In stock" (a store),
  // in this exact series and volume; not eBook, used, box-set or sale prices
  const USED_HOSTS = /(?:^|\.)(?:ebay|thriftbooks|abebooks|betterworldbooks|worldofbooks|wob|etsy|facebook|kijiji|mercari|poshmark|depop|craigslist|reddit|goodreads|instagram|youtube|pinterest|wikipedia|fandom|alibris|biblio|bookoutlet|camelcamelcamel|amazon\.[a-z.]+\/gp\/offer)\./i;
  function readBookPrices(series, vol, region) {
    const sTok = tokens(series).filter(w => w.length > 2 && !/^(the|and|vol)$/.test(w));
    const volRe = vol == null ? /./ : new RegExp(String.raw`\b(?:vol(?:ume)?\.?|#|book)\s*0*${vol}\b|\(\s*0*${vol}\s*\)`, 'i');
    const SET_WORDS = /box ?set|collection|complete (?:set|series)|\d+\s*books? set|bundle/i;
    const setOk = SET_WORDS.test(series);      // "Sneeze: Naoki Urasawa Story Collection" is one book
    const cands = [];
    for (const b of readWebResults()) {
      const tks = new Set(tokens(b.text));
      if (sTok.length && sTok.filter(w => tks.has(w)).length < Math.ceil(sTok.length * 0.6)) continue;
      if (!volRe.test(b.text)) continue;
      const omni = /\d-in-1|omnibus/i.test(series);
      if ((!setOk && SET_WORDS.test(b.title)) || (!omni && /\bvol(?:ume)?s?\.?\s*\d+\s*[-–]\s*\d+|omnibus|\d-in-1/i.test(b.title))) continue;
      const usedHost = USED_HOSTS.test(b.host + '.');
      const caHost = /\.ca$/i.test(b.host) || /\/en[-_]ca\b|\/fr[-_]ca\b/i.test(b.url);
      for (const m of b.text.matchAll(/(US\s?\$|C\s?\$|CA\s?\$|CAD\s?\$?|USD\s?\$?|CDN\s?\$?|£|€|\$)\s?(\d{1,3}\.\d{2})(\s*(?:USD|CAD|CDN|US\b))?/g)) {
        const before = b.text.slice(Math.max(0, m.index - 40), m.index), after = b.text.slice(m.index + m[0].length, m.index + m[0].length + 25);
        if (/e-?book|kindle|kobo|audio ?book|audible|digital|nook/i.test(before.slice(-24) + ' ' + after.slice(0, 10))) continue;
        if (/(?:save|off|shipping|delivery|used|pre-?owned|lowest|cheap|from|sale price|special|now|was|approx\.?)\s*:?\s*$/i.test(before)) continue;
        const listy = /(?:list|regular|retail|cover|suggested|msrp|rrp)\s*(?:price)?\s*[:.]?\s*$/i.test(before);
        if (usedHost && !listy) continue;
        const price = +m[2];
        if (price < 3 || price > 250) continue;
        const sym = (m[1] + (m[3] || '')).toUpperCase().replace(/\s/g, '');
        const chip = /^\s*·/.test(after) && /\n\s*$|^\s*$/.test(before.slice(-2));       // Google's store line: "$19.99 · In stock"
        const cur = /CAD|CDN|^C\$|^CA\$/.test(sym) ? 'C$' : /USD|^US\$|US$/.test(sym) ? 'US$' : /£/.test(sym) ? '£' : /€/.test(sym) ? '€'
          : caHost || (chip && region !== 'us') ? 'C$' : 'US$';
        const from = Math.max(0, b.text.lastIndexOf('\n', m.index) + 1, m.index - 70);
        cands.push({ price, cur, listy, host: b.host, url: b.url, text: b.text.slice(from, m.index + m[0].length + 20).replace(/\s+/g, ' ').trim() });
      }
    }
    // per currency: the price most results agree on ("list price" ones count double), the higher one on a tie (stores discount)
    const pick = cur => {
      const cs = cands.filter(c => c.cur === cur);
      if (!cs.length) return null;
      const score = c => cs.filter(o => Math.abs(o.price - c.price) < 0.01).reduce((a, o) => a + (o.listy ? 2 : 1), 0);
      const best = cs.sort((a, b) => score(b) - score(a) || b.price - a.price)[0];
      return { price: best.price, host: best.host, url: best.url, text: best.text, n: cs.filter(o => Math.abs(o.price - best.price) < 0.01).length };
    };
    const ca = pick('C$'), us = pick('US$');
    return { ca: ca && ca.price, us: us && us.price, srcCa: ca ? ca.host : '', srcUs: us ? us.host : '', nCa: ca ? ca.n : 0, nUs: us ? us.n : 0,
      text: (region === 'us' ? us || ca : ca || us || {}).text || '', url: (region === 'us' ? us || ca : ca || us || {}).url || '' };
  }
  function bookPriceMain(lk) {
    const doneKey = 'fbm_book:' + location.href;
    if (sessionStorage.getItem(doneKey)) return;
    let tries = 0;
    const attempt = () => {
      if (readWebResults().length < 3 && tries++ < 10) { setTimeout(attempt, 1000); return; }
      sessionStorage.setItem(doneKey, '1');
      const r = readBookPrices(lk.name, lk.vol, lk.region);
      set(K.bookResult, Object.assign({ series: lk.name, vol: lk.vol, t: Date.now() }, r));
      const shown = [r.ca ? 'C$' + twoDp(r.ca) : '', r.us ? 'US$' + twoDp(r.us) : ''].filter(Boolean).join(' / ');
      toast(shown ? `<b>Price helper:</b> list price of <b>${esc(lk.name)}${lk.vol != null ? ' Vol. ' + lk.vol : ''}</b>: ${shown}. Sent to the Marketplace panel.<br><span style="color:#b0b3b8">You can close this tab.</span>`
        : `<b>Price helper:</b> no list price for <b>${esc(lk.name)}</b> in these results.`);
    };
    setTimeout(attempt, 1200);
  }

  /* =====================================================================
   * 10. Start
   * =================================================================== */
  if (ROLE === 'facebook') startFacebook();
  else if (ROLE === 'lens') googleMain();
  else if (ROLE && SRC[ROLE]) storeMain(ROLE);

})();
