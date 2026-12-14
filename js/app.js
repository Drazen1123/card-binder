// Entry point: a tiny hash router and the read-side screens (home, collection, item, settings).
// The add flows live in add.js.
//
// No framework and no build step: the app is a handful of ES modules served as-is by
// GitHub Pages. Nothing to install, nothing to compile, and "view source" is the source.

import * as store from './store.js';
import { lineChart, segmentedBar } from './charts.js';
import { CONDITIONS, CONDITION_LABELS, TYPE_LABELS, TYPES, itemValue, unitValue, getCard } from './pricing.js';
import { $, $$, esc, money, timeAgo, toast, busy } from './util.js';
import { GitHubRepo } from './github.js';
import { renderAdd } from './add.js';

const view = $('#view');
const TYPE_COLOR = { raw: 'var(--series-1)', graded: 'var(--series-2)', sealed: 'var(--series-3)' };

// ---------------------------------------------------------------- router

const routes = {
  '': renderHome,
  collection: renderCollection,
  item: renderItem,
  add: renderAdd,
  settings: renderSettings,
};

function route() {
  const [name, ...params] = location.hash.replace(/^#\/?/, '').split('/');
  const fn = routes[name] || renderHome;
  $$('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === (routes[name] ? name : '')));
  view.scrollTo?.(0, 0);
  window.scrollTo(0, 0);
  fn(view, ...params.map(decodeURIComponent));
}
window.addEventListener('hashchange', route);
store.onChange(() => {
  // Re-render read-only screens when data arrives; never yank the user out of a form.
  const name = location.hash.replace(/^#\/?/, '').split('/')[0];
  if (['', 'collection', 'item'].includes(name)) route();
});

// ---------------------------------------------------------------- home

let range = '90';

function renderHome(el) {
  if (!store.state.loaded) {
    el.innerHTML = `<div class="loading">Loading your collection…</div>`;
    return;
  }
  const items = store.items();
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
    ? `<a class="banner" href="#/settings">Connect your GitHub repo to start saving cards →</a>`
    : store.state.origin === 'cache'
      ? `<div class="banner warn">Offline — showing your last saved copy.</div>`
      : '';

  if (!items.length) {
    el.innerHTML = `${banner}
      <section class="empty">
        <h1>Your binder is empty</h1>
        <p>Photograph a card and the app reads its name and number, finds it, and tracks its price every day.</p>
        <a class="btn primary" href="#/add">Add your first card</a>
      </section>`;
    return;
  }

  const top = [...items].sort((a, b) => itemValue(b, store.state.prices) - itemValue(a, store.state.prices)).slice(0, 5);
  const updated = store.state.prices.updatedAt;

  el.innerHTML = `${banner}
    <section class="hero">
      <div class="label">Collection value</div>
      <div class="hero-value">${money(sum.total)}</div>
      ${delta}
      <div class="sub">${items.length} item${items.length === 1 ? '' : 's'} · prices ${updated ? 'updated ' + timeAgo(updated) : 'from when each card was added'}</div>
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

  $$('[data-range]', el).forEach((b) =>
    b.addEventListener('click', () => {
      range = b.dataset.range;
      renderHome(el);
    }),
  );
  lineChart($('#totalChart', el), {
    label: 'Total collection value over time',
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

/** Fill <img data-photo> once the (possibly private) photo has been fetched. */
function hydratePhotos(root) {
  $$('img[data-photo]', root).forEach(async (img) => {
    const url = await store.photoURL(img.dataset.photo);
    if (url) img.src = url;
  });
}

// ---------------------------------------------------------------- collection

let filter = 'all';
let sort = 'value';
let query = '';

function renderCollection(el) {
  if (!store.state.loaded) {
    el.innerHTML = `<div class="loading">Loading…</div>`;
    return;
  }
  const prices = store.state.prices;
  let list = store.items().filter((i) => filter === 'all' || i.type === filter);
  if (query) {
    const q = query.toLowerCase();
    list = list.filter((i) => `${i.name} ${i.setName || ''} ${i.cert || ''}`.toLowerCase().includes(q));
  }
  list.sort((a, b) =>
    sort === 'value'
      ? itemValue(b, prices) - itemValue(a, prices)
      : sort === 'name'
        ? a.name.localeCompare(b.name)
        : String(b.addedAt).localeCompare(String(a.addedAt)),
  );
  const total = list.reduce((s, i) => s + itemValue(i, prices), 0);

  el.innerHTML = `
    <header class="page-head"><h1>Collection</h1><span class="muted">${list.length} · ${money(total)}</span></header>
    <div class="toolbar">
      <div class="chips" role="group" aria-label="Filter by type">
        ${['all', ...TYPES]
          .map((t) => `<button class="chip ${filter === t ? 'on' : ''}" data-filter="${t}" aria-pressed="${filter === t}">${t === 'all' ? 'All' : TYPE_LABELS[t]}</button>`)
          .join('')}
      </div>
      <div class="toolbar-row">
        <input type="search" id="q" placeholder="Search" value="${esc(query)}" aria-label="Search collection">
        <select id="sort" aria-label="Sort">
          <option value="value" ${sort === 'value' ? 'selected' : ''}>Value</option>
          <option value="recent" ${sort === 'recent' ? 'selected' : ''}>Recent</option>
          <option value="name" ${sort === 'name' ? 'selected' : ''}>Name</option>
        </select>
      </div>
    </div>
    ${
      list.length
        ? `<div class="grid">${list
            .map(
              (it) => `<a class="tile" href="#/item/${encodeURIComponent(it.id)}">
                <div class="tile-img"><img alt="" loading="lazy" ${thumbAttrs(it)}>${Number(it.qty) > 1 ? `<span class="badge">×${it.qty}</span>` : ''}${
                  it.type !== 'raw' ? `<span class="badge left">${it.type === 'graded' ? esc((it.grader || 'PSA') + ' ' + it.grade) : 'Sealed'}</span>` : ''
                }</div>
                <div class="tile-name">${esc(it.name)}</div>
                <div class="tile-sub">${esc(it.type === 'raw' ? it.condition + ' · ' + (it.setName || '') : subtitle(it))}</div>
                <div class="tile-value">${money(itemValue(it, prices))}</div>
              </a>`,
            )
            .join('')}</div>`
        : `<p class="muted center">Nothing here yet. <a href="#/add">Add something</a>.</p>`
    }`;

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

  const facts = [];
  if (it.type === 'raw') {
    facts.push(['Set', it.setName], ['Number', it.number], ['Variant', it.variantLabel || it.variant]);
    facts.push(['Condition', `${CONDITION_LABELS[it.condition]} (×${CONDITIONS[it.condition]})`]);
    facts.push(['Market (NM)', money(priceEntry?.variants?.[it.variant] ?? it.marketPrice)]);
    facts.push(['Price source', `${it.source === 'ptcg' ? 'pokemontcg.io' : 'TCGdex'} · TCGplayer market${priceEntry?.stale ? ' (stale)' : ''}`]);
  } else if (it.type === 'graded') {
    facts.push(['Grader', it.grader || 'PSA'], ['Grade', it.grade], ['Cert', it.cert]);
    if (it.setName) facts.push(['Set', it.setName]);
    facts.push(['Price', 'Manual']);
  } else {
    facts.push(['Product', it.productType], ['Set', it.setName], ['Price', 'Manual, per unit']);
  }
  facts.push(['Quantity', it.qty || 1], ['Added', it.addedAt ? new Date(it.addedAt).toLocaleDateString() : '—']);

  el.innerHTML = `
    <header class="page-head"><a class="back" href="#/collection">‹ Collection</a></header>
    <div class="item-photo">
      <img id="mainImg" alt="${esc(it.name)}" ${it.photo ? `data-photo="${esc(it.photo)}"` : it.image ? `src="${esc(it.image.replace('/low.', '/high.'))}"${it.type === 'sealed' ? ' class="logo"' : ''}` : ''}>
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
      $('#mainImg', el).src = official ? it.image.replace('/low.', '/high.') : await store.photoURL(it.photo);
      toggle.textContent = official ? 'Show my photo' : 'Show official image';
    });
  }

  if (it.type === 'raw' && it.cardId) {
    // Offer every variant the card has, with today's prices.
    getCard(it.source || 'tcgdex', it.cardId)
      .then((card) => {
        const sel = $('#variantSel', el);
        if (!card?.variants.length || !sel) return;
        sel.innerHTML = card.variants
          .map((v) => `<option value="${esc(v.key)}" ${v.key === it.variant ? 'selected' : ''}>${esc(v.label)} — ${v.currency === 'EUR' ? '€' : '$'}${v.price.toFixed(2)}</option>`)
          .join('');
      })
      .catch(() => {});
  }

  $('#editForm', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const patch = { qty: Math.max(1, parseInt(fd.get('qty'), 10) || 1), notes: fd.get('notes') || '' };
    if (it.type === 'raw') {
      patch.condition = fd.get('condition');
      patch.variant = fd.get('variant');
      const opt = $('#variantSel', el).selectedOptions[0];
      patch.variantLabel = opt?.textContent.split(' — ')[0] || patch.variant;
    } else {
      patch.manualPrice = Number(fd.get('manualPrice')) || 0;
      if (it.type === 'graded') patch.grade = fd.get('grade');
    }
    await busy(e.submitter, () => store.updateItem(it.id, patch));
    toast('Saved');
  });

  $('#deleteBtn', el).addEventListener('click', async (e) => {
    if (!confirm(`Delete “${it.name}” and its photo from your collection? Its past values stay in the history file.`)) return;
    await busy(e.target, () => store.deleteItem(it.id), 'Deleting…');
    toast('Deleted');
    location.hash = '#/collection';
  });
}

