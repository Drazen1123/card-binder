// Small hand-written SVG charts (~190 lines) instead of a charting library.
//
// The app only needs two forms - a value-over-time line and a one-whole-split-into-parts
// bar - and a library would be the largest download in the app. Writing them directly
// also makes the touch behaviour right for a phone: drag sideways to scrub the crosshair,
// while vertical swipes still scroll the page (touch-action: pan-y).

import { esc } from './util.js';

const NS = 'http://www.w3.org/2000/svg';
const fmtFull = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const fmtAxis = (v, max) =>
  max >= 10000
    ? '$' + new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(v)
    : '$' + new Intl.NumberFormat('en-US', { maximumFractionDigits: max < 10 ? 2 : 0 }).format(v);
const fmtDate = (d, withYear) =>
  d.toLocaleDateString('en-US', withYear ? { month: 'short', day: 'numeric', year: 'numeric' } : { month: 'short', day: 'numeric' });
const parseDate = (s) => new Date(`${s}T12:00:00`);

function niceTicks(min, max, count = 4) {
  if (max === min) max = min + 1;
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
  return ticks;
}

/**
 * Line chart for one or more series over dates.
 * series: [{ name, color: 'var(--series-1)', points: [{ date: 'YYYY-MM-DD', value }] }]
 * One series gets a soft area wash and a value label at its end; 2+ series get a legend.
 */
export function lineChart(el, { series, height = 200, label = 'Value over time' }) {
  const draw = () => {
    const all = series.flatMap((s) => s.points);
    el.innerHTML = '';
    if (!all.length) {
      el.innerHTML = `<p class="chart-empty">No history yet. The first daily snapshot appears after the price job runs.</p>`;
      return;
    }
    const width = Math.max(260, el.clientWidth || 320);
    const single = series.length === 1;
    const m = { top: 14, right: single ? 64 : 14, bottom: 24, left: 48 };
    const iw = width - m.left - m.right;
    const ih = height - m.top - m.bottom;

    const dates = [...new Set(all.map((p) => p.date))].sort();
    const t0 = parseDate(dates[0]).getTime();
    const t1 = parseDate(dates[dates.length - 1]).getTime();
    const span = Math.max(1, t1 - t0);
    const vals = all.map((p) => p.value);
    const ticks = niceTicks(Math.min(0, ...vals), Math.max(...vals));
    const yMin = ticks[0];
    const yMax = ticks[ticks.length - 1];
    const x = (d) => m.left + (dates.length === 1 ? iw / 2 : ((parseDate(d).getTime() - t0) / span) * iw);
    const y = (v) => m.top + ih - ((v - yMin) / (yMax - yMin)) * ih;
    const multiYear = parseDate(dates[0]).getFullYear() !== parseDate(dates[dates.length - 1]).getFullYear();

    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('width', width);
    svg.setAttribute('height', height);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
    svg.classList.add('chart');

    let html = '';
    for (const t of ticks) {
      html += `<line class="grid${t === 0 ? ' base' : ''}" x1="${m.left}" x2="${m.left + iw}" y1="${y(t)}" y2="${y(t)}"/>`;
      html += `<text class="tick" x="${m.left - 6}" y="${y(t) + 4}" text-anchor="end">${fmtAxis(t, yMax)}</text>`;
    }
    const xTickCount = Math.min(dates.length, width < 400 ? 3 : 5);
    const xIdx = xTickCount === 1 ? [0] : Array.from({ length: xTickCount }, (_, i) => Math.round((i * (dates.length - 1)) / (xTickCount - 1)));
    // Labels sit at their date's position (time scale), so dates close together would
    // collide: place first and last, then the others only where they don't overlap.
    const placed = [];
    const order = xTickCount === 1 ? [0] : [0, dates.length - 1, ...xIdx.slice(1, -1)];
    for (const i of [...new Set(order)]) {
      const anchor = dates.length === 1 ? 'middle' : i === 0 ? 'start' : i === dates.length - 1 ? 'end' : 'middle';
      const text = fmtDate(parseDate(dates[i]), multiYear);
      const w = text.length * 6.4; // ~11px font
      const px = x(dates[i]);
      const span = anchor === 'start' ? [px, px + w] : anchor === 'end' ? [px - w, px] : [px - w / 2, px + w / 2];
      if (placed.some(([a, b]) => span[0] < b + 8 && span[1] > a - 8)) continue;
      placed.push(span);
      html += `<text class="tick" x="${px}" y="${height - 6}" text-anchor="${anchor}">${text}</text>`;
    }

    for (const s of series) {
      const pts = [...s.points].sort((a, b) => a.date.localeCompare(b.date));
      if (!pts.length) continue;
      const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.date).toFixed(1)},${y(p.value).toFixed(1)}`).join('');
      if (single && pts.length > 1) {
        html += `<path class="area" style="fill:${s.color}" d="${d}L${x(pts[pts.length - 1].date)},${y(yMin)}L${x(pts[0].date)},${y(yMin)}Z"/>`;
      }
      html += `<path class="line" style="stroke:${s.color}" d="${d}"/>`;
      const last = pts[pts.length - 1];
      html += `<circle class="dot" style="fill:${s.color}" cx="${x(last.date)}" cy="${y(last.value)}" r="4"/>`;
      if (single) html += `<text class="end-label" x="${x(last.date) + 8}" y="${y(last.value) + 4}">${fmtAxis(last.value, yMax)}</text>`;
    }
    html += `<g class="hover" style="display:none"><line class="crosshair" y1="${m.top}" y2="${m.top + ih}"/>${series
      .map((s) => `<circle class="dot" r="4" style="fill:${s.color}"/>`)
      .join('')}</g>`;
    html += `<rect class="hit" x="${m.left}" y="0" width="${iw}" height="${height}" fill="transparent"/>`;
    svg.innerHTML = html;

    const wrap = document.createElement('div');
    wrap.className = 'chart-wrap';
    if (!single) {
      wrap.innerHTML = `<div class="legend">${series
        .map((s) => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`)
        .join('')}</div>`;
    }
    wrap.append(svg);
    const tip = document.createElement('div');
    tip.className = 'tooltip';
    tip.hidden = true;
    wrap.append(tip);
    el.append(wrap);

    // Hover / touch scrub: snap to the nearest date.
    const hover = svg.querySelector('.hover');
    const hit = svg.querySelector('.hit');
    const show = (evt) => {
      const rect = svg.getBoundingClientRect();
      const px = ((evt.clientX - rect.left) / rect.width) * width;
      let best = dates[0];
      for (const d of dates) if (Math.abs(x(d) - px) < Math.abs(x(best) - px)) best = d;
      const cx = x(best);
      hover.style.display = '';
      hover.querySelector('.crosshair').setAttribute('x1', cx);
      hover.querySelector('.crosshair').setAttribute('x2', cx);
      const rows = [];
      hover.querySelectorAll('circle').forEach((c, i) => {
        const p = series[i].points.find((pt) => pt.date === best);
        c.style.display = p ? '' : 'none';
        if (p) {
          c.setAttribute('cx', cx);
          c.setAttribute('cy', y(p.value));
          rows.push(`<div><i style="background:${series[i].color}"></i>${single ? '' : esc(series[i].name) + ' '}<b>${fmtFull.format(p.value)}</b></div>`);
        }
      });
      tip.innerHTML = `<div class="tip-date">${fmtDate(parseDate(best), true)}</div>${rows.join('')}`;
      tip.hidden = false;
      const left = (cx / width) * rect.width;
      tip.style.left = `${Math.min(Math.max(left, 70), rect.width - 70)}px`;
    };
    const hide = () => {
      hover.style.display = 'none';
      tip.hidden = true;
    };
    hit.addEventListener('pointermove', show);
    hit.addEventListener('pointerdown', show);
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('pointercancel', hide);
  };

  draw();
  const ro = new ResizeObserver(() => {
    if (Math.abs((el.clientWidth || 0) - (el._w || 0)) > 4) {
      el._w = el.clientWidth;
      draw();
    }
  });
  el._w = el.clientWidth;
  ro.observe(el);
}

