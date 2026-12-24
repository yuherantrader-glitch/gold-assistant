// 金价执行助手 · 数据管道（Node 20+，零依赖）
// 取数 → 计算 → site/data/latest.json → 按状态变化推送。
// 用法：node pipeline/build.mjs            （MODE=auto|brief|test，默认 auto）
// 研究用途，不构成投资建议。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const G = require('../core/gold_core.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/manual.json'), 'utf8'));
const MODE = process.env.MODE || 'auto';
const OFFLINE = process.env.OFFLINE === '1'; // 只用缓存（本地测试）
const CACHE = path.join(ROOT, 'data/cache');
const OUT = path.join(ROOT, 'site/data');
const STATE_PATH = path.join(ROOT, 'data/state.json');
fs.mkdirSync(CACHE, { recursive: true }); fs.mkdirSync(path.join(OUT, 'archive'), { recursive: true });

const UA = { 'User-Agent': 'Mozilla/5.0 (gold-assistant)' };
const errors = [];
const readJ = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeJ = (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 1));
const nyDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const bjDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const bjTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

async function http(url, opt = {}, retries = 2, timeout = 25000) {
  if (OFFLINE) throw new Error('offline');
  for (let i = 0; i <= retries; i++) {
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeout);
    try { const r = await fetch(url, { ...opt, headers: { ...UA, ...(opt.headers || {}) }, signal: ac.signal }); clearTimeout(t); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.text(); }
    catch (e) { clearTimeout(t); if (i === retries) throw e; await new Promise(s => setTimeout(s, 2000 * (i + 1))); }
  }
}
async function safe(name, fn, fallback) { try { return await fn(); } catch (e) { errors.push(`${name}: ${e.message}`); return fallback; } }

