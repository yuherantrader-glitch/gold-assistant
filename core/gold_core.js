// 金价提示系统 · 核心计算模块（Node 与浏览器通用）
// 所有规则与参数来自项目回测文档（2026-12-01）。研究用途，不构成投资建议。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GoldCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- 参数（与回测一致） ----------
  const P = {
    k95: 2.2,                 // 人民币金价尾部更厚，95% 区间用 ±2.2σ
    limitK: 0.5,              // 挂单距离：0.5 个 5 日 σ
    sellUpK: 1.0,             // 上升趋势卖方可选挂高 1σ
    entryDS: 0.3,             // 利率预期分 20 日上升阈值
    eventMult: { FOMC: 1.6, NFP: 1.15 },  // 事件日波动倍数（回测）
    sentiHi: 0.6, sentiLo: -0.3, sentiMinN: 6,
  };

  // 回测统计（展示用，来源：现货商信息设计与执行规则回测、AI 研报情绪因子回测、利率预期主线回测）
  const STATS = {
    upBuyWait: '上升趋势中压价等回落，历史上平均反而多花约 0.3%',
    upSell: { k05: '+0.31%，76% 情况优于立即卖', k1: '+0.43%，65% 情况优于立即卖', fill05: '约 68%', fill1: '约 40%' },
    downBuy: { k05: '平均基本不吃亏，约 59% 情况更优', fill05: '约 54%' },
    downSell: '下降趋势中挂高等反弹不划算，历史上平均反而少卖约 0.2%',
    entry: { n: 29, up60: '66%', up120: '75%', note: '人民币口径下优势不稳定（2022–26 年低于随机买入）' },
    bandCover: { d5: '71%', d20: '68%' },
  };

  // ---------- 基础工具 ----------
  const sma = (a, n) => { const r = new Array(a.length).fill(NaN); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) r[i] = s / n; } return r; };
  const ema = (a, n) => { const r = new Array(a.length); const al = 2 / (n + 1); for (let i = 0; i < a.length; i++) r[i] = i === 0 ? a[0] : al * a[i] + (1 - al) * r[i - 1]; return r; };
  const round = (x, d = 2) => (x == null || !isFinite(x)) ? null : Math.round(x * 10 ** d) / 10 ** d;

  // 年化波动：0.5×近 20 日 + 0.5×近 1 年（剔除 |日收益|>20% 的异常值）
  function volSigma(closes) {
    const n = closes.length; if (n < 260) return null;
    let s20 = 0, c20 = 0, s = 0, c = 0;
    for (let j = n - 252; j < n; j++) {
      const g = Math.log(closes[j] / closes[j - 1]); if (!isFinite(g) || Math.abs(g) > 0.2) continue;
      s += g * g; c++; if (j >= n - 20) { s20 += g * g; c20++; }
    }
    return 0.5 * Math.sqrt(s20 / c20 * 252) + 0.5 * Math.sqrt(s / c * 252);
  }

  // 价格区间：mults 为窗口内每个交易日的波动倍数（无事件为 1）
  function band(price, sigAnn, days, mults) {
    const m = mults && mults.length ? mults : new Array(days).fill(1);
    const varSum = m.reduce((s, x) => s + x * x, 0);
    const sH = sigAnn * Math.sqrt(varSum / 252);
    return { days, sigma: sH, lo68: price * (1 - sH), hi68: price * (1 + sH), lo95: price * (1 - P.k95 * sH), hi95: price * (1 + P.k95 * sH), eventWidened: varSum > days + 1e-9 };
  }

  // 形位势五步（日线）：+1 破线 +2 拐头 +3 交叉 +4 排列 +5 乖离；负值为空头对应
  function steps(c, ext = 30) {
    const s20 = sma(c, 20), s60 = sma(c, 60), s120 = sma(c, 120), x20 = ema(c, 20), x60 = ema(c, 60), x120 = ema(c, 120);
    return c.map((cl, i) => {
      if (i < 120) return 0; const bias = (cl / x120[i] - 1) * 100; let k = 0;
      if (cl > s20[i] && cl > x20[i]) { k = 1; if (s20[i] > s20[i - 1] && x20[i] > x20[i - 1]) { k = 2; if (s20[i] > s60[i] && x20[i] > x60[i]) { k = 3; if (s60[i] > s120[i] && x60[i] > x120[i] && s60[i] > s60[i - 1]) { k = 4; if (bias >= ext) k = 5; } } } }
      else if (cl < s20[i] && cl < x20[i]) { k = -1; if (s20[i] < s20[i - 1] && x20[i] < x20[i - 1]) { k = -2; if (s20[i] < s60[i] && x20[i] < x60[i]) { k = -3; if (s60[i] < s120[i] && x60[i] < x120[i] && s60[i] < s60[i - 1]) { k = -4; if (bias <= -ext) k = -5; } } } }
      return k;
    });
  }
  const STEP_NAMES = ['破线', '拐头', '交叉', '排列', '乖离'];

  // ---------- 利率预期分（美国财政部 2 年、3 个月） ----------
  // rows: [{d:'YYYY-MM-DD', y2, m3}]，升序。返回 Map(date → S)。标准化只用往年数据（2008 年起扩张窗口）。
  function expectationScore(rows) {
    const R = rows.filter(r => isFinite(r.y2) && isFinite(r.m3));
    R.forEach((x, i) => { x.yr = +x.d.slice(0, 4); x.c1 = i >= 20 ? -(x.y2 - R[i - 20].y2) : null; x.c2 = i >= 60 ? -(x.y2 - R[i - 60].y2) : null; x.c3 = -(x.y2 - x.m3); });
    const comps = ['c1', 'c2', 'c3']; const st = {};
    const years = [...new Set(R.map(x => x.yr))];
    for (const c of comps) { st[c] = {}; const acc = { s: 0, s2: 0, n: 0 }; let yi = 0;
      for (const Y of years) { // 截至 Y 年之前的累计统计
        while (yi < R.length && R[yi].yr < Y) { const v = R[yi][c]; if (R[yi].yr >= 2008 && v != null) { acc.s += v; acc.s2 += v * v; acc.n++; } yi++; }
        if (acc.n > 200) { const m = acc.s / acc.n; st[c][Y] = [m, Math.sqrt(Math.max(acc.s2 / acc.n - m * m, 1e-12))]; }
      } }
    const out = new Map();
    for (const x of R) { let s = 0, ok = true; for (const c of comps) { const z = st[c][x.yr]; if (x[c] == null || !z) { ok = false; break; } s += (x[c] - z[0]) / z[1]; } if (ok) out.set(x.d, s / 3); }
    return out;
  }
  // 把美国日度值对齐到上金所交易日：取严格早于该日的最近一个美国交易日（上金所日盘收盘先于美盘）
  function alignLag(dates, map) {
    const ks = [...map.keys()].sort(); let j = -1;
    return dates.map(d => { while (j + 1 < ks.length && ks[j + 1] < d) j++; return j >= 0 ? map.get(ks[j]) : null; });
  }

  // ---------- 入场信号状态机（库存水位参考） ----------
  // sge: [{d,c}]，S: 对齐后的利率预期分数组
  function entrySignal(sge, S) {
    const c = sge.map(x => x.c); const n = c.length; const m50 = sma(c, 50);
    const dS = S.map((s, i) => (i >= 20 && s != null && S[i - 20] != null) ? s - S[i - 20] : null);
    const on = i => c[i] > m50[i] && dS[i] != null && dS[i] > P.entryDS;
    let lastTrig = -1; for (let i = 0; i < n; i++) if (on(i) && !(i > 0 && on(i - 1))) { let fresh = true; for (let j = Math.max(0, i - 20); j < i; j++) if (on(j)) fresh = false; if (fresh) lastTrig = i; }
    const i = n - 1; const trendUp = c[i] > m50[i]; const rateOK = dS[i] != null && dS[i] > P.entryDS;
    let state;
    // 阶段用现货商的说法：按单采购（等待）→ 准备补库（接近）→ 补库（触发）→ 持库（持有）
    if (trendUp && rateOK && lastTrig >= n - 5) state = '补库';
    else if (lastTrig >= 0 && i - lastTrig <= 60 && trendUp) state = '持库';
    else if (trendUp || rateOK || (c[i] / m50[i] - 1) > -0.02 || (dS[i] != null && dS[i] > P.entryDS - 0.15)) state = '准备补库';
    else state = '按单采购';
    return {
      state, trendUp, rateOK, ma50: m50[i], gapPct: (c[i] / m50[i] - 1) * 100, dS20: dS[i], S: S[i],
      lastTrigger: lastTrig >= 0 ? sge[lastTrig].d : null,
      need: [
        { ok: trendUp, text: `金价站上 50 日线（约 ${Math.round(m50[i] * 10) / 10} 元/克）` },
        { ok: rateOK, text: `利率预期转鸽：利率预期分 20 日上升 > ${P.entryDS}（当前 ${dS[i] == null ? '—' : dS[i].toFixed(2)}）` },
      ],
      stats: STATS.entry,
    };
  }

  // ---------- 今天怎么做（5 个交易日内的执行规则） ----------
  function execution(price, sig5, trendUp) {
    const r1 = x => Math.round(x * 10) / 10;
    if (trendUp) return {
      regime: '上升趋势（50 日线上）',
      buy: { action: '现价补货', price: null, why: STATS.upBuyWait },
      sell: { action: '挂高等待 5 天', price: r1(price * (1 + P.limitK * sig5)), alt: r1(price * (1 + P.sellUpK * sig5)),
        why: `挂 ${r1(price * (1 + P.limitK * sig5))}：历史平均多卖 ${STATS.upSell.k05}，成交率${STATS.upSell.fill05}；更耐心可挂 ${r1(price * (1 + P.sellUpK * sig5))}（${STATS.upSell.k1}，成交率${STATS.upSell.fill1}）。未成交第 5 日按市价卖。` },
    };
    return {
      regime: '下降趋势（50 日线下）',
      buy: { action: '挂低等待 5 天', price: r1(price * (1 - P.limitK * sig5)), why: `挂 ${r1(price * (1 - P.limitK * sig5))}：${STATS.downBuy.k05}，成交率${STATS.downBuy.fill05}。未成交第 5 日按市价补。` },
      sell: { action: '现价出货', price: null, why: STATS.downSell },
    };
  }

  // ---------- 库存水位 ----------
  function inventory(entry, senti) {
    let level, why;
    if (entry.state === '补库' || entry.state === '持库') { level = '高库存'; why = '金价在 50 日线上，且利率预期已转鸽'; }
    else if (entry.trendUp) { level = '正常库存'; why = '金价在 50 日线上，但利率预期未转鸽'; }
    else { level = '低库存'; why = '金价在 50 日线下'; }
    if (senti && senti.n >= P.sentiMinN && entry.trendUp) {
      if (senti.net >= P.sentiHi) why += '；机构一致看多，可维持';
      else if (level === '高库存') { level = '正常偏高'; why += '；但机构看多不一致，降一档'; }
    }
    return { level, why, note: STATS.entry.note };
  }

  // ---------- FedWatch（CBOT 联邦基金期货，按 CME 方法） ----------
  // zq: {'2026-12': 95.925, ...}  meetings: ['2026-12-09', ...]（声明日，美东）
  // target: [lo, hi]（%）  effr: 最新 EFFR（%）
  function fedwatch(zq, meetings, target, effr) {
    const ym = d => d.slice(0, 7);
    const days = s => { const [y, m] = s.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
    const next = s => { let [y, m] = s.split('-').map(Number); m++; if (m > 12) { m = 1; y++; } return `${y}-${String(m).padStart(2, '0')}`; };
    const meetMonths = new Set(meetings.map(ym));
    const spread = effr - (target[0] + target[1]) / 2; // EFFR 相对区间中值的偏离
    let pre = effr; const res = [];
    for (const md of meetings) {
      const M = ym(md); if (zq[M] == null) break;
      const N = days(M), dd = +md.slice(8, 10); const A = 100 - zq[M];
      let post;
      const nx = next(M);
      if (!meetMonths.has(nx) && zq[nx] != null) post = 100 - zq[nx];
      else post = (A * N - pre * dd) / (N - dd);
      res.push({ date: md, pre, post, chgBp: (post - pre) * 100 });
      pre = post;
    }
    // 概率链：每次会议按 25bp 台阶拆分，累积为相对当前区间的分布
    let dist = new Map([[0, 1]]); const mid0 = (target[0] + target[1]) / 2;
    for (const r of res) {
      const steps = (r.post - r.pre) / 0.25; const k = Math.floor(steps), f = steps - k; const nd = new Map();
      for (const [lvl, p] of dist) { nd.set(lvl + k, (nd.get(lvl + k) || 0) + p * (1 - f)); if (f > 1e-9) nd.set(lvl + k + 1, (nd.get(lvl + k + 1) || 0) + p * f); }
      dist = nd;
      r.dist = [...dist.entries()].filter(([, p]) => p > 0.005).sort((a, b) => a[0] - b[0]).map(([lvl, p]) => ({ range: `${(target[0] + lvl * 0.25).toFixed(2)}–${(target[1] + lvl * 0.25).toFixed(2)}%`, moveBp: lvl * 25, p }));
      r.impliedMid = r.post - spread; r.cumBp = (r.impliedMid - mid0) * 100;
    }
    return res;
  }

  // ---------- 利率预期提示（与上次提示基准比较） ----------
  function rateAlerts(fw, y2, base, th = { probPP: 15, sixMBp: 8, y2Bp: 8 }) {
    const out = []; if (!base) return { alerts: out, newBase: snapshotBase(fw, y2) };
    const cur = snapshotBase(fw, y2);
    cur.meet.forEach((m, k) => { const b = base.meet.find(x => x.date === m.date); if (b) { const d = (m.cumBp - b.cumBp) / 25 * 100; if (Math.abs(d) >= th.probPP) out.push({ type: d > 0 ? '偏鹰' : '偏鸽', text: `${m.date} 会议累计定价变化 ${d > 0 ? '+' : ''}${d.toFixed(0)} 个百分点（相当于 ${(m.cumBp - b.cumBp).toFixed(1)}bp）` }); } });
    if (cur.sixM != null && base.sixM != null && Math.abs(cur.sixM - base.sixM) >= th.sixMBp) out.push({ type: cur.sixM > base.sixM ? '偏鹰' : '偏鸽', text: `约 6 个月后隐含利率变化 ${(cur.sixM - base.sixM).toFixed(1)}bp` });
    if (cur.y2 != null && base.y2 != null && Math.abs(cur.y2 - base.y2) * 100 >= th.y2Bp) out.push({ type: cur.y2 > base.y2 ? '偏鹰' : '偏鸽', text: `2 年期美债收益率变化 ${((cur.y2 - base.y2) * 100).toFixed(1)}bp` });
    return { alerts: out, newBase: out.length ? cur : base };
  }
  function snapshotBase(fw, y2) { const m = fw.slice(0, 4).map(x => ({ date: x.date, cumBp: x.cumBp })); const six = fw[Math.min(fw.length - 1, 3)]; return { meet: m, sixM: six ? six.cumBp : null, y2 }; }

  // ---------- 今日归因（人民币金价 = 美元金价 × 汇率 × 溢价） ----------
  function cnyAttribution(sgeToday, sgePrev, gcToday, gcPrev, fxToday, fxPrev) {
    const tot = Math.log(sgeToday / sgePrev), g = Math.log(gcToday / gcPrev), f = Math.log(fxToday / fxPrev);
    const implied = gcToday * fxToday / 31.1035; return {
      totalPct: tot * 100, usdGoldPct: g * 100, fxPct: f * 100, premiumPct: (tot - g - f) * 100,
      premiumYuan: sgeToday - implied, premiumNote: '溢价按期金换算，含期现基差与上金所/美盘收盘时差，近似值',
    };
  }
  // 美元金价日涨跌对实际利率与美元的滚动回归（近 500 日）
  function usdAttribution(rows) { // rows: [{g1, dReal(bp), dDxy(%)}]
    const R = rows.slice(-500).filter(r => [r.g1, r.dReal, r.dDxy].every(isFinite)); if (R.length < 200) return null;
    const X = R.map(r => [1, r.dReal, r.dDxy]), y = R.map(r => r.g1);
    const k = 3, A = Array.from({ length: k }, () => Array(k + 1).fill(0));
    for (let i = 0; i < X.length; i++) for (let a = 0; a < k; a++) { A[a][k] += X[i][a] * y[i]; for (let b = 0; b < k; b++) A[a][b] += X[i][a] * X[i][b]; }
    for (let c = 0; c < k; c++) { let p = c; for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r; [A[c], A[p]] = [A[p], A[c]]; for (let r = 0; r < k; r++) { if (r === c) continue; const f = A[r][c] / A[c][c]; for (let cc = c; cc <= k; cc++) A[r][cc] -= f * A[c][cc]; } }
    const b = A.map((row, i) => row[k] / row[i]); const t = rows[rows.length - 1];
    return { betaReal: b[1], betaDxy: b[2], today: { real: b[1] * t.dReal, dxy: b[2] * t.dDxy, other: t.g1 - b[0] - b[1] * t.dReal - b[2] * t.dDxy, total: t.g1, dReal: t.dReal, dDxy: t.dDxy } };
  }

  // 最小二乘（带常数项）：X 为 [[x1..xk]]，返回 [b0, b1..bk]
  function ols(X, y) {
    const k = X[0].length + 1, A = Array.from({ length: k }, () => Array(k + 1).fill(0));
    for (let i = 0; i < X.length; i++) { const x = [1, ...X[i]]; for (let a = 0; a < k; a++) { A[a][k] += x[a] * y[i]; for (let b = 0; b < k; b++) A[a][b] += x[a] * x[b]; } }
    for (let c = 0; c < k; c++) { let p = c; for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r; [A[c], A[p]] = [A[p], A[c]]; if (Math.abs(A[c][c]) < 1e-12) return null; for (let r = 0; r < k; r++) { if (r === c) continue; const f = A[r][c] / A[c][c]; for (let cc = c; cc <= k; cc++) A[r][cc] -= f * A[c][cc]; } }
    return A.map((row, i) => row[k] / row[i]);
  }
  // 仿世界黄金协会 GRAM 的日度归因：美元金价日涨跌（%）对四类驱动的滚动回归
  // 机会成本·利率 = 10 年实际利率变化（bp）；机会成本·汇率 = 美元指数（%）；风险 = VIX（%）；经济扩张 = 纳指（%）；动量 = 前 5 日金价涨跌（%）
  // 解释已经发生的涨跌，不预测；系数用最近 win 个交易日估计
  const GRAM_KEYS = ['rate', 'usd', 'risk', 'growth', 'mom'];
  const GRAM_NAME = { rate: '机会成本·利率', usd: '机会成本·美元', risk: '风险与不确定性', growth: '经济扩张', mom: '动量', other: '其他（央行购金、资金流等）' };
  function gramAttribution(rows, win = 500, shareWin = 60) { // rows: [{d, g, rate, usd, risk, growth, mom}]，按日期升序
    const R = rows.slice(-win).filter(r => [r.g, ...GRAM_KEYS.map(k => r[k])].every(Number.isFinite)); if (R.length < 250) return null;
    const b = ols(R.map(r => GRAM_KEYS.map(k => r[k])), R.map(r => r.g)); if (!b) return null;
    const con = r => { const o = {}; GRAM_KEYS.forEach((k, j) => o[k] = b[j + 1] * r[k]); o.other = r.g - b[0] - GRAM_KEYS.reduce((s, k) => s + o[k], 0); return o; };
    const S = R.slice(-shareWin), my = S.reduce((s, r) => s + r.g, 0) / S.length, vy = S.reduce((s, r) => s + (r.g - my) ** 2, 0);
    const share = {}; for (const k of [...GRAM_KEYS, 'other']) { const c = S.map(con), mc = c.reduce((s, x) => s + x[k], 0) / c.length; share[k] = vy ? c.reduce((s, x, i) => s + (x[k] - mc) * (S[i].g - my), 0) / vy : 0; }
    const yhat = R.map(r => b[0] + GRAM_KEYS.reduce((s, k, j) => s + b[j + 1] * r[k], 0)), mA = R.reduce((s, r) => s + r.g, 0) / R.length;
    const r2 = 1 - R.reduce((s, r, i) => s + (r.g - yhat[i]) ** 2, 0) / R.reduce((s, r) => s + (r.g - mA) ** 2, 0);
    const sum = arr => { const o = { total: 0 }; for (const k of [...GRAM_KEYS, 'other']) o[k] = 0; arr.forEach(r => { const c = con(r); o.total += r.g; for (const k in c) o[k] += c[k]; }); return o; };
    const t = R[R.length - 1];
    return { date: t.d, beta: Object.fromEntries(GRAM_KEYS.map((k, j) => [k, b[j + 1]])), r2, n: R.length, shareWin: S.length, share,
      today: { ...con(t), total: t.g, from: R[R.length - 2].d, raw: Object.fromEntries(GRAM_KEYS.map(k => [k, t[k]])) },
      m20: { from: R[Math.max(0, R.length - 21)].d, to: t.d, ...sum(R.slice(-20)) },
      week: { from: R[Math.max(0, R.length - 5)].d, to: t.d, ...sum(R.slice(-5)) }, names: GRAM_NAME };
  }

  // ---------- 事件日历（北京时间与上金所反应日） ----------
  // 北京交易日列表 tradingDays（升序 'YYYY-MM-DD'），从 fromDate 起
  function events(fromDate, tradingDays, fomc, extra) {
    const out = [];
    const firstFri = (y, m) => { for (let d = 1; d <= 7; d++) { const dt = new Date(Date.UTC(y, m - 1, d)); if (dt.getUTCDay() === 5) return dt.toISOString().slice(0, 10); } };
    const nextTD = d => tradingDays.find(x => x > d) || null;
    const from = new Date(fromDate + 'T00:00:00Z');
    const hasNFP = (extra || []).some(e => e.type === 'NFP'); // 配置里有官方日程时不再按"第一个周五"推算
    for (let k = 0; k < 3 && !hasNFP; k++) { const dt = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + k, 1)); const d = firstFri(dt.getUTCFullYear(), dt.getUTCMonth() + 1); if (d >= fromDate) out.push({ type: 'NFP', name: '美国非农就业', usDate: d, bjTime: '当晚 21:30（夏令时 20:30）', reactDay: nextTD(d), mult: P.eventMult.NFP, imp: 'high' }); }
    for (const d of fomc) if (d >= fromDate) { const bj = new Date(d + 'T00:00:00Z'); bj.setUTCDate(bj.getUTCDate() + 1); const bjd = bj.toISOString().slice(0, 10); out.push({ type: 'FOMC', name: '美联储议息（FOMC）', usDate: d, bjTime: `${bjd} 凌晨 3:00（夏令时 2:00）`, reactDay: tradingDays.find(x => x >= bjd) || bjd, mult: P.eventMult.FOMC, imp: 'high' }); }
    for (const e of (extra || [])) if (e.usDate >= fromDate) out.push(Object.assign({ mult: 1, imp: 'mid', reactDay: e.reactDay || nextTD(e.usDate) }, e));
    return out.sort((a, b) => (a.usDate < b.usDate ? -1 : 1));
  }

  // ---------- 机构情绪（交易可查 AI 研报） ----------
  function sentiment(list) {
    if (!list || !list.length) return null;
    const v = list.map(x => x.viewpoint); const bull = v.filter(x => x === 1).length, bear = v.filter(x => x === -1).length, side = v.length - bull - bear;
    const net = (bull - bear) / v.length; let read;
    if (v.length < P.sentiMinN) read = '家数不足，仅供参考';
    else if (net <= P.sentiLo) read = '极度看空：历史上短线常有反弹（5 日上涨约 70%），但 20 日上涨只有约 36%，不代表见底';
    else if (net >= P.sentiHi) read = '一致看多：在上升趋势中，历史上之后 20 日表现较好（样本少）';
    else read = '分歧：情绪主要跟随价格，无独立方向含义';
    return { n: v.length, bull, side, bear, net, read, items: list.map(x => ({ org: x.brokerName || x.orgName || '', view: x.viewpoint, intensity: x.intensity, reason: x.reason, date: x.reportDate, title: x.reportTitle })) };
  }

  // ---------- 今日结论（页面结论卡与推送共用的说法） ----------
  function conclusion(inv, entry, action, evs) {
    const f1 = x => (Math.round(x * 10) / 10).toFixed(1), f0 = x => Math.round(x).toLocaleString('en-US');
    const lv = inv.level, hi = /高/.test(lv);
    const head = lv === '低库存' ? '低库存：按单采购，不囤货' : hi ? '可以补库：提高库存' : '正常库存：正常备货';
    const buy = action.buy.price ? `挂 ${f1(action.buy.price)} 等 5 天` : '现价补货';
    const sell = action.sell.price ? `挂 ${f1(action.sell.price)} 等 5 天` : '现价出货';
    const lines = [];
    const ev = (evs || []).find(e => e.inWindow5 && e.mult > 1);
    if (ev) lines.push(`${ev.usDate.slice(5)} ${ev.type === 'NFP' ? '非农' : ev.type === 'FOMC' ? '美联储议息' : ev.name}，上金所反应看 ${String(ev.reactDay).slice(5)}：大额买卖拆两半`);
    if (inv.ma150 != null) {
      if (lv === '低库存') lines.push(`加库存还差：金价站上 150 日线（约 ${f0(inv.ma150)} 元）`);
      else if (!hi) lines.push(`回调中：重新站上 50 日线（约 ${f0(inv.ma50)} 元）再补库`);
      else lines.push(`可以补库：跌破 150 日线（约 ${f0(inv.ma150)} 元）时改回按单采购`);
    } else {
    const miss = []; if (!entry.trendUp) miss.push(`金价站上 50 日线（约 ${f0(entry.ma50)} 元）`); if (!entry.rateOK) miss.push('2 年期美债回落、加息预期降温');
    if (entry.state === '按单采购' || entry.state === '准备补库') lines.push(`加库存还差：${miss.join('、')}`);
    else if (entry.state === '补库') lines.push('补库信号刚出现：可以把库存往上加');
    else lines.push(`持库中：跌破 50 日线（约 ${f0(entry.ma50)} 元）时降回正常库存`);
    }
    return { head, buy, sell, lines };
  }

  return { P, STATS, sma, ema, round, volSigma, band, steps, STEP_NAMES, expectationScore, alignLag, entrySignal, execution, inventory, fedwatch, rateAlerts, cnyAttribution, usdAttribution, ols, gramAttribution, GRAM_NAME, events, sentiment, conclusion };
});
