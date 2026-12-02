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

async function yahoo(sym, range = '3y') {
  const t = await http(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=1d`);
  const r = JSON.parse(t).chart.result[0]; const q = r.indicators.quote[0];
  const rows = []; r.timestamp.forEach((ts, i) => { if (q.close[i] != null) rows.push({ d: nyDate.format(new Date(ts * 1000)), c: q.close[i] }); });
  // 去掉当天未收盘的那根（美东日期等于"现在"的美东日期且市场仍在交易时）
  const today = nyDate.format(new Date()); const last = rows[rows.length - 1];
  const live = { price: r.meta.regularMarketPrice, time: r.meta.regularMarketTime * 1000 };
  const done = rows.filter(x => x.d < today || (x.d === today && Date.now() / 1000 - r.meta.regularMarketTime > 3600 * 3));
  return { rows: done, live, lastBar: last };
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
  const [sge, tNom, tReal, gc, fx, dxy, zq, effr, sentiList] = await Promise.all([
    fetchSGE(), fetchTreasury('nominal'), fetchTreasury('real'),
    safe('Yahoo GC=F', () => yahoo('GC=F'), null), safe('Yahoo CNY=X', () => yahoo('CNY=X'), null), safe('Yahoo DXY', () => yahoo('DX-Y.NYB'), null),
    fetchZQ(), fetchEFFR(), fetchSentiment(),
  ]);
  if (!sge.length) throw new Error('没有上金所数据，无法生成');

  const closes = sge.map(x => x.c); const n = sge.length; const last = sge[n - 1], prev = sge[n - 2];
  const sig = G.volSigma(closes); const ma50 = G.sma(closes, 50);
  const trendUp = last.c > ma50[n - 1];

  // 未来交易日（工作日近似；节假日可在 manual.json 的 holidays 里补充）
  const hol = new Set(CFG.holidays || []); const fut = []; { const d = new Date(last.d + 'T00:00:00Z'); while (fut.length < 40) { d.setUTCDate(d.getUTCDate() + 1); const s = d.toISOString().slice(0, 10); const w = d.getUTCDay(); if (w && w < 6 && !hol.has(s)) fut.push(s); } }
  const todayBJ = bjDate.format(new Date());
  const evAll = G.events(last.d, fut, CFG.fed.fomc, CFG.events_extra);
  const multFor = days => days.map(d => Math.max(1, ...evAll.filter(e => e.reactDay === d).map(e => e.mult)));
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
  const inv = G.inventory(entry, senti);
  const action = G.execution(last.c, sig5, trendUp);

  // FedWatch
  const usToday = nyDate.format(new Date());
  const meets = CFG.fed.fomc.filter(d => d >= usToday);
  const fw = effr && Object.keys(zq).length ? G.fedwatch(zq, meets, CFG.fed.target, effr.rate) : [];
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

  const view = {
    asof: { generated: new Date().toISOString(), generatedBJ: bjTime.format(new Date()), sgeDate: last.d, usDate: nomLast?.d, errors },
    site: CFG.site,
    paywall: { enabled: CFG.paywall.enabled, provider: CFG.paywall.provider, endpoint: CFG.paywall.endpoint, plans: CFG.paywall.plans, freeSections: CFG.paywall.freeSections },
    price: { sge: last.c, prev: prev.c, chgPct: (last.c / prev.c - 1) * 100, high: last.h, low: last.l, ma50: ma50[n - 1], gapPct: (last.c / ma50[n - 1] - 1) * 100, sigma: sig, est },
    action,
    band: { d5: b5, d20: b20, cover: G.STATS.bandCover },
    events: evAll.filter(e => (e.reactDay || e.usDate) <= fut[9]).map(e => ({ ...e, inWindow5: fut.slice(0, 5).includes(e.reactDay) })),
    fed: { target: CFG.fed.target, effr, y2: nomLast?.y2, y2chgBp: nomLast && nomPrev ? (nomLast.y2 - nomPrev.y2) * 100 : null, m3: nomLast?.m3, meetings: fw.slice(0, 6) },
    entry, steps: { d: stD[n - 1], w: stepW, names: G.STEP_NAMES },
    inventory: inv, sentiment: senti, views: CFG.views, attribution: attrib,
    history: sge.slice(-130).map((x, i, a) => ({ d: x.d, c: x.c, m50: ma50[n - a.length + i] })),
  };

  // ---------- 推送判断（先结论，后说明这次为什么推送） ----------
  const st = readJ(STATE_PATH, {}); const msgs = []; const newDay = st.sgeDate !== last.d;
  const cc = G.conclusion(inv, entry, action, view.events);
  const pageUrl = (CFG.site && CFG.site.url) || 'https://yuherantrader-glitch.github.io/gold-assistant/';
  const card = why => [
    `**【结论】${cc.head}**`,
    `要买：${cc.buy}｜要卖：${cc.sell}`,
    cc.lines.map(x => '· ' + x).join('\n'),
    `**【这次推送】**${why}`,
    `Au99.99 ${f1(last.c)} 元/克（${pct(view.price.chgPct, 2)}） · 5 日约 68% ${f1(b5.lo68)}–${f1(b5.hi68)}`,
    `[打开页面看依据](${pageUrl}) · 仅供参考，不构成投资建议`,
  ].join('\n\n');
  const y2txt = () => `2 年期美债 ${nomLast ? nomLast.y2.toFixed(2) + '%' : '—'}（${view.fed.y2chgBp == null ? '—' : (view.fed.y2chgBp > 0 ? '+' : '') + view.fed.y2chgBp.toFixed(0) + 'bp'}，${view.fed.y2chgBp > 0 ? '偏鹰' : '偏鸽'}）`;
  if (newDay && st.trendUp != null && st.trendUp !== trendUp) msgs.push(['买卖做法切换', `金价${trendUp ? '上穿' : '跌破'} 50 日线（${f1(ma50[n - 1])} 元），买卖做法随之切换。`]);
  if (st.entryState && st.entryState !== entry.state) msgs.push([`库存：${st.entryState} → ${entry.state}`, `库存阶段从"${st.entryState}"变为"${entry.state}"。${entry.need.map(x => (x.ok ? '✓ ' : '✗ ') + x.text).join('；')}`]);
  st.reminded = st.reminded || {}; st.done = st.done || {};
  for (const e of evAll) {
    const key = e.type + e.usDate; const idx = fut.indexOf(e.reactDay);
    if (!st.reminded[key] && idx >= 0 && idx <= 2) { st.reminded[key] = 1; msgs.push([`事件提醒：${e.name}`, `${e.usDate}（美东）公布，北京时间${e.bjTime}；上金所反应看 ${e.reactDay}，当日波动约平时的 ${e.mult} 倍。大额买卖拆两半：事件前一半，反应后一半。`]); }
    if (!st.done[key] && e.reactDay === last.d) { st.done[key] = 1; msgs.push([`事件结果：${e.name}`, `${e.name}已公布，${y2txt()}。事件后方向历史上无稳定延续，按上面的做法操作。`]); }
  }
  if (st.limits && newDay) { const L = st.limits; if (L.buy && last.l <= L.buy) msgs.push(['买入挂单价已到', `${last.d} 最低 ${f1(last.l)} 元，已触及买入挂单价 ${f1(L.buy)} 元。`]); if (L.sell && last.h >= L.sell) msgs.push(['卖出挂单价已到', `${last.d} 最高 ${f1(last.h)} 元，已触及卖出挂单价 ${f1(L.sell)} 元。`]); }
  const ra = G.rateAlerts(fw, nomLast?.y2, st.rateBase); if (ra.alerts.length) msgs.push([`利率预期${ra.alerts[0].type}`, `${ra.alerts.map(a => a.text).join('；')}。${ra.alerts[0].type === '偏鸽' ? '偏鸽是加库存的条件之一，还需金价站上 50 日线，以收盘后数据为准。' : '偏鹰冲击当天金价常反向、波动放大，但历史上没有 5–20 日的延续，不追空。'}下次议息：${fw[0] ? fw[0].date + '，累计定价 ' + (fw[0].cumBp > 0 ? '+' : '') + fw[0].cumBp.toFixed(0) + 'bp' : '—'}。`]);

  // 每次运行最多推一条：结论只写一遍，这次的原因逐条列出
  if (MODE === 'test') await push('金价执行助手 · 测试', card('测试消息：推送配置成功。'));
  else if (msgs.length) await push(msgs.length === 1 ? msgs[0][0] : `${msgs[0][0]} 等 ${msgs.length} 项`, card(msgs.length === 1 ? msgs[0][1] : '\n' + msgs.map(([t, w]) => `· ${t}：${w}`).join('\n')));
  else if (MODE === 'brief') await push(`金价执行助手 · ${cc.head.split('：')[0]}`, card('每日例行更新。'));

  if (MODE !== 'test') {
    Object.assign(st, { sgeDate: last.d, trendUp, entryState: entry.state, rateBase: ra.newBase, limits: newDay ? { buy: action.buy.price, sell: action.sell.price, from: last.d } : st.limits });
    writeJ(STATE_PATH, st);
  }
  view.pushes = msgs.map(([t]) => t);
  writeJ(path.join(OUT, 'latest.json'), view);
  writeJ(path.join(OUT, 'archive', `${last.d}.json`), view);
  console.log(`完成：${last.d} Au99.99 ${last.c}，${action.regime}，库存 ${inv.level}，推送 ${msgs.length} 条；错误 ${errors.length}：${errors.join(' | ')}`);
}

main().catch(e => { console.error(e); process.exit(1); });
