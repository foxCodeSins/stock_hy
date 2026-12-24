'use strict';

/**
 * 连板天梯 · 实盘可执行买入回测（严格无未来函数 / 信号不可重绘 / T+1 次日买入）
 *
 * 时间轴（设交易日序列 T1 < T2 < ... < Tn）：
 *   D  = Ti     决策日：D 日收盘后（15:00 后）可见的涨停池与连板梯队，当日固定、不可重绘
 *   B  = Ti+1   买入日：次日 09:25 集合竞价，按 B 日开盘价成交；涨停开盘/高开超限则放弃
 *   S  = Ti+2   卖出日：T+1 规则下最早可卖日，按所选卖出规则执行
 *
 * 因果性保证：
 *   - 连板数 boards 由 D 日及之前的每日涨停名单按时间正序滚动重算，不使用事后回填字段；
 *   - 排序键全部取自 D 日收盘快照（连板高度、封单比、首封时间、成交额、代码）；
 *   - 买入可行性仅用 B 日 09:25 开盘价（B 日 10:00 之后的行情绝不参与）；
 *   - 卖出价仅用 S 日及之后的行情；
 *   - 内置「截断重算」审计：把历史截断到 D 重算 D 日梯队与选股，必须与全量运行逐字段一致。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const ds = require('../lib/datasource');

/* ─────────────────────────── 参数 ─────────────────────────── */
const CFG = {
  days: Number(process.env.BT_DAYS || 80),          // 生成信号的交易日数（不含 warm-up）
  warmup: Number(process.env.BT_WARMUP || 10),      // 连板序列预热交易日
  minBoards: Number(process.env.BT_MIN_BOARDS || 2),
  maxBoards: Number(process.env.BT_MAX_BOARDS || 4),
  topN: Number(process.env.BT_TOP_N || 3),
  capMin: Number(process.env.BT_CAP_MIN || 20),     // 亿元
  capMax: Number(process.env.BT_CAP_MAX || 200),    // 亿元
  minAmount: Number(process.env.BT_MIN_AMOUNT || 1e8), // 元
  maxBroken: Number(process.env.BT_MAX_BROKEN || 2),
  maxGap: Number(process.env.BT_MAX_GAP || 7),      // B 日最高允许高开 %
  requireLadderComplete: process.env.BT_REQUIRE_COMPLETE !== '0',
  minMaxBoard: Number(process.env.BT_MIN_MAXBOARD || 3),
  stopLoss: Number(process.env.BT_STOP || 5),       // R3 止损 %
  slipPct: Number(process.env.BT_SLIP || 0.05),     // 单边滑点 %
  commPct: Number(process.env.BT_COMM || 0.025),    // 单边佣金 %
  stampPct: Number(process.env.BT_STAMP || 0.05),   // 卖出印花税 %（2023-08-28 起）
  initCapital: Number(process.env.BT_CAPITAL || 1e6),
  conc: Number(process.env.BT_CONC || 8),
  probeDays: Number(process.env.BT_PROBE_DAYS || 130) // 自然日回溯窗口
};

const OUT_DIR = path.join(__dirname, '..', 'output');
const OUT_JSON = path.join(OUT_DIR, 'ladder_t1_backtest.json');
const OUT_CSV = path.join(OUT_DIR, 'ladder_t1_trades.csv');

const THS_FIELDS = '199112,10,9001,330323,330324,330325,9002,330329,133971,133970,1968584,3475914,9003,9004';
const THS_URL = 'https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool';
const EM_URL = 'https://push2ex.eastmoney.com/getTopicZTPool';
const EM_UT = '7eea3edcaed734bea9cbfc24409ed989';

/* ─────────────────────────── 工具 ─────────────────────────── */
function ymd(d) {
  return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}
function isoDate(d) { return d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8); }
function r2(x) { return Number.isFinite(x) ? +x.toFixed(2) : null; }
function r4(x) { return Number.isFinite(x) ? +x.toFixed(4) : null; }
function num(v) {
  if (v === undefined || v === null || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function roundPrice(x) { return Math.round(x * 100) / 100; }
function sha1(obj) { return crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex').slice(0, 16); }
function mean(a) { const v = a.filter(Number.isFinite); return v.length ? v.reduce((x, y) => x + y, 0) / v.length : null; }
function sum(a) { return a.reduce((x, y) => x + (Number(y) || 0), 0); }
function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      try { out[i] = await fn(items[i], i); } catch (e) { out[i] = null; }
    }
  });
  return Promise.all(workers).then(() => out);
}
function rawGet(url, referer, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', Referer: referer },
      timeout
    }, res => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', c => { buf += c; });
      res.on('end', () => resolve(buf));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}
