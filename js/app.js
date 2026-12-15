// Entry point: a tiny hash router and the read-side screens (home, cards, collections, item,
// settings). The add flows live in add.js, the camera scanner in scan.js.
//
// No framework and no build step: the app is a handful of ES modules served as-is by
// GitHub Pages. Nothing to install, nothing to compile, and "view source" is the source.
// Data lives in a Supabase project (see store.js): everyone signs in and sees only their own cards.

import * as store from './store.js';
import { lineChart, segmentedBar } from './charts.js';
import { CONDITIONS, CONDITION_LABELS, TYPE_LABELS, TYPES, itemValue, unitValue, getCard, getSets, UNSORTED, FINISH_LABELS, FINISH_SHORT, finishOf } from './pricing.js';
import { $, $$, esc, money, timeAgo, toast, busy, uid } from './util.js';
import { renderAdd, setLogoUrl } from './add.js';
import { renderScan } from './scan.js';
import { checklistFor, progress } from './sets.js';
import { game, isMtg, GAME_LABELS } from './game.js';
import { getMtgSets, largeImage } from './mtg.js';

const view = $('#view');
const TYPE_COLOR = { raw: 'var(--series-1)', graded: 'var(--series-2)', sealed: 'var(--series-3)' };

// ---------------------------------------------------------------- router

const routes = {
  '': renderHome,
  collection: renderCollection,
  col: renderCol,
  'new-collection': renderNewCollection,
  item: renderItem,
  add: renderAdd,
  scan: renderScan,
  settings: renderSettings,
};
// Which tab is highlighted for screens that aren't tabs themselves.
const TAB_OF = { col: 'collection', 'new-collection': 'collection', item: 'collection', scan: 'add' };