// ---------------------------------------------------------------- settings

function renderSettings(el) {
  const s = store.getSettings();
  el.innerHTML = `
    <header class="page-head"><h1>Settings</h1></header>
    <section class="panel">
      <h2>GitHub repository</h2>
      <p class="muted small">Your collection, photos and price history are saved as files in this repo. Use a
        <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">fine-grained token</a>
        limited to this one repository, with <b>Contents: read and write</b> (add <b>Actions: read and write</b> to use “Update prices now”).
        It stays on this phone only.</p>
      <form id="ghForm" class="form">
        <label>Owner<input name="owner" autocapitalize="off" autocorrect="off" spellcheck="false" value="${esc(s.owner || guessOwner())}"></label>
        <label>Repository<input name="repo" autocapitalize="off" autocorrect="off" spellcheck="false" value="${esc(s.repo || guessRepo())}"></label>
        <label>Branch<input name="branch" autocapitalize="off" autocorrect="off" spellcheck="false" value="${esc(s.branch || 'main')}"></label>
        <label>Token<input name="token" type="password" autocomplete="off" placeholder="${s.token ? '•••••••• (saved)' : 'github_pat_…'}"></label>
        <button class="btn primary" type="submit">Test and save</button>
      </form>
      ${s.token ? `<button class="btn" id="forget">Remove token from this phone</button>` : ''}
      <p class="muted small">Status: ${
        store.state.origin === 'github' ? 'connected, reading from the repo' : store.state.origin === 'pages' ? 'read-only (no token)' : esc(store.state.origin)
      }${store.state.error ? ` — <span class="error-text">${esc(store.state.error)}</span>` : ''}</p>
    </section>

    <section class="panel">
      <h2>Prices</h2>
      <p class="muted small">A GitHub Action re-prices every raw card once a day and records a snapshot for the charts.
        Last run: ${store.state.prices.updatedAt ? new Date(store.state.prices.updatedAt).toLocaleString() : 'not yet'}.</p>
      <button class="btn" id="runNow" ${store.canSave() ? '' : 'disabled'}>Update prices now</button>
      <h3>Condition multipliers (of Near Mint price)</h3>
      <dl class="facts">${Object.entries(CONDITIONS)
        .map(([k, v]) => `<dt>${k} · ${CONDITION_LABELS[k]}</dt><dd>${Math.round(v * 100)}%</dd>`)
        .join('')}</dl>
      <p class="muted small">Change these in <code>js/pricing.js</code>; the app and the daily job both use that file.</p>
    </section>

    <section class="panel">
      <h2>Data</h2>
      <button class="btn" id="export">Export collection (JSON)</button>
      <button class="btn" id="reload">Reload from repo</button>
      <button class="btn" id="clear">Clear cached photos on this phone</button>
    </section>`;

  $('#ghForm', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const next = {
      owner: fd.get('owner').trim(),
      repo: fd.get('repo').trim(),
      branch: fd.get('branch').trim() || 'main',
      token: fd.get('token').trim() || s.token,
    };
    if (!next.owner || !next.repo || !next.token) return toast('Owner, repository and token are all needed.', 'error');
    await busy(e.submitter, () => new GitHubRepo(next).verify(), 'Checking…');
    store.saveSettings(next);
    toast('Connected');
    await store.load();
    renderSettings(el);
  });
  $('#forget', el)?.addEventListener('click', async () => {
    const { token, ...rest } = store.getSettings();
    store.saveSettings(rest);
    await store.load();
    renderSettings(el);
  });
  $('#runNow', el).addEventListener('click', async (e) => {
    await busy(e.target, () => store.repo().dispatchWorkflow(), 'Starting…');
    toast('Price update started. It takes about a minute; then tap “Reload from repo”.');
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
}

// On https://<owner>.github.io/<repo>/ we can prefill both fields.
const guessOwner = () => (location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : '');
const guessRepo = () => (location.hostname.endsWith('.github.io') ? location.pathname.split('/')[1] || '' : '');

// ---------------------------------------------------------------- boot

window.addEventListener('unhandledrejection', (e) => {
  if (e.reason?.shown) e.preventDefault();
});
route();
store.load();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
