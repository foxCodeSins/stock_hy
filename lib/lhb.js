'use strict';
/**
 * 龙虎榜视图构建：把东方财富公开榜单原始行整理成可筛选 / 排序的股票列表、
 * 席位明细与热门营业部排行。本文件只做口径整理，不产生任何行情数字，也不联网。
 */
const ds = require('./datasource');

const DISCLAIMER = '龙虎榜为交易所盘后披露的公开数据，非实时逐笔成交；席位明细仅披露买入 / 卖出前五名，热门席位按当日已披露席位汇总，不代表该营业部全市场交易。以上内容仅供参考，不构成投资建议。';
const NOTE = '数据来源：东方财富数据中心龙虎榜（上榜股票、上榜原因、买卖金额、席位明细）。买入/卖出金额为席位当日在上榜证券上的成交金额，净买入=买入-卖出；近3日上涨概率为东财席位统计字段，仅作观察参考。';

const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
const text = v => (v === null || v === undefined) ? '' : String(v).trim();
const dayOf = v => {
  const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[0] : null;
};

function normalizeStock(r) {
  const code = text(r.SECURITY_CODE).replace(/\D/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(code)) return null;
  return {
    code,
    name: text(r.SECURITY_NAME_ABBR) || code,
    date: dayOf(r.TRADE_DATE),
    reason: text(r.EXPLANATION) || '—',
    explain: text(r.EXPLAIN) || null,
    market: text(r.TRADE_MARKET) || null,
    close: num(r.CLOSE_PRICE),
    pct: num(r.CHANGE_RATE),
    turnover: num(r.TURNOVERRATE),
    buy: num(r.BILLBOARD_BUY_AMT) ?? num(r.SUM_BUY_AMT),
    sell: num(r.BILLBOARD_SELL_AMT) ?? num(r.SUM_SELL_AMT),
    net: num(r.BILLBOARD_NET_AMT) ?? num(r.NET_BS_AMT),
    amount: num(r.ACCUM_AMOUNT),
    boardAmount: num(r.BILLBOARD_DEAL_AMT),
    dealRatio: num(r.DEAL_AMOUNT_RATIO),
    buySeatCount: num(r.BUY_SEAT),
    sellSeatCount: num(r.SELL_SEAT)
  };
}

function normalizeSeat(r, side) {
  const code = text(r.SECURITY_CODE).replace(/\D/g, '').slice(0, 6);
  const dept = text(r.OPERATEDEPT_NAME);
  if (!/^\d{6}$/.test(code) || !dept) return null;
  return {
    code,
    dept,
    deptCode: text(r.OPERATEDEPT_CODE) || dept,
    side,
    buy: num(r.BUY),
    sell: num(r.SELL),
    net: num(r.NET),
    win3d: num(r.RISE_PROBABILITY_3DAY),
    times3d: num(r.TOTAL_BUYER_SALESTIMES_3DAY),
    buyRatio: num(r.TOTAL_BUYRIO),
    sellRatio: num(r.TOTAL_SELLRIO)
  };
}

/** 同一席位可能同时进入买入榜与卖出榜：按席位代码合并，去重后分别挂到买/卖明细 */
function buildSeatMaps(buyRows, sellRows) {
  const buyMap = new Map(), sellMap = new Map();
  (buyRows || []).forEach(r => {
    const s = normalizeSeat(r, 'buy');
    if (s) { const k = s.deptCode; if (!buyMap.has(k)) buyMap.set(k, s); }
  });
  (sellRows || []).forEach(r => {
    const s = normalizeSeat(r, 'sell');
    if (s) { const k = s.deptCode; if (!sellMap.has(k)) sellMap.set(k, s); }
  });
  const byCode = new Map();
  const put = s => {
    if (!byCode.has(s.code)) byCode.set(s.code, { buy: [], sell: [] });
    byCode.get(s.code)[s.side].push(s);
  };
  buyMap.forEach(put);
  sellMap.forEach(put);
  byCode.forEach(v => {
    v.buy.sort((a, b) => (b.buy ?? -Infinity) - (a.buy ?? -Infinity));
    v.sell.sort((a, b) => (b.sell ?? -Infinity) - (a.sell ?? -Infinity));
  });
  return { byCode, buyMap, sellMap };
}