const routeName = () => location.hash.replace(/^#\/?/, '').split('?')[0].split('/')[0];
let cleanup = null;

function route() {
  const [name, ...params] = location.hash.replace(/^#\/?/, '').split('?')[0].split('/');
  // A screen can return a cleanup function (the scanner stops the camera with it).
  const prev = cleanup;
  cleanup = null;
  if (typeof prev === 'function') prev();
  // Nothing but the sign-in screen until someone is signed in.
  const gate = store.state.loaded && !store.signedIn() && store.state.origin !== 'cache';
  document.body.classList.toggle('signed-out', gate);
  if (gate) return renderSignIn(view);
  const fn = routes[name] || renderHome;
  const tab = routes[name] ? (TAB_OF[name] ?? name) : '';
  $$('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  view.scrollTo?.(0, 0);
  window.scrollTo(0, 0);
  const r = fn(view, ...params.map(decodeURIComponent));
  if (typeof r === 'function') cleanup = r;
}
window.addEventListener('hashchange', route);
let wasIn = null;
store.onChange(() => {
  // Signing in or out changes everything; otherwise re-render read-only screens when data
  // arrives, never yanking the user out of a form.
  const isIn = store.signedIn() || store.state.origin === 'cache';
  if (isIn !== wasIn) {
    wasIn = isIn;
    return route();
  }
  if (['', 'collection', 'item', 'col'].includes(routeName())) route();
});

// ---------------------------------------------------------------- shared bits

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
/** The big version of a card image: TCGdex "/low." -> "/high.", Scryfall "/small/" -> "/large/". */
const bigImage = (url) => largeImage(String(url || '').replace('/low.', '/high.'));

// ---------------------------------------------------------------- Pokémon / Magic switch

function gameSwitchHTML() {
  return `<div class="seg-control game-switch" role="radiogroup" aria-label="Which cards to show">
    ${Object.entries(GAME_LABELS)
      .map(([g, l]) => `<label class="seg-opt"><input type="radio" name="game" value="${g}" ${game() === g ? 'checked' : ''}><span>${l}</span></label>`)
      .join('')}
  </div>`;
}
function bindGameSwitch(root) {
  $$('input[name=game]', root).forEach((r) =>
    r.addEventListener('change', () => {
      inCol = 'all';
      query = '';
      store.switchGame(r.value);
      route();
    }),
  );
}

function subtitle(it) {
  if (it.type === 'raw') return `${it.setName || ''} · ${it.number ? '#' + it.number + ' · ' : ''}${it.condition}`;
  if (it.type === 'graded') return `${it.grader || 'PSA'} ${it.grade} · cert ${it.cert}`;
  return `${it.productType || 'Sealed'}${it.setName ? ' · ' + it.setName : ''}`;
}

function thumbAttrs(it) {
  if (it.thumb) return `data-photo="${esc(it.thumb)}"`;
  if (it.image) return `src="${esc(it.image)}"${it.type === 'sealed' ? ' class="logo"' : ''}`;
  return '';
}

function rowHTML(it) {
  const qty = Number(it.qty) > 1 ? `<span class="qty">×${it.qty}</span>` : '';
  return `<li><a href="#/item/${encodeURIComponent(it.id)}">
    <img class="row-thumb" alt="" ${thumbAttrs(it)}>
    <div class="row-main"><div class="row-title">${esc(it.name)} ${qty}</div><div class="row-sub">${esc(subtitle(it))}</div></div>
    <div class="row-value">${money(itemValue(it, store.state.prices))}</div></a></li>`;
}

function tileHTML(it) {
  const prices = store.state.prices;
  const variant = it.type === 'raw' && it.finish && it.finish !== 'normal' && it.finish !== 'holo' && it.finish !== 'nonfoil' ? ` · ${FINISH_SHORT[it.finish] || ''}` : '';
  return `<a class="tile" href="#/item/${encodeURIComponent(it.id)}">
    <div class="tile-img"><img alt="" loading="lazy" ${thumbAttrs(it)}>${Number(it.qty) > 1 ? `<span class="badge">×${it.qty}</span>` : ''}${
      it.type !== 'raw' ? `<span class="badge left">${it.type === 'graded' ? esc((it.grader || 'PSA') + ' ' + it.grade) : 'Sealed'}</span>` : ''
    }</div>
    <div class="tile-name">${esc(it.name)}</div>
    <div class="tile-sub">${esc(it.type === 'raw' ? it.condition + variant + ' · ' + (it.setName || '') : subtitle(it))}</div>
    <div class="tile-value">${money(itemValue(it, prices))}</div>
  </a>`;
}

/** Fill <img data-photo> once the (possibly private) photo has been fetched. */
function hydratePhotos(root) {
  $$('img[data-photo]', root).forEach(async (img) => {
    const url = await store.photoURL(img.dataset.photo);
    if (url) img.src = url;
  });
}

const colValue = (id) => store.summary().groups?.[id]?.total || 0;

function colRowHTML(c) {
  const n = store.itemsIn(c.id).length;
  const icon = c.kind === 'master' && c.setLogo ? `<img class="row-thumb logo" alt="" src="${esc(c.setLogo)}">` : `<span class="row-thumb col-icon" aria-hidden="true">${c.kind === 'master' ? '◎' : '▦'}</span>`;
  return `<li><a href="#/col/${encodeURIComponent(c.id)}">${icon}
    <div class="row-main"><div class="row-title">${esc(c.name)}</div>
      <div class="row-sub">${c.kind === 'master' ? `Master set · <span data-progress="${esc(c.id)}">${plural(n, 'card')}</span>` : plural(n, 'item')}${
        c.excludeFromMain ? ' · <span class="tag">left out of total</span>' : ''
      }</div></div>
    <div class="row-value">${money(colValue(c.id))}</div></a></li>`;
}

/** Master-set rows show "142/318 · 45%" once the (cached) checklist is at hand. */
function hydrateProgress(root) {
  $$('[data-progress]', root).forEach(async (span) => {
    const c = store.findCollection(span.dataset.progress);
    if (!c?.setId) return;
    try {
      const p = progress(await checklistFor(c), c, store.items());
      span.textContent = `${p.have}/${p.need} · ${Math.round(p.pct * 100)}%`;
    } catch {}
  });
}

// ---------------------------------------------------------------- home

let range = '90';

function renderHome(el) {
  if (!store.state.loaded) {
    el.innerHTML = `<div class="loading">Loading your collection…</div>`;
    return;
  }
  const items = store.items();
  const cols = store.collections();
  const excludedIds = new Set(cols.filter((c) => c.excludeFromMain).map((c) => c.id));
  const included = items.filter((i) => !excludedIds.has(i.collectionId));
  const leftOut = items.length - included.length;
  const sum = store.summary();
  const all = store.series();
  const cutoff = range === 'all' ? '' : new Date(Date.now() - Number(range) * 864e5).toISOString().slice(0, 10);
  const pts = all.filter((s) => s.date >= cutoff);

  let delta = '';
  if (pts.length > 1) {
    const first = pts[0].total;
    const diff = sum.total - first;
    const pct = first ? (diff / first) * 100 : 0;
    const up = diff >= 0;
    const since = new Date(`${pts[0].date}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    delta = `<div class="delta ${up ? 'up' : 'down'}"><span aria-hidden="true">${up ? '▲' : '▼'}</span> ${up ? '+' : '−'}${money(
      Math.abs(diff),
    )} (${pct.toFixed(1)}%) <span class="muted">since ${since}</span></div>`;
  }

  const banner = !store.canSave()
    ? `<a class="banner" href="#/settings">Sign in to start saving cards →</a>`
    : store.state.origin === 'cache'
      ? `<div class="banner warn">Offline — showing your last saved copy.</div>`
      : '';

  const colPanel = `
    <section class="panel">
      <div class="panel-head"><h2>Collections</h2><a class="chip" href="#/new-collection">+ New</a></div>
      ${
        cols.length
          ? `<ul class="rows">${cols.map(colRowHTML).join('')}</ul>`
          : `<p class="muted small">Group cards into binders, decks or master sets. Each has its own value and chart, and can be left out of the total above.</p>`
      }
    </section>`;

  const sw = gameSwitchHTML();
  if (!items.length) {
    el.innerHTML = `${banner}${sw}
      <section class="empty">
        <h1>${isMtg() ? 'No Magic cards yet' : 'Your binder is empty'}</h1>
        <p>Hold cards under the camera one after another: each is recognised, added and priced every day.${
          isMtg() ? ' This Magic portfolio is separate from your Pokémon one.' : ''
        }</p>
        <a class="btn primary" href="#/scan">Scan cards</a>
        <a class="btn" href="#/add">Other ways to add</a>
      </section>
      ${colPanel}`;
    bindGameSwitch(el);
    hydrateProgress(el);
    return;
  }

  const top = [...included].sort((a, b) => itemValue(b, store.state.prices) - itemValue(a, store.state.prices)).slice(0, 5);
  const updated = store.state.prices.updatedAt;

  el.innerHTML = `${banner}${sw}
    <section class="hero">
      <div class="label">${isMtg() ? 'Magic portfolio value' : 'Portfolio value'}</div>
      <div class="hero-value">${money(sum.total)}</div>
      ${delta}
      <div class="sub">${plural(included.length, 'item')}${leftOut ? ` · ${leftOut} left out` : ''} · prices ${updated ? 'updated ' + timeAgo(updated) : 'from when each card was added'}</div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Value over time</h2>
        <div class="chips" role="group" aria-label="Time range">
          ${[['30', '30D'], ['90', '90D'], ['365', '1Y'], ['all', 'All']]
            .map(([v, l]) => `<button class="chip ${range === v ? 'on' : ''}" data-range="${v}" aria-pressed="${range === v}">${l}</button>`)
            .join('')}
        </div>
      </div>
      <div id="totalChart"></div>
    </section>

    ${colPanel}

    <section class="panel">
      <h2>Value by type</h2>
      <div id="typeBar"></div>
      <div id="typeChart" class="mt"></div>
      <details class="table-view">
        <summary>Show as table</summary>
        <table>
          <thead><tr><th>Date</th>${TYPES.map((t) => `<th>${TYPE_LABELS[t]}</th>`).join('')}<th>Total</th></tr></thead>
          <tbody>${[...pts]
            .reverse()
            .map(
              (s) =>
                `<tr><td>${s.date}${s.live ? ' (now)' : ''}</td>${TYPES.map((t) => `<td>${money(s.byType?.[t])}</td>`).join('')}<td><b>${money(s.total)}</b></td></tr>`,
            )
            .join('')}</tbody>
        </table>
      </details>
    </section>

    <section class="panel">
      <h2>Most valuable</h2>
      <ul class="rows">${top.map(rowHTML).join('')}</ul>
      <a class="link-more" href="#/collection">See all ${items.length} →</a>
    </section>`;

  bindGameSwitch(el);
  $$('[data-range]', el).forEach((b) =>
    b.addEventListener('click', () => {
      range = b.dataset.range;
      renderHome(el);
    }),
  );
  lineChart($('#totalChart', el), {
    label: 'Portfolio value over time',
    series: [{ name: 'Total', color: 'var(--series-1)', points: pts.map((s) => ({ date: s.date, value: s.total })) }],
  });
  segmentedBar(
    $('#typeBar', el),
    TYPES.map((t) => ({ name: TYPE_LABELS[t], value: sum.byType[t] || 0, color: TYPE_COLOR[t] })),
  );
  const used = TYPES.filter((t) => pts.some((s) => s.byType?.[t]));
  if (used.length > 1) {
    lineChart($('#typeChart', el), {
      label: 'Value by type over time',
      height: 180,
      series: used.map((t) => ({
        name: TYPE_LABELS[t],
        color: TYPE_COLOR[t],
        points: pts.map((s) => ({ date: s.date, value: s.byType?.[t] || 0 })),
      })),
    });
  }
  hydratePhotos(el);
  hydrateProgress(el);
}

// ---------------------------------------------------------------- cards (everything)

let filter = 'all';
let sort = 'value';
let query = '';
let inCol = 'all';

function sortItems(list) {
  const prices = store.state.prices;
  return list.sort((a, b) =>
    sort === 'value'
      ? itemValue(b, prices) - itemValue(a, prices)
      : sort === 'name'
        ? a.name.localeCompare(b.name)
        : String(b.addedAt).localeCompare(String(a.addedAt)),
  );
}

function renderCollection(el) {
  if (!store.state.loaded) {
    el.innerHTML = `<div class="loading">Loading…</div>`;
    return;
  }
  const prices = store.state.prices;
  const cols = store.collections();
  if (inCol !== 'all' && inCol !== UNSORTED && !store.findCollection(inCol)) inCol = 'all';
  let list = (inCol === 'all' ? store.items() : store.itemsIn(inCol)).filter((i) => filter === 'all' || i.type === filter);
  if (query) {
    const q = query.toLowerCase();
    list = list.filter((i) => `${i.name} ${i.setName || ''} ${i.cert || ''}`.toLowerCase().includes(q));
  }
  sortItems(list);
  const total = list.reduce((s, i) => s + itemValue(i, prices), 0);

  el.innerHTML = `${gameSwitchHTML()}
    <header class="page-head"><h1>${isMtg() ? 'Magic cards' : 'Cards'}</h1><span class="muted">${list.length} · ${money(total)}</span></header>
    <div class="col-strip" role="list" aria-label="Collections">
      ${cols
        .map(
          (c) => `<a role="listitem" class="col-card" href="#/col/${encodeURIComponent(c.id)}">
            <b>${esc(c.name)}</b><span>${money(colValue(c.id))}</span>
            <span class="tags">${c.kind === 'master' ? '<span class="tag">Master set</span>' : ''}${c.excludeFromMain ? '<span class="tag">Left out</span>' : ''}</span>
          </a>`,
        )
        .join('')}
      <a role="listitem" class="col-card new" href="#/new-collection"><b>+ New collection</b><span class="muted small">binder, deck, master set…</span></a>
    </div>
    <div class="toolbar">
      <div class="chips" role="group" aria-label="Filter by type">
        ${['all', ...TYPES]
          .map((t) => `<button class="chip ${filter === t ? 'on' : ''}" data-filter="${t}" aria-pressed="${filter === t}">${t === 'all' ? 'All' : TYPE_LABELS[t]}</button>`)
          .join('')}
      </div>
      <div class="toolbar-row">
        <input type="search" id="q" placeholder="Search" value="${esc(query)}" aria-label="Search cards">
        ${
          cols.length
            ? `<select id="inCol" aria-label="Collection">
                <option value="all">Everywhere</option>
                <option value="${UNSORTED}" ${inCol === UNSORTED ? 'selected' : ''}>Not in a collection</option>
                ${cols.map((c) => `<option value="${esc(c.id)}" ${inCol === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
              </select>`
            : ''
        }
        <select id="sort" aria-label="Sort">
          <option value="value" ${sort === 'value' ? 'selected' : ''}>Value</option>
          <option value="recent" ${sort === 'recent' ? 'selected' : ''}>Recent</option>
          <option value="name" ${sort === 'name' ? 'selected' : ''}>Name</option>
        </select>
      </div>
    </div>
    ${
      list.length
        ? `<div class="grid">${list.map(tileHTML).join('')}</div>`
        : `<p class="muted center">Nothing here yet. <a href="#/scan">Scan some cards</a>.</p>`
    }`;

  bindGameSwitch(el);
  $$('[data-filter]', el).forEach((b) =>
    b.addEventListener('click', () => {
      filter = b.dataset.filter;
      renderCollection(el);
    }),
  );
  $('#sort', el).addEventListener('change', (e) => {
    sort = e.target.value;
    renderCollection(el);
  });
  $('#inCol', el)?.addEventListener('change', (e) => {
    inCol = e.target.value;
    renderCollection(el);
  });
  $('#q', el).addEventListener('input', (e) => {
    query = e.target.value;
    clearTimeout(renderCollection.t);
    renderCollection.t = setTimeout(() => {
      renderCollection(el);
      const q = $('#q', el);
      q.focus();
      q.setSelectionRange(q.value.length, q.value.length);
    }, 250);
  });
  hydratePhotos(el);
}

// ---------------------------------------------------------------- new collection

function setPicker(form, el, onPick) {
  form.set.addEventListener('input', async () => {
    const q = form.set.value.trim().toLowerCase();
    const box = $('#setList', el);
    if (q.length < 2) return (box.innerHTML = '');
    const sets = await (isMtg() ? getMtgSets() : getSets()).catch(() => []);
    const hits = sets.filter((s) => s.name.toLowerCase().includes(q) || s.id.toLowerCase() === q).slice(-12).reverse();
    box.innerHTML = hits
      .map((s, i) => `<button type="button" class="set-opt" data-i="${i}">${setLogoUrl(s) ? `<img src="${esc(setLogoUrl(s))}" alt="">` : ''}<span>${esc(s.name)} <span class="muted small">${s.cardCount?.total || ''} cards</span></span></button>`)
      .join('');
    $$('.set-opt', box).forEach((b) =>
      b.addEventListener('click', () => {
        const s = hits[b.dataset.i];
        form.set.value = s.name;
        box.innerHTML = '';
        onPick(s);
      }),
    );
  });
}

// Master-set options per game. Magic: foils, and the special versions (borderless, showcase,
// extended art, promos), which make up half of a modern set.
const MASTER_OPTIONS = {
  pokemon: [
    ['includeReverse', 'Count reverse holos', true],
    ['includeBalls', 'Count Poké Ball &amp; Master Ball patterns (sets that have them)', true],
    ['includeFirstEdition', 'Count 1st Edition (vintage sets)', false],
  ],
  mtg: [
    ['includeFoil', 'Count foils', true],
    ['includeSpecial', 'Count special versions (borderless, showcase, extended art, promos)', true],
  ],
};
const optionOn = (c, [key, , dflt]) => (dflt ? c[key] !== false : !!c[key]);

function renderNewCollection(el) {
  let set = null;
  const mtg = isMtg();
  el.innerHTML = `
    <header class="page-head"><a class="back" href="#/collection">‹ Cards</a><h1>New ${mtg ? 'Magic ' : ''}collection</h1></header>
    ${store.canSave() ? '' : `<a class="banner" href="#/settings">Sign in first so collections can be saved →</a>`}
    <form id="ncForm" class="form panel">
      <div class="seg-control" role="radiogroup" aria-label="Kind of collection">
        <label class="seg-opt"><input type="radio" name="kind" value="custom" checked><span>Custom</span></label>
        <label class="seg-opt"><input type="radio" name="kind" value="master"><span>Master set</span></label>
      </div>
      <p class="hint" id="kindHint"></p>
      <div id="masterFields" hidden>
        <label>Set<input name="set" autocomplete="off" autocapitalize="words" placeholder="Search sets, e.g. ${mtg ? 'Bloomburrow' : 'Paldean Fates'}"></label>
        <div id="setList" class="set-list"></div>
        ${MASTER_OPTIONS[game()].map(([k, label, dflt]) => `<label class="check"><input type="checkbox" name="${k}" ${dflt ? 'checked' : ''}> ${label}</label>`).join('')}
      </div>
      <label>Name<input name="name" required autocapitalize="words" placeholder="Trade binder"></label>
      <label class="check"><input type="checkbox" name="excludeFromMain"> Leave out of main portfolio</label>
      <p class="hint">Cards in it still show their value here and in the collection; they just don’t add to the total on the Value tab.</p>
      <button class="btn primary" type="submit">Create collection</button>
    </form>`;
  const f = $('#ncForm', el);
  let nameTouched = false;
  f.name.addEventListener('input', () => (nameTouched = true));
  const syncKind = () => {
    const master = f.kind.value === 'master';
    $('#masterFields', el).hidden = !master;
    $('#kindHint', el).textContent = master
      ? mtg
        ? 'Every card of one set, non-foil and foil, special versions too if you like. Scanning only looks for cards from this set, and it shows what you’re missing.'
        : 'Every card of one set in every version (normal, holo, reverse holo, Poké Ball and Master Ball patterns). Scanning only looks for cards from this set, and it shows what you’re missing.'
      : mtg
        ? 'Any group you like: a binder, a Commander deck, cards for trade…'
        : 'Any group you like: a binder, a deck, cards for trade, one Pokémon…';
    f.name.placeholder = master ? `${mtg ? 'Bloomburrow' : 'Paldean Fates'} master set` : 'Trade binder';
  };
  syncKind();
  $$('input[name=kind]', el).forEach((r) => r.addEventListener('change', syncKind));
  setPicker(f, el, (s) => {
    set = s;
    if (!nameTouched) f.name.value = `${s.name} master set`;
  });

  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const master = f.kind.value === 'master';
    if (master && !set) return toast('Pick the set from the list.', 'error');
    const c = {
      id: uid(),
      name: f.name.value.trim(),
      kind: master ? 'master' : 'custom',
      excludeFromMain: f.excludeFromMain.checked,
      ...(master
        ? {
            setId: set.id,
            setName: set.name,
            setLogo: setLogoUrl(set),
            ...Object.fromEntries(MASTER_OPTIONS[game()].map(([k]) => [k, f[k].checked])),
          }
        : {}),
    };
    await busy(e.submitter, () => store.createCollection(c));
    toast(`Created ${c.name}`);
    location.hash = `#/col/${encodeURIComponent(c.id)}`;
  });
}

// ---------------------------------------------------------------- one collection

let chkFilter = 'missing';

function renderCol(el, id) {
  if (!store.state.loaded) {
    el.innerHTML = `<div class="loading">Loading…</div>`;
    return;
  }
  const c = store.findCollection(id);
  if (!c) {
    el.innerHTML = `<p class="center">That collection doesn’t exist any more. <a href="#/collection">Back</a></p>`;
    return;
  }
  const members = sortItems(store.itemsIn(id));
  const value = members.reduce((s, i) => s + itemValue(i, store.state.prices), 0);
  const pts = store.series(id);
  const master = c.kind === 'master';

  el.innerHTML = `
    <header class="page-head"><a class="back" href="#/collection">‹ Cards</a></header>
    <section class="hero col-hero">
      ${master && c.setLogo ? `<img class="set-logo" src="${esc(c.setLogo)}" alt="">` : ''}
      <div class="label">${esc(c.name)}</div>
      <div class="hero-value">${money(value)}</div>
      <div class="sub">${plural(members.length, master ? 'card' : 'item')}${master ? ` · master set of ${esc(c.setName)}` : ''}${
        c.excludeFromMain ? ' · <span class="tag">left out of portfolio total</span>' : ''
      }</div>
      <div class="actions">
        <a class="btn primary" href="#/scan/${encodeURIComponent(c.id)}">Scan cards</a>
        <a class="btn" href="#/add${master ? '/raw' : ''}?col=${encodeURIComponent(c.id)}">${master ? 'Search instead' : 'Add another way'}</a>
      </div>
    </section>

    ${master ? `<section class="panel" id="masterPanel"><p class="muted">Loading the checklist…</p></section>` : ''}

    ${
      pts.length
        ? `<section class="panel"><h2>Value over time</h2><div id="colChart"></div></section>`
        : ''
    }

    ${
      master
        ? ''
        : `<section class="panel"><h2>In this collection</h2>${
            members.length ? `<div class="grid">${members.map(tileHTML).join('')}</div>` : `<p class="muted">Empty so far. Scan cards straight into it, or move items here from their page.</p>`
          }</section>`
    }

    <details class="panel settings-panel">
      <summary><h2>Collection settings</h2></summary>
      <form id="colForm" class="form">
        <label>Name<input name="name" required value="${esc(c.name)}"></label>
        <label class="check"><input type="checkbox" name="excludeFromMain" ${c.excludeFromMain ? 'checked' : ''}> Leave out of main portfolio</label>
        ${
          master
            ? MASTER_OPTIONS[c.game === 'mtg' ? 'mtg' : 'pokemon']
                .map((o) => `<label class="check"><input type="checkbox" name="${o[0]}" ${optionOn(c, o) ? 'checked' : ''}> ${o[1]}</label>`)
                .join('')
            : ''
        }
        <button class="btn primary" type="submit">Save</button>
      </form>
      <form id="delForm" class="form danger-zone">
        <label class="check"><input type="checkbox" name="deleteItems"> Also delete its ${plural(members.length, 'item')} and their photos</label>
        <button class="btn danger" type="submit">Delete collection</button>
        <p class="hint">Without the tick, its items move to your main collection.</p>
      </form>
    </details>`;

  if (pts.length) {
    lineChart($('#colChart', el), { label: `${c.name} value over time`, height: 170, series: [{ name: c.name, color: 'var(--series-1)', points: pts.map((s) => ({ date: s.date, value: s.total })) }] });
  }
  hydratePhotos(el);
  if (master) renderMaster($('#masterPanel', el), c);

  $('#colForm', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const patch = { name: f.name.value.trim(), excludeFromMain: f.excludeFromMain.checked };
    if (master) Object.assign(patch, Object.fromEntries(MASTER_OPTIONS[c.game === 'mtg' ? 'mtg' : 'pokemon'].map(([k]) => [k, f[k].checked])));
    await busy(e.submitter, () => store.updateCollection(c.id, patch));
    toast('Saved');
  });
  $('#delForm', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const del = e.target.deleteItems.checked;
    const msg = del
      ? `Delete “${c.name}” and its ${plural(members.length, 'item')}, including photos? This can’t be undone from the app.`
      : `Delete “${c.name}”? Its ${plural(members.length, 'item')} move to your main collection.`;
    if (!confirm(msg)) return;
    await busy(e.submitter, () => store.deleteCollection(c.id, { deleteItems: del }), 'Deleting…');
    toast('Collection deleted');
    location.hash = '#/collection';
  });
}

async function renderMaster(panel, c) {
  let checklist;
  try {
    checklist = await checklistFor(c, (d, t) => {
      panel.innerHTML = `<p class="muted">Loading the checklist… ${d} of ${t} cards (only the first time)</p>`;
    });
  } catch (e) {
    panel.innerHTML = `<p class="error-text">Couldn’t load the set: ${esc(e.message)}</p>`;
    return;
  }
  if (!panel.isConnected) return;
  const p = progress(checklist, c, store.items());
  const missingCards = p.rows.filter((r) => r.missing.length);
  const haveCards = p.rows.filter((r) => r.missing.length < r.wanted.length);
  const shown = chkFilter === 'missing' ? missingCards : chkFilter === 'have' ? haveCards : p.rows;

  panel.innerHTML = `
    <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="${p.need}" aria-valuenow="${p.have}" aria-label="Master set progress">
      <div class="progress-fill" style="width:${(p.pct * 100).toFixed(1)}%"></div>
    </div>
    <div class="progress-text"><b>${p.have} / ${p.need}</b> versions · ${Math.round(p.pct * 100)}%
      <span class="muted">· about ${money(p.toComplete)} to complete (NM market)</span></div>
    ${p.outside.length ? `<p class="warn-text small">${plural(p.outside.length, 'card')} in here ${p.outside.length === 1 ? 'isn’t' : 'aren’t'} from ${esc(c.setName)}.</p>` : ''}
    <div class="panel-head">
      <div class="chips" role="group" aria-label="Show">
        ${[['missing', `Missing (${missingCards.length})`], ['have', `Have (${haveCards.length})`], ['all', `All (${p.rows.length})`]]
          .map(([v, l]) => `<button class="chip ${chkFilter === v ? 'on' : ''}" data-chk="${v}" aria-pressed="${chkFilter === v}">${l}</button>`)
          .join('')}
      </div>
      <button class="chip" id="copyMissing">Copy missing list</button>
    </div>
    <p class="chk-legend">${[...new Set(p.rows.flatMap((r) => r.wanted))].map((f) => `<span><i class="pill">${FINISH_SHORT[f]}</i> ${FINISH_LABELS[f]}</span>`).join('')}<span><i class="pill have">✓</i> you have it</span></p>
    <div class="checklist">${
      shown
        .map(
          (r, i) => `<button class="chk ${r.missing.length === r.wanted.length ? 'missing' : ''} ${r.missing.length ? '' : 'done'}" data-row="${p.rows.indexOf(r)}">
            <img alt="" loading="lazy" ${r.card.image ? `src="${esc(r.card.image)}"` : ''}>
            <span class="chk-num">#${esc(r.card.localId)}</span>
            <span class="chk-pills">${r.wanted.map((f) => `<i class="pill ${r.owned[f] ? 'have' : ''}" title="${FINISH_LABELS[f]}">${FINISH_SHORT[f]}</i>`).join('')}</span>
          </button>`,
        )
        .join('') || `<p class="muted">${chkFilter === 'missing' ? 'Nothing missing — master set complete! 🎉' : 'None yet.'}</p>`
    }</div>
    <dialog id="chkDialog" class="sheet"></dialog>`;

  $$('[data-chk]', panel).forEach((b) =>
    b.addEventListener('click', () => {
      chkFilter = b.dataset.chk;
      renderMaster(panel, c);
    }),
  );
  $('#copyMissing', panel).addEventListener('click', async () => {
    const lines = missingCards.map((r) => `${r.card.localId} ${r.card.name} — ${r.missing.map((f) => FINISH_LABELS[f]).join(', ')}`);
    try {
      await navigator.clipboard.writeText(`${c.setName} — missing (${p.need - p.have})\n${lines.join('\n')}`);
      toast('Missing list copied');
    } catch {
      toast('Couldn’t copy on this browser', 'error');
    }
  });
  const dialog = $('#chkDialog', panel);
  $$('.chk', panel).forEach((b) => b.addEventListener('click', () => openCard(p.rows[b.dataset.row])));

  function openCard(r) {
    const mine = store.items().filter((i) => i.collectionId === c.id && i.cardId === r.card.id);
    dialog.innerHTML = `
      <div class="sheet-head"><b>${esc(r.card.name)}</b> <span class="muted">#${esc(r.card.localId)} · ${esc(r.card.rarity || '')}</span>
        <button class="chip" data-close aria-label="Close">✕</button></div>
      <div class="sheet-body">
        <img class="sheet-img" alt="" src="${esc(bigImage(r.card.image))}">
        <ul class="rows">${r.wanted
          .map(
            (f) => `<li class="finish-row"><div class="row-main"><div class="row-title">${FINISH_LABELS[f]}</div>
              <div class="row-sub">${r.owned[f] ? `Have ${r.owned[f]}` : 'Missing'} · ${money(r.card.prices[f]?.usd || 0)} NM</div></div>
              <button class="btn small" data-add="${f}">+ Add</button></li>`,
          )
          .join('')}</ul>
        ${mine.length ? `<h3>Your copies</h3><ul class="rows">${mine.map(rowHTML).join('')}</ul>` : ''}
      </div>`;
    $('[data-close]', dialog).addEventListener('click', () => dialog.close());
    $$('[data-add]', dialog).forEach((b) =>
      b.addEventListener('click', async () => {
        const f = b.dataset.add;
        const price = r.card.prices[f];
        const item = {
          id: uid(),
          type: 'raw',
          source: c.game === 'mtg' ? 'scryfall' : 'tcgdex',
          ...(c.game === 'mtg' ? { game: 'mtg' } : {}),
          cardId: r.card.id,
          name: r.card.name,
          setId: c.setId,
          setName: c.setName,
          number: r.card.localId,
          image: r.card.image,
          variant: price?.key || f,
          variantLabel: FINISH_LABELS[f],
          finish: f,
          marketPrice: price?.usd || 0,
          condition: 'NM',
          qty: 1,
          collectionId: c.id,
        };
        await busy(b, () => store.addItem(item), '…');
        toast(`Added ${item.name} (${FINISH_LABELS[f]})`);
        dialog.close();
      }),
    );
    hydratePhotos(dialog);
    dialog.showModal();
  }
}

// ---------------------------------------------------------------- item detail

function renderItem(el, id) {
  if (!store.state.loaded) {
    el.innerHTML = `<div class="loading">Loading…</div>`;
    return;
  }
  const it = store.findItem(id);
  if (!it) {
    el.innerHTML = `<p class="center">That item isn't in your collection. <a href="#/collection">Back</a></p>`;
    return;
  }
  const prices = store.state.prices;
  const unit = unitValue(it, prices);
  const points = store
    .series()
    .filter((s) => s.items?.[it.id] != null)
    .map((s) => ({ date: s.date, value: s.items[it.id] }));
  const priceEntry = prices.cards?.[`${it.source || 'tcgdex'}:${it.cardId}`];
  const col = it.collectionId ? store.findCollection(it.collectionId) : null;

  const facts = [];
  if (it.type === 'raw') {
    facts.push(['Set', it.setName], ['Number', it.number], ['Variant', it.variantLabel || it.variant]);
    facts.push(['Condition', `${CONDITION_LABELS[it.condition]} (×${CONDITIONS[it.condition]})`]);
    facts.push(['Market (NM)', money(priceEntry?.variants?.[it.variant] ?? it.marketPrice)]);
    facts.push(['Price source', `${it.source === 'ptcg' ? 'pokemontcg.io' : it.source === 'scryfall' ? 'Scryfall' : 'TCGdex'} · TCGplayer market${priceEntry?.stale ? ' (stale)' : ''}`]);
  } else if (it.type === 'graded') {
    facts.push(['Grader', it.grader || 'PSA'], ['Grade', it.grade], ['Cert', it.cert]);
    if (it.setName) facts.push(['Set', it.setName]);
    facts.push(['Price', 'Manual']);
  } else {
    facts.push(['Product', it.productType], ['Set', it.setName], ['Price', 'Manual, per unit']);
  }
  facts.push(['Collection', col ? col.name + (col.excludeFromMain ? ' (left out of total)' : '') : 'Main']);
  facts.push(['Quantity', it.qty || 1], ['Added', it.addedAt ? new Date(it.addedAt).toLocaleDateString() : '—']);

  el.innerHTML = `
    <header class="page-head"><a class="back" href="${col ? `#/col/${encodeURIComponent(col.id)}` : '#/collection'}">‹ ${col ? esc(col.name) : 'Cards'}</a></header>
    <div class="item-photo">
      <img id="mainImg" alt="${esc(it.name)}" ${it.photo ? `data-photo="${esc(it.photo)}"` : it.image ? `src="${esc(bigImage(it.image))}"${it.type === 'sealed' ? ' class="logo"' : ''}` : ''}>
      ${it.photo && it.image ? `<button class="chip photo-toggle" id="toggleImg">Show official image</button>` : ''}
    </div>
    <h1 class="item-title">${esc(it.name)}</h1>
    <div class="item-value">${money(unit * (Number(it.qty) || 1))}${Number(it.qty) > 1 ? ` <span class="muted">(${money(unit)} each)</span>` : ''}</div>

    <section class="panel">
      <h2>${it.type === 'raw' ? 'Price history' : 'Value history'} <span class="muted small">per unit</span></h2>
      <div id="itemChart"></div>
    </section>

    <section class="panel">
      <dl class="facts">${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v ?? '—')}</dd>`).join('')}</dl>
      ${it.type === 'graded' && it.cert ? `<a class="link-more" href="https://www.psacard.com/cert/${encodeURIComponent(it.cert)}" target="_blank" rel="noopener">Verify cert on psacard.com ↗</a>` : ''}
    </section>

    <section class="panel">
      <h2>Edit</h2>
      <form id="editForm" class="form">
        ${
          it.type === 'raw'
            ? `<label>Condition<div class="seg-control" role="radiogroup">${Object.keys(CONDITIONS)
                .map((c) => `<label class="seg-opt"><input type="radio" name="condition" value="${c}" ${it.condition === c ? 'checked' : ''}><span>${c}</span></label>`)
                .join('')}</div></label>
               <label>Variant<select name="variant" id="variantSel"><option value="${esc(it.variant)}">${esc(it.variantLabel || it.variant)}</option></select></label>`
            : `<label>${it.type === 'sealed' ? 'Price per unit (USD)' : 'Price (USD)'}<input name="manualPrice" type="number" inputmode="decimal" step="0.01" min="0" value="${esc(it.manualPrice ?? '')}"></label>`
        }
        ${it.type === 'graded' ? `<label>Grade<input name="grade" value="${esc(it.grade)}" inputmode="decimal"></label>` : ''}
        <label>Collection<select name="collectionId">
          <option value="${UNSORTED}">Main (no collection)</option>
          ${store.collections().map((c) => `<option value="${esc(c.id)}" ${c.id === it.collectionId ? 'selected' : ''}>${esc(c.name)}${c.excludeFromMain ? ' (left out)' : ''}</option>`).join('')}
        </select></label>
        <label>Quantity<input name="qty" type="number" inputmode="numeric" min="1" step="1" value="${esc(it.qty || 1)}"></label>
        <label>Notes<textarea name="notes" rows="2">${esc(it.notes || '')}</textarea></label>
        <button class="btn primary" type="submit">Save changes</button>
      </form>
      <button class="btn danger" id="deleteBtn">Delete from collection</button>
    </section>`;

  lineChart($('#itemChart', el), { label: `${it.name} value over time`, height: 170, series: [{ name: it.name, color: 'var(--series-1)', points }] });
  hydratePhotos(el);

  const toggle = $('#toggleImg', el);
  if (toggle) {
    let official = false;
    toggle.addEventListener('click', async () => {
      official = !official;
      $('#mainImg', el).src = official ? bigImage(it.image) : await store.photoURL(it.photo);
      toggle.textContent = official ? 'Show my photo' : 'Show official image';
    });
  }

  if (it.type === 'raw' && it.cardId) {
    // Offer every variant the card has, with today's prices.
    getCard(it.source || 'tcgdex', it.cardId)
      .then((card) => {
        const sel = $('#variantSel', el);
        if (!card?.variants.length || !sel) return;
        const known = card.variants.some((v) => v.key === it.variant);
        sel.innerHTML =
          (known ? '' : `<option value="${esc(it.variant)}" selected>${esc(it.variantLabel || it.variant)} — no price listed</option>`) +
          card.variants
            .map((v) => `<option value="${esc(v.key)}" ${v.key === it.variant ? 'selected' : ''}>${esc(v.label)} — ${v.currency === 'EUR' ? '€' : '$'}${v.price.toFixed(2)}</option>`)
            .join('');
      })
      .catch(() => {});
  }

  $('#editForm', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const colId = fd.get('collectionId');
    const patch = {
      qty: Math.max(1, parseInt(fd.get('qty'), 10) || 1),
      notes: fd.get('notes') || '',
      collectionId: colId === UNSORTED ? undefined : colId, // undefined drops the key from the JSON
    };
    if (it.type === 'raw') {
      patch.condition = fd.get('condition');
      patch.variant = fd.get('variant');
      const opt = $('#variantSel', el).selectedOptions[0];
      patch.variantLabel = opt?.textContent.split(' — ')[0] || patch.variant;
      if (patch.variant !== it.variant) patch.finish = finishOf(patch.variant);
    } else {
      patch.manualPrice = Number(fd.get('manualPrice')) || 0;
      if (it.type === 'graded') patch.grade = fd.get('grade');
    }
    await busy(e.submitter, () => store.updateItem(it.id, patch));
    toast('Saved');
  });

  $('#deleteBtn', el).addEventListener('click', async (e) => {
    if (!confirm(`Delete “${it.name}” and its photo from your collection? Its past values stay in your history.`)) return;
    await busy(e.target, () => store.deleteItem(it.id), 'Deleting…');
    toast('Deleted');
    location.hash = col ? `#/col/${encodeURIComponent(col.id)}` : '#/collection';
  });
}

// ---------------------------------------------------------------- settings

function renderSettings(el) {
  const u = store.state.user;
  el.innerHTML = `
    <header class="page-head"><h1>Settings</h1></header>
    <section class="panel">
      <h2>Cards</h2>
      ${gameSwitchHTML()}
      <p class="muted small">Pokémon and Magic are two separate portfolios, each with its own cards, collections, value
        and chart. The scanner only looks for cards of the one switched on.</p>
    </section>
    <section class="panel">
      <h2>Account</h2>
      <p>Signed in as <b>${esc(u?.username || '')}</b> <span class="muted small">${esc(u?.email || '')}</span></p>
      <p class="muted small">Your cards, photos and history are private to this account. Friends can make their own
        account in this app; nobody sees anyone else's collection.</p>
      <details class="inline-details">
        <summary>Change password</summary>
        <form id="pwForm" class="form">
          <label>New password<input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
          <button class="btn" type="submit">Change password</button>
        </form>
      </details>
      <button class="btn" id="signOut">Sign out</button>
      <p class="muted small">Status: ${
        store.state.origin === 'db' ? 'connected' : store.state.origin === 'cache' ? 'offline, showing the copy on this phone' : esc(store.state.origin)
      }${store.state.error ? ` — <span class="error-text">${esc(store.state.error)}</span>` : ''}</p>
    </section>

    <section class="panel" id="legacyPanel" hidden></section>

    <section class="panel">
      <h2>Prices</h2>
      <p class="muted small">Every card anyone has is re-priced once a day, and today's value is recorded for your charts.
        Last daily update: ${store.state.prices.updatedAt ? new Date(store.state.prices.updatedAt).toLocaleString() : 'not yet'}.</p>
      <button class="btn" id="runNow">Update my prices now</button>
      <h3>Condition multipliers (of Near Mint price)</h3>
      <dl class="facts">${Object.entries(CONDITIONS)
        .map(([k, v]) => `<dt>${k} · ${CONDITION_LABELS[k]}</dt><dd>${Math.round(v * 100)}%</dd>`)
        .join('')}</dl>
    </section>

    <section class="panel">
      <h2>Data</h2>
      <button class="btn" id="export">Export collection (JSON)</button>
      <button class="btn" id="reload">Reload</button>
      <button class="btn" id="clear">Clear cached photos on this phone</button>
    </section>`;

  bindGameSwitch(el);
  $('#pwForm', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    await busy(e.submitter, () => store.changePassword(e.target.password.value), 'Saving…');
    e.target.reset();
    toast('Password changed');
  });
  $('#signOut', el).addEventListener('click', async (e) => {
    await busy(e.target, () => store.signOut(), 'Signing out…');
    location.hash = '#/';
  });
  $('#runNow', el).addEventListener('click', async (e) => {
    const st = await busy(e.target, () => store.refreshMyPrices(), 'Updating…');
    toast(`Prices updated for ${st.ok} card${st.ok === 1 ? '' : 's'}${st.failed ? ` (${st.failed} not found)` : ''}.`);
  });
  $('#export', el).addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(store.state.collection, null, 2)], { type: 'application/json' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: 'collection.json' });
    a.click();
  });
  $('#reload', el).addEventListener('click', async (e) => {
    await busy(e.target, () => store.load(), 'Loading…');
    toast('Up to date');
    renderSettings(el);
  });
  $('#clear', el).addEventListener('click', async () => {
    await store.clearLocalData();
    toast('Cleared');
  });

  // Cards saved by the older GitHub-file version of the app, still next to it on the site.
  store.legacyAvailable().then((n) => {
    const p = $('#legacyPanel', el);
    if (!n || !p) return;
    p.hidden = false;
    p.innerHTML = `
      <h2>Move in your old collection</h2>
      <p class="muted small">This app used to save cards as files on its website. ${plural(n, 'card')} from there can be copied
        into <b>this</b> account, with their photos, collections and value history. Only do this on the account
        they belong to.</p>
      <button class="btn primary" id="importOld">Copy ${plural(n, 'card')} into my account</button>
      <p class="muted small" id="importMsg"></p>`;
    $('#importOld', p).addEventListener('click', async (e) => {
      if (!confirm(`Copy ${plural(n, 'card')} into the account “${u?.username}”?`)) return;
      const msg = $('#importMsg', p);
      const r = await busy(e.target, () => store.importLegacy((d, total) => (msg.textContent = `Photos ${d} of ${total}…`)), 'Copying…');
      msg.textContent = `Done: ${plural(r.items, 'card')}, ${plural(r.collections, 'collection')}, ${plural(r.days, 'day')} of history${r.missing ? ` (${r.missing} photos not found)` : ''}.`;
      toast('Collection moved in');
    });
  });
}

