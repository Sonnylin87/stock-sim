// 模擬引擎：純函式，不碰 DOM，瀏覽器跟 node 都能跑。
// 時間單位：day = 從 2000-01-01 起算的天數。

export const EPOCH_MS = Date.UTC(2000, 0, 1);
export const DAY_MS = 86400000;
export const dayToDate = (d) => new Date(EPOCH_MS + d * DAY_MS);
export const dateToDay = (y, m = 0, dd = 1) => Math.round((Date.UTC(y, m, dd) - EPOCH_MS) / DAY_MS);

const FEE_RATE = 0.001425;          // 手續費
const TAX = { stock: 0.003, etf: 0.001 }; // 證交稅（賣出時）
const NHI_RATE = 0.0211;            // 二代健保補充保費
const NHI_THRESHOLD = 20000;        // 單筆配息 ≥ 2 萬才收

/** 把 data/*.json 轉成方便計算的形式，並算出「含息報酬指數」tr（給技術指標用，避免除息缺口誤判） */
export function prepareSeries(raw) {
  const n = raw.dd.length;
  const t = new Int32Array(n);
  let s = 0;
  for (let i = 0; i < n; i++) { s += raw.dd[i]; t[i] = s; }
  const c = Float64Array.from(raw.c);
  const div = new Map(raw.div.map(([d, v]) => [d, v]));
  const tr = new Float64Array(n);
  tr[0] = c[0];
  for (let i = 1; i < n; i++) tr[i] = tr[i - 1] * (c[i] + (div.get(t[i]) || 0)) / c[i - 1];
  return { code: raw.code, name: raw.name, kind: raw.kind, t, c, div, tr };
}