/** 热门营业部：当日所有上榜股票已披露席位按营业部代码汇总 */
function buildHotSeats(buyMap, sellMap) {
  const agg = new Map();
  const merge = (s, side) => {
    let x = agg.get(s.deptCode);
    if (!x) {
      x = { code: s.deptCode, name: s.dept, buy: 0, sell: 0, net: 0, stocks: [], sides: new Set(), winSum: 0, winN: 0, times: 0 };
      agg.set(s.deptCode, x);
    }
    x.buy += s.buy || 0;
    x.sell += s.sell || 0;
    x.net += s.net || ((s.buy || 0) - (s.sell || 0));
    x.sides.add(side);
    if (s.win3d !== null) { x.winSum += s.win3d; x.winN++; }
    x.times += s.times3d || 0;
    const hit = x.stocks.find(v => v.code === s.code);
    if (hit) { hit.buy += s.buy || 0; hit.sell += s.sell || 0; hit.net += s.net || 0; }
    else x.stocks.push({ code: s.code, buy: s.buy || 0, sell: s.sell || 0, net: s.net || 0 });
  };
  buyMap.forEach(s => merge(s, 'buy'));
  sellMap.forEach(s => merge(s, 'sell'));
  return [...agg.values()].map(x => ({
    code: x.code,
    name: x.name,
    buy: x.buy,
    sell: x.sell,
    net: x.net,
    stockCount: x.stocks.length,
    appear: x.sides.size,
    win3d: x.winN ? x.winSum / x.winN : null,
    times3d: x.times || null,
    stocks: x.stocks.sort((a, b) => b.net - a.net)
  }));
}

const STOCK_SORTS = ['net', 'buy', 'sell', 'amount', 'boardAmount', 'pct', 'turnover', 'code', 'name', 'reason'];
const SEAT_SORTS = ['net', 'buy', 'sell', 'stockCount', 'appear', 'win3d'];

function sortRows(rows, field, dir, whitelist, fallback) {
  const key = whitelist.includes(field) ? field : fallback;
  const sign = String(dir || '').toLowerCase() === 'asc' ? 1 : -1;
  return rows.slice().sort((a, b) => {
    const av = a[key], bv = b[key];
    if (typeof av === 'string' || typeof bv === 'string') {
      return String(av || '').localeCompare(String(bv || ''), 'zh-CN') * sign;
    }
    const an = av === null || av === undefined ? -Infinity : Number(av);
    const bn = bv === null || bv === undefined ? -Infinity : Number(bv);
    return (an - bn) * sign || String(a.code || '').localeCompare(String(b.code || ''));
  });
}

/**
 * 汇总当日龙虎榜视图。
 * query: { date, stock, seat, sort, dir, seatSort, seatDir, limit }
 */