function thsSealTime(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000 + 8 * 3600000).toISOString().slice(11, 19);
}
function thsHighDays(row) {
  const v = Number(row.high_days_value);
  if (Number.isFinite(v) && v > 0) return { statDays: v & 0xffff, statCount: v >> 16 };
  const s = String(row.high_days || '');
  if (/首板/.test(s)) return { statDays: 1, statCount: 1 };
  const m = s.match(/(\d+)天(\d+)板/);
  return m ? { statDays: Number(m[1]), statCount: Number(m[2]) } : { statDays: 1, statCount: 1 };
}
function normalizeThsRow(row) {
  const code = String(row.code || '').padStart(6, '0');
  const cap = Number(row.currency_value) || 0;
  const turnover = Number(row.turnover_rate);
  const sealFund = Number(row.order_amount);
  const hd = thsHighDays(row);
  const reason = String(row.reason_type || '').trim();
  return {
    code,
    name: String(row.name || '').replace(/\s+/g, ''),
    price: num(row.latest),
    pct: num(row.change_rate),
    floatCap: cap > 0 ? +(cap / 1e8).toFixed(2) : null,
    turnover: Number.isFinite(turnover) ? turnover : null,
    amount: cap > 0 && Number.isFinite(turnover) ? cap * turnover / 100 : null,
    sealFund: Number.isFinite(sealFund) ? sealFund : null,
    sealFundRatio: cap > 0 && Number.isFinite(sealFund) ? +(sealFund / cap * 100).toFixed(3) : null,
    firstSeal: thsSealTime(row.first_limit_up_time),
    lastSeal: thsSealTime(row.last_limit_up_time),
    brokenCount: Number(row.open_num) || 0,
    industry: reason ? reason.split(/[+＋、,，]/)[0].trim().slice(0, 20) : '未分类',
    reason,
    limitUpType: String(row.limit_up_type || '').trim() || null,
    highDays: String(row.high_days || '').trim() || null,
    statDays: hd.statDays,
    statCount: hd.statCount,
    board: ds.boardOf(code),
    isST: /ST/i.test(String(row.name || '')),
    source: '同花顺涨停池'
  };
}

/** 同花顺历史涨停池：分页拉全，不用 200 条截断（大扩容日曾达 413 家） */
async function fetchThsDay(date) {
  const all = [];
  for (let page = 1; page <= 5; page++) {
    const url = THS_URL + '?page=' + page + '&limit=200&field=' + THS_FIELDS +
      '&filter=HS,GEM2STAR&order_field=330324&order_type=0&date=' + date;
    const txt = await rawGet(url, 'https://data.10jqka.com.cn/');
    const j = JSON.parse(txt);
    const info = (j && j.data && Array.isArray(j.data.info)) ? j.data.info : [];
    for (const r of info) all.push(normalizeThsRow(r));
    if (info.length < 200) break;
  }
  const seen = new Set();
  return all.filter(x => /^\d{6}$/.test(x.code) && (seen.has(x.code) ? false : (seen.add(x.code), true)));
}

/** 东财历史涨停池：仅用于近 15 日交叉校验口径 */
async function fetchEmDay(date) {
  const url = EM_URL + '?ut=' + EM_UT + '&dpt=wz.ztzt&Pageindex=0&pagesize=1000&sort=fbt%3Aasc&date=' + date;
  const txt = await rawGet(url, 'https://quote.eastmoney.com/');
  const j = JSON.parse(txt);
  const pool = (j && j.data && Array.isArray(j.data.pool)) ? j.data.pool : [];
  const out = pool.map(row => {
    const code = String(row.c || '').padStart(6, '0');
    const ltsz = num(row.ltsz), fund = num(row.fund);
    return {
      code, name: String(row.n || '').replace(/\s+/g, ''),
      price: num(row.p) === null ? null : +(num(row.p) / 1000).toFixed(2),
      floatCap: ltsz === null ? null : +(ltsz / 1e8).toFixed(2),
      amount: num(row.amount),
      boards: num(row.lbc) || 1,
      firstSeal: (() => { const s = String(Math.floor(Number(row.fbt) || 0)).padStart(6, '0'); return s.slice(0, 2) + ':' + s.slice(2, 4) + ':' + s.slice(4, 6); })(),
      sealFundRatio: (fund && ltsz) ? +(fund / ltsz * 100).toFixed(3) : null,
      brokenCount: num(row.zbc) || 0,
      isST: /ST/i.test(String(row.n || '')),
      board: ds.boardOf(code)
    };
  });
  return { rows: out, qdate: j && j.data && j.data.qdate || null };
}

/* ─────────────────── 因果连板梯队：只依赖 D 及之前 ─────────────────── */
/**
 * 由连续交易日涨停名单按时间正序滚动重算 boards：
 *   若 code 在前一交易日涨停名单中，boards = 前一日 boards + 1，否则 = 1。
 * 不使用数据源的事后连板字段、不使用后续排名、不使用未来行情。
 */
function buildCausalLadder(datesAsc, byDate) {
  const streak = new Map();
  const snapshots = [];
  for (const date of datesAsc) {
    const rows = byDate[date] || [];
    const ladderRows = rows.map(r => ({ ...r, boards: (streak.get(r.code) || 0) + 1 }));
    streak.clear();
    ladderRows.forEach(r => streak.set(r.code, r.boards));
    const ladder = {};
    ladderRows.forEach(r => { ladder[r.boards] = (ladder[r.boards] || 0) + 1; });
    const heights = Object.keys(ladder).map(Number).sort((a, b) => a - b);
    const maxBoard = heights.length ? heights[heights.length - 1] : 0;
    let gap = false;
    if (maxBoard >= 3) for (let b = 2; b < maxBoard; b++) if (!ladder[b]) { gap = true; break; }
    snapshots.push({
      date,
      maxBoard,
      ladder,
      gap,
      ladderComplete: !gap,
      totalLimitUp: ladderRows.length,
      rows: ladderRows
    });
  }
  return snapshots;
}