// ---------------------------------------------------------------- sign in

let authMode = 'signin';

function renderSignIn(el) {
  document.body.classList.add('signed-out');
  if (!store.configured) {
    el.innerHTML = `<section class="auth"><h1>Master Setter</h1><p class="muted">This copy of the app isn’t connected to a database yet:
      put the project URL and publishable key in <code>js/config.js</code>.</p></section>`;
    return;
  }
  const up = authMode === 'signup';
  el.innerHTML = `
    <section class="auth">
      <img class="auth-icon" src="icons/icon-192.png" alt="">
      <h1>Master Setter</h1>
      <p class="muted">Scan your Pokémon or Magic cards, complete master sets and watch what your collection is worth. Every account is private.</p>
      <div class="seg-control" role="radiogroup" aria-label="Sign in or create an account">
        <label class="seg-opt"><input type="radio" name="mode" value="signin" ${up ? '' : 'checked'}><span>Sign in</span></label>
        <label class="seg-opt"><input type="radio" name="mode" value="signup" ${up ? 'checked' : ''}><span>Create account</span></label>
      </div>
      <form id="authForm" class="form">
        ${up ? `<label>Username<input name="username" required autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="nickname" pattern="[A-Za-z0-9_.\\-]{3,24}" placeholder="3–24 letters or numbers"></label>` : ''}
        <label>Email<input name="email" type="email" required autocapitalize="off" autocomplete="email"></label>
        <label>Password<input name="password" type="password" required minlength="${up ? 8 : 1}" autocomplete="${up ? 'new-password' : 'current-password'}"${up ? ' placeholder="At least 8 characters"' : ''}></label>
        <button class="btn primary" type="submit">${up ? 'Create account' : 'Sign in'}</button>
      </form>
      ${up ? '' : `<p class="muted small">Forgot your password? Ask whoever runs this app to reset it for you.</p>`}
      ${store.state.error && store.state.origin !== 'signed-out' ? `<p class="error-text small">${esc(store.state.error)}</p>` : ''}
    </section>`;
  $$('input[name=mode]', el).forEach((r) =>
    r.addEventListener('change', () => {
      authMode = r.value;
      renderSignIn(el);
    }),
  );
  $('#authForm', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const creds = { email: f.email.value.trim(), password: f.password.value };
    await busy(e.submitter, () => (up ? store.signUp({ ...creds, username: f.username.value.trim() }) : store.signIn(creds)), up ? 'Creating…' : 'Signing in…');
    toast(up ? `Welcome, ${store.state.user?.username}!` : 'Signed in');
    location.hash = '#/';
    route();
  });
}
// ---------------------------------------------------------------- boot

window.addEventListener('unhandledrejection', (e) => {
  if (e.reason?.shown) e.preventDefault();
});
route();
store.load();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
