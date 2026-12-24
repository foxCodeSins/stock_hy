'use strict';

/**
 * 连板天梯 ·「左上角优势组合晋级率角标（概率最佳）+ 排板」实盘可执行回测
 *
 * 与 ladder_t1_backtest.js 的区别：
 *   1) 选股改用看板「左上角 ★ 地位×分歧/一致状态 晋级率角标」的 walk-forward 概率最佳组合；
 *      概率严格只用 D 日及之前已兑现的样本（t+1 ≤ D）估得，绝不使用全窗口/含 D 日的统计。
 *   2) 买入增加「排板 / 打板买」：D+1 以涨停价挂单，盘中触及涨停价按涨停价成交；一字板买不进。
 *      同时保留「D+1 开盘买」作对照。
 *   3) 仍严格遵守 D 日决策 → D+1 买入 → D+2 及以后卖出（T+1），并内置截断重算不可重绘审计。
 */

const fs = require('fs');
const path = require('path');
const base = require('./ladder_t1_backtest');
const an = require('../lib/analytics');
const ds = require('../lib/datasource');

const CFG = {
  days: Number(process.env.EB_DAYS || 80),
  warmup: Number(process.env.EB_WARMUP || 12),
  minBoards: Number(process.env.EB_MIN_BOARDS || 2),
  maxBoards: Number(process.env.EB_MAX_BOARDS || 4),
  topN: Number(process.env.EB_TOP_N || 3),
  capMin: Number(process.env.EB_CAP_MIN || 20),
  capMax: Number(process.env.EB_CAP_MAX || 200),
  minAmount: Number(process.env.EB_MIN_AMOUNT || 1e8),
  minSample: Number(process.env.EB_MIN_SAMPLE || 8),   // 实线角标最低样本
  minDashSample: Number(process.env.EB_MIN_DASH || 3), // 虚线角标最低样本
  maxGap: Number(process.env.EB_MAX_GAP || 7),
  stopLoss: Number(process.env.EB_STOP || 5),
  slipPct: Number(process.env.EB_SLIP || 0.05),
  commPct: Number(process.env.EB_COMM || 0.025),
  stampPct: Number(process.env.EB_STAMP || 0.05),
  initCapital: Number(process.env.EB_CAPITAL || 1e6),
  conc: Number(process.env.EB_CONC || 8),
  probeDays: Number(process.env.EB_PROBE_DAYS || 130)
};

const OUT_DIR = path.join(__dirname, '..', 'output');
const OUT_JSON = path.join(OUT_DIR, 'ladder_edge_board_backtest.json');
const OUT_CSV = path.join(OUT_DIR, 'ladder_edge_board_trades.csv');

const r1 = v => Math.round(v * 10) / 10;
const iso = base.isoDate;
const r2 = base.r2;
const sha1 = base.sha1;
const mean = base.mean;