/**
 * One whole split into parts (value by type): 28px blocks, 2px gaps, share printed inside
 * when it fits, legend with the dollar amounts underneath.
 */
export function segmentedBar(el, parts) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (!total) {
    el.innerHTML = '<p class="chart-empty">Nothing valued yet.</p>';
    return;
  }
  const shown = parts.filter((p) => p.value > 0);
  el.innerHTML = `
    <div class="segbar" role="img" aria-label="${esc(
      shown.map((p) => `${p.name} ${fmtFull.format(p.value)} (${Math.round((p.value / total) * 100)}%)`).join(', '),
    )}">
      ${shown
        .map((p) => {
          const pct = (p.value / total) * 100;
          return `<div class="seg ${p.ink === 'dark' ? 'ink-dark' : ''}" style="flex:${p.value} 1 0;background:${p.color}" title="${esc(
            p.name,
          )}: ${fmtFull.format(p.value)}"><span>${Math.round(pct)}%</span></div>`;
        })
        .join('')}
    </div>
    <div class="legend legend-rows">
      ${parts
        .map((p) => `<span><i style="background:${p.color}"></i>${esc(p.name)} <b>${fmtFull.format(p.value)}</b></span>`)
        .join('')}
    </div>`;
  // Hide a share label that doesn't fit inside its block instead of clipping it.
  requestAnimationFrame(() =>
    el.querySelectorAll('.seg').forEach((seg) => {
      const span = seg.firstElementChild;
      if (span.offsetWidth + 12 > seg.clientWidth) span.style.visibility = 'hidden';
    }),
  );
}