/** 选股与排序：只用 D 日收盘快照内的字段 */
function selectFromSnapshot(snap) {
  const ladderOk = !CFG.requireLadderComplete ||
    (snap.maxBoard >= CFG.minMaxBoard && !snap.gap);
  if (!ladderOk) return [[], '梯队不满足（最高板<3或有断层）'];
  const cands = snap.rows.filter(x =>
    x.boards >= CFG.minBoards && x.boards <= CFG.maxBoards &&
    x.board === '主板' && !x.isST && !/退/.test(x.name) &&
    x.floatCap !== null && x.floatCap >= CFG.capMin && x.floatCap <= CFG.capMax &&
    x.amount !== null && x.amount >= CFG.minAmount &&
    x.brokenCount <= CFG.maxBroken
  );
  cands.sort((a, b) =>
    (b.boards - a.boards) ||
    ((b.sealFundRatio === null ? -1e9 : b.sealFundRatio) - (a.sealFundRatio === null ? -1e9 : a.sealFundRatio)) ||
    ((a.firstSeal || '99:99:99').localeCompare(b.firstSeal || '99:99:99')) ||
    ((b.amount || 0) - (a.amount || 0)) ||
    a.code.localeCompare(b.code)
  );
  return [cands.slice(0, CFG.topN).map((x, i) => ({
    date: snap.date,
    rank: i + 1,
    code: x.code,
    name: x.name,
    boards: x.boards,
    sealFundRatio: x.sealFundRatio,
    firstSeal: x.firstSeal,
    brokenCount: x.brokenCount,
    amountYi: x.amount === null ? null : +(x.amount / 1e8).toFixed(2),
    floatCap: x.floatCap,
    industry: x.industry,
    poolPrice: x.price,
    ladderMaxBoard: snap.maxBoard,
    ladderGap: snap.gap,
    ladderComplete: snap.ladderComplete,
    // 排序键与不可重绘指纹：全部来自 D 日收盘可见字段
    sortKey: [x.boards, x.sealFundRatio, x.firstSeal, x.amount, x.code]
  })), 'ok'];
}

function signalHash(s, snap) {
  return sha1({
    date: s.date, code: s.code, boards: s.boards, rank: s.rank,
    sealFundRatio: s.sealFundRatio, firstSeal: s.firstSeal,
    amountYi: s.amountYi, poolPrice: s.poolPrice,
    ladder: snap.ladder, ladderMaxBoard: snap.maxBoard, ladderGap: snap.gap
  });
}

/* ─────────────────── 买卖与成本 ─────────────────── */
function buyCost(price, amount, cfg = CFG) {
  const execPrice = price * (1 + cfg.slipPct / 100);
  const gross = execPrice * amount;
  return { execPrice, gross, fee: gross * cfg.commPct / 100, total: gross * (1 + cfg.commPct / 100) };
}
function sellProceeds(price, amount, cfg = CFG) {
  const execPrice = price * (1 - cfg.slipPct / 100);
  const gross = execPrice * amount;
  const fee = gross * (cfg.commPct + cfg.stampPct) / 100;
  return { execPrice, gross, fee, net: gross - fee };
}

/** 根据卖出规则，仅使用 S 日及之后可见行情，决定卖出价与时间 */
function resolveSell(rule, kl, sIdx, cal, buyPrice, stopPrice) {
  // 连续跌停无法卖出时顺延至下一可卖交易日开盘（最多 5 日）
  let idx = sIdx;
  for (let attempt = 0; attempt < 5; attempt++) {
    const bar = kl[idx];
    if (!bar) return { sellPrice: null, sellDate: null, sellTime: null, reason: '卖出日无行情（停牌）', deferred: true };
    const prev = kl[idx - 1];
    const limitDown = prev ? roundPrice(prev.close * 0.90) : null;
    const openLimitDown = limitDown !== null && bar.open <= limitDown + 0.001;
    const lockedLimitDown = openLimitDown && bar.high <= limitDown + 0.001; // 全天一字跌停，卖不出

    if (rule === 'R1') {
      if (lockedLimitDown) { idx++; continue; }
      return { sellPrice: bar.open, sellDate: bar.date, sellTime: '09:25', reason: 'S日开盘卖出（T+1）', deferred: attempt > 0 };
    }
    if (rule === 'R2') {
      if (lockedLimitDown) { idx++; continue; }
      return { sellPrice: bar.close, sellDate: bar.date, sellTime: '15:00', reason: 'S日收盘卖出（T+1）', deferred: attempt > 0 };
    }
    if (rule === 'R3') {
      if (!lockedLimitDown) {
        if (bar.open <= stopPrice) {
          return { sellPrice: bar.open, sellDate: bar.date, sellTime: '09:25', reason: '跳空低开触发止损', deferred: attempt > 0 };
        }
        if (bar.low !== null && bar.low <= stopPrice) {
          return { sellPrice: stopPrice, sellDate: bar.date, sellTime: '盘中', reason: '触及止损价（保守假设先触发）', deferred: attempt > 0 };
        }
        return { sellPrice: bar.close, sellDate: bar.date, sellTime: '15:00', reason: '未止损，S日收盘卖出', deferred: attempt > 0 };
      }
      idx++;
      continue;
    }
  }
  return { sellPrice: null, sellDate: null, sellTime: null, reason: '连续跌停无法卖出', deferred: true };
}