/** 决策日 D 的左上角角标：仅用 D 及之前的涨停池重放 analytics.dragonGame（与看板同源口径） */
function dayTags(datesAsc, byDate, causalBoards, idx) {
  const date = datesAsc[idx];
  // 严格截断到 D（降序：D, D-1, ...），dragonSentiment / dragonThemes 只读取该切片
  const shapedByDate = {};
  for (let k = 0; k <= idx; k++) {
    const d = datesAsc[k];
    shapedByDate[d] = { zt: (byDate[d] || []).map(r => ({ ...r, boards: causalBoards.get(d).get(r.code) || 1 })), zb: [], dt: [] };
  }
  const sliced = {
    dates: datesAsc.slice(0, idx + 1).reverse().map(d => ({ date: d, zt: shapedByDate[d].zt.length, zb: 0 })),
    byDate: shapedByDate
  };
  const rows = (byDate[date] || []).map(r => ({
    ...r,
    boards: causalBoards.get(date).get(r.code) || 1
  }));
  const game = an.dragonGame({
    pools: { zt: rows, zb: [], dt: [], date },
    history: sliced,
    quotes: {},
    indices: [],
    options: { showAll: '1', limit: 200, excludeST: '0' }
  });
  const tags = (game.list || []).map(x => ({
    date, code: x.code, name: x.name, boards: x.boards,
    role: x.role, dtype: x.dtype,
    comboKey: x.role + '|' + x.dtype,
    cornerLabel: x.role + '+' + x.dtype,
    consensus: x.consensus, divergence: x.divergence,
    score: x.score, industry: x.industry,
    sealFundRatio: x.sealFundRatio, firstSeal: x.firstSeal,
    lastSeal: x.lastSeal, brokenCount: x.brokenCount,
    turnover: x.turnover, amount: x.amount, floatCap: x.floatCap,
    price: x.price, isST: x.isST, board: x.board,
    isLeader: x.isLeader, theme: x.theme ? x.theme.industry : null,
    statDays: x.statDays, statCount: x.statCount
  }));
  const ladder = {};
  rows.forEach(x => { ladder[x.boards] = (ladder[x.boards] || 0) + 1; });
  const heights = Object.keys(ladder).map(Number).sort((a, b) => a - b);
  const maxBoard = heights.length ? heights[heights.length - 1] : 0;
  return { date, tags, ladder, maxBoard, totalLimitUp: rows.length };
}

/** 根据 t < D 的已兑现样本计算 walk-forward 角标晋级率（t+1 ≤ D，D 日收盘时全部已知） */
function walkForwardStats(taggedDays, uptoIdx) {
  const combos = {}, dtypes = {};
  let totalN = 0, totalP = 0;
  const put = (map, key, promoted) => {
    if (!map[key]) map[key] = { n: 0, promoted: 0 };
    map[key].n++;
    if (promoted) map[key].promoted++;
  };
  for (let i = 0; i < uptoIdx; i++) {
    const t = taggedDays[i];
    for (const x of t.tags) {
      const promoted = x.promotedNext === true;
      put(combos, x.comboKey, promoted);
      put(dtypes, x.dtype, promoted);
      totalN++;
      if (promoted) totalP++;
    }
  }
  const baseRate = totalN ? r1(totalP / totalN * 100) : 0;
  const minRate = r1(Math.max(30, baseRate + 8));
  const finish = b => ({
    n: b.n, promoted: b.promoted,
    rate: b.n ? r1(b.promoted / b.n * 100) : null
  });
  const comboOut = {}, dtypeOut = {};
  Object.keys(combos).forEach(k => { comboOut[k] = finish(combos[k]); });
  Object.keys(dtypes).forEach(k => { dtypeOut[k] = finish(dtypes[k]); });
  const marks = Object.keys(comboOut).filter(k =>
    comboOut[k].rate !== null && comboOut[k].rate >= minRate &&
    comboOut[k].n >= CFG.minDashSample);
  return { combos: comboOut, dtypes: dtypeOut, totalN, totalP, baseRate, minRate, marks,
    solidMarks: marks.filter(k => comboOut[k].n >= CFG.minSample),
    dashedMarks: marks.filter(k => comboOut[k].n < CFG.minSample) };
}