async function buildLhb(query) {
  const q = query || {};
  const t0 = Date.now();
  let dateInfo;
  try { dateInfo = await ds.getLhbDates(); }
  catch (e) { dateInfo = { dates: [], error: String(e && e.message || e) }; }
  const dates = dateInfo.dates || [];
  const wanted = String(q.date || '').replace(/\D/g, '');
  const date = /^\d{8}$/.test(wanted)
    ? wanted.slice(0, 4) + '-' + wanted.slice(4, 6) + '-' + wanted.slice(6, 8)
    : (dates[0] || null);

  if (!date) {
    return {
      ok: false,
      error: dateInfo.error || '龙虎榜暂未返回可查询的交易日，系统不填充推测数据。',
      meta: { date: null, dates: [], generatedAt: new Date().toISOString(), elapsedMs: Date.now() - t0, source: ds.SOURCE_META.lhb.label, note: NOTE, disclaimer: DISCLAIMER },
      list: [], hotSeats: [], summary: null
    };
  }

  let raw;
  try { raw = await ds.getLhbDay(date, q.force === '1'); }
  catch (e) {
    return {
      ok: false,
      error: '龙虎榜数据加载失败：' + String(e && e.message || e),
      meta: { date, dates, generatedAt: new Date().toISOString(), elapsedMs: Date.now() - t0, source: ds.SOURCE_META.lhb.label, note: NOTE, disclaimer: DISCLAIMER },
      list: [], hotSeats: [], summary: null
    };
  }

  const all = (raw.rows || []).map(normalizeStock).filter(Boolean);
  const seats = buildSeatMaps(raw.buySeats, raw.sellSeats);
  const hotAll = buildHotSeats(seats.buyMap, seats.sellMap);
  const byCode = seats.byCode;
  all.forEach(x => {
    const s = byCode.get(x.code) || { buy: [], sell: [] };
    x.buySeats = s.buy;
    x.sellSeats = s.sell;
  });

  const stockKw = text(q.stock).toLowerCase();
  const seatKw = text(q.seat).toLowerCase();
  const seatHit = s => !seatKw || s.dept.toLowerCase().includes(seatKw) || s.deptCode.toLowerCase().includes(seatKw);
  let filtered = all.filter(x => {
    if (stockKw && !(x.code.includes(stockKw) || x.name.toLowerCase().includes(stockKw))) return false;
    if (seatKw && ![...x.buySeats, ...x.sellSeats].some(seatHit)) return false;
    return true;
  });
  filtered.forEach(x => {
    if (seatKw) {
      x.buySeats.forEach(s => { s.matched = seatHit(s); });
      x.sellSeats.forEach(s => { s.matched = seatHit(s); });
    }
  });

  const limit = Math.min(300, Math.max(10, Number(q.limit) || 120));
  const list = sortRows(filtered, q.sort, q.dir, STOCK_SORTS, 'net').slice(0, limit);
  let hotSeats = hotAll.filter(s => !seatKw || s.name.toLowerCase().includes(seatKw) || s.code.toLowerCase().includes(seatKw));
  if (stockKw) {
    const codes = new Set(filtered.map(x => x.code));
    hotSeats = hotSeats.map(s => ({ ...s, stocks: s.stocks.filter(v => codes.has(v.code)) }))
      .filter(s => s.stocks.length)
      .map(s => ({ ...s, stockCount: s.stocks.length, buy: s.stocks.reduce((a, v) => a + v.buy, 0), sell: s.stocks.reduce((a, v) => a + v.sell, 0), net: s.stocks.reduce((a, v) => a + v.net, 0) }));
  }
  hotSeats = sortRows(hotSeats, q.seatSort, q.seatDir, SEAT_SORTS, 'net').slice(0, 60);

  const sum = arr => arr.reduce((a, x) => a + (Number.isFinite(x) ? x : 0), 0);
  const summary = {
    stockCount: filtered.length,
    shown: list.length,
    buy: sum(filtered.map(x => x.buy)),
    sell: sum(filtered.map(x => x.sell)),
    net: sum(filtered.map(x => x.net)),
    seatCount: hotSeats.length,
    totalRows: all.length,
    totalSeats: hotAll.length,
    detailMissing: (raw.notes || []).length > 0
  };
  const filters = { date, stock: text(q.stock), seat: text(q.seat), sort: q.sort || 'net', dir: q.dir || 'desc', seatSort: q.seatSort || 'net' };
  return {
    ok: true,
    meta: {
      date, dates, asOf: raw.asOf, generatedAt: new Date().toISOString(),
      elapsedMs: Date.now() - t0, source: raw.source, filters,
      note: NOTE + (raw.notes && raw.notes.length ? ' 注意：' + raw.notes.join('；') + '。' : ''),
      disclaimer: DISCLAIMER,
      health: ds.getHealth()
    },
    summary, list, hotSeats
  };
}

module.exports = { buildLhb, NOTE, DISCLAIMER };