function sma(arr, n) {
  const out = new Float64Array(arr.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    sum += arr[i];
    if (i >= n) sum -= arr[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

/** 每天「收盤後」的訊號：true = 想持有。第 i 天的交易用第 i-1 天的訊號（不偷看當天）。 */
function signals(S, strat) {
  const n = S.t.length;
  const want = new Uint8Array(n);
  if (strat.type === 'ma') {
    const m = sma(S.tr, strat.n);
    for (let i = 0; i < n; i++) want[i] = !isNaN(m[i]) && S.tr[i] > m[i] ? 1 : 0;
  } else if (strat.type === 'cross') {
    const a = sma(S.tr, strat.short), b = sma(S.tr, strat.long);
    for (let i = 0; i < n; i++) want[i] = !isNaN(b[i]) && a[i] > b[i] ? 1 : 0;
  } else {
    want.fill(1); // hold、dip 都一直持有
  }
  return want;
}

function firstIndexAtOrAfter(t, day) {
  let lo = 0, hi = t.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < day) lo = m + 1; else hi = m; }
  return lo;
}

/**
 * 產生投入現金流 [{day, amount}]（只用到交易日）。
 * dip 策略：定期定額時，若前一天的含息價比近 252 個交易日高點跌超過 pct，當月投入加倍。
 */
export function buildFlows(S, opt) {
  const i0 = firstIndexAtOrAfter(S.t, opt.startDay);
  const i1 = firstIndexAtOrAfter(S.t, opt.endDay + 1) - 1;
  if (i0 > i1) return [];
  if (opt.mode === 'lump') return [{ day: S.t[i0], i: i0, amount: opt.amount }];
  const flows = [];
  let lastMonth = -1;
  for (let i = i0; i <= i1; i++) {
    const d = dayToDate(S.t[i]);
    const ym = d.getUTCFullYear() * 12 + d.getUTCMonth();
    if (ym === lastMonth) continue;
    lastMonth = ym;
    let amt = opt.monthly;
    if (opt.strategy.type === 'dip' && i > 0) {
      let hi = 0;
      for (let k = Math.max(0, i - 252); k < i; k++) hi = Math.max(hi, S.tr[k]);
      if (S.tr[i - 1] <= hi * (1 - opt.strategy.pct / 100)) amt *= 2;
    }
    flows.push({ day: S.t[i], amount: amt });
  }
  return flows;
}

/**
 * 跑一條模擬。
 * opt: {startDay, endDay, flows, reinvest, strategy, feeDiscount, depositRate}
 * 回傳 {days[], values[], principal[], ...統計}
 */
export function simulate(S, opt) {
  const feeRate = FEE_RATE * opt.feeDiscount;
  const taxRate = TAX[S.kind] ?? TAX.stock;
  const want = signals(S, opt.strategy);
  const i0 = firstIndexAtOrAfter(S.t, opt.startDay);
  const i1 = firstIndexAtOrAfter(S.t, opt.endDay + 1) - 1;
  const flowByDay = new Map();
  for (const f of opt.flows) { // 對到這檔標的「當天或之後第一個交易日」（各檔交易日可能差一兩天）
    const k = firstIndexAtOrAfter(S.t, f.day);
    if (k > i1) continue;
    flowByDay.set(S.t[k], (flowByDay.get(S.t[k]) || 0) + f.amount);
  }

  let shares = 0, cash = 0, pocket = 0; // pocket = 不再投入的配息
  let fees = 0, taxes = 0, nhi = 0, divGross = 0, trades = 0, principal = 0;
  const divEvents = []; // 每次領息：{day, perShare, shares, gross, nhi, price}
  let units = 0; // 用來算時間加權淨值（最大回撤）
  const days = [], values = [], principals = [], navs = [];
  const dailyRate = Math.log(1 + opt.depositRate) / 365;

  const buyAll = (px) => {
    const q = Math.floor(cash / (px * (1 + feeRate)));
    if (q <= 0) return;
    const cost = q * px;
    const fee = Math.max(1, Math.round(cost * feeRate));
    if (cost + fee > cash) return;
    cash -= cost + fee; shares += q; fees += fee;
  };
  const sellAll = (px) => {
    if (shares <= 0) return;
    const gross = shares * px;
    const fee = Math.max(1, Math.round(gross * feeRate));
    const tax = Math.round(gross * taxRate);
    cash += gross - fee - tax; fees += fee; taxes += tax; shares = 0; trades++;
  };

  for (let i = i0; i <= i1; i++) {
    const day = S.t[i], px = S.c[i];
    if (i > i0) { // 現金生息
      const g = Math.exp(dailyRate * (day - S.t[i - 1]));
      cash *= g; pocket *= g;
    }
    // 除息：前一天收盤持有的股數領息
    const dv = S.div.get(day);
    if (dv && shares > 0) {
      const gross = shares * dv;
      const h = gross >= NHI_THRESHOLD ? Math.round(gross * NHI_RATE) : 0;
      divGross += gross; nhi += h;
      divEvents.push({ day, perShare: dv, shares, gross, nhi: h, price: S.c[i - 1] });
      if (opt.reinvest) cash += gross - h; else pocket += gross - h;
    }
    const valueBefore = shares * px + cash + pocket;
    const nav = units > 0 ? valueBefore / units : 1;
    const flow = flowByDay.get(day) || 0;
    if (flow) { cash += flow; principal += flow; units += flow / nav; }

    const inMarket = i === 0 ? want[0] : want[i - 1];
    if (inMarket) buyAll(px); else sellAll(px);

    const v = shares * px + cash + pocket;
    days.push(day); values.push(v); principals.push(principal);
    navs.push(units > 0 ? v / units : 1);
  }

  const final = values.length ? values[values.length - 1] : 0;
  let peak = -Infinity, mdd = 0;
  for (const x of navs) { peak = Math.max(peak, x); mdd = Math.min(mdd, x / peak - 1); }
  const xirrFlows = [...flowByDay].sort((a, b) => a[0] - b[0]).map(([day, a]) => ({ day, amount: -a }));
  if (days.length) xirrFlows.push({ day: days[days.length - 1], amount: final });
  return {
    days, values, principals, final, principal, profit: final - principal,
    totalReturn: principal ? final / principal - 1 : 0,
    cagr: xirr(xirrFlows), mdd, divEvents, divGross, divNet: divGross - nhi, nhi, fees, taxes, trades,
  };
}

/** 純定存：同樣的現金流放銀行 */
export function simulateDeposit(dayList, flows, rate) {
  const dailyRate = Math.log(1 + rate) / 365;
  const fb = new Map();
  for (const f of flows) fb.set(f.day, (fb.get(f.day) || 0) + f.amount);
  let bal = 0, principal = 0, prev = null;
  const values = [], principals = [];
  for (const d of dayList) {
    if (prev !== null) bal *= Math.exp(dailyRate * (d - prev));
    const f = fb.get(d) || 0; bal += f; principal += f;
    values.push(bal); principals.push(principal); prev = d;
  }
  const final = values.length ? values[values.length - 1] : 0;
  const xf = flows.map(f => ({ day: f.day, amount: -f.amount }));
  if (dayList.length) xf.push({ day: dayList[dayList.length - 1], amount: final });
  return { days: dayList, values, principals, final, principal, profit: final - principal,
    totalReturn: principal ? final / principal - 1 : 0, cagr: xirr(xf), mdd: 0, divEvents: [],
    divGross: 0, divNet: 0, nhi: 0, fees: 0, taxes: 0, trades: 0 };
}

/** 年化報酬率（XIRR）：用二分法解 Σ amount/(1+r)^(年) = 0 */
export function xirr(flows) {
  if (flows.length < 2) return 0;
  const d0 = flows[0].day;
  const f = (r) => flows.reduce((s, x) => s + x.amount / Math.pow(1 + r, (x.day - d0) / 365.25), 0);
  let lo = -0.9999, hi = 10;
  if (f(lo) * f(hi) > 0) return NaN;
  for (let k = 0; k < 200; k++) {
    const m = (lo + hi) / 2;
    if (f(lo) * f(m) <= 0) hi = m; else lo = m;
  }
  return (lo + hi) / 2;
}

/**
 * 未來推估：用過去「任意連續 N 年」的含息年化報酬率（每月取一個起點），取第 10/50/90 百分位。
 * 回傳 {years, samples, p10, p50, p90} 或 null（歷史太短）。
 */
export function rollingReturns(S, years) {
  const span = Math.round(years * 365.25);
  const out = [];
  let lastMonth = -1;
  for (let i = 0; i < S.t.length; i++) {
    const d = dayToDate(S.t[i]);
    const ym = d.getUTCFullYear() * 12 + d.getUTCMonth();
    if (ym === lastMonth) continue;
    lastMonth = ym;
    const j = firstIndexAtOrAfter(S.t, S.t[i] + span);
    if (j >= S.t.length) break;
    out.push(Math.pow(S.tr[j] / S.tr[i], 365.25 / (S.t[j] - S.t[i])) - 1);
  }
  if (out.length < 12) return null;
  out.sort((a, b) => a - b);
  const q = (p) => out[Math.min(out.length - 1, Math.max(0, Math.round(p * (out.length - 1))))];
  return { years, samples: out.length, p10: q(0.1), p50: q(0.5), p90: q(0.9) };
}

/** 給一個年化報酬率，推估 N 年後的金額（單筆或每月定額） */
export function projectValue(r, years, mode, amount, monthly) {
  if (mode === 'lump') return amount * Math.pow(1 + r, years);
  const months = Math.round(years * 12);
  let v = 0;
  for (let k = 0; k < months; k++) v += monthly * Math.pow(1 + r, (months - k) / 12);
  return v;
}