/** 按「左上角 ★ 角标概率最佳」选股（只用 D 日标签 + walk-forward 统计） */
function selectByCorner(day, stats, mode) {
  const cands = day.tags.filter(x =>
    x.boards >= CFG.minBoards && x.boards <= CFG.maxBoards &&
    x.board === '主板' && !x.isST && !/退/.test(x.name) &&
    x.floatCap !== null && x.floatCap >= CFG.capMin && x.floatCap <= CFG.capMax &&
    x.amount !== null && x.amount >= CFG.minAmount
  );
  const scored = cands.map(x => {
    const c = stats.combos[x.comboKey] || { n: 0, promoted: 0, rate: null };
    const d = stats.dtypes[x.dtype] || { n: 0, promoted: 0, rate: null };
    const solid = c.n >= CFG.minSample;
    const dashed = c.n >= CFG.minDashSample && c.n < CFG.minSample;
    const marked = stats.marks.indexOf(x.comboKey) >= 0;
    return {
      ...x,
      comboRate: c.rate, comboN: c.n, comboPromoted: c.promoted,
      dtypeRate: d.rate, dtypeN: d.n,
      solid, dashed, marked,
      prob: mode === 'dtype' ? (d.n >= CFG.minSample ? d.rate : null)
        : (mode === 'relaxed' ? (c.n >= CFG.minSample ? c.rate : (d.n >= CFG.minSample ? d.rate : null))
          : (solid && marked ? c.rate : null))
    };
  }).filter(x => x.prob !== null);
  scored.sort((a, b) =>
    (b.prob - a.prob) ||
    ((b.comboN || 0) - (a.comboN || 0)) ||
    (b.score - a.score) ||
    a.code.localeCompare(b.code)
  );
  return scored.slice(0, CFG.topN).map((x, i) => ({
    rank: i + 1, code: x.code, name: x.name, boards: x.boards,
    role: x.role, dtype: x.dtype, comboKey: x.comboKey, cornerLabel: x.cornerLabel,
    prob: x.prob, comboRate: x.comboRate, comboN: x.comboN, dtypeRate: x.dtypeRate, dtypeN: x.dtypeN,
    marked: x.marked, solid: x.solid, dashed: x.dashed,
    score: x.score, consensus: x.consensus, divergence: x.divergence,
    sealFundRatio: x.sealFundRatio, firstSeal: x.firstSeal, brokenCount: x.brokenCount,
    amountYi: x.amount === null ? null : +(x.amount / 1e8).toFixed(2),
    floatCap: x.floatCap, industry: x.industry, poolPrice: x.price,
    ladderMaxBoard: day.maxBoard, ladder: day.ladder,
    date: day.date
  }));
}

function signalHash(s) {
  return sha1({
    date: s.date, code: s.code, rank: s.rank, boards: s.boards,
    comboKey: s.comboKey, prob: s.prob, comboN: s.comboN,
    score: s.score, ladder: s.ladder
  });
}

async function buildTaggedDays(datesAsc, byDate) {
  const streak = new Map();
  const causalBoards = new Map();
  const tagged = [];
  for (let i = 0; i < datesAsc.length; i++) {
    const date = datesAsc[i];
    const m = new Map();
    for (const r of (byDate[date] || [])) m.set(r.code, (streak.get(r.code) || 0) + 1);
    streak.clear();
    m.forEach((v, k) => streak.set(k, v));
    causalBoards.set(date, m);
    tagged.push(dayTags(datesAsc, byDate, causalBoards, i));
  }
  // 标注每只票次日是否晋级（仅用于 t < D 的历史统计；D 日自身绝不使用）
  const nextBoards = new Map();
  for (let i = 0; i < datesAsc.length; i++) {
    const m = new Map();
    causalBoards.get(datesAsc[i]).forEach((v, k) => m.set(k, v));
    nextBoards.set(datesAsc[i], m);
  }
  for (let i = 0; i < datesAsc.length - 1; i++) {
    const next = nextBoards.get(datesAsc[i + 1]);
    tagged[i].tags.forEach(x => { x.promotedNext = (next.get(x.code) || 0) > x.boards; });
  }
  return { tagged, causalBoards };
}

function runSelections(datesAsc, tagged, mode) {
  const out = [];
  const start = CFG.warmup, end = datesAsc.length - 1; // 末日无 D+1，不产生信号
  for (let i = start; i < end; i++) {
    const stats = walkForwardStats(tagged, i);
    const picked = selectByCorner(tagged[i], stats, mode);
    picked.forEach(s => out.push({ ...s, signalHash: signalHash(s),
      wfBaseRate: stats.baseRate, wfMinRate: stats.minRate, wfMarks: stats.marks.length }));
  }
  return out;
}

