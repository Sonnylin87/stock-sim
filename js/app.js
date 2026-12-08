import { prepareSeries, buildFlows, simulate, simulateDeposit, rollingReturns, projectValue, dateToDay, dayToDate } from './engine.js';
import { renderChart, fmtMoney } from './chart.js';

let V = ''; // 資料版本 = index.json 的更新日期（自動更新後瀏覽器會抓新檔）
const $ = (id) => document.getElementById(id);
const cache = new Map();
let INDEX = null, lastResult = null;

const STRAT_TEXT = {
  hold: '一開始買進後就一直抱著，配息照設定處理。這是其他策略的比較基準。',
  ma: '收盤價（含息）站上 N 日均線時持有，跌破就全部賣掉換現金（現金照定存利率計息）。訊號用前一天收盤判斷，隔天才交易，不偷看答案。',
  cross: '短均線往上穿過長均線（黃金交叉）時買進，往下穿過（死亡交叉）時賣出。',
  dip: '定期定額，但如果股價比過去一年最高點跌超過設定的 %，那個月的投入金額加倍。',
};
const STRAT_NAME = { hold: '買進持有', ma: '均線趨勢', cross: '黃金交叉', dip: '逢低加碼' };

async function loadSeries(code) {
  if (!cache.has(code)) {
    cache.set(code, fetch(`data/${code}.json?v=${V}`).then(r => {
      if (!r.ok) throw new Error('讀不到 ' + code);
      return r.json();
    }).then(prepareSeries));
  }
  return cache.get(code);
}

function readForm() {
  const num = (id, d) => { const v = parseFloat($(id).value); return isFinite(v) ? v : d; };
  return {
    asset: $('asset').value,
    mode: document.querySelector('input[name=mode]:checked').value,
    amount: Math.max(1000, num('amount', 100000)),
    monthly: Math.max(100, num('monthly', 5000)),
    startYear: +$('startYear').value,
    endYear: +$('endYear').value,
    strategy: $('strategy').value,
    maN: Math.round(Math.min(250, Math.max(5, num('maN', 60)))),
    crossS: Math.round(Math.min(120, Math.max(3, num('crossS', 20)))),
    crossL: Math.round(Math.min(250, Math.max(10, num('crossL', 60)))),
    dipPct: Math.min(60, Math.max(5, num('dipPct', 20))),
    reinvest: $('reinvest').checked,
    feeDiscount: Math.min(1, Math.max(0.1, num('feeDiscount', 0.6))),
    depositRate: Math.min(10, Math.max(0, num('depositRate', 1.5))) / 100,
    projYears: Math.round(Math.min(12, Math.max(1, num('projYears', 10)))),
  };
}

// 網址記住設定，可以分享
const HASH_KEYS = ['asset', 'mode', 'amount', 'monthly', 'startYear', 'endYear', 'strategy', 'maN', 'crossS', 'crossL', 'dipPct', 'reinvest', 'feeDiscount', 'projYears'];
function writeHash(f) {
  const p = new URLSearchParams();
  for (const k of HASH_KEYS) p.set(k, k === 'reinvest' ? (f[k] ? 1 : 0) : f[k]);
  p.set('depositRate', +(f.depositRate * 100).toFixed(2));
  history.replaceState(null, '', '#' + p.toString());
}
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  for (const [k, v] of p) {
    if (k === 'mode') { const r = document.querySelector(`input[name=mode][value="${v}"]`); if (r) r.checked = true; }
    else if (k === 'reinvest') $('reinvest').checked = v === '1';
    else if ($(k)) {
      const e = $(k);
      if (e.tagName === 'SELECT' && ![...e.options].some(o => o.value === v)) continue;
      e.value = v;
    }
  }
}