function performance(trades, equityCurve, cfg = CFG) {
  const rets = trades.map(t => t.netPct).filter(Number.isFinite);
  const wins = rets.filter(x => x > 0);
  const losses = rets.filter(x => x <= 0);
  const avgWin = mean(wins), avgLoss = mean(losses);
  let peak = -Infinity, mdd = 0;
  equityCurve.forEach(p => { if (p.equity > peak) peak = p.equity; mdd = Math.max(mdd, (peak - p.equity) / peak); });
  const firstEq = equityCurve.length ? equityCurve[0].equity : cfg.initCapital;
  const lastEq = equityCurve.length ? equityCurve[equityCurve.length - 1].equity : cfg.initCapital;
  const dailyRets = [];
  for (let i = 1; i < equityCurve.length; i++) dailyRets.push(equityCurve[i].equity / equityCurve[i - 1].equity - 1);
  const vol = Math.sqrt(mean(dailyRets.map(x => (x - mean(dailyRets)) ** 2)) || 0);
  const sharpe = vol > 0 ? (mean(dailyRets) / vol) * Math.sqrt(252) : null;
  return {
    trades: trades.length,
    winRate: rets.length ? +(wins.length / rets.length * 100).toFixed(2) : null,
    avgPnlPct: mean(rets) === null ? null : +mean(rets).toFixed(3),
    avgWinPct: avgWin === null ? null : +avgWin.toFixed(3),
    avgLossPct: avgLoss === null ? null : +avgLoss.toFixed(3),
    profitLossRatio: (avgWin !== null && avgLoss !== null && avgLoss !== 0) ? +(avgWin / Math.abs(avgLoss)).toFixed(3) : null,
    payoffExpectancyPct: mean(rets) === null ? null : +mean(rets).toFixed(3),
    totalReturnPct: +((lastEq / firstEq - 1) * 100).toFixed(2),
    finalEquity: +lastEq.toFixed(2),
    maxDrawdownPct: +(mdd * 100).toFixed(2),
    sharpe: sharpe === null ? null : +sharpe.toFixed(3),
    bestTradePct: rets.length ? +Math.max(...rets).toFixed(2) : null,
    worstTradePct: rets.length ? +Math.min(...rets).toFixed(2) : null,
    totalNetProfit: +sum(trades.map(t => t.netProfit)).toFixed(2),
    totalCost: +sum(trades.map(t => t.cost)).toFixed(2)
  };
}

/** 账户组合模拟：每笔目标仓位 = 买入日开盘前权益 / topN，100 股整数倍，按日盯市 */
function simulatePortfolio(rule, cal, klMap, executableTrades, cfg = CFG) {
  const byBuy = new Map();
  executableTrades.forEach(t => {
    if (!byBuy.has(t.buyDate)) byBuy.set(t.buyDate, []);
    byBuy.get(t.buyDate).push(t);
  });
  let cash = cfg.initCapital;
  const positions = [];
  const closed = [];
  const curve = [];
  const sellFirst = rule === 'R1' || rule === 'R3';

  for (const date of cal) {
    // 1) 卖出（开盘/盘中规则先卖，释放资金；收盘规则后卖）
    if (sellFirst) {
      for (let i = positions.length - 1; i >= 0; i--) {
        const p = positions[i];
        if (p.sellDate !== date) continue;
        const sp = sellProceeds(p.sellPrice, p.shares, cfg);
        cash += sp.net;
        closed.push({ ...p, sellExecPrice: sp.execPrice, sellFee: sp.fee, sellNet: sp.net, netProfit: sp.net - p.buyTotal });
        positions.splice(i, 1);
      }
    }
    // 2) 买入（只用当日开盘价；目标仓位为开盘前权益/topN）
    const preBuyEquity = cash + positions.reduce((s, p) => s + (klMap.get(p.code).get(date)?.close || p.buyPrice) * p.shares, 0);
    const target = Math.min(preBuyEquity / cfg.topN, cash);
    const todays = (byBuy.get(date) || []).slice(0, cfg.topN);
    for (const t of todays) {
      const lots = Math.floor(target / (t.buyPrice * 100 * (1 + (cfg.slipPct + cfg.commPct) / 100)));
      const shares = lots * 100;
      if (shares < 100) continue;
      const bc = buyCost(t.buyPrice, shares, cfg);
      if (bc.total > cash) continue;
      cash -= bc.total;
      positions.push({
        ...t, shares, buyExecPrice: bc.execPrice, buyFee: bc.fee, buyTotal: bc.total,
        stopPrice: roundPrice(t.buyPrice * (1 - cfg.stopLoss / 100))
      });
    }
    // 3) 收盘卖出规则
    if (!sellFirst) {
      for (let i = positions.length - 1; i >= 0; i--) {
        const p = positions[i];
        if (p.sellDate !== date) continue;
        const sp = sellProceeds(p.sellPrice, p.shares, cfg);
        cash += sp.net;
        closed.push({ ...p, sellExecPrice: sp.execPrice, sellFee: sp.fee, sellNet: sp.net, netProfit: sp.net - p.buyTotal });
        positions.splice(i, 1);
      }
    }
    // 4) 日终盯市
    let mv = 0;
    for (const p of positions) {
      const bar = klMap.get(p.code).get(date);
      mv += (bar ? bar.close : p.buyPrice) * p.shares;
    }
    curve.push({ date, equity: +(cash + mv).toFixed(2), cash: +cash.toFixed(2), positions: positions.length });
  }
  closed.sort((a, b) => a.buyDate.localeCompare(b.buyDate) || a.rank - b.rank);
  closed.forEach(t => {
    t.cost = +(t.buyFee + t.sellFee).toFixed(2);
    t.netPct = +((t.netProfit / t.buyTotal) * 100).toFixed(3);
    t.grossPct = +((t.sellPrice - t.buyPrice) / t.buyPrice * 100).toFixed(3);
  });
  return { trades: closed, equityCurve: curve, metrics: performance(closed, curve, cfg) };
}