// ---------- 取数 ----------
async function fetchSGE() {
  const cp = path.join(CACHE, 'sge_au9999.json'); const cache = readJ(cp, []);
  const rows = await safe('上金所 Au99.99', async () => {
    const t = await http('https://www.sge.com.cn/graph/Dailyhq', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', Referer: 'https://www.sge.com.cn/sjzx/mrhq' }, body: 'instid=Au99.99' });
    return JSON.parse(t).time.filter(x => x[2] > 0).map(x => ({ d: x[0], o: +x[1], c: +x[2], l: +x[3], h: +x[4] }));
  }, null);
  if (rows && rows.length > 500) { writeJ(cp, rows); return rows; }
  if (cache.length) errors.push('上金所：使用缓存'); return cache;
}

// 上金所分时最新价的真实时刻：夜盘 20:00–23:59 属于下一交易日，00:00–02:30 是交易日当天凌晨。
// 由交易日和 hhmm 反推实际时间（周一的夜盘在上周五晚上），晚于现在则视为无效。
function sgeActualTime(L) {
  if (!L || !L.date || !/^\d\d:\d\d$/.test(L.hhmm || '')) return null;
  let d = new Date(L.date + 'T00:00:00Z');
  if (L.hhmm >= '20:00' || L.hhmm <= '02:30') { do { d = new Date(d - 864e5); } while ([0, 6].includes(d.getUTCDay())); }
  if (L.hhmm <= '02:30') d = new Date(+d + 864e5); // 凌晨部分：前一工作日的次日（周一交易日的凌晨盘在周六）
  const T = Date.parse(d.toISOString().slice(0, 10) + 'T' + L.hhmm + ':00+08:00');
  return T <= Date.now() + 5 * 60e3 ? T : null;
}

// 上金所分时（官网分时图接口，延迟约 1–2 分钟）：返回最新价与数据时间（北京）
async function fetchSgeLive() {
  const t = await http('https://www.sge.com.cn/graph/quotations', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', Referer: 'https://www.sge.com.cn/' }, body: 'instid=Au99.99' });
  const j = JSON.parse(t); const i = j.times.indexOf(j.now); const p = +j.data[i];
  const m = /(\d{4})年(\d{2})月(\d{2})日 (\d{2}):(\d{2}):(\d{2})/.exec(j.delaystr || ''); if (!m || !(p > 0)) return null;
  const time = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`);
  const o = { price: p, time, hhmm: j.now, high: j.max, low: j.min, date: `${m[1]}-${m[2]}-${m[3]}`, series: j.times.slice(0, i + 1).map((t, k) => [t, +j.data[k]]).filter(x => x[1] > 0) };
  o.time = sgeActualTime(o) || time; // 夜盘时间按真实时刻
  return o;
}

// ---------- 价位概率模型（v1.6）----------
// 一天波动 σ = 0.3 × 黄金波动率指数 GVZ/√252 + 0.7 × 近 20 日振幅法（Parkinson）；
// 再用最近 3 年上金所日线，按"距离 / σ"统计 1、2 天内摸到的比例（滚动校准，期金 2019–2026 样本外各年偏差 ±1.5pp 内）
function sigSeries(rows, gvz) {
  const gd = gvz && gvz.rows ? gvz.rows : []; let j = -1; const out = [];
  for (let i = 0; i < rows.length; i++) {
    while (j + 1 < gd.length && gd[j + 1].d < rows[i].d) j++;
    let pk = null;
    if (i >= 19) { let s = 0, m = 0; for (let k = i - 19; k <= i; k++) { const r = rows[k]; if (r.h > 0 && r.l > 0 && r.h >= r.l) { s += Math.log(r.h / r.l) ** 2; m++; } } if (m >= 15) pk = Math.sqrt(s / m / (4 * Math.LN2)); }
    const fresh = j >= 0 && (Date.parse(rows[i].d) - Date.parse(gd[j].d)) <= 6 * 864e5;
    const gv = fresh ? gd[j].c / 100 / Math.sqrt(252) : null;
    out.push(pk == null ? null : gv ? 0.3 * gv + 0.7 * pk : pk);
  }
  return out;
}
const KS = Array.from({ length: 40 }, (_, i) => +(0.1 * (i + 1)).toFixed(1)); // 0.1–4.0 σ
function touchModel(rows, sg, years = 3, keep = null) {
  const n = rows.length, from = typeof years === 'string' ? years : new Date(Date.parse(rows[n - 1].d) - years * 365.25 * 864e5).toISOString().slice(0, 10);
  const M = {};
  for (const h of [1, 2]) {
    const S = { up: KS.map(() => 0), dn: KS.map(() => 0), gu: KS.map(() => 0), gd: KS.map(() => 0) }; let cnt = 0;
    for (let i = 0; i < n - h; i++) {
      if (rows[i].d < from || !sg[i] || (keep && !keep(i))) continue; const c = rows[i].c, s = sg[i];
      let hi = -Infinity, lo = Infinity; for (let k = 1; k <= h; k++) { hi = Math.max(hi, rows[i + k].h / c - 1); lo = Math.min(lo, rows[i + k].l / c - 1); }
      const end = (rows[i + h].c / c - 1) / s; hi /= s; lo /= s; cnt++;
      KS.forEach((k, j) => { if (hi >= k) { S.up[j]++; S.gu[j] += k; } else S.gu[j] += end; if (-lo >= k) { S.dn[j]++; S.gd[j] += k; } else S.gd[j] -= end; });
    }
    M[h] = { n: cnt, up: S.up.map(x => x / cnt), dn: S.dn.map(x => x / cnt), gu: S.gu.map(x => x / cnt), gd: S.gd.map(x => x / cnt) };
  }
  M.from = from; return M;
}
const kInterp = (arr, k) => { if (k <= KS[0]) return arr[0]; if (k >= KS[KS.length - 1]) return arr[arr.length - 1]; const j = Math.min(KS.length - 2, Math.floor(k / 0.1 + 1e-9) - 1), t = (k - KS[j]) / 0.1; return arr[j] * (1 - t) + arr[j + 1] * t; };
// 从现在到 deadline 当天 15:30 剩余的上金所交易分钟（夜盘 20:00–02:30 属于下一交易日；日盘 9:00–11:30、13:30–15:30）
function tradingMinutes(nowMs, deadline, isTD) {
  const sess = []; const d = new Date(deadline + 'T00:00:00Z'); let guard = 0; const days = [];
  for (let x = new Date(Date.parse(new Date(nowMs + 8 * 3600e3).toISOString().slice(0, 10) + 'T00:00:00Z')); x <= d && guard < 15; x.setUTCDate(x.getUTCDate() + 1), guard++) { const s = x.toISOString().slice(0, 10); if (isTD(s)) days.push(s); }
  let prevTD = null; { const x = new Date(Date.parse(days[0] || deadline) - 864e5); for (let g = 0; g < 10; g++, x.setUTCDate(x.getUTCDate() - 1)) { const s = x.toISOString().slice(0, 10); if (isTD(s)) { prevTD = s; break; } } }
  const T = (day, hm) => Date.parse(`${day}T${hm}:00+08:00`);
  days.forEach((day, i) => { const pv = i ? days[i - 1] : prevTD; if (pv) { const nx = new Date(Date.parse(pv) + 864e5).toISOString().slice(0, 10); sess.push([T(pv, '20:00'), T(nx, '02:30')]); } sess.push([T(day, '09:00'), T(day, '11:30')], [T(day, '13:30'), T(day, '15:30')]); });
  return sess.reduce((m, [a, b]) => m + Math.max(0, (b - Math.max(a, nowMs)) / 60e3), 0);
}
// 某个价位在期限内被摸到的概率与平均改善（元/克，相对现价；没摸到按期限末价格成交）
function levelStat(M, side, base, price, sigEff1, tau) {
  const d = side === 'sell' ? price - base : base - price; if (d <= 0) return null;
  const h = tau <= 1 ? 1 : 2, scale = Math.sqrt(tau / h), sH = base * sigEff1 * scale; // sH：把 h 天的统计缩放到剩余时间
  const k = d / sH, A = M[h];
  return { prob: kInterp(side === 'sell' ? A.up : A.dn, k), gain: kInterp(side === 'sell' ? A.gu : A.gd, k) * sH };
}

// ---------- 偏涨日评分（v1.8）----------
// 逻辑回归权重：期金 2015–2021 年拟合（目标：2 天内涨过 +0.5σ），2022–2026 样本外评分前 20% 的日子成交 78% vs 其他 72%
const OPP_W = { c: 0.46, r: -0.18, up: 0.16, tip: 0.16, dx: -0.02, nq: 0.06, btc: 0.08, vix: 0.12, dropTail: 0.24, jumpTail: 0.27 };
// 理由按世界黄金协会 GRAM 的四类驱动归类（v2.0）
const OPP_NAME = { r: '动量：金价前一天下跌', up: '动量：上升趋势', tip: '机会成本：实际利率下降', nq: '经济扩张：美股上涨', btc: '风险偏好：加密货币上涨', vix: '风险：市场波动升温', dropTail: '动量：急跌后易回补', jumpTail: '动量：急涨后冲劲延续', dx: '机会成本：美元走弱' };
function oppSeries(Y) { // Y: {gc, tip, nq, btc, vix, dx} 各为 yahoo() 结果
  // 用"最近一个已过美东 17:00 的交易日"截断（期金 18:00 开夜盘后，当天日线会被 yahoo() 当成未收完）
  const nyNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const lc = new Date(nyNow); if (nyNow.getHours() < 17) lc.setDate(lc.getDate() - 1); while (lc.getDay() === 0 || lc.getDay() === 6) lc.setDate(lc.getDate() - 1);
  const lastClosed = `${lc.getFullYear()}-${String(lc.getMonth() + 1).padStart(2, '0')}-${String(lc.getDate()).padStart(2, '0')}`;
  const cut = x => x && x.all ? { rows: x.all.filter(r => r.d <= lastClosed) } : x;
  Y = { gc: cut(Y.gc), tip: cut(Y.tip), nq: cut(Y.nq), btc: Y.btc && Y.btc.all ? { rows: Y.btc.all.filter(r => r.d <= lastClosed) } : Y.btc, vix: cut(Y.vix), dx: cut(Y.dx) };
  if (!Y.gc || !Y.gc.rows || Y.gc.rows.length < 300) return null;
  const at = (src) => { const m = new Map(); if (src && src.rows) src.rows.forEach(x => m.set(x.d, x.c)); return m; };
  const T = at(Y.tip), N = at(Y.nq), V = at(Y.vix), X = at(Y.dx), Bs = Y.btc && Y.btc.rows ? Y.btc.rows : [];
  const bAt = d => { let lo = 0, hi = Bs.length - 1, r = null; while (lo <= hi) { const m = (lo + hi) >> 1; if (Bs[m].d <= d) { r = Bs[m].c; lo = m + 1; } else hi = m - 1; } return r; };
  const g = Y.gc.rows, out = []; const L = i => Math.log(g[i].c / g[i - 1].c); const cl = (x, a) => Math.max(-a, Math.min(a, x));
  for (let i = 251; i < g.length; i++) {
    let s20 = 0, s250 = 0; for (let k = i - 19; k <= i; k++) s20 += L(k) ** 2; for (let k = i - 249; k <= i; k++) s250 += L(k) ** 2;
    const sg = 0.5 * Math.sqrt(s20 / 20) + 0.5 * Math.sqrt(s250 / 250), d = g[i].d, p = g[i - 1].d;
    let ma = 0; for (let k = i - 49; k <= i; k++) ma += g[k].c; ma /= 50;
    const rr = (m) => m.has(d) && m.has(p) ? m.get(d) / m.get(p) - 1 : 0;
    const b0 = bAt(p), b1 = bAt(d), r = L(i) / sg;
    const f = { r: cl(r, 4), up: g[i].c > ma ? 1 : 0, tip: cl(rr(T) / 0.004, 4), dx: cl(rr(X) / 0.005, 4), nq: cl(N.has(d) && N.has(p) ? Math.log(N.get(d) / N.get(p)) / 0.015 : 0, 4),
      btc: cl(b0 && b1 ? Math.log(b1 / b0) / 0.05 : 0, 4), vix: cl(rr(V) / 0.1, 4), dropTail: Math.max(0, -r - 1.5), jumpTail: Math.max(0, r - 1.5) };
    let z = OPP_W.c; for (const k in f) z += OPP_W[k] * f[k];
    out.push({ d, z, f, i, sg });
  }
  out.g = g; return out;
}

// 按期限的执行规则回测：rows = [{d,o,c,l,h}]（上金所 Au99.99 日线，按日期升序）
// 返回 { buy|sell: { up|down: { h: { best:{k,gain,better,fill,n}, all:[...] } } } }
function horizonTable(rows, opt = {}) {
  const H = opt.H || [1, 2, 3, 5, 10], K = opt.K || [0.25, 0.5, 1], from = opt.from || '2018-01-01', recent = opt.recent || '2022-01-01';
  const c = rows.map(r => r.c), n = rows.length;
  const lr = c.map((x, i) => i ? Math.log(x / c[i - 1]) : 0);
  const sd = (i, k) => { let s = 0, s2 = 0; for (let t = i - k; t < i; t++) { s += lr[t]; s2 += lr[t] * lr[t]; } const m = s / k; return Math.sqrt(Math.max(0, s2 / k - m * m) * k / (k - 1)); };
  let run = 0; const ma = []; for (let i = 0; i < n; i++) { run += c[i]; if (i >= 50) run -= c[i - 50]; ma.push(i >= 49 ? run / 50 : NaN); }
  const acc = {};
  const add = (side, reg, h, k, g, filled, isRecent) => {
    const key = `${side}|${reg}|${h}|${k}`; const a = acc[key] || (acc[key] = { n: 0, g: 0, b: 0, f: 0, rn: 0, rg: 0 });
    a.n++; a.g += g; if (g > 0) a.b++; if (filled) a.f++; if (isRecent) { a.rn++; a.rg += g; }
  };
  for (let i = 260; i < n - 1; i++) {
    if (rows[i].d < from) continue;
    const sigD = 0.5 * sd(i + 1, 20) + 0.5 * sd(i + 1, 250); // 日波动（含当天）
    const reg = c[i] > ma[i] ? 'up' : 'down'; const isRecent = rows[i].d >= recent;
    for (const h of H) {
      if (i + h >= n) continue;
      const sh = sigD * Math.sqrt(h); let lo = Infinity, hi = -Infinity;
      for (let t = i + 1; t <= i + h; t++) { lo = Math.min(lo, rows[t].l); hi = Math.max(hi, rows[t].h); }
      const endC = c[i + h];
      for (const k of K) {
        const lb = c[i] * (1 - k * sh), ls = c[i] * (1 + k * sh);
        const fb = lo <= lb, fs = hi >= ls;
        add('buy', reg, h, k, fb ? (c[i] - lb) / c[i] : (c[i] - endC) / c[i], fb, isRecent);
        add('sell', reg, h, k, fs ? (ls - c[i]) / c[i] : (endC - c[i]) / c[i], fs, isRecent);
      }
    }
  }
  const out = {};
  for (const side of ['buy', 'sell']) { out[side] = {}; for (const reg of ['up', 'down']) { out[side][reg] = {}; for (const h of H) {
    const all = K.map(k => { const a = acc[`${side}|${reg}|${h}|${k}`]; return a && { k, n: a.n, gain: a.g / a.n * 100, better: a.b / a.n * 100, fill: a.f / a.n * 100, rgain: a.rn ? a.rg / a.rn * 100 : null, rn: a.rn }; }).filter(Boolean);
    // 只有全样本与 2022 年后都为正的挂单距离才采用；否则现价成交
    const ok = all.filter(x => x.gain > 0.02 && x.rgain != null && x.rgain > 0.02 && x.n >= 100);
    const best = ok.sort((a, b) => b.gain - a.gain)[0] || null;
    out[side][reg][h] = { best, all };
  } } }
  return out;
}

async function fetchTreasury(kind) { // kind: nominal | real
  const type = kind === 'real' ? 'daily_treasury_real_yield_curve' : 'daily_treasury_yield_curve';
  const cp = path.join(CACHE, `treasury_${kind}.json`); const cache = readJ(cp, {});
  const yNow = +bjDate.format(new Date()).slice(0, 4);
  for (let y = 2007; y <= yNow; y++) {
    if (cache[y] && y < yNow - 1) continue;
    const rows = await safe(`财政部 ${kind} ${y}`, async () => {
      const t = await http(`https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${y}/all?type=${type}&field_tdr_date_value=${y}&page&_format=csv`);
      const L = t.trim().split('\n'); const h = L[0].split(',').map(s => s.replace(/"/g, '').trim());
      const idx = k => h.findIndex(x => x.toUpperCase() === k.toUpperCase());
      const i3 = idx('3 Mo'), i2 = idx('2 Yr'), i10 = idx('10 Yr');
      return L.slice(1).map(l => { const p = l.split(','); const [mm, dd, yy] = p[0].split('/'); return { d: `${yy}-${mm}-${dd}`, m3: i3 >= 0 ? +p[i3] : null, y2: i2 >= 0 ? +p[i2] : null, y10: i10 >= 0 ? +p[i10] : null }; });
    }, null);
    if (rows) cache[y] = rows;
  }
  // 财政部接口失效时（2026-12 起页面改版，CSV/XML 返回 404），近两年改用 FRED 同口径序列补齐
  const tag = `财政部 ${kind}`;
  if (errors.some(e => e.startsWith(tag))) {
    const fromD = `${yNow - 1}-01-01`;
    const ids = kind === 'real' ? { y10: 'DFII10' } : { m3: 'DGS3MO', y2: 'DGS2', y10: 'DGS10' };
    const got = await safe(`FRED ${kind}`, async () => { const o = {}; for (const [k, id] of Object.entries(ids)) o[k] = await fredSeries(id, fromD); return o; }, null);
    if (got) {
      const dates = new Set(Object.values(got).flatMap(m => [...m.keys()]));
      for (const y of [yNow - 1, yNow]) {
        const old = new Map((cache[y] || []).map(r => [r.d, r]));
        for (const d of dates) if (d.startsWith(String(y))) { const r = old.get(d) || { d, m3: null, y2: null, y10: null }; for (const k in got) if (got[k].has(d)) r[k] = got[k].get(d); old.set(d, r); }
        cache[y] = [...old.values()].sort((a, b) => a.d < b.d ? -1 : 1);
      }
      for (let i = errors.length - 1; i >= 0; i--) if (errors[i].startsWith(tag)) errors.splice(i, 1);
    }
  }
  writeJ(cp, cache);
  return Object.values(cache).flat().filter(r => r.d && /^\d{4}-\d\d-\d\d$/.test(r.d)).sort((a, b) => a.d < b.d ? -1 : 1);
}

async function fredSeries(id, from) {
  const t = await http(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${from}`);
  const m = new Map(); t.trim().split('\n').slice(1).forEach(l => { const [d, v] = l.trim().split(','); const x = parseFloat(v); if (/^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(x)) m.set(d, x); });
  if (!m.size) throw new Error('FRED 无数据'); return m;
}

// 上海金基准价（午盘 wp，北京时间约 14:15 定价）
async function fetchBench() {
  const cp = path.join(CACHE, 'sge_bench_pm.json'); const cache = readJ(cp, []);
  const rows = await safe('上金所基准价', async () => {
    const j = JSON.parse(await http('https://www.sge.com.cn/graph/DayilyJzj', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', Referer: 'https://www.sge.com.cn/sjzx/jzj' }, body: '' }));
    return (j.wp || []).map(([t, p]) => ({ d: bjDate.format(new Date(t)), pm: +p })).filter(x => x.pm > 0);
  }, null);
  if (rows && rows.length > 200) { writeJ(cp, rows); return rows; }
  return cache;
}
// Yahoo 小时线（近 730 天），返回按时间排序的 [ts秒, open, close]
async function yahooHourly(sym) {
  const t = await http(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=730d&interval=60m`);
  const r = JSON.parse(t).chart.result[0]; const q = r.indicators.quote[0];
  return r.timestamp.map((ts, i) => [ts, q.open[i], q.close[i]]).filter(x => x[1] != null && x[2] != null);
}
// 某一时刻的价格：落在小时线内则在开收之间线性插值，否则取 3 小时内最近一根的收盘
function priceAt(bars, T) {
  let lo = 0, hi = bars.length - 1, k = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (bars[mid][0] <= T) { k = mid; lo = mid + 1; } else hi = mid - 1; }
  if (k < 0) return null; const [ts, o, c] = bars[k];
  if (T - ts < 3600) return o + (c - o) * (T - ts) / 3600;
  return T - ts < 3 * 3600 ? c : null;
}
// 期金主力合约（偶数月，首次通知日前换月）到期天数，用于扣除持有成本换算成现货
function carryDays(dStr) {
  const d = new Date(dStr + 'T00:00:00Z'); const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  for (let k = 0; k < 14; k++) { let M = m + k, Y = y; while (M > 12) { M -= 12; Y++; } if (M % 2) continue; if (new Date(Date.UTC(Y, M - 1, 0)) > d) return (Date.UTC(Y, M - 1, 27) - d) / 864e5; }
  return 60;
}

async function yahoo(sym, range = '3y') {
  const t = await http(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=1d`);
  const r = JSON.parse(t).chart.result[0]; const q = r.indicators.quote[0];
  const rows = []; r.timestamp.forEach((ts, i) => { if (q.close[i] != null) rows.push({ d: nyDate.format(new Date(ts * 1000)), c: q.close[i], h: q.high ? q.high[i] : null, l: q.low ? q.low[i] : null }); });
  // 去掉当天未收盘的那根（美东日期等于"现在"的美东日期且市场仍在交易时）
  const today = nyDate.format(new Date()); const last = rows[rows.length - 1];
  const live = { price: r.meta.regularMarketPrice, time: r.meta.regularMarketTime * 1000 };
  // 美东 17:00 后当天日线已收完（期金、美元指数 18:00 又开夜盘，不能只看最近成交时间）；加密货币 24 小时交易除外
  const nyH = +new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date());
  const done = rows.filter(x => x.d < today || (x.d === today && ((nyH >= 17 && !/-USD$/.test(sym)) || Date.now() / 1000 - r.meta.regularMarketTime > 3600 * 3)));
  return { rows: done, all: rows, live, lastBar: last };
}

async function fetchZQ() {
  const codes = 'FGHJKMNQUVXZ'; const out = {}; const now = new Date();
  for (let k = 0; k < 10; k++) {
    const dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + k, 1));
    const y = dt.getUTCFullYear(), m = dt.getUTCMonth();
    const sym = `ZQ${codes[m]}${String(y).slice(2)}.CBT`;
    const v = await safe(`ZQ ${sym}`, async () => { const t = await http(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=5d&interval=1d`, {}, 1); return JSON.parse(t).chart.result[0].meta.regularMarketPrice; }, null);
    if (v) out[`${y}-${String(m + 1).padStart(2, '0')}`] = v;
  }
  return out;
}

async function fetchEFFR() {
  return safe('纽约联储 EFFR', async () => { const j = JSON.parse(await http('https://markets.newyorkfed.org/api/rates/unsecured/effr/last/1.json')); return { rate: j.refRates[0].percentRate, date: j.refRates[0].effectiveDate }; }, null);
}

async function fetchSentiment() {
  const cp = path.join(CACHE, 'sentiment_archive.json'); const arch = readJ(cp, {});
  const list = await safe('交易可查 AI 研报', async () => {
    const t = await http('https://h5.jiaoyikecha.com/api/v2/aireportSummariesByDate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reportDate: null, varietyName: '沪金' }) });
    return JSON.parse(t).data || [];
  }, null);
  if (list && list.length) { arch[bjDate.format(new Date())] = list.map(x => ({ b: x.brokerName, v: x.viewpoint, i: x.intensity, d: x.reportDate })); writeJ(cp, arch); }
  return list;
}

// ---------- COMEX 黄金持仓（CFTC 分类持仓报告，管理基金）----------
// 每周二的持仓，周五美东 15:30 公布；按"周二 + 4 天"之后才算已知，避免用到未公布的数据
async function fetchCFTC() {
  const cp = path.join(CACHE, 'cftc_gold.json'); const cache = readJ(cp, []);
  const rows = await safe('CFTC 黄金持仓', async () => {
    const q = 'https://publicreporting.cftc.gov/resource/72hh-3qpy.json?cftc_contract_market_code=088691&$select=report_date_as_yyyy_mm_dd,open_interest_all,m_money_positions_long_all,m_money_positions_short_all&$order=report_date_as_yyyy_mm_dd&$limit=5000';
    const j = JSON.parse(await http(q));
    return j.map(x => ({ d: String(x.report_date_as_yyyy_mm_dd).slice(0, 10), oi: +x.open_interest_all, L: +x.m_money_positions_long_all, S: +x.m_money_positions_short_all })).filter(x => x.oi > 0 && Number.isFinite(x.L) && Number.isFinite(x.S));
  }, null);
  if (rows && rows.length > 300) { writeJ(cp, rows); return rows; }
  if (rows) errors.push(`CFTC：只取到 ${rows.length} 周，字段可能变了`);
  if (cache.length) errors.push('CFTC：使用缓存'); return cache;
}
// 拥挤度 = 管理基金净多头 ÷ 总持仓，在近 3 年（156 周）里的分位；并用期金日线当场检验它对两天波动、60 天方向有没有稳定作用
function crowding(pos, OS) {
  if (!pos || pos.length < 200) return null;
  const W = pos.map((x, i) => { const sh = (x.L - x.S) / x.oi; const win = pos.slice(Math.max(0, i - 155), i + 1).map(y => (y.L - y.S) / y.oi); return { d: x.d, avail: new Date(Date.parse(x.d) + 4 * 864e5).toISOString().slice(0, 10), sh, pct: win.length >= 104 ? win.filter(v => v <= sh).length / win.length : null }; });
  const last = W[W.length - 1]; const out = { date: last.d, share: +(last.sh * 100).toFixed(1), pct: last.pct == null ? null : Math.round(last.pct * 100) };
  out.level = last.pct == null ? '—' : last.pct >= 0.8 ? '偏拥挤' : last.pct <= 0.2 ? '偏冷清' : '正常';
  if (OS && OS.g && OS.length > 500) {
    const g = OS.g; let j = -1; const S = {};
    for (const o of OS) {
      while (j + 1 < W.length && W[j + 1].avail <= o.d) j++; if (j < 0 || W[j].pct == null) continue;
      const i = o.i, c = g[i].c, per = o.d < '2022-01-01' ? 'p1' : 'p2', grp = W[j].pct >= 0.8 ? 'hi' : W[j].pct <= 0.2 ? 'lo' : 'mid';
      if (g[i + 2] && g[i + 1].l > 0 && g[i + 2].l > 0) { const lo = Math.min(g[i + 1].l, g[i + 2].l), hi = Math.max(g[i + 1].h, g[i + 2].h), dn = lo <= c * Math.exp(-o.sg), up = hi >= c * Math.exp(o.sg); for (const G2 of [grp, 'all']) { const a = ((S[per] = S[per] || {})[G2] = S[per][G2] || { n: 0, dn: 0, up: 0, n60: 0, up60: 0 }); a.n++; if (dn) a.dn++; if (up) a.up++; } }
      if (g[i + 60]) for (const G2 of [grp, 'all']) { S[per] = S[per] || {}; const a = S[per][G2] || (S[per][G2] = { n: 0, dn: 0, up: 0, n60: 0, up60: 0 }); a.n60++; if (g[i + 60].c > c) a.up60++; }
    }
    const r = (a, k, n) => a && a[n] ? Math.round(a[k] / a[n] * 100) : null;
    const st = {}; for (const per of ['p1', 'p2']) { st[per] = {}; for (const grp of ['hi', 'lo', 'all']) { const a = S[per] && S[per][grp]; st[per][grp] = { n: a ? a.n : 0, dn2: r(a, 'dn', 'n'), up2: r(a, 'up', 'n'), n60: a ? a.n60 : 0, up60: r(a, 'up60', 'n60') }; } }
    const both = f => ['p1', 'p2'].every(p => f(st[p]));
    out.stats = st;
    out.crowdedDown = both(s => s.hi.n >= 80 && s.hi.dn2 - s.all.dn2 >= 3); // 拥挤时两天内下探 1 个波动更常见
    out.lightUp = both(s => s.lo.n60 >= 80 && s.lo.up60 - s.all.up60 >= 5); // 冷清时 60 天上涨更常见
    const p2 = st.p2;
    out.read = out.level === '偏拥挤' && out.crowdedDown ? `基金多头拥挤：2022 年以来同类日子两天内跌过 1 个日波动 ${p2.hi.dn2}%（平时 ${p2.all.dn2}%），买单可以挂低一点，卖单别拖`
      : out.level === '偏冷清' && out.lightUp ? `基金多头冷清：2022 年以来同类日子 60 天后上涨 ${p2.lo.up60}%（平时 ${p2.all.up60}%），配合补库条件可以略积极`
      : '只作背景：近 10 年检验未发现拥挤度对两天波动或 60 天方向有稳定作用';
  }
  return out;
}

// ---------- 推送 ----------
async function postJ(url, body) { const t = await http(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 1); try { return JSON.parse(t); } catch { return {}; } }
const CHANNELS = [
  ['SERVERCHAN_KEY', async (k, ti, md) => { const m = /sctp(\d+)t/.exec(k); await postJ(m ? `https://${m[1]}.push.ft07.com/send/${k}.send` : `https://sctapi.ftqq.com/${k}.send`, { title: ti, desp: md }); }],
  ['PUSHPLUS_TOKEN', async (k, ti, md) => { const body = { token: k, title: ti, content: md, template: 'markdown' }; if (process.env.PUSHPLUS_TOPIC) body.topic = process.env.PUSHPLUS_TOPIC; await postJ('https://www.pushplus.plus/send', body); }],
  ['WECOM_WEBHOOK', async (k, ti, md) => { await postJ(k, { msgtype: 'markdown', markdown: { content: `## ${ti}\n${md}` } }); }],
  ['FEISHU_WEBHOOK', async (k, ti, md) => { await postJ(k, { msg_type: 'interactive', card: { header: { title: { tag: 'plain_text', content: ti } }, elements: [{ tag: 'div', text: { tag: 'lark_md', content: md } }] } }); }],
];
async function push(title, md) {
  const used = [];
  for (const [env, fn] of CHANNELS) { const k = process.env[env]; if (!k) continue; try { await fn(k, title, md); used.push(env); } catch (e) { errors.push(`推送 ${env}: ${e.message}`); } }
  console.log(`\n【推送】${title}\n${md}\n→ ${used.length ? used.join(', ') : '未配置推送渠道，仅打印'}`);
}

// ---------- 主流程 ----------
const f1 = x => x == null ? '—' : (Math.round(x * 10) / 10).toFixed(1);
const f0 = x => x == null ? '—' : Math.round(x).toLocaleString('en-US');
const pct = (x, d = 1) => x == null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(d)}%`;

async function main() {
  const [sge, tNom, tReal, gc, fx, dxy, zq, effr, sentiList, bench, gcH, fxH, sgeLive, gvz] = await Promise.all([
    fetchSGE(), fetchTreasury('nominal'), fetchTreasury('real'),
    safe('Yahoo GC=F', () => yahoo('GC=F'), null), safe('Yahoo CNY=X', () => yahoo('CNY=X'), null), safe('Yahoo DXY', () => yahoo('DX-Y.NYB'), null),
    fetchZQ(), fetchEFFR(), fetchSentiment(),
    fetchBench(), safe('Yahoo GC=F 小时线', () => yahooHourly('GC=F'), null), safe('Yahoo CNY=X 小时线', () => yahooHourly('CNY=X'), null),
    safe('上金所分时', fetchSgeLive, null), safe('Yahoo GVZ', () => yahoo('^GVZ', '5y'), null),
  ]);
  const [y10gc, y10tip, y10nq, y10btc, y10vix, y10dx] = await Promise.all(['GC=F', 'TIP', '^IXIC', 'BTC-USD', '^VIX', 'DX-Y.NYB'].map(sym => safe(`Yahoo ${sym} 10 年`, () => yahoo(sym, '10y'), null)));
  const cftc = await fetchCFTC();
  if (!sge.length) throw new Error('没有上金所数据，无法生成');

  const closes = sge.map(x => x.c); const n = sge.length; const last = sge[n - 1], prev = sge[n - 2];
  const sig = G.volSigma(closes); const ma50 = G.sma(closes, 50);
  const trendUp = last.c > ma50[n - 1];

  // 未来交易日（工作日近似；节假日可在 manual.json 的 holidays 里补充）
  const hol = new Set(CFG.holidays || []); const fut = []; { const d = new Date(last.d + 'T00:00:00Z'); while (fut.length < 40) { d.setUTCDate(d.getUTCDate() + 1); const s = d.toISOString().slice(0, 10); const w = d.getUTCDay(); if (w && w < 6 && !hol.has(s)) fut.push(s); } }
  const todayBJ = bjDate.format(new Date());
  const evAll = G.events(last.d, fut, CFG.fed.fomc, CFG.events_extra);
  // 突发事件（manual.json 的 shocks，人工登记）：在 date–until 之间放宽区间，不改库存结论
  const shocks = (CFG.shocks || []).filter(x => x && x.title && x.date && x.until && x.until >= new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10))  /* 按北京时间今天判断是否过期 */.map(x => ({ ...x, mult: Math.max(1, Math.min(2, +x.mult || 1.3)) }));
  const multFor = days => days.map(d => Math.max(1, ...evAll.filter(e => e.reactDay === d).map(e => e.mult), ...shocks.filter(x => d >= x.date && d <= x.until).map(x => x.mult)));
  const b5 = G.band(last.c, sig, 5, multFor(fut.slice(0, 5)));
  const b20 = G.band(last.c, sig, 20, multFor(fut.slice(0, 20)));
  const sig5 = b5.sigma;

  // 利率预期分（美国数据滞后一日对齐）
  const S = G.alignLag(sge.map(x => x.d), G.expectationScore(tNom.filter(r => Number.isFinite(r.y2) && Number.isFinite(r.m3) && r.y2 > 0).map(r => ({ d: r.d, y2: r.y2, m3: r.m3 }))));
  const entry = G.entrySignal(sge, S);
  const stD = G.steps(closes);
  // 周线：取上一根已完成周线
  const wk = []; sge.forEach(x => { const dt = new Date(x.d + 'T00:00:00Z'); const key = Math.floor((dt - ((dt.getUTCDay() + 6) % 7) * 864e5) / (7 * 864e5)); if (!wk.length || wk[wk.length - 1].k !== key) wk.push({ k: key, c: x.c }); else wk[wk.length - 1].c = x.c; });
  const stW = G.steps(wk.map(x => x.c)); const stepW = stW.length > 1 ? stW[stW.length - 2] : 0;

  const senti = G.sentiment(sentiList);
  // 库存方向（v2.4）：只看 150 日线，两档；利率周期只作背景，不参与判断
  // 回测（项目文档《库存方向准确率回测》12-15）：上金所 2017–2026 线上 60 天上涨 73%、均 +4.5%，线下 54%、+0.4%；去掉 50 日线后收益略高、换档减半、回撤略大
  const ma150 = G.sma(closes, 150);
  const rateCycle = (() => { const r = tNom.filter(x => Number.isFinite(x.m3) && x.m3 > 0); if (r.length < 160) return null; const med = a => { const q = [...a].sort((x, y) => x - y); return q[q.length >> 1]; }; const pAt = i => med(r.slice(i - 19, i + 1).map(x => x.m3)); const i = r.length - 1, d = pAt(i) - pAt(i - 126); return { phase: d >= 0.2 ? '加息周期' : d <= -0.2 ? '降息周期' : '暂停', chg: +d.toFixed(2) }; })();
  const inv = (() => {
    const c0 = closes[n - 1], m150 = ma150[n - 1], m50v = ma50[n - 1], above150 = c0 > m150, above50 = c0 > m50v;
    const level = above150 ? '高库存' : '低库存';
    const why = above150 ? '金价在 150 日线上方' : '金价在 150 日线下方';
    // 宏观背景（不参与判断）：实际利率、美元近一月变化
    const rv = tReal.filter(r => Number.isFinite(r.y10)), dr = dxy && dxy.rows ? dxy.rows : [];
    const macro = { real20bp: rv.length > 21 ? Math.round((rv[rv.length - 1].y10 - rv[rv.length - 21].y10) * 100) : null, dxy20pct: dr.length > 21 ? +((dr[dr.length - 1].c / dr[dr.length - 21].c - 1) * 100).toFixed(1) : null };
    return { level, why, ma150: m150, ma50: m50v, above150, above50, rateCycle, macro, stats: { H: [73, 4.5], L: [54, 0.4], src: '上金所 2017–2026 年，之后 60 天' } };
  })();
  const action = G.execution(last.c, sig5, trendUp);

  // FedWatch
  const usToday = nyDate.format(new Date());
  const meets = CFG.fed.fomc.filter(d => d >= usToday);
  // 利率区间核对：实际隔夜利率（EFFR）落在配置区间之外时，按实际区间计算并提示配置待更新
  let tgt = CFG.fed.target, tgtNote = null;
  if (effr && Number.isFinite(effr.rate) && (effr.rate < tgt[0] || effr.rate > tgt[1])) { const lo = Math.floor(effr.rate / 0.25) * 0.25; tgt = [lo, lo + 0.25]; tgtNote = `配置区间 ${CFG.fed.target[0].toFixed(2)}–${CFG.fed.target[1].toFixed(2)}% 与实际隔夜利率 ${effr.rate}% 不符，已按 ${tgt[0].toFixed(2)}–${tgt[1].toFixed(2)}% 计算，配置待更新`; errors.push('利率区间配置待更新'); }
  const fw = effr && Object.keys(zq).length ? G.fedwatch(zq, meets, tgt, effr.rate) : [];
  // 就业与通胀最新读数（FRED：非农 PAYEMS、失业率 UNRATE、核心 CPI、核心 PCE）
  const mac = await safe('FRED 就业通胀', async () => { const o = {}; for (const [k, id] of Object.entries({ payems: 'PAYEMS', unrate: 'UNRATE', ccpi: 'CPILFESL', cpce: 'PCEPILFE' })) o[k] = [...(await fredSeries(id, `${new Date().getUTCFullYear() - 3}-01-01`)).entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)); return o; }, null);
  const macro = (() => {
    if (!mac) return null;
    const yoy = a => { const k = a.length; return k >= 14 ? { d: a[k - 1][0], v: (a[k - 1][1] / a[k - 13][1] - 1) * 100, prev: (a[k - 2][1] / a[k - 14][1] - 1) * 100 } : null; };
    const p = mac.payems, k = p.length, ch = i => p[i][1] - p[i - 1][1], u = mac.unrate;
    return { nfp: k > 4 ? { d: p[k - 1][0], v: ch(k - 1), prev: ch(k - 2), avg3: (ch(k - 1) + ch(k - 2) + ch(k - 3)) / 3 } : null, unrate: u.length > 1 ? { d: u[u.length - 1][0], v: u[u.length - 1][1], prev: u[u.length - 2][1] } : null, ccpi: yoy(mac.ccpi), cpce: yoy(mac.cpce) };
  })();
  // FedWatch 快照（约每小时一份，保留 30 天）：算一周变化和数据公布前后的变化
  const fwSum = r => ({ d: r.date, up: r.dist.filter(x => x.moveBp > 0).reduce((s0, x) => s0 + x.p, 0), dn: r.dist.filter(x => x.moveBp < 0).reduce((s0, x) => s0 + x.p, 0), cum: r.cumBp });
  const FW_PATH = path.join(ROOT, 'data/fw_hist.json'); let fwHist = readJ(FW_PATH, []);
  if (fw.length) { const nowMs = Date.now(); if (!fwHist.length || nowMs - fwHist[fwHist.length - 1].t > 55 * 60e3) { fwHist.push({ t: nowMs, m: fw.slice(0, 6).map(fwSum) }); fwHist = fwHist.filter(x => nowMs - x.t < 30 * 864e5); writeJ(FW_PATH, fwHist); } }
  const fwBefore = T => { let b = null; for (const x of fwHist) if (x.t <= T && (!b || x.t > b.t)) b = x; return b; };
  const fwWeek = (() => { const w = fwBefore(Date.now() - 7 * 864e5); return w && Date.now() - w.t < 9 * 864e5 ? w : null; })();
  const etMs = (d, hm) => { const g = Date.parse(`${d}T${hm}:00Z`); return g + (Date.parse(new Date(g).toLocaleString('en-US', { timeZone: 'UTC' })) - Date.parse(new Date(g).toLocaleString('en-US', { timeZone: 'America/New_York' }))); };
  const relT = { NFP: '08:30', CPI: '08:30', PCE: '08:30', ADP: '08:15', FOMC: '14:00' };
  const pastEv = [...(CFG.events_extra || []), ...CFG.fed.fomc.map(d => ({ type: 'FOMC', name: '美联储议息', usDate: d }))].filter(e => relT[e.type]).map(e => ({ ...e, T: etMs(e.usDate, relT[e.type]) })).filter(e => e.T < Date.now() && Date.now() - e.T < 5 * 864e5).sort((a, b) => b.T - a.T);
  const reaction = (() => {
    const e = pastEv[0]; if (!e) return null;
    const b = fwBefore(e.T - 60e3), a = fwHist.length ? fwHist[fwHist.length - 1] : null;
    if (!b || !a || !b.m.length || !a.m.length) return null; // 公布前没有快照（刚上线时）不显示
    if (a.t < e.T + 20 * 60e3) return { type: e.type, name: e.name, usDate: e.usDate, pending: true };
    const mb = b.m[0], ma = a.m.find(x => x.d === mb.d) || a.m[0], kb = b.m.find(x => x.d >= '2027-06') || b.m[b.m.length - 1], ka = a.m.find(x => x.d === kb.d) || a.m[a.m.length - 1];
    const yv = tNom.filter(r => Number.isFinite(r.y2) && r.y2 > 0), iy = yv.findIndex(r => r.d === e.usDate), y2bp = iy > 0 ? (yv[iy].y2 - yv[iy - 1].y2) * 100 : null;
    const dCum = ka.cum - kb.cum, dNext = ((ma.up - ma.dn) - (mb.up - mb.dn)) * 25, hawk = Math.max(dCum, dNext), dove = Math.min(dCum, dNext);
    const dir = hawk >= 5 || (y2bp != null && y2bp >= 6) ? '偏鹰' : dove <= -5 || (y2bp != null && y2bp <= -6) ? '偏鸽' : '中性';
    return { type: e.type, name: e.name, usDate: e.usDate, dir, next: { d: mb.d, upB: mb.up, upA: ma.up, dnB: mb.dn, dnA: ma.dn }, far: { d: kb.d, cumB: kb.cum, cumA: ka.cum }, y2bp };
  })();
  const tNomV = tNom.filter(r => Number.isFinite(r.y2) && r.y2 > 0);
  const nomLast = tNomV[tNomV.length - 1], nomPrev = tNomV[tNomV.length - 2];

  // 盘中估算：期金 × 汇率 ÷ 31.1035 + 最近溢价
  let est = null, attrib = { cny: null, usd: null };
  if (gc && fx) {
    const gm = new Map(gc.rows.map(x => [x.d, x.c])), fm = new Map(fx.rows.map(x => [x.d, x.c]));
    const lagVal = (m, d) => { const ks = [...m.keys()].filter(k => k < d).sort(); return ks.length ? m.get(ks[ks.length - 1]) : null; };
    const premOf = row => { const g = lagVal(gm, row.d), f = lagVal(fm, row.d); return g && f ? row.c - g * f / 31.1035 : null; };
    const prem = premOf(last);
    if (prem != null) est = { price: gc.live.price * fx.live.price / 31.1035 + prem, premium: prem, gcLive: gc.live.price, fxLive: fx.live.price, time: Math.max(gc.live.time, fx.live.time) };
    const g1 = lagVal(gm, last.d), g0 = lagVal(gm, prev.d), x1 = lagVal(fm, last.d), x0 = lagVal(fm, prev.d);
    if (g1 && g0 && x1 && x0) attrib.cny = G.cnyAttribution(last.c, prev.c, g1, g0, x1, x0);
    if (dxy) {
      const rm = new Map(tReal.filter(r => Number.isFinite(r.y10)).map(r => [r.d, r.y10])), dm = new Map(dxy.rows.map(x => [x.d, x.c]));
      const rows = []; for (let i = 1; i < gc.rows.length; i++) { const d = gc.rows[i].d, p = gc.rows[i - 1].d; if (rm.has(d) && rm.has(p) && dm.has(d) && dm.has(p)) rows.push({ d, g1: Math.log(gc.rows[i].c / gc.rows[i - 1].c) * 100, dReal: (rm.get(d) - rm.get(p)) * 100, dDxy: Math.log(dm.get(d) / dm.get(p)) * 100 }); }
      const u = G.usdAttribution(rows); if (u) { u.date = rows[rows.length - 1].d; attrib.usd = u; }
    }
  }
  // GRAM 式日度归因（v2.0）：期金日涨跌 ~ 实际利率 + 美元 + VIX + 纳指 + 前 5 日动量，近 500 个交易日滚动估计
  if (y10gc && y10dx && y10vix && y10nq) {
    const rm = new Map(tReal.filter(r => Number.isFinite(r.y10)).map(r => [r.d, r.y10]));
    const mp = src => new Map(src.rows.map(x => [x.d, x.c])), D = mp(y10dx), V = mp(y10vix), Q = mp(y10nq), g = y10gc.rows, rows = [];
    const lr = (m, d, p) => m.has(d) && m.has(p) ? Math.log(m.get(d) / m.get(p)) * 100 : NaN;
    for (let i = 6; i < g.length; i++) { const d = g[i].d, p = g[i - 1].d; rows.push({ d, g: Math.log(g[i].c / g[i - 1].c) * 100, rate: rm.has(d) && rm.has(p) ? (rm.get(d) - rm.get(p)) * 100 : NaN, usd: lr(D, d, p), risk: lr(V, d, p), growth: lr(Q, d, p), mom: Math.log(g[i - 1].c / g[i - 6].c) * 100 }); }
    attrib.gram = G.gramAttribution(rows);
  }

  // ---------- 国内升贴水：午盘基准价 − 同一时刻国际现货价（期金扣持有成本 × 汇率 ÷ 31.1035） ----------
  let premium = null;
  if (bench.length && gcH && fxH) {
    const m3 = tNom.filter(r => Number.isFinite(r.m3) && r.m3 > 0); let j = -1;
    const rateFor = d => { while (j + 1 < m3.length && m3[j + 1].d < d) j++; return j >= 0 ? m3[j].m3 / 100 : 0.04; };
    const ser = [];
    for (const b of bench) {
      const T = Date.parse(b.d + 'T06:15:00Z') / 1000; const g = priceAt(gcH, T), x = priceAt(fxH, T); if (!g || !x) continue;
      const spot = g / (1 + rateFor(b.d) * carryDays(b.d) / 360); const intl = spot * x / 31.1035;
      ser.push({ d: b.d, pm: b.pm, intl, prem: b.pm - intl, spot, fx: x });
    }
    if (ser.length > 30) {
      const L = ser[ser.length - 1], P0 = ser[ser.length - 2], yr = ser.slice(-250).map(s => s.prem).sort((a, b) => a - b);
      const rank = yr.filter(v => v <= L.prem).length / yr.length;
      const avg20 = ser.slice(-20).reduce((s, x) => s + x.prem, 0) / Math.min(20, ser.length);
      const tot = Math.log(L.pm / P0.pm) * 100, gS = Math.log(L.spot / P0.spot) * 100, fS = Math.log(L.fx / P0.fx) * 100;
      premium = {
        date: L.d, pm: L.pm, intl: L.intl, value: L.prem, pctOfPrice: L.prem / L.intl * 100, avg20, rank,
        min: yr[0], max: yr[yr.length - 1], median: yr[Math.floor(yr.length / 2)], n: yr.length,
        read: rank >= 0.8 ? '处于近一年高位：国内买盘偏强' : rank <= 0.2 ? '处于近一年低位：国内买盘偏弱' : '处于近一年正常区间',
        change: { date: P0.d, totalPct: tot, usdGoldPct: gS, fxPct: fS, premiumPct: tot - gS - fS },
        history: ser.slice(-130).map(s => ({ d: s.d, v: Math.round(s.prem * 100) / 100 })),
        note: '国际价按期金扣除持有成本（3 个月美债利率 × 主力合约到期天数）换算为现货；与午盘基准价取同一时刻（北京约 14:15）。估算值，未作回测。',
      };
      // 上金所的午盘基准价常晚一天公布：日线已有更新的交易日时，涨跌拆分改用两天 15:30 收盘价，国际价取同一时刻
      if (last.d > L.d) {
        const at = r => { const T = Date.parse(r.d + 'T07:30:00Z') / 1000; const g = priceAt(gcH, T), x = priceAt(fxH, T); return g && x ? { c: r.c, spot: g / (1 + rateFor(r.d) * carryDays(r.d) / 360), fx: x } : null; };
        const a0 = at(prev), a1 = at(last);
        if (a0 && a1) { const t2 = Math.log(a1.c / a0.c) * 100, g2 = Math.log(a1.spot / a0.spot) * 100, f2 = Math.log(a1.fx / a0.fx) * 100; premium.change = { date: prev.d, to: last.d, basis: '收盘', totalPct: t2, usdGoldPct: g2, fxPct: f2, premiumPct: t2 - g2 - f2 }; }
      }
    }
  }

    if (gc && fx && gcH && fxH) {
      // 估算用的升贴水：取上金所最近一笔成交（夜盘最新价或日盘 15:30 收盘），减去同一时刻的国际现货价。
      // 回测（2024-12 至 2026-12，462 个交易日，预测下一次开盘价）：午盘基准价口径中位误差 1.86 元，收盘口径 1.39 元。
      const m3s = tNom.filter(r => Number.isFinite(r.m3) && r.m3 > 0);
      const rate3m = d => { let lo = 0, hi = m3s.length - 1, k = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (m3s[m].d < d) { k = m; lo = m + 1; } else hi = m - 1; } return k >= 0 ? m3s[k].m3 / 100 : 0.04; };
      const intlAt = T => { const g = priceAt(gcH, T), x = priceAt(fxH, T); if (!g || !x) return null; const d = bjDate.format(new Date(T * 1000)); return g / (1 + rate3m(d) * carryDays(d) / 360) * x / 31.1035; };
      let anc = null;
      const tC = Date.parse(last.d + 'T07:30:00Z') / 1000, iC = intlAt(tC); if (iC) anc = { p: last.c, t: tC, i: iC, src: `上金所 ${last.d.slice(5)} 收盘` };
      const tL = sgeActualTime(sgeLive);
      if (tL && sgeLive.price > 0 && (!anc || tL / 1000 > anc.t + 600)) { const iL = intlAt(tL / 1000); if (iL) anc = { p: sgeLive.price, t: tL / 1000, i: iL, src: `上金所 ${bjDate.format(new Date(tL)).slice(5)} ${sgeLive.hhmm} 成交` }; }
      const prem = anc ? anc.p - anc.i : premium ? premium.value : null;
      const spotNow = gc.live.price / (1 + rate3m('9999') * carryDays(bjDate.format(new Date())) / 360);
      if (prem != null) est = { price: spotNow * fx.live.price / 31.1035 + prem, premium: prem, premSrc: anc ? anc.src : '午盘基准价', gcLive: gc.live.price, fxLive: fx.live.price, time: Math.max(gc.live.time, fx.live.time) };
    }

  // 上金所实时价：开市时（数据时间在 20 分钟内、且晚于最近收盘）优先于估算价
  const closeT = Date.parse(last.d + 'T07:30:00Z');
  const live = sgeLive && Date.now() - sgeLive.time < 20 * 60e3 && sgeLive.time > closeT ? sgeLive : null;
  if (live) est = { ...(est || {}), price: live.price, time: live.time, src: 'sge', hhmm: live.hhmm };
  else if (est) est.src = 'est';

  // 涨跌参照"最近一次收盘"：日盘期间及凌晨休市（02:30–20:00，日线未更新当天）用当天夜盘 02:30 收盘；其余用日线收盘
  let ref = { price: last.c, kind: '收盘', d: last.d };
  if (sgeLive && sgeLive.series && sgeLive.date > last.d && sgeLive.hhmm >= '02:30' && sgeLive.hhmm < '20:00') {
    const nc = sgeLive.series.find(([t]) => t === '02:30');
    if (nc && nc[1] > 0) ref = { price: nc[1], kind: '夜盘收盘', d: sgeLive.date, prev: last.c, prevD: last.d };
  }

  // 跳空异动：上金所收盘后国际金价 / 汇率大幅变动，盘中估算偏离收盘超过 1.5 个日波动时，价位改按估算价重算
  let gap = null, act = action, bd5 = b5, bd20 = b20;
  if (est && Number.isFinite(est.price) && est.time > Date.parse(last.d + 'T07:30:00Z')) {
    const g = est.price / last.c - 1, z = g / (sig / Math.sqrt(252));
    if (Math.abs(z) >= 1.5) {
      gap = { pct: g * 100, z, est: est.price, base: last.c, baseDate: last.d, time: est.time, toMa50Pct: (est.price / ma50[n - 1] - 1) * 100 };
      act = G.execution(est.price, sig5, trendUp);
      bd5 = G.band(est.price, sig, 5, multFor(fut.slice(0, 5))); bd20 = G.band(est.price, sig, 20, multFor(fut.slice(0, 20)));
    }
  }

  // 决策：想买 / 想卖 × 期限（交易日）→ 现价成交还是挂单；数字来自上金所 2018 年以来的回测
  const useEst = est && est.time > closeT;
  const baseP = useEst ? est.price : last.c, sigD = sig / Math.sqrt(252), reg = trendUp ? 'up' : 'down';
  const bjNow = new Date(Date.now() + 8 * 3600e3), dToday = bjNow.toISOString().slice(0, 10), minsBJ = bjNow.getUTCHours() * 60 + bjNow.getUTCMinutes();
  const tdays = []; { const d = new Date(dToday + 'T00:00:00Z'); const ok = s => { const w = new Date(s + 'T00:00:00Z').getUTCDay(); return w && w < 6 && !hol.has(s); };
    if (ok(dToday) && minsBJ < 15 * 60 + 30) tdays.push(dToday); while (tdays.length < 10) { d.setUTCDate(d.getUTCDate() + 1); const s = d.toISOString().slice(0, 10); if (ok(s)) tdays.push(s); } }
  // 价位地图（v1.6）：每个价位在期限内被摸到的概率，滚动校准
  const isTD = s0 => { const w = new Date(s0 + 'T00:00:00Z').getUTCDay(); return w && w < 6 && !hol.has(s0); };
  const SG = sigSeries(sge, gvz), M50 = ma50;
  let TM = touchModel(sge, SG, 5, i => M50[i] != null && (sge[i].c > M50[i]) === trendUp), tmNote = (trendUp ? '50 日线上方' : '50 日线下方') + '的日子，近 5 年';
  if (TM[1].n < 200) { TM = touchModel(sge, SG, 3); tmNote = '近 3 年全部日子'; }
  // 宽幅日（当天振幅 ≥ 近 20 日平均 2 倍）次日波动放大 1.15 倍（期金 2008–26、上金所 2020–26 回测，见《价位对账长样本回测》）
  const wideDay = n > 21 && (last.h - last.l) >= 2 * sge.slice(n - 21, n - 1).reduce((s, x) => s + (x.h - x.l), 0) / 20;
  const sig1 = (SG[n - 1] || sigD) * (wideDay ? 1.15 : 1); // 一天波动（比例）
  // 偏涨日：上金所第 i 天收盘后、下一交易日开盘前的美盘信号（美东日期 ≤ 当天的最后一个）
  const OS = oppSeries({ gc: y10gc, tip: y10tip, nq: y10nq, btc: y10btc, vix: y10vix, dx: y10dx }); let opp = null;
  // 流动性与突发：用已抓取的市场数据自动识别最近两个美国交易日（阈值与说明来自《短期因子检验》）
  const autoShocks = [];
  if (OS && OS.length > 2) {
    const ret = (src, d) => { const R = src && (src.all || src.rows); if (!R) return null; const i = R.findIndex(x => x.d === d); return i > 0 ? (R[i].c / R[i - 1].c - 1) * 100 : null; };
    for (const o of OS.slice(-2)) {
      const g = OS.g, pc = (g[o.i].c / g[o.i - 1].c - 1) * 100, rS = Math.log(g[o.i].c / g[o.i - 1].c) / o.sg;
      const nq = ret(y10nq, o.d), vix = ret(y10vix, o.d), btc = o.f.btc * 5, add = (key, title, tip, note) => autoShocks.push({ d: o.d, key, title, tip, note });
      if (nq != null && nq <= -2.5 && vix != null && vix >= 20) add('nqvix', `美股大跌 ${nq.toFixed(1)}%、恐慌指数 +${vix.toFixed(0)}%`, '流动性紧张，波动放大', '金价常被同步抛售换现金，之后两天上下各约一半机会走出 1 个日波动（平时约四成）：挂单别挂太远，大单拆开');
      else if (nq != null && nq <= -2.5) add('nq', `美股大跌 ${nq.toFixed(1)}%`, '金价可能被兑现', '金价可能被兑现补保证金，之后两天波动放大、方向不稳定');
      else if (vix != null && vix >= 20) add('vix', `恐慌指数 +${vix.toFixed(0)}%`, '避险升温', '避险情绪升温，两天内金价更容易冲高');
      if (btc <= -8) add('btc', `比特币 ${btc.toFixed(1)}%`, '影响小', '加密市场去杠杆，对金价影响小（之后两天收涨约 6 成，平时约 5 成半）');
      if (rS <= -1.5) add('gdrop', `国际金价急跌 ${pc.toFixed(1)}%`, '易反弹，别急着低价卖', '超跌后两天内涨过半个日波动的机会约 8 成（平时约 7 成）：要卖的单别急着低价出');
      else if (rS >= 1.5) add('gjump', `国际金价急涨 +${pc.toFixed(1)}%`, '冲劲常延续', '冲劲常延续：要卖可挂高，要买别等回落');
    }
  }
  if (OS && OS.length > 500) {
    const zs = OS.map(x => x.z).sort((a2, b2) => a2 - b2), thr = zs[Math.floor(zs.length * 0.8)];
    // 修正量用期金自身的日线算：美盘收盘时的信号 → 之后 1、2 天期金最高 / 最低（上金所夜盘与当天美盘重叠，直接对齐会错位）
    const gR = OS.g, gS = new Array(gR.length).fill(null), gZ = new Array(gR.length).fill(null);
    OS.forEach(x => { if (gR[x.i].h > 0 && gR[x.i].l > 0) { gS[x.i] = x.sg; gZ[x.i] = x.z; } });
    const okG = i => gZ[i] != null && [1, 2].every(k => gR[i + k] && gR[i + k].h > 0 && gR[i + k].l > 0);
    const A = touchModel(gR, gS, 8, okG), O = touchModel(gR, gS, 8, i => okG(i) && gZ[i] >= thr);
    const tA = touchModel(gR, gS, '2022-01-01', i => okG(i) && gZ[i] < thr), tO = touchModel(gR, gS, '2022-01-01', i => okG(i) && gZ[i] >= thr); // 样本外（权重用 2015–2021 拟合）
    const now = OS[OS.length - 1], pct0 = zs.filter(z => z <= now.z).length / zs.length, on = now.z >= thr && pct0 >= 0.8 && (Date.now() - Date.parse(now.d + 'T21:00:00Z')) < 4 * 864e5;
    const contrib = Object.keys(now.f).map(k => [k, OPP_W[k] * now.f[k]]).filter(([k, v]) => v > 0.05 && OPP_NAME[k] && k !== 'up').sort((a2, b2) => b2[1] - a2[1]);
    const pct = Math.round(pct0 * 100);
    const valid = tO[2].n >= 80 && tO[2].up[4] - tA[2].up[4] >= 0.03; // 期金 2022 年后样本外确有优势才启用
    opp = { on: on && valid, raw: on, valid, usDate: now.d, pct, reasons: contrib.slice(0, 3).map(([k]) => OPP_NAME[k]), n: O[1].n,
      oos: { n: tO[2].n, sellHalf: Math.round(tO[2].up[4] * 100), sellHalfBase: Math.round(tA[2].up[4] * 100), gainS: +(tO[2].gu[4] - tA[2].gu[4]).toFixed(2), buyHalf: Math.round(tO[2].dn[4] * 100), buyHalfBase: Math.round(tA[2].dn[4] * 100), gainB: +(tO[2].gd[4] - tA[2].gd[4]).toFixed(2) } };
    if (on && valid && O[1].n >= 150) { // 用"偏涨日 − 全部日子"的差修正当前趋势侧的概率表
      const T2 = { from: TM.from };
      for (const h of [1, 2]) { T2[h] = { n: TM[h].n }; for (const key of ['up', 'dn', 'gu', 'gd']) T2[h][key] = TM[h][key].map((x, q) => { const v = x + O[h][key][q] - A[h][key][q]; return key === 'up' || key === 'dn' ? Math.max(0.01, Math.min(0.99, v)) : v; }); }
      TM = T2; tmNote += ' · 偏涨日修正';
    }
  }
  const crowd = crowding(cftc, OS);
  const decide = { wideDay, base: { price: baseP, src: useEst ? est.src : 'close', time: useEst ? est.time : null }, trendUp, opts: [], buy: {}, sell: {},
    sigma1: sig1, gvz: gvz && gvz.rows.length ? gvz.rows[gvz.rows.length - 1].c : null, calib: { from: TM.from, n: TM[1].n, note: tmNote }, opp };
  for (const [h, lb] of [[1, '今天'], [2, '2 天']]) {
    const dl = tdays[h - 1]; const mins = tradingMinutes(Date.now(), dl, isTD), tau = Math.max(0.05, mins / 660);
    const evM = d0 => Math.max(1, ...evAll.filter(e => e.reactDay === d0).map(e => e.mult)); // 突发事件不再叠加：振幅法已含近期实际波动
    const ms = tdays.slice(0, h).map(evM), mult = Math.sqrt(ms.reduce((a2, m) => a2 + m * m, 0) / ms.length);
    const sEff = sig1 * mult; decide.opts.push({ h, label: h === 1 && dl !== dToday ? '下一交易日' : lb, deadline: dl, tau, mult });
    for (const side of ['buy', 'sell']) {
      const sgn = side === 'buy' ? -1 : 1, levels = [];
      const sTau = baseP * sEff * Math.sqrt(tau);
      for (let p = (sgn > 0 ? Math.ceil : Math.floor)(baseP + sgn * 0.2 * sTau), g = 0; g < 120; g++, p += sgn) {
        if (sgn < 0 && p >= baseP) continue; const st = levelStat(TM, side, baseP, p, sEff, tau); if (!st) continue;
        if (st.prob < 0.15) break; if (st.prob <= 0.88) levels.push({ p, prob: st.prob, gain: st.gain });
      }
      const pick = []; for (const tgt of [0.7, 0.5, 0.3]) { const c = levels.filter(x => !pick.includes(x)).sort((a, b) => Math.abs(a.prob - tgt) - Math.abs(b.prob - tgt))[0]; if (c && Math.abs(c.prob - tgt) < 0.15) pick.push(c); }
      if (!pick.length && levels.length) pick.push(levels[0]);
      pick.sort((a, b) => sgn * (a.p - b.p));
      const cand = pick.filter(x => x.prob >= 0.4 && x.gain >= 0.5); const best = cand.length ? cand.sort((a, b) => b.gain - a.gain)[0] : null;
      const nearest = levels[0];
      decide[side][h] = { levels: pick.map(x => ({ p: x.p, prob: Math.round(x.prob * 100), gain: +x.gain.toFixed(1) })), best: best ? best.p : null,
        rec: best ? 'limit' : 'now', waitCost: !best && nearest && nearest.gain < -0.5 ? +(-nearest.gain).toFixed(1) : null };
    }
  }

  // 每日对账：每个交易日第一次在日盘开盘后运行时，记下"今天收盘前"的卖 / 买价位；之后用上金所分时最高 / 最低价核对
  const TRACK_PATH = path.join(ROOT, 'data/track.json'); const track = readJ(TRACK_PATH, { days: [] });
  // 只在北京时间日盘（09:01–15:20）记录；夜盘的分时时间（如 23:58）会被算到下一交易日，不能当作"开盘后"
  const inDay = t => t >= '09:00' && t <= '15:30';
  const liveOK = sgeLive && sgeLive.date === dToday && minsBJ >= 9 * 60 + 1 && inDay(sgeLive.hhmm || '');
  track.days = track.days.filter(x => x.done || inDay(x.at || '')); // 清掉夜盘误记的条目，让当天日盘重新记录
  if (isTD(dToday) && liveOK && minsBJ < 15 * 60 + 20 && !track.days.some(x => x.d === dToday) && decide.opts[0].deadline === dToday) {
    track.days.push({ d: dToday, at: sgeLive.hhmm, base: sgeLive.price, opp: !!(opp && opp.on), sell: decide.sell[1].levels.map(x => [x.p, x.prob]), buy: decide.buy[1].levels.map(x => [x.p, x.prob]), hi: null, lo: null, done: false });
  }
  for (const r of track.days) {
    if (r.done) continue;
    if (sgeLive && sgeLive.date === r.d && sgeLive.series) {
      const day = sgeLive.series.filter(([t]) => t >= '09:00' && t <= '15:30' && t >= r.at);
      if (day.length) { r.hi = Math.max(...day.map(x => x[1])); r.lo = Math.min(...day.map(x => x[1])); }
      if (sgeLive.hhmm >= '15:30' || Date.now() > Date.parse(r.d + 'T15:35:00+08:00')) r.done = r.hi != null;
    } else if (Date.now() > Date.parse(r.d + 'T15:35:00+08:00')) r.done = true; // 当天没拿到分时：按已记录的为准
  }
  track.days = track.days.slice(-250);
  const scored = track.days.filter(x => x.done && x.hi != null); let nL = 0, pSum = 0, hit = 0;
  for (const r of scored.slice(-60)) { r.sell.forEach(([p, pr]) => { nL++; pSum += pr; if (r.hi >= p) hit++; }); r.buy.forEach(([p, pr]) => { nL++; pSum += pr; if (r.lo <= p) hit++; }); }
  // 按标的概率分三档统计（约 7 成 / 5 成 / 3 成），页面用"N 个里摸到 M 个"表达
  const tiers = [{ k: '约 7 成', lo: 60, hi: 101 }, { k: '约 5 成', lo: 40, hi: 60 }, { k: '约 3 成', lo: 0, hi: 40 }].map(t => ({ ...t, n: 0, hit: 0, exp: 0 }));
  for (const r of scored.slice(-60)) {
    const add = (pr, ok) => { const t = tiers.find(t => pr >= t.lo && pr < t.hi); t.n++; t.exp += pr; if (ok) t.hit++; };
    r.sell.forEach(([p, pr]) => add(pr, r.hi >= p)); r.buy.forEach(([p, pr]) => add(pr, r.lo <= p));
  }
  decide.track = { tiers: tiers.filter(t => t.n).map(t => ({ k: t.k, n: t.n, hit: t.hit, exp: Math.round(t.exp / t.n) })), last: scored.slice(-1)[0] || null, today: track.days.find(x => x.d === dToday && !x.done) || null, days: scored.slice(-60).length, levels: nL, expect: nL ? Math.round(pSum / nL) : null, actual: nL ? Math.round(hit / nL * 100) : null };
  if (MODE !== 'test') writeJ(TRACK_PATH, track);

  const view = {
    asof: { generated: new Date().toISOString(), generatedBJ: bjTime.format(new Date()), sgeDate: last.d, usDate: nomLast?.d, errors },
    site: CFG.site,
    paywall: { enabled: CFG.paywall.enabled, provider: CFG.paywall.provider, endpoint: CFG.paywall.endpoint, plans: CFG.paywall.plans, freeSections: CFG.paywall.freeSections },
    price: { sge: last.c, ref, prev: prev.c, chgPct: (last.c / prev.c - 1) * 100, high: last.h, low: last.l, ma50: ma50[n - 1], gapPct: (last.c / ma50[n - 1] - 1) * 100, sigma: sig, est },
    action: act, actionClose: gap ? action : null, gap,
    band: { d5: bd5, d20: bd20, cover: G.STATS.bandCover, center: gap ? 'est' : 'close' },
    shocks, autoShocks, cb: CFG.cb || null, decide,
    events: evAll.filter(e => (e.reactDay || e.usDate) <= fut[9]).map(e => ({ ...e, inWindow5: fut.slice(0, 5).includes(e.reactDay) })),
    fed: { target: tgt, targetNote: tgtNote, macro, week: fwWeek ? { t: fwWeek.t, m: fwWeek.m } : null, reaction, effr, y2: nomLast?.y2, y2chgBp: nomLast && nomPrev ? (nomLast.y2 - nomPrev.y2) * 100 : null, m3: nomLast?.m3, meetings: fw.slice(0, 6) },
    entry, steps: { d: stD[n - 1], w: stepW, names: G.STEP_NAMES },
    inventory: inv, crowd, sentiment: senti, views: CFG.views, attribution: attrib, premium,
    history: sge.slice(-130).map((x, i, a) => ({ d: x.d, c: x.c, m50: ma50[n - a.length + i] })),
  };

  // ---------- 推送判断（先结论，后说明这次为什么推送） ----------
  const st = readJ(STATE_PATH, {}); const msgs = []; const newDay = st.sgeDate !== last.d;
  const cc = G.conclusion(inv, entry, act, view.events);
  const gY = gap ? `约 ${Math.max(5, Math.round(Math.abs(gap.est - gap.base) / 5) * 5)} 元` : '';
  if (gap && !act.sell.price && gap.pct > 0) cc.sell = `高开直接出货（预计高${gY}）`;
  if (gap && !act.buy.price && gap.pct < 0) cc.buy = `低开直接补货（预计低${gY}）`;
  if (gap) cc.lines.unshift(`异动：估算现价比 ${gap.baseDate.slice(5)} 收盘${gap.pct > 0 ? '高' : '低'}${gY}，挂单价已按估算价重算`);
  const pageUrl = (CFG.site && CFG.site.url) || 'https://yuherantrader-glitch.github.io/gold-assistant/';
  const card = why => [
    `**【结论】${cc.head}**`,
    `要买：${cc.buy}｜要卖：${cc.sell}`,
    cc.lines.map(x => '· ' + x).join('\n'),
    `**【这次推送】**${why}`,
    `Au99.99 ${f1(last.c)} 元/克（${pct(view.price.chgPct, 2)}）${gap ? ` · 盘中估算 ${f1(gap.est)}` : ''} · 5 日约 68% ${f1(bd5.lo68)}–${f1(bd5.hi68)}`,
    `[打开页面看依据](${pageUrl}) · 仅供参考，不构成投资建议`,
  ].join('\n\n');
  const y2txt = () => `2 年期美债 ${nomLast ? nomLast.y2.toFixed(2) + '%' : '—'}（${view.fed.y2chgBp == null ? '—' : (view.fed.y2chgBp > 0 ? '+' : '') + view.fed.y2chgBp.toFixed(0) + 'bp'}，${view.fed.y2chgBp > 0 ? '偏鹰' : '偏鸽'}）`;
  if (newDay && st.trendUp != null && st.trendUp !== trendUp) msgs.push(['买卖做法切换', `金价${trendUp ? '上穿' : '跌破'} 50 日线（${f1(ma50[n - 1])} 元），买卖做法随之切换。`]);
  if (st.invLevel && st.invLevel !== inv.level) msgs.push([`库存：${st.invLevel} → ${inv.level}`, `库存方向从"${st.invLevel}"变为"${inv.level}"：${inv.why}（150 日线 ${f1(inv.ma150)}，50 日线 ${f1(inv.ma50)}）。`]);
  st.reminded = st.reminded || {}; st.done = st.done || {};
  for (const e of evAll) {
    const key = e.type + e.usDate; const idx = fut.indexOf(e.reactDay);
    if (!st.reminded[key] && idx >= 0 && idx <= 2 && e.mult > 1) { st.reminded[key] = 1; msgs.push([`事件提醒：${e.name}`, `${e.usDate}（美东）公布，北京时间${e.bjTime}；上金所反应看 ${e.reactDay}，当日波动约平时的 ${e.mult} 倍。大额买卖拆两半：事件前一半，反应后一半。`]); }
    // 事件结果改为公布后的"数据解读"推送（见循环后）
  }
  st.reacted = st.reacted || {};
  if (reaction && !reaction.pending && reaction.dir && ['NFP', 'CPI', 'PCE', 'FOMC'].includes(reaction.type)) {
    const k = reaction.type + reaction.usDate, R = reaction, pc = x => Math.round(x * 100);
    if (!st.reacted[k]) { st.reacted[k] = 1; msgs.push([`数据解读：${R.name}${R.dir}`, `${R.name}（${R.usDate} 美东）公布后，市场${R.dir === '偏鹰' ? '加息预期升温' : R.dir === '偏鸽' ? '加息预期降温' : '预期变化不大'}：${R.next.d.slice(5)} 议息加息概率 ${pc(R.next.upB)}% → ${pc(R.next.upA)}%，到 ${R.far.d.slice(0, 7)} 累计 ${R.far.cumB.toFixed(0)} → ${R.far.cumA.toFixed(0)}bp${R.y2bp != null ? `，2 年期美债 ${R.y2bp > 0 ? '+' : ''}${R.y2bp.toFixed(0)}bp` : ''}。数据当天金价多与利率预期反向，之后历史上没有稳定延续，只作解释。`]); }
  }
  st.shockSeen = st.shockSeen || {};
  st.autoSeen = st.autoSeen || {}; const lastAuto = autoShocks.length ? autoShocks[autoShocks.length - 1].d : null;
  for (const x of autoShocks.filter(x => x.d === lastAuto)) { const k = x.d + x.key; if (!st.autoSeen[k]) { st.autoSeen[k] = 1; msgs.push([`流动性/突发：${x.title}`, `${x.d}（美东）${x.title}。${x.note}。`]); } }
  for (const x of shocks) { const k = x.date + x.title; if (!st.shockSeen[k]) { st.shockSeen[k] = 1; msgs.push([`突发：${x.title}`, `${x.note || ''}${x.note ? '。' : ''}${x.until} 前价格区间按 ${x.mult} 倍波动放宽；库存结论仍按 150 日线和 50 日线判断，不因单条消息改变。`]); } }
  if (gap) { const k = gap.baseDate + (gap.pct > 0 ? '+' : '-'); if (st.gapSeen !== k) { st.gapSeen = k; msgs.push([`异动：预计${gap.pct > 0 ? '高' : '低'}开${gY}`, `上金所 ${gap.baseDate} 收盘 ${f1(gap.base)} 元后，国际金价与汇率变动，估算现价比收盘${gap.pct > 0 ? '高' : '低'}${gY}（波动明显大于平时）。挂单价已按估算价重算；${gap.toMa50Pct < 0 ? `离 50 日线（约 ${ma50[n - 1].toFixed(0)}）还差约 ${Math.max(5, Math.round((ma50[n - 1] - gap.est) / 5) * 5)} 元` : `已在 50 日线（约 ${ma50[n - 1].toFixed(0)}）上方`}${(gap.toMa50Pct > 0) !== trendUp ? '，若收盘守住，买卖做法将切换' : '，库存结论不变'}。`]); } }
  if (st.limits && newDay) { const L = st.limits; if (L.buy && last.l <= L.buy) msgs.push(['买入挂单价已到', `${last.d} 最低 ${f1(last.l)} 元，已触及买入挂单价 ${f1(L.buy)} 元。`]); if (L.sell && last.h >= L.sell) msgs.push(['卖出挂单价已到', `${last.d} 最高 ${f1(last.h)} 元，已触及卖出挂单价 ${f1(L.sell)} 元。`]); }
  const ra = G.rateAlerts(fw, nomLast?.y2, st.rateBase); if (ra.alerts.length) msgs.push([`利率预期${ra.alerts[0].type}`, `${ra.alerts.map(a => a.text).join('；')}。${ra.alerts[0].type === '偏鸽' ? '利率只作背景，库存方向仍看金价是否站上 150 日线。' : '偏鹰冲击当天金价常反向、波动放大，但历史上没有 5–20 日的延续，不追空。'}下次议息：${fw[0] ? fw[0].date + '，累计定价 ' + (fw[0].cumBp > 0 ? '+' : '') + fw[0].cumBp.toFixed(0) + 'bp' : '—'}。`]);

  // 每周一早上（北京 7 点后第一次运行）推一条"上周驱动排行"，manual.json 的 weekly=false 可关闭
  const GR = attrib.gram;
  if (CFG.weekly !== false && GR && bjNow.getUTCDay() === 1 && bjNow.getUTCHours() >= 7) {
    const wk = dToday; if (st.weeklySent !== wk) { st.weeklySent = wk;
      const W = GR.week, K = ['rate', 'usd', 'risk', 'growth', 'mom'], nm = G.GRAM_NAME;
      const top = K.map(k => [k, W[k]]).sort((a2, b2) => Math.abs(b2[1]) - Math.abs(a2[1])).slice(0, 2).map(([k, x]) => `${nm[k]} ${pct(x)}`).join('、');
      const sh = K.map(k => [k, GR.m20[k]]).sort((a2, b2) => Math.abs(b2[1]) - Math.abs(a2[1])).slice(0, 2).map(([k, x]) => `${nm[k]} ${pct(x)}`).join('、');
      msgs.push(['上周金价驱动', `上周（${W.from.slice(5)}–${W.to.slice(5)}，美东）国际金价 ${pct(W.total)}：主要来自 ${top}；其他（央行购金、资金流等）${pct(W.other)}。近 20 个交易日国际金价累计 ${pct(GR.m20.total)}，主要来自 ${sh}，其他 ${pct(GR.m20.other)}。${crowd && crowd.pct != null ? `COMEX 基金持仓 ${crowd.level}（近 3 年 ${crowd.pct}% 分位）。` : ''}归因只解释已发生的涨跌，不预测。`]);
    }
  }
  // 每次运行最多推一条：结论只写一遍，这次的原因逐条列出
  if (MODE === 'test') await push('金价执行助手 · 测试', card('测试消息：推送配置成功。'));
  else if (msgs.length) await push(msgs.length === 1 ? msgs[0][0] : `${msgs[0][0]} 等 ${msgs.length} 项`, card(msgs.length === 1 ? msgs[0][1] : '\n' + msgs.map(([t, w]) => `· ${t}：${w}`).join('\n')));
  else if (MODE === 'brief') await push(`金价执行助手 · ${cc.head.split('：')[0]}`, card('每日例行更新。'));

  if (MODE !== 'test') {
    Object.assign(st, { sgeDate: last.d, trendUp, entryState: entry.state, invLevel: inv.level, rateBase: ra.newBase, limits: (newDay || gap) ? { buy: act.buy.price, sell: act.sell.price, from: last.d } : st.limits });
    writeJ(STATE_PATH, st);
  }
  view.pushes = msgs.map(([t]) => t);
  writeJ(path.join(OUT, 'latest.json'), view);
  writeJ(path.join(OUT, 'archive', `${last.d}.json`), view);
  console.log(`完成：${last.d} Au99.99 ${last.c}${gap ? `（估算 ${gap.est.toFixed(1)}，跳空 ${gap.pct.toFixed(1)}%）` : ''}，${act.regime}，库存 ${inv.level}，推送 ${msgs.length} 条；错误 ${errors.length}：${errors.join(' | ')}`);
}

main().catch(e => { console.error(e); process.exit(1); });
