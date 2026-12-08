// 簡單的 SVG 折線圖：多條線、線尾直接標名稱、滑鼠／手指十字線＋提示框。
import { dayToDate } from './engine.js';

const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
};

export function fmtMoney(v, digits = 1) {
  const a = Math.abs(v), s = v < 0 ? '-' : '';
  if (a >= 1e8) return s + (a / 1e8).toFixed(2) + ' 億';
  if (a >= 1e4) return s + (a / 1e4).toFixed(a >= 1e6 ? 0 : digits).replace(/\.0$/, '') + ' 萬';
  return s + Math.round(a).toLocaleString('zh-TW');
}
const fmtAxis = (v) => v === 0 ? '0' : v >= 1e8 ? (v / 1e8).toFixed(v % 1e8 ? 1 : 0) + '億' : (v / 1e4).toLocaleString('zh-TW', { maximumFractionDigits: 1 }) + '萬';

function niceStep(max, count) {
  const raw = max / count, p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

/**
 * opts: { days:[], series:[{label, short, color, values:[], dash?}], tip: HTMLElement }
 */
export function renderChart(host, opts) {
  host.innerHTML = '';
  const { days, series, tip } = opts;
  if (!days.length) return;
  const W = host.clientWidth || 600;
  const narrow = W < 520;
  const H = narrow ? 260 : 340;
  const m = { l: 44, r: narrow ? 62 : 84, t: 12, b: 26 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img',
    'aria-label': '資產走勢圖：' + series.filter(s => !s.dash).map(s => s.label).join('、') }, host);

  let max = 0;
  for (const s of series) for (const v of s.values) if (v > max) max = v;
  const step = niceStep(max || 1, narrow ? 4 : 5);
  const ymax = Math.ceil(max / step) * step || step;
  const d0 = days[0], d1 = days[days.length - 1];
  const x = (d) => m.l + (d1 === d0 ? 0 : (d - d0) / (d1 - d0) * iw);
  const y = (v) => m.t + ih - v / ymax * ih;

  // 格線 + y 軸
  for (let v = 0; v <= ymax + 1e-6; v += step) {
    el('line', { x1: m.l, x2: m.l + iw, y1: y(v), y2: y(v), stroke: v === 0 ? 'var(--axis)' : 'var(--grid)', 'stroke-width': 1 }, svg);
    const t = el('text', { x: m.l - 6, y: y(v) + 4, 'text-anchor': 'end' }, svg);
    t.textContent = fmtAxis(v);
  }
  // x 軸：年份
  const y0 = dayToDate(d0).getUTCFullYear(), y1 = dayToDate(d1).getUTCFullYear();
  const yrs = y1 - y0 + 1;
  const every = Math.max(1, Math.ceil(yrs / Math.max(2, Math.floor(iw / (narrow ? 46 : 56)))));
  for (let yr = y0; yr <= y1 + 1; yr++) {
    const d = Math.round((Date.UTC(yr, 0, 1) - Date.UTC(2000, 0, 1)) / 86400000);
    if (d < d0 || d > d1 || (yr - y0) % every) continue;
    el('line', { x1: x(d), x2: x(d), y1: m.t + ih, y2: m.t + ih + 4, stroke: 'var(--axis)' }, svg);
    const t = el('text', { x: x(d), y: H - 6, 'text-anchor': 'middle' }, svg);
    t.textContent = yr;
  }

  // 線（抽樣到大約每像素一點）
  const n = days.length, stride = Math.max(1, Math.floor(n / iw));
  const idx = [];
  for (let i = 0; i < n; i += stride) idx.push(i);
  if (idx[idx.length - 1] !== n - 1) idx.push(n - 1);
  for (const s of series) {
    const dstr = idx.map((i, k) => (k ? 'L' : 'M') + x(days[i]).toFixed(1) + ' ' + y(s.values[i]).toFixed(1)).join('');
    el('path', { d: dstr, fill: 'none', stroke: s.color, 'stroke-width': s.dash ? 1.5 : 2,
      'stroke-dasharray': s.dash ? '4 3' : 'none', 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);
  }

  // 線尾標籤（避免重疊）
  const ends = series.filter(s => !s.dash).map(s => ({ s, y: y(s.values[n - 1]) })).sort((a, b) => a.y - b.y);
  const gap = 14;
  for (let k = 1; k < ends.length; k++) if (ends[k].y - ends[k - 1].y < gap) ends[k].y = ends[k - 1].y + gap;
  const over = ends.length ? ends[ends.length - 1].y - (m.t + ih) : 0;
  if (over > 0) for (const e of ends) e.y -= over;
  for (const e of ends) {
    el('circle', { cx: x(d1), cy: y(e.s.values[n - 1]), r: 3.5, fill: e.s.color, stroke: 'var(--surface)', 'stroke-width': 2 }, svg);
    const t = el('text', { x: x(d1) + 8, y: e.y + 4, class: 'endlabel' }, svg);
    t.textContent = e.s.short;
  }

  // 互動：十字線 + 提示框
  const cross = el('line', { y1: m.t, y2: m.t + ih, stroke: 'var(--axis)', 'stroke-width': 1, visibility: 'hidden' }, svg);
  const dots = series.map(s => el('circle', { r: 4, fill: s.color, stroke: 'var(--surface)', 'stroke-width': 2, visibility: 'hidden' }, svg));
  const hit = el('rect', { x: m.l, y: 0, width: iw, height: H, fill: 'transparent' }, svg);
  const show = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = (ev.clientX - r.left) * (W / r.width);
    const dd = d0 + (Math.min(Math.max(px, m.l), m.l + iw) - m.l) / iw * (d1 - d0);
    let lo = 0, hi = n - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (days[mid] < dd) lo = mid + 1; else hi = mid; }
    const i = lo, cx = x(days[i]);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    series.forEach((s, k) => { dots[k].setAttribute('cx', cx); dots[k].setAttribute('cy', y(s.values[i])); dots[k].setAttribute('visibility', 'visible'); });
    const dt = dayToDate(days[i]);
    tip.innerHTML = `<b>${dt.getUTCFullYear()}/${dt.getUTCMonth() + 1}/${dt.getUTCDate()}</b>` +
      series.map(s => `<div><span><i style="background:${s.color}"></i>${s.short}</span><span>${fmtMoney(s.values[i])}</span></div>`).join('');
    tip.classList.remove('hidden');
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = ev.clientX + 14, top = ev.clientY - th - 12;
    if (left + tw > window.innerWidth - 8) left = ev.clientX - tw - 14;
    if (top < 8) top = ev.clientY + 16;
    tip.style.left = Math.max(8, left) + 'px'; tip.style.top = top + 'px';
  };
  const hide = () => {
    tip.classList.add('hidden'); cross.setAttribute('visibility', 'hidden');
    dots.forEach(d => d.setAttribute('visibility', 'hidden'));
  };
  hit.addEventListener('pointermove', show);
  hit.addEventListener('pointerdown', show);
  hit.addEventListener('pointerleave', hide);
  hit.addEventListener('pointercancel', hide);
}