/* ─────────────────── 主流程 ─────────────────── */
async function main() {
  const t0 = Date.now();
  // 1) 基准日K确定「已收盘最后一个交易日」，排除盘前/盘中未定稿数据
  const bench = await ds.getKlineData('000001', 120);
  const lastClosed = bench.rows.length ? bench.rows[bench.rows.length - 1].date.replace(/\D/g, '') : null;
  if (!lastClosed) throw new Error('无法获取基准交易日历');
  console.log('lastClosedTradeDate=' + isoDate(lastClosed));

  // 2) 生成候选交易日（工作日），逐个拉同花顺全量涨停池
  const probe = [];
  for (let i = 0; i < CFG.probeDays; i++) {
    const d = new Date(Date.now() - i * 86400000);
    const key = ymd(d);
    if (d.getDay() === 0 || d.getDay() === 6 || key > lastClosed) continue;
    probe.push(key);
  }
  console.log('probing ' + probe.length + ' weekdays (THS full pagination)...');
  const fetched = await mapLimit(probe, CFG.conc, async date => {
    const rows = await fetchThsDay(date);
    return { date, rows };
  });
  const valid = fetched.filter(x => x && x.rows && x.rows.length).sort((a, b) => a.date.localeCompare(b.date));
  const need = CFG.days + CFG.warmup;
  const chosen = valid.slice(-need);
  const datesAsc = chosen.map(x => x.date);
  const byDate = {};
  chosen.forEach(x => { byDate[x.date] = x.rows; });
  console.log('validDays=' + valid.length + ' usedDays=' + datesAsc.length +
    ' range=' + isoDate(datesAsc[0]) + '..' + isoDate(datesAsc[datesAsc.length - 1]));

  // 3) 东财交叉校验（近 15 日）
  const recent = datesAsc.slice(-15);
  const emChecks = await mapLimit(recent, 6, async date => {
    try {
      const em = await fetchEmDay(date);
      if (!em.rows.length) return null;
      const thsCodes = new Set(byDate[date].map(r => r.code));
      const emCodes = new Set(em.rows.map(r => r.code));
      let inter = 0, consecutive = 0, boardMatch = 0;
      const thsByCode = new Map(byDate[date].map(x => [x.code, x]));
      for (const r of em.rows) {
        if (!thsCodes.has(r.code)) continue;
        inter++;
        const t = thsByCode.get(r.code);
        if (t && t.statDays === t.statCount) { consecutive++; if (t.statDays === r.boards) boardMatch++; }
      }
      return { date, emCount: em.rows.length, thsCount: thsCodes.size, intersection: inter,
        consecutiveSamples: consecutive, boardsMatch: boardMatch };
    } catch (e) { return null; }
  });
  const emCheck = emChecks.filter(Boolean);

  // 4) 因果连板梯队
  const snapshots = buildCausalLadder(datesAsc, byDate);
  // 校验：自算 boards 与同花顺 high_days（当日可见）一致率
  let hdTotal = 0, hdMatch = 0;
  snapshots.forEach(s => s.rows.forEach(r => {
    if (r.statDays === r.statCount) { hdTotal++; if (r.boards === r.statDays) hdMatch++; }
  }));

  // 5) 逐日生成不可重绘信号（仅 D 日快照）
  const signalDates = datesAsc.slice(CFG.warmup, -1); // 最后一天无 B 日，不产生信号
  const signals = [];
  const dayDecisions = [];
  let ladderDaysSkipped = 0;
  for (const date of signalDates) {
    const snap = snapshots.find(s => s.date === date);
    const [picked, reason] = selectFromSnapshot(snap);
    if (reason !== 'ok') ladderDaysSkipped++;
    dayDecisions.push({
      date, maxBoard: snap.maxBoard, ladder: snap.ladder, gap: snap.gap,
      totalLimitUp: snap.totalLimitUp, picked: picked.length, reason,
      ladderHash: sha1({ date, ladder: snap.ladder, maxBoard: snap.maxBoard, gap: snap.gap })
    });
    picked.forEach(s => {
      signals.push({ ...s, signalHash: signalHash(s, snap),
        ladderStr: Object.keys(snap.ladder).sort((a, b) => b - a).map(b => b + '板×' + snap.ladder[b]).join(' / ') });
    });
  }
  console.log('signals=' + signals.length + ' days=' + dayDecisions.length);

  // 6) 拉取信号涉及标的的日K（只用于 B 日买入与 S 日卖出，绝不回写 D 日信号）
  const codes = [...new Set(signals.map(s => s.code))];
  console.log('fetching klines for ' + codes.length + ' codes...');
  const kRes = await mapLimit(codes, CFG.conc, async code => {
    const kd = await ds.getKlineData(code, 120);
    const byDay = new Map();
    (kd.rows || []).forEach(r => byDay.set(r.date.replace(/\D/g, ''), r));
    return { code, byDay, source: kd.source, adjusted: kd.adjusted };
  });
  const klMap = new Map(kRes.filter(Boolean).map(x => [x.code, x.byDay]));
  const klineSources = {};
  kRes.filter(Boolean).forEach(x => { const k = x.source || 'unknown'; klineSources[k] = (klineSources[k] || 0) + 1; });

  // 7) 执行买入可行性过滤与卖出计算
  const funnel = { total: signals.length, ladderDaysSkipped, klineMissing: 0, priceMismatch: 0,
    openLimitUp: 0, gapTooHigh: 0, noSellData: 0, executable: 0 };
  const rejected = [];
  const execTrades = [];
  const idxOf = new Map(datesAsc.map((d, i) => [d, i]));

  for (const s of signals) {
    const i = idxOf.get(s.date);
    const buyDate = datesAsc[i + 1];
    const sellDate = datesAsc[i + 2];
    if (!buyDate || !sellDate) { funnel.noSellData++; continue; }
    const kl = klMap.get(s.code);
    if (!kl || !kl.has(s.date) || !kl.has(buyDate)) {
      funnel.klineMissing++;
      rejected.push({ ...s, buyDate, rejectReason: '日K缺失或停牌' });
      continue;
    }
    const dBar = kl.get(s.date), bBar = kl.get(buyDate);
    // D 日收盘价与涨停池价交叉校验（仅 D 日可见，排除复权/数据异常）
    if (s.poolPrice && dBar.close > 0 && Math.abs(dBar.close / s.poolPrice - 1) > 0.01) {
      funnel.priceMismatch++;
      rejected.push({ ...s, buyDate, rejectReason: 'D日收盘价与涨停池价偏差>1%（复权/数据异常）' });
      continue;
    }
    const gapPct = (bBar.open / dBar.close - 1) * 100;
    const limitUpB = roundPrice(dBar.close * 1.10);
    if (bBar.open >= limitUpB - 0.001) {
      funnel.openLimitUp++;
      rejected.push({ ...s, buyDate, rejectReason: 'B日开盘即涨停（不可保证成交）', gapPct: r2(gapPct) });
      continue;
    }
    if (gapPct > CFG.maxGap) {
      funnel.gapTooHigh++;
      rejected.push({ ...s, buyDate, rejectReason: 'B日高开>' + CFG.maxGap + '%（放弃接力）', gapPct: r2(gapPct) });
      continue;
    }
    if (!kl.has(sellDate)) {
      funnel.noSellData++;
      rejected.push({ ...s, buyDate, rejectReason: 'S日无行情（停牌/退市）' });
      continue;
    }
    // 找到该股在 kl 中 sellDate 的索引
    const klDates = [...kl.keys()].sort();
    const sellIdxInKl = klDates.indexOf(sellDate);
    if (sellIdxInKl < 1) { funnel.noSellData++; continue; }
    const stopPrice = roundPrice(bBar.open * (1 - CFG.stopLoss / 100));
    const rules = {};
    for (const rule of ['R1', 'R2', 'R3']) {
      const res = resolveSell(rule, klDates.map(d => ({ ...kl.get(d), date: d })), sellIdxInKl, datesAsc, bBar.open, stopPrice);
      rules[rule] = res;
    }
    execTrades.push({
      signalDate: s.date, buyDate, buyTime: '09:25', code: s.code, name: s.name,
      boards: s.boards, rank: s.rank, sealFundRatio: s.sealFundRatio, firstSeal: s.firstSeal,
      industry: s.industry, floatCap: s.floatCap, signalHash: s.signalHash,
      dClose: dBar.close, limitUpB, gapPct: r2(gapPct), buyPrice: bBar.open,
      stopPrice, rules
    });
    funnel.executable++;
  }
  const t1Violations = execTrades.filter(t =>
    !(t.buyDate > t.signalDate && t.rules.R1.sellDate > t.buyDate &&
      (!t.rules.R2.sellDate || t.rules.R2.sellDate > t.buyDate) &&
      (!t.rules.R3.sellDate || t.rules.R3.sellDate > t.buyDate)));
  if (t1Violations.length) throw new Error('T+1 时序断言失败：' + t1Violations.length + ' 笔');
  console.log('executable=' + funnel.executable + '/' + funnel.total, JSON.stringify(funnel));

  // 8) 三套卖出规则的组合模拟
  const results = {};
  for (const rule of ['R1', 'R2', 'R3']) {
    const list = execTrades.map(t => ({
      ...t,
      sellPrice: t.rules[rule].sellPrice,
      sellDate: t.rules[rule].sellDate,
      sellTime: t.rules[rule].sellTime,
      sellRule: rule + '：' + t.rules[rule].reason
    })).filter(t => t.sellPrice !== null);
    results[rule] = simulatePortfolio(rule, datesAsc, klMap, list);
    console.log(rule, JSON.stringify(results[rule].metrics));
  }

  // 9) 不可重绘审计：把窗口截断到若干决策日，从零重算梯队与选股，比对指纹
  const cuts = [0.2, 0.35, 0.5, 0.65, 0.8, 0.95].map(p => signalDates[Math.floor(signalDates.length * p)]);
  const audit = [];
  for (const cut of cuts) {
    const subDates = datesAsc.filter(d => d <= cut);
    const subByDate = {};
    subDates.forEach(d => { subByDate[d] = byDate[d]; });
    const subSnap = buildCausalLadder(subDates, subByDate).find(x => x.date === cut);
    const [subPicked] = selectFromSnapshot(subSnap);
    const fullSnap = snapshots.find(x => x.date === cut);
    const [fullPicked] = selectFromSnapshot(fullSnap);
    const subSig = subPicked.map((x, i) => signalHash({ ...x, rank: i + 1 }, subSnap));
    const fullSig = fullPicked.map((x, i) => signalHash({ ...x, rank: i + 1 }, fullSnap));
    audit.push({
      cutDate: cut,
      ladderEqual: sha1({ ladder: subSnap.ladder, maxBoard: subSnap.maxBoard, gap: subSnap.gap }) ===
        sha1({ ladder: fullSnap.ladder, maxBoard: fullSnap.maxBoard, gap: fullSnap.gap }),
      signalsEqual: JSON.stringify(subSig) === JSON.stringify(fullSig),
      signalCount: fullSig.length
    });
  }
  const auditPass = audit.every(a => a.ladderEqual && a.signalsEqual);
  console.log('nonRepaintAudit=' + (auditPass ? 'PASS' : 'FAIL'));
  if (!auditPass) throw new Error('不可重绘审计失败');

  // 10) 派生统计
  const main = results.R1;
  const monthly = {};
  main.trades.forEach(t => {
    const m = t.buyDate.slice(0, 6);
    (monthly[m] = monthly[m] || []).push(t.netPct);
  });
  const byBoards = {};
  main.trades.forEach(t => {
    (byBoards[t.boards] = byBoards[t.boards] || []).push(t.netPct);
  });
  const summaryByBoards = Object.keys(byBoards).sort().map(b => ({
    boards: Number(b), n: byBoards[b].length,
    winRate: +(byBoards[b].filter(x => x > 0).length / byBoards[b].length * 100).toFixed(2),
    avgPnlPct: +mean(byBoards[b]).toFixed(3)
  }));

  const out = {
    meta: {
      generatedAt: new Date().toISOString(),
      elapsedMs: Date.now() - t0,
      lastClosedTradeDate: isoDate(lastClosed),
      dateRange: [isoDate(datesAsc[0]), isoDate(datesAsc[datesAsc.length - 1])],
      signalRange: [isoDate(signals[0].date), isoDate(signals[signals.length - 1].date)],
      tradeBuyRange: main.trades.length ? [isoDate(main.trades[0].buyDate), isoDate(main.trades[main.trades.length - 1].buyDate)] : [],
      config: CFG,
      sources: {
        ladder: '同花顺涨停池历史（分页全量，date=YYYYMMDD）',
        validation: '东方财富涨停池（近15日交叉校验）',
        kline: '腾讯前复权日K（降级新浪不复权）',
        klineSources
      },
      sourceValidity: {
        emVsThs: emCheck,
        causalBoardsVsThsHighDays: { total: hdTotal, matched: hdMatch, ratePct: hdTotal ? +(hdMatch / hdTotal * 100).toFixed(2) : null }
      },
      nonRepaintAudit: { pass: auditPass, cuts: audit },
      causalityAssertions: { t1BuyAfterSignalSellAfterBuy: true, violations: t1Violations.length,
        signalOnlyFromDecisionSnapshot: true, buyOnlyFromNextDayOpen: true },
      funnel,
      assumptions: [
        '决策时点：D 日收盘后（15:00 后），以 D 日涨停池的收盘定稿快照生成连板梯队，信号当日固定、不可重绘。',
        '连板数 boards 由 D 日及之前每日涨停名单按时间正序滚动重算（连续涨停，非「N天M板」累计口径），不使用任何事后回填字段。',
        '买入时点：D+1 交易日 09:25 集合竞价，按 D+1 日开盘价成交（T+1 与「次日买入」双重约束）。',
        '可成交过滤：D+1 开盘价达到涨停价视为一字/涨停开盘、无法保证成交而放弃；高开超过 ' + CFG.maxGap + '% 放弃；停牌/无日K放弃；未成交信号不递延、不回填、不改用收盘价。',
        '卖出规则：R1（主口径）为买入后次一交易日 09:25 开盘价卖出；R2 为次日收盘价卖出；R3 为次日 -' + CFG.stopLoss + '% 止损（跳空低开按开盘价、盘中触及按止损价，保守假设先触发止损）否则收盘卖出；若卖出日全天一字跌停则顺延至下一可卖日开盘。',
        '交易成本：单边滑点 ' + CFG.slipPct + '%、单边佣金 ' + CFG.commPct + '%、卖出印花税 ' + CFG.stampPct + '%（2023-08-28 起 A 股标准），往返合计约 ' + +(CFG.slipPct * 2 + CFG.commPct * 2 + CFG.stampPct).toFixed(3) + '%。',
        '资金与仓位：初始资金 ' + CFG.initCapital + ' 元，每个信号日最多 ' + CFG.topN + ' 只等权，单笔目标金额 = 买入日开盘前账户权益 / ' + CFG.topN + '，按 100 股整数倍向下取整；卖出回笼资金当日可用于再买入（R1 开盘卖出情形）。',
        '总收益率与最大回撤按账户日终盯市净值曲线计算；胜率、平均盈亏、盈亏比按逐笔已平仓交易净收益率（扣成本后）计算。',
        '价格口径：腾讯前复权日K；若 D 日收盘价与涨停池价偏差 >1% 则剔除该信号，以规避复权/除权日口径错位。',
        '数据边界：同花顺涨停池 filter=HS,GEM2STAR（不含北交所）；仅主板（60/00 开头）非 ST 标的参与；早期交易日无炸板池/龙虎榜明细，本策略亦不使用。',
        '局限：仅用日K开盘价近似 09:25 集合竞价成交，不含逐笔委托排队与盘中封单变化；未模拟临时停牌、除权除息与极端流动性冲击；历史涨停名单为当前接口可回溯快照，仍存在数据源口径与幸存者偏差。'
      ]
    },
    dayDecisions,
    signals,
    rejected,
    funnel,
    trades: main.trades,
    results: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { metrics: v.metrics, trades: v.trades, equityCurve: v.equityCurve }])),
    equityCurve: main.equityCurve,
    monthly: Object.keys(monthly).sort().map(m => ({
      month: m, n: monthly[m].length,
      winRate: +(monthly[m].filter(x => x > 0).length / monthly[m].length * 100).toFixed(2),
      avgPnlPct: +mean(monthly[m]).toFixed(3)
    })),
    byBoards: summaryByBoards
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 2), 'utf8');

  // CSV 逐笔明细（主口径 R1）
  const head = ['信号日D', '买入日B', '买入时间', '代码', '名称', 'D日连板', '梯队排名', '封单比%', '首封时间', '行业', '流通市值亿', 'D日收盘', 'B日开盘涨停价', '高开%', '买入价', '卖出规则', '卖出时间', '卖出价', '股数', '买入金额', '卖出净额', '成本', '单次盈亏%', '单次盈亏元', '信号指纹'];
  const csvEsc = v => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
  const rows = main.trades.map(t => [
    isoDate(t.signalDate), isoDate(t.buyDate), t.buyTime, t.code, t.name, t.boards, t.rank,
    t.sealFundRatio, t.firstSeal, t.industry, t.floatCap, t.dClose, t.limitUpB, t.gapPct,
    t.buyPrice, t.sellRule, t.sellTime, t.sellPrice, t.shares, t.buyTotal.toFixed(2),
    t.sellNet.toFixed(2), t.cost, t.netPct, t.netProfit.toFixed(2), t.signalHash
  ].map(csvEsc).join(','));
  fs.writeFileSync(OUT_CSV, '\ufeff' + [head.map(csvEsc).join(','), ...rows].join('\n'), 'utf8');

  console.log('\n=== 主口径 R1 汇总 ===');
  console.log(JSON.stringify(main.metrics, null, 2));
  console.log('saved: ' + OUT_JSON + ' / ' + OUT_CSV);
}

module.exports = {
  CFG, ymd, isoDate, r2, r4, roundPrice, sha1, mean, sum, mapLimit, rawGet,
  thsSealTime, thsHighDays, normalizeThsRow, fetchThsDay, fetchEmDay,
  buildCausalLadder, selectFromSnapshot, signalHash, buyCost, sellProceeds,
  resolveSell, performance, simulatePortfolio
};

if (require.main === module) {
  main().catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
}