function syncControls() {
  // 「到哪一年」不能比「從哪一年開始」早：早的年份變灰；若已選到更早的，自動跳到最新一年
  const sy = +$('startYear').value, endSel = $('endYear');
  for (const o of endSel.options) o.disabled = +o.value < sy;
  if (+endSel.value < sy) endSel.value = endSel.options[endSel.options.length - 1].value;
  const mode = document.querySelector('input[name=mode]:checked').value;
  $('f-amount').classList.toggle('hidden', mode !== 'lump');
  $('f-monthly').classList.toggle('hidden', mode !== 'dca');
  const dipOpt = $('strategy').querySelector('option[value=dip]');
  dipOpt.disabled = mode === 'lump';
  if (mode === 'lump' && $('strategy').value === 'dip') $('strategy').value = 'hold';
  const s = $('strategy').value;
  for (const k of ['ma', 'cross', 'dip']) $('p-' + k).classList.toggle('on', s === k);
  $('stratHint').textContent = STRAT_TEXT[s];
}

const pct = (x, d = 1) => isFinite(x) ? (x >= 0 ? '+' : '') + (x * 100).toFixed(d) + '%' : '—';
const ymd = (day) => { const d = dayToDate(day); return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };
const cls = (x) => x > 0 ? 'up' : x < 0 ? 'down' : '';
const yuan = (v) => { const t = fmtMoney(v); return /[萬億]$/.test(t) ? t + '元' : t + ' 元'; };
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

async function run() {
  syncControls();
  const f = readForm();
  writeHash(f);
  const { startYear, endYear } = f;
  const startDay = dateToDay(startYear, 0, 1), endDay = dateToDay(endYear, 11, 31);
  const strategy = { type: f.strategy, n: f.maN, short: Math.min(f.crossS, f.crossL - 1), long: f.crossL, pct: f.dipPct };
  const base = { startDay, endDay, mode: f.mode, amount: f.amount, monthly: f.monthly, reinvest: f.reinvest, feeDiscount: f.feeDiscount, depositRate: f.depositRate };

  const [S, A, B] = await Promise.all([loadSeries(f.asset), loadSeries('0050'), loadSeries('0056')]);
  const flows = buildFlows(S, { ...base, strategy });
  if (!flows.length) { $('hero').innerHTML = '<p>這段期間沒有資料，換個年份試試。</p>'; return; }
  const r = simulate(S, { ...base, flows, strategy });
  const hold = { type: 'hold' };
  const ra = simulate(A, { ...base, flows, strategy: hold });
  const rb = simulate(B, { ...base, flows, strategy: hold });
  const rd = simulateDeposit(r.days, flows, f.depositRate);
  lastResult = { f, S, r, ra, rb, rd, flows, startYear };

  const rows = currentRows();

  renderHero(f, S, r, rows, startYear);
  $('mbar').innerHTML = `${S.name}：<b>${yuan(r.final)}</b>（年化 ${pct(r.cagr, 1)}）　看結果 ↓`;
  renderChartBlock(r, rows);
  renderCompare(rows, f);
  renderYearTable(r, rows);
  renderDividends(rows, f);
  renderProjection(f, S, A, B);
}

function renderHero(f, S, r, rows, startYear) {
  const firstDay = r.days[0], lastDay = r.days[r.days.length - 1];
  const how = f.mode === 'lump'
    ? `在 ${ymd(firstDay)} 單筆投入 <b>${yuan(f.amount)}</b>`
    : `從 ${ymd(firstDay)} 起每月投入 <b>${f.monthly.toLocaleString('zh-TW')}</b> 元（共投入 ${yuan(r.principal)}）`;
  const cmp = rows.slice(1).map(x => {
    const diff = r.final - x.res.final;
    const d = Math.abs(diff) < 1 ? '跟你一樣' : `你${diff > 0 ? '多' : '少'} <span class="${cls(diff)}">${yuan(Math.abs(diff))}</span>`;
    return `<li>${x.short}：${yuan(x.res.final)}（${d}）</li>`;
  }).join('');
  const dipNote = f.strategy === 'dip' ? '<p class="note">逢低加碼那幾個月多投的錢，0050、0056、定存也照同樣的時間多投，比較才公平。</p>' : '';
  const late = S.t[0] > dateToDay(startYear, 0, 15)
    ? `<p class="warn">⚠️ ${S.name} 的資料從 ${ymd(S.t[0])} 開始，所以從那天才開始算。</p>` : '';
  $('hero').innerHTML = `
    <p>${how}到 <b>${S.name}</b>（${STRAT_NAME[f.strategy]}），到 ${ymd(lastDay)} 會變成</p>
    <p class="big">${yuan(r.final)}</p>
    <p class="line">${r.profit >= 0 ? '賺了' : '賠了'} <b class="${cls(r.profit)}">${yuan(Math.abs(r.profit))}</b>（總報酬 <span class="${cls(r.totalReturn)}">${pct(r.totalReturn)}</span>，年化 <span class="${cls(r.cagr)}">${pct(r.cagr, 2)}</span>）</p>
    <p class="line">同樣的錢、同樣的時間，如果改成：</p><ul class="cmp">${cmp}</ul>${dipNote}${late}`;
}