async function main() {
  const t0 = Date.now();
  const bench = await ds.getKlineData('000001', 120);
  const lastClosed = bench.rows.length ? bench.rows[bench.rows.length - 1].date.replace(/\D/g, '') : null;
  if (!lastClosed) throw new Error('无法获取基准交易日历');

  const probe = [];
  for (let i = 0; i < CFG.probeDays; i++) {
    const d = new Date(Date.now() - i * 86400000);
    const key = base.ymd(d);
    if (d.getDay() === 0 || d.getDay() === 6 || key > lastClosed) continue;
    probe.push(key);
  }
  console.log('probing ' + probe.length + ' weekdays...');
  const fetched = await base.mapLimit(probe, CFG.conc, async date => ({ date, rows: await base.fetchThsDay(date) }));
  const valid = fetched.filter(x => x && x.rows && x.rows.length).sort((a, b) => a.date.localeCompare(b.date));
  const chosen = valid.slice(-(CFG.days + CFG.warmup));
  const datesAsc = chosen.map(x => x.date);
  const byDate = {};
  chosen.forEach(x => { byDate[x.date] = x.rows; });
  console.log('usedDays=' + datesAsc.length + ' range=' + iso(datesAsc[0]) + '..' + iso(datesAsc[datesAsc.length - 1]));

  const { tagged } = await buildTaggedDays(datesAsc, byDate);
  console.log('tagged days=' + tagged.length);

  const modes = [
    { key: 'star', label: '★ 优势组合角标概率最佳' },
    { key: 'relaxed', label: '全部角标概率最佳（不限★）' },
    { key: 'dtype', label: '分歧/一致状态概率最佳' }
  ];
  const allSignals = {};
  modes.forEach(m => { allSignals[m.key] = runSelections(datesAsc, tagged, m.key); console.log(m.key + ' signals=' + allSignals[m.key].length); });

  // 拉取所有涉及标的日K
  const codes = [...new Set(modes.flatMap(m => allSignals[m.key].map(s => s.code)))];
  console.log('fetching klines for ' + codes.length + ' codes...');
  const kRes = await base.mapLimit(codes, CFG.conc, async code => {
    const kd = await ds.getKlineData(code, 120);
    const byDay = new Map();
    (kd.rows || []).forEach(r => byDay.set(r.date.replace(/\D/g, ''), r));
    return { code, byDay, source: kd.source };
  });
  const klMap = new Map(kRes.filter(Boolean).map(x => [x.code, x.byDay]));

  // 对每种选股模式 × 两种买入方式 × 三种卖出规则执行
  const idxOf = new Map(datesAsc.map((d, i) => [d, i]));
  function buildExec(signals, buyMode) {
    const funnel = { total: signals.length, noKline: 0, priceMismatch: 0, notFilled: 0, oneWord: 0, gapTooHigh: 0, noSell: 0, filled: 0 };
    const rejected = [], exec = [];
    for (const s of signals) {
      const i = idxOf.get(s.date);
      const buyDate = datesAsc[i + 1], sellDate = datesAsc[i + 2];
      if (!buyDate || !sellDate) { funnel.noSell++; continue; }
      const kl = klMap.get(s.code);
      const klDates = kl ? [...kl.keys()].sort() : [];
      const bi = klDates.indexOf(buyDate);
      if (!kl || bi < 1) { funnel.noKline++; rejected.push({ ...s, buyDate, reason: '日K缺失或停牌' }); continue; }
      const dBar = kl.get(s.date), bBar = kl.get(buyDate);
      if (s.poolPrice && dBar.close > 0 && Math.abs(dBar.close / s.poolPrice - 1) > 0.01) {
        funnel.priceMismatch++; rejected.push({ ...s, buyDate, reason: 'D日收盘价与池价偏差>1%' }); continue;
      }
      const limitUpB = base.roundPrice(dBar.close * 1.10);
      const gapPct = r2((bBar.open / dBar.close - 1) * 100);
      let buyPrice = null, rejectReason = null;
      if (buyMode === 'board') {
        const oneWord = bBar.open >= limitUpB - 0.001 && bBar.high <= bBar.low * 1.001;
        if (oneWord) { funnel.oneWord++; rejectReason = 'D+1一字涨停，排板买不进'; }
        else if (bBar.high < limitUpB - 0.001) { funnel.notFilled++; rejectReason = 'D+1未触及涨停，排板未成交'; }
        else buyPrice = limitUpB;
      } else {
        if (bBar.open >= limitUpB - 0.001) { funnel.oneWord++; rejectReason = 'D+1涨停开盘，无法买入'; }
        else if (gapPct > CFG.maxGap) { funnel.gapTooHigh++; rejectReason = 'D+1高开>' + CFG.maxGap + '%'; }
        else buyPrice = bBar.open;
      }
      if (!buyPrice) { rejected.push({ ...s, buyDate, reason: rejectReason, gapPct }); continue; }
      const si = klDates.indexOf(sellDate);
      if (si < 1) { funnel.noSell++; continue; }
      const stopPrice = base.roundPrice(buyPrice * (1 - CFG.stopLoss / 100));
      const rules = {};
      for (const rule of ['R1', 'R2', 'R3']) {
        rules[rule] = base.resolveSell(rule, klDates.map(d => ({ ...kl.get(d), date: d })), si, datesAsc, buyPrice, stopPrice);
      }
      exec.push({
        signalDate: s.date, buyDate, buyTime: buyMode === 'board' ? 'D+1盘中排板/打板' : '09:25',
        code: s.code, name: s.name, boards: s.boards, rank: s.rank,
        role: s.role, dtype: s.dtype, cornerLabel: s.cornerLabel,
        prob: s.prob, comboN: s.comboN, marked: s.marked,
        score: s.score, industry: s.industry, floatCap: s.floatCap,
        signalHash: s.signalHash, dClose: dBar.close, limitUpB, gapPct,
        buyPrice, buyMode, stopPrice, rules,
        promotedNext: (kl.get(sellDate) ? null : null) // 晋级与否由下一交易日涨停池单独判定，见下
      });
      funnel.filled++;
    }
    return { funnel, rejected, exec };
  }

  // 为每笔成交补上「信号是否兑现晋级」（仅作概率校准统计，不参与决策）
  const nextBoards = new Map();
  for (let i = 0; i < tagged.length; i++) {
    const m = new Map();
    for (const r of (byDate[datesAsc[i]] || [])) m.set(r.code, (tagged[i].tags.find(t => t.code === r.code) || {}).boards || 1);
    nextBoards.set(datesAsc[i], m);
  }
  const results = {};
  for (const m of modes) {
    for (const bm of ['board', 'open']) {
      const { funnel, rejected, exec } = buildExec(allSignals[m.key], bm);
      exec.forEach(t => {
        const nb = nextBoards.get(t.buyDate);
        t.promotedNext = nb ? (nb.get(t.code) || 0) > t.boards : null;
      });
      for (const rule of ['R1', 'R2', 'R3']) {
        const list = exec.map(t => ({
          ...t, sellPrice: t.rules[rule].sellPrice, sellDate: t.rules[rule].sellDate,
          sellTime: t.rules[rule].sellTime,
          sellRule: rule + '：' + t.rules[rule].reason
        })).filter(t => t.sellPrice !== null);
        const sim = base.simulatePortfolio(rule, datesAsc, klMap, list, CFG);
        results[m.key + '|' + bm + '|' + rule] = {
          funnel, rejected, metrics: sim.metrics, trades: sim.trades, equityCurve: sim.equityCurve
        };
      }
    }
  }

  // 不可重绘审计：截断到若干 D，重算角标 + walk-forward 统计 + 选股，比对指纹
  const cutIdx = [0.25, 0.4, 0.55, 0.7, 0.85, 0.95].map(p => CFG.warmup + Math.floor((datesAsc.length - CFG.warmup - 1) * p));
  const audit = [];
  for (const ci of cutIdx) {
    const cut = datesAsc[ci];
    const subDates = datesAsc.slice(0, ci + 1);
    const { tagged: subTagged } = await buildTaggedDays(subDates, byDate);
    const subStats = walkForwardStats(subTagged, ci);
    const fullStats = walkForwardStats(tagged, ci);
    const subPick = selectByCorner(subTagged[ci], subStats, 'star').map(signalHash);
    const fullPick = selectByCorner(tagged[ci], fullStats, 'star').map(signalHash);
    audit.push({
      cutDate: cut,
      tagsEqual: JSON.stringify(subTagged[ci].tags.map(x => [x.code, x.role, x.dtype, x.boards])) ===
        JSON.stringify(tagged[ci].tags.map(x => [x.code, x.role, x.dtype, x.boards])),
      probEqual: JSON.stringify(subStats.combos) === JSON.stringify(fullStats.combos),
      signalsEqual: JSON.stringify(subPick) === JSON.stringify(fullPick),
      signalCount: fullPick.length
    });
  }
  const auditPass = audit.every(a => a.tagsEqual && a.probEqual && a.signalsEqual);
  console.log('nonRepaintAudit=' + (auditPass ? 'PASS' : 'FAIL'));
  if (!auditPass) throw new Error('不可重绘审计失败');

  // 主口径：★ 优势组合概率最佳 + 排板 + R1 次日开盘卖
  const MAIN = 'star|board|R1';
  const main = results[MAIN];
  const t1Violations = Object.values(results).flatMap(r => r.trades).filter(t =>
    !(t.buyDate > t.signalDate && t.sellDate > t.buyDate));
  if (t1Violations.length) throw new Error('T+1 时序断言失败：' + t1Violations.length);
  // 概率校准：全部 ★ 信号（纯标签校准）与成交样本（含成交筛选偏差）分开统计
  const calcCal = list => {
    const b = {};
    list.forEach(t => {
      if (!Number.isFinite(t.prob) || t.promotedNext === null || t.promotedNext === undefined) return;
      const lo = Math.floor(t.prob / 10) * 10;
      const k = lo + '-' + (lo + 9) + '%';
      (b[k] = b[k] || []).push(t);
    });
    return Object.keys(b).sort().map(k => ({
      bucket: k, n: b[k].length,
      expectedProb: +mean(b[k].map(x => x.prob)).toFixed(1),
      actualPromoteRate: +(b[k].filter(x => x.promotedNext).length / b[k].length * 100).toFixed(1)
    }));
  };
  const allStar = allSignals.star.map(s => {
    const di = idxOf.get(s.date);
    const nb = di !== undefined && datesAsc[di + 1] ? nextBoards.get(datesAsc[di + 1]) : null;
    return { ...s, promotedNext: nb ? (nb.get(s.code) || 0) > s.boards : null };
  });
  const signalCalibration = calcCal(allStar);
  const tradeCalibration = calcCal(main.trades);

  const out = {
    meta: {
      generatedAt: new Date().toISOString(),
      elapsedMs: Date.now() - t0,
      lastClosedTradeDate: iso(lastClosed),
      dateRange: [iso(datesAsc[0]), iso(datesAsc[datesAsc.length - 1])],
      config: CFG,
      sources: { ladder: '同花顺涨停池历史（分页全量）', cornerTag: 'lib/analytics.js dragonGame/sealProfile（与看板左上角角标同源）', kline: '腾讯前复权日K' },
      nonRepaintAudit: { pass: auditPass, cuts: audit },
      causalityAssertions: { t1BuyAfterSignalSellAfterBuy: true, violations: t1Violations.length },
      mainKey: MAIN,
      assumptions: [
        '决策时点 D 收盘后：用 D 日及之前涨停池重放看板 dragonGame，得到与左上角角标同源的「地位 × 分歧/一致状态」标签。',
        '角标晋级率严格 walk-forward：D 日选股只统计 t+1 ≤ D 的已兑现历史样本，不使用全窗口统计、不使用 D 日或未来结果；实线要求样本 ≥ ' + CFG.minSample + '，★ 标记要求晋级率 ≥ max(30%, 基准+8pct)。',
        '「概率最佳」= 当日候选中 ★ 优势组合角标 walk-forward 晋级率最高者，按概率降序取 Top' + CFG.topN + '（另有不限★、仅分歧状态两个变体对照）。',
        '排板 / 打板买：D+1 以涨停价挂单，只要盘中最高价触及涨停价即按涨停价成交；一字涨停（开=高=低=涨停）买不进；未触板不成交、不递延。此为乐观排队假设，忽略封单排队优先级，实盘成交率可能更低。',
        '开盘买对照：D+1 09:25 按开盘价成交，涨停开盘或高开 >' + CFG.maxGap + '% 放弃。',
        'T+1 卖出：买入后次一交易日（D+2）按 R1 开盘 / R2 收盘 / R3 -' + CFG.stopLoss + '%止损+收盘 卖出；全天一字跌停顺延。',
        '成本：单边滑点 ' + CFG.slipPct + '%、单边佣金 ' + CFG.commPct + '%、卖出印花税 ' + CFG.stampPct + '%；每笔目标仓位 = 开盘前权益 / ' + CFG.topN + '，100 股整数倍。',
        'tag 晋级率只衡量「次日连板数增加」的概率，不等于盈利概率；排板成交价通常为涨停价，次日一旦不晋级亏损较大，需重点看盈亏比与最大回撤。',
        '数据边界：同花顺涨停池不含北交所；仅主板 60/00 非 ST、流通市值 ' + CFG.capMin + '–' + CFG.capMax + ' 亿、成交额 ≥' + (CFG.minAmount / 1e8) + ' 亿、' + CFG.minBoards + '–' + CFG.maxBoards + ' 板参与。'
      ]
    },
    signalCounts: Object.fromEntries(modes.map(m => [m.key, allSignals[m.key].length])),
    summary: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.metrics])),
    funnel: Object.fromEntries(Object.entries(results).filter(([k]) => k.endsWith('|R1')).map(([k, v]) => [k, v.funnel])),
    signalCalibration,
    tradeCalibration,
    calibration: tradeCalibration,
    trades: main.trades,
    rejected: results[MAIN].rejected,
    equityCurve: main.equityCurve,
    results
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 2), 'utf8');

  const head = ['信号日D', '买入日B', '买入方式', '买入时间', '代码', '名称', 'D日连板', '角色', '分歧/一致', '左上角标签', 'walk-forward晋级率%', '样本数', '成交额亿', '买入价', '卖出规则', '卖出时间', '卖出价', '股数', '成本', '单次盈亏%', '单次盈亏元'];
  const csvEsc = v => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
  const rows = main.trades.map(t => [
    iso(t.signalDate), iso(t.buyDate), t.buyMode === 'board' ? '排板/打板' : '开盘买', t.buyTime,
    t.code, t.name, t.boards, t.role, t.dtype, t.cornerLabel, t.prob, t.comboN, t.amountYi,
    t.buyPrice, t.sellRule, t.sellTime, t.sellPrice, t.shares, t.cost, t.netPct, t.netProfit.toFixed(2)
  ].map(csvEsc).join(','));
  fs.writeFileSync(OUT_CSV, '\ufeff' + [head.map(csvEsc).join(','), ...rows].join('\n'), 'utf8');

  console.log('\n=== 选股×买点×卖出 汇总（总收益率 / 胜率 / 均盈 / 盈亏比 / 回撤 / 笔数）===');
  Object.keys(results).forEach(k => {
    const m = results[k].metrics;
    console.log([k, m.totalReturnPct + '%', m.winRate + '%', m.avgPnlPct, m.profitLossRatio, m.maxDrawdownPct + '%', m.trades].join('\t'));
  });
  console.log('main funnel', JSON.stringify(results[MAIN].funnel));
  console.log('signalCalibration', JSON.stringify(signalCalibration));
  console.log('tradeCalibration', JSON.stringify(tradeCalibration));
  console.log('saved: ' + OUT_JSON + ' / ' + OUT_CSV);
}

if (require.main === module) {
  main().catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
}