function renderChartBlock(r, rows) {
  const series = rows.map(x => ({ label: x.label, short: x.short, color: x.color, values: x.res.values }));
  series.push({ label: '投入本金', short: '本金', color: css('--ink-2'), values: r.principals, dash: true });
  $('legend').innerHTML = series.map(s => `<span><i class="${s.dash ? 'dash' : ''}" style="background:${s.color}"></i>${s.label}</span>`).join('');
  renderChart($('chart'), { days: r.days, series, tip: $('tip') });
}

function renderCompare(rows, f) {
  const h = ['', '最終金額', '賺了', '總報酬', '年化報酬', '最大回撤', '領到配息（淨）', '交易成本', '賣出次數'];
  const body = rows.map(x => {
    const s = x.res, cost = s.fees + s.taxes + s.nhi;
    return `<tr><td><span class="sw" style="background:${x.color}"></span>${x.label}</td>
      <td>${fmtMoney(s.final)}</td><td class="${cls(s.profit)}">${fmtMoney(s.profit)}</td>
      <td class="${cls(s.totalReturn)}">${pct(s.totalReturn)}</td><td class="${cls(s.cagr)}">${pct(s.cagr, 2)}</td>
      <td>${x.key === 'dep' ? '—' : (s.mdd * 100).toFixed(1) + '%'}</td>
      <td>${x.key === 'dep' ? '—' : fmtMoney(s.divNet)}</td><td>${x.key === 'dep' ? '—' : fmtMoney(cost)}</td>
      <td>${x.key === 'dep' ? '—' : s.trades}</td></tr>`;
  }).join('');
  $('compare').innerHTML = `<table><thead><tr>${h.map(t => `<th>${t}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table>`;
  $('costNote').textContent = `年化報酬用 XIRR 計算（考慮每筆錢投入的時間）。最大回撤 = 過程中從最高點最多跌了幾 %。` +
    `交易成本含手續費（0.1425% × ${f.feeDiscount} 折）、證交稅（個股 0.3%／ETF 0.1%）、二代健保（單筆配息 ≥ 2 萬收 2.11%）。` +
    (f.reinvest ? '' : '配息沒有再投入，領到的錢放著照定存利率計息。');
}

function renderYearTable(r, rows) {
  const out = [];
  for (let i = 0; i < r.days.length; i++) {
    const y = dayToDate(r.days[i]).getUTCFullYear();
    const last = i === r.days.length - 1 || dayToDate(r.days[i + 1]).getUTCFullYear() !== y;
    if (last) out.push({ i, y });
  }
  $('yearTable').innerHTML = `<table><thead><tr><th>年底</th><th>投入本金</th>${rows.map(x => `<th>${x.short}</th>`).join('')}</tr></thead><tbody>` +
    out.map(({ i, y }) => `<tr><td>${y}${i === r.days.length - 1 ? '（最新）' : ''}</td><td>${fmtMoney(r.principals[i])}</td>${rows.map(x => `<td>${fmtMoney(x.res.values[i])}</td>`).join('')}</tr>`).join('') +
    '</tbody></table>';
}

function renderDividends(rows, f) {
  const parts = rows.slice(0, 3); // 你的選擇、0050、0056
  const years = new Map();
  parts.forEach((x, k) => {
    for (const e of x.res.divEvents) {
      const y = dayToDate(e.day).getUTCFullYear();
      if (!years.has(y)) years.set(y, [0, 0, 0]);
      years.get(y)[k] += e.gross - e.nhi;
    }
  });
  const ys = [...years.keys()].sort((a, b) => a - b);
  const tot = [0, 1, 2].map(k => parts[k].res.divNet);
  const money = (v) => v ? Math.round(v).toLocaleString('zh-TW') : '—';
  $('divIntro').textContent = (f.reinvest
    ? '配息有自動再投入，所以股數會越滾越多，後面幾年領得比較多。'
    : '配息沒有再投入，股數不變，每年領的錢主要看每股配多少。') +
    '金額已扣二代健保（單筆 ≥ 2 萬收 2.11%）。';
  $('divYear').innerHTML = ys.length
    ? `<table><thead><tr><th>年份</th>${parts.map(x => `<th><span class="sw" style="background:${x.color}"></span>${x.short}</th>`).join('')}</tr></thead><tbody>` +
      ys.map(y => `<tr><td>${y}</td>${years.get(y).map(v => `<td>${money(v)}</td>`).join('')}</tr>`).join('') +
      `<tr class="total"><td>合計</td>${tot.map(v => `<td>${money(v)}</td>`).join('')}</tr></tbody></table>`
    : '<p class="note">這段期間沒有領到配息。</p>';

  const k = +$('divWho').value, who = parts[k];
  $('divDetailTitle').textContent = `${who.short} 每一次配息（${who.res.divEvents.length} 次）`;
  $('divDetail').innerHTML = who.res.divEvents.length
    ? '<table><thead><tr><th>除息日</th><th>每股配息</th><th>殖利率</th><th>持有股數</th><th>領到</th><th>二代健保</th></tr></thead><tbody>' +
      who.res.divEvents.slice().reverse().map(e =>
        `<tr><td>${ymd(e.day)}</td><td>${e.perShare.toFixed(e.perShare < 1 ? 3 : 2)} 元</td><td>${(e.perShare / e.price * 100).toFixed(2)}%</td>` +
        `<td>${Math.round(e.shares).toLocaleString('zh-TW')}</td><td>${Math.round(e.gross - e.nhi).toLocaleString('zh-TW')}</td><td>${e.nhi ? e.nhi.toLocaleString('zh-TW') : '—'}</td></tr>`).join('') +
      '</tbody></table><p class="note">殖利率 = 這次每股配息 ÷ 除息前一天收盤價（單次，不是一整年）。每股配息已換算成現在的股數單位（例如 0050 在 2025 年 1 拆 4）。</p>'
    : '<p class="note">沒有領到配息。</p>';
}

function renderProjection(f, S, A, B) {
  const N = f.projYears;
  const list = [S, A, B].filter((x, k, arr) => arr.findIndex(y => y.code === x.code) === k);
  const how = f.mode === 'lump' ? `單筆投入 ${yuan(f.amount)}` : `每月投入 ${f.monthly.toLocaleString('zh-TW')} 元（共 ${yuan(f.monthly * N * 12)}）`;
  let samples = 0;
  const rowsHtml = list.map(s => {
    const rr = rollingReturns(s, N);
    if (!rr) return `<tr><td>${s.code} ${s.name}</td><td colspan="3">歷史資料不夠長，請把年數調小</td></tr>`;
    samples = Math.max(samples, rr.samples);
    const cell = (r) => `${fmtMoney(projectValue(r, N, f.mode, f.amount, f.monthly))}<br><small class="${cls(r)}">年化 ${pct(r)}</small>`;
    return `<tr><td>${s.code} ${s.name}</td><td>${cell(rr.p10)}</td><td>${cell(rr.p50)}</td><td>${cell(rr.p90)}</td></tr>`;
  }).join('');
  const dep = projectValue(f.depositRate, N, f.mode, f.amount, f.monthly);
  $('projIntro').innerHTML = `如果<b>今天開始</b>${how}，放 <b>${N} 年</b>。用 ${INDEX.list[0].first.slice(0, 4)} 年以來「每一段連續 ${N} 年」的含息報酬率（每月取一個起點，最多 ${samples} 段）推估：` +
    `悲觀 = 最差的 10%、普通 = 中間值、樂觀 = 最好的 10%。只算買進持有、配息再投入，不含交易成本。<b>過去的區間有限，未來可能比悲觀更差。</b>`;
  $('proj').innerHTML = `<table><thead><tr><th>${N} 年後</th><th>悲觀</th><th>普通</th><th>樂觀</th></tr></thead><tbody>${rowsHtml}` +
    `<tr><td>定存 ${(f.depositRate * 100).toFixed(1)}%</td><td colspan="3" style="text-align:center">${fmtMoney(dep)}</td></tr></tbody></table>`;
}

async function init() {
  INDEX = await fetch('data/index.json', { cache: 'no-cache' }).then(r => r.json());
  V = INDEX.updated;
  const etf = INDEX.list.filter(x => x.kind === 'etf'), stk = INDEX.list.filter(x => x.kind !== 'etf');
  const opt = (x) => `<option value="${x.code}">${x.code} ${x.name}</option>`;
  $('asset').innerHTML = `<optgroup label="ETF">${etf.map(opt).join('')}</optgroup><optgroup label="個股">${stk.map(opt).join('')}</optgroup>`;
  $('asset').value = '2330';
  const y0 = Math.min(...INDEX.list.map(x => +x.first.slice(0, 4)));
  const y1 = Math.max(...INDEX.list.map(x => +x.last.slice(0, 4)));
  const years = []; for (let y = y0; y <= y1; y++) years.push(y);
  $('startYear').innerHTML = years.map(y => `<option>${y}</option>`).join('');
  $('endYear').innerHTML = years.map(y => `<option value="${y}">${y === y1 ? y + '（最新）' : y}</option>`).join('');
  $('startYear').value = Math.max(y0, y1 - 10);
  $('endYear').value = y1;
  $('dataNote').textContent = `資料來源：Yahoo Finance（股價）、臺灣證券交易所（除權息）。資料更新到 ${INDEX.updated}，從 ${y0} 年開始。`;
  readHash();

  // 手機：結果卡片不在畫面上時，底部顯示結果列
  new IntersectionObserver(([e]) => $('mbar').classList.toggle('hidden', e.isIntersecting)).observe($('hero'));
  $('mbar').addEventListener('click', () => $('hero').scrollIntoView({ behavior: 'smooth', block: 'start' }));

  let timer;
  const schedule = () => { clearTimeout(timer); timer = setTimeout(() => run().catch(showError), 150); };
  $('form').addEventListener('input', schedule);
  $('form').addEventListener('change', schedule);
  $('divWho').addEventListener('change', () => lastResult && renderDividends(currentRows(), lastResult.f));
  $('toggleTable').addEventListener('click', () => {
    const on = $('yearTable').classList.toggle('hidden') === false;
    $('toggleTable').setAttribute('aria-pressed', on);
    $('toggleTable').textContent = on ? '隱藏表格' : '表格檢視';
  });
  let rw;
  window.addEventListener('resize', () => { clearTimeout(rw); rw = setTimeout(() => lastResult && renderChartBlock(lastResult.r, currentRows()), 150); });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => run().catch(showError));
  await run();
}

function currentRows() {
  const { r, ra, rb, rd } = lastResult;
  return [r, ra, rb, rd].map((res, k) => ({ ...lastRowsMeta()[k], res }));
}
function lastRowsMeta() {
  const { f, S } = lastResult;
  return [
    { key: 'me', label: `你的選擇：${S.name}・${STRAT_NAME[f.strategy]}`, short: S.code === '0050' || S.code === '0056' ? `你的 ${S.code}` : S.name, color: css('--s1') },
    { key: '0050', label: '0050 元大台灣50（買進持有）', short: '0050', color: css('--s2') },
    { key: '0056', label: '0056 元大高股息（買進持有）', short: '0056', color: css('--s3') },
    { key: 'dep', label: `定存（年利率 ${(f.depositRate * 100).toFixed(1)}%）`, short: '定存', color: css('--s4') },
  ];
}

function showError(e) {
  console.error(e);
  $('hero').innerHTML = `<p class="warn">出錯了：${e.message}</p>`;
}

init().catch(showError);
