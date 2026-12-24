'use strict';

/**
 * 历史连板接力情绪分析（复盘计划页卡片的数据核心）
 *
 * 输入：
 *   history = ds.getLongPoolHistory() 的 { dates 降序, byDate, sources, source }
 *   klines  = { [code]: [{ date:'YYYY-MM-DD', open, close, high, low }] }（真实日K，升序）
 *   opts    = { start, end, ...thresholds, recentDays, fee }
 *
 * 口径要点：
 *   - 剔除 ST / *ST；涨停/炸板池家数按当日池原始口径统计。
 *   - 晋级率：D 日涨停股在 D+1 是否继续涨停。优先用真实日K收盘涨幅 ≥ 涨停容差
 *     （主板 9.6% / 创业板·科创板 19.3% / 北交所 29.3% / ST 4.6%）判定；
 *     无日K（如仅做首板 1进2 统计）时回退次日涨停池连板数比较。
 *   - 炸板率 / 封板率：东财近 15 日有炸板池明细，按 zb/(zt+zb) 与 1-炸板率；
 *     更早的同花顺回补日无炸板池，留空并单列「涨停股日内开板率」(zt 中 brokenCount>0 占比)，
 *     两者口径不同，绝不混算成同一列。
 *   - 断板后反馈：D 日 ≥2 板且 D+1 未晋级的个股，D+1 收盘相对 D 日收盘的平均涨跌幅 /
 *     收红率 / 大面率(≤-5%) / 近似跌停率。
 *   - 接力盈亏：D 日 ≥2 板个股，D+1 开盘买入（一字涨停买不进，剔除）、D+2 收盘卖出
 *     （A股 T+1 最早可卖日），扣除双边费用默认 0.09%；另给「D+1 打板买 → D+2 收盘卖」对照，
 *     打板按 D 日收盘×涨停幅度的涨停价成交，需 D+1 最高价触及且非一字。
 *   - 所有评级为基于已发生历史样本的机械统计，不含未来函数，不预测次日涨跌。
 */

const DEFAULT_THRESHOLDS = {
  promoMin: 30,           // 连板(≥2板)晋级率下限 %
  breakMax: 35,           // 炸板率上限 %
  sealMin: 65,            // 封板率下限 %
  maxBoardMin: 4,         // 最高连板高度下限（板）
  relayRetMin: 0,         // 接力平均收益下限 %
  bigLossMax: 20,         // 大面率上限 %（单笔收益 ≤ -5%）
  brokenFeedbackMin: -2,  // 断板后次日平均反馈下限 %
  recentDays: 5           // 评级参考的最近完整交易日数
};

const DEFAULT_FEE_PCT = 0.09;
const BIG_LOSS_PCT = -5;

const METHOD = {
  title: '历史连板接力情绪 · 输入字段 / 数据口径 / 风险提示',
  requiredFields: [
    '交易日 date（YYYYMMDD，决定 D / D+1 / D+2 时间轴）',
    '涨停池 zt：code、name、boards（连板数）、brokenCount（日内开板次数）、isST',
    '炸板池 zb：code、name（东方财富近约 15 个交易日有明细）',
    '跌停池 dt：code、name（辅助统计，非评级必填）',
    '真实日K klines：date、open、close、high、low（断板反馈与接力盈亏必需）'
  ],
  caliber: [
    '样本剔除 ST / *ST；东财近约 15 日提供涨停/炸板/跌停池完整明细，更早交易日由同花顺涨停池回补并归一化连板数，回补日无炸板池明细。',
    '同花顺回补接口单次最多返回 200 条涨停记录，极端普涨日可能截断；汇总表涨停家数显示为 200 时需注意该日名单可能不完整，晋级率/接力盈亏按实际取得样本计算。',
    '炸板率 = 炸板池家数 ÷(涨停池家数+炸板池家数)，封板率 = 1 − 炸板率；仅东财口径日计算，回补日留空并单列「日内开板率」（涨停股当日 brokenCount>0 占比）。',
    '连板晋级率 = D 日 ≥2 板个股中 D+1 仍继续涨停的比例；1进2 = 首板次日晋级比例；优先真实日K收盘涨幅判定（容差 9.6% / 19.3% / 29.3%），无日K回退次日涨停池连板数。',
    '断板后反馈 = D 日 ≥2 板且 D+1 未晋级个股的 D+1 收盘涨跌幅均值；收红率、大面率(≤-5%)与近似跌停率同源。',
    '接力盈亏 = D+1 开盘买入、D+2 收盘卖出（T+1 最早可卖），剔除一字涨停（买不进），扣双边费用 0.09%；「打板买」按 D 日涨停价成交、需 D+1 最高价触及且非一字，仅作对照。',
    '次日适配度评级以最近 N 个有完整次日结果的交易日加权汇总，按阈值逐项打分并结合趋势修正与硬否决条件得出「适合 / 谨慎 / 不适合」，样本不足时强制降级为「谨慎」。'
  ],
  risks: [
    '历史统计不等于未来收益：晋级率高不代表接力能赚钱，一字/秒板往往买不进，开盘买入成交价与滑点、冲击成本在实盘可能更差。',
    '同一标的跨日重复计入样本、样本不独立；小窗口（如近 5 日）易受单日极端行情与个别妖股影响。',
    '炸板池明细仅覆盖东财近约 15 日，回补日炸板率留空，跨口径比较仅看「日内开板率」趋势。',
    '资金面、监管异动、公告与突发消息未纳入本卡片；盘中提取的当日池可能尚未定稿，需以收盘后数据为准。',
    '本卡片为历史情绪复盘与条件化观察框架，不构成投资建议，也不预测次日涨跌。'
  ]
};

function num(v) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function r1(v) { return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : +Number(v).toFixed(1); }
function r2(v) { return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : +Number(v).toFixed(2); }
function fmtD(v) { return String(v || '').replace(/\D/g, '').slice(0, 8); }
function isoD(v) { const s = fmtD(v); return s.length === 8 ? s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) : ''; }
function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; }
function isST(row) { return !!(row && (row.isST || /ST/i.test(String(row.name || '')))); }
function limitRate(code, st) {
  if (st) return 5;
  const c = String(code || '');
  return /^(300|301|688|689)/.test(c) ? 20 : (/^(8|4|920)/.test(c) ? 30 : 10);
}
function limitTol(code, st) {
  if (st) return 4.6;
  const c = String(code || '');
  return /^(300|301|688|689)/.test(c) ? 19.3 : (/^(8|4|920)/.test(c) ? 29.3 : 9.6);
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function scoreMetric(v, threshold, span, inverse) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return null;
  const x = inverse ? (threshold - v) : (v - threshold);
  return Math.round(clamp(50 + (x / span) * 50, 0, 100));
}
function rateOf(n, total) { return total > 0 ? +((n / total) * 100).toFixed(1) : null; }
function promoOf(acc) { return { rate: rateOf(acc.lu, acc.n), n: acc.n, promoted: acc.lu }; }

function newRelayAcc() {
  return { cand: 0, filled: 0, n: 0, wins: 0, bigLoss: 0, sumRet: 0, grossWin: 0, grossLoss: 0 };
}
function pushRelay(acc, ret, cand) {
  if (cand) acc.cand++;
  if (ret === null || !Number.isFinite(ret)) return;
  acc.filled++; acc.n++; acc.sumRet += ret;
  if (ret > 0) { acc.wins++; acc.grossWin += ret; }
  else acc.grossLoss += Math.abs(ret);
  if (ret <= BIG_LOSS_PCT) acc.bigLoss++;
}
function finishRelay(acc) {
  const avgRet = acc.n ? r2(acc.sumRet / acc.n) : null;
  const avgWin = acc.grossWin > 0 && acc.n ? acc.grossWin / Math.max(1, acc.wins) : null;
  const avgLoss = acc.grossLoss > 0 && acc.n ? acc.grossLoss / Math.max(1, acc.n - acc.wins) : null;
  return {
    n: acc.n, cand: acc.cand, fillRate: rateOf(acc.filled, acc.cand),
    avgRet, winRate: rateOf(acc.wins, acc.n), bigLossRate: rateOf(acc.bigLoss, acc.n),
    avgWin: avgWin === null ? null : r2(avgWin),
    avgLoss: avgLoss === null ? null : r2(-avgLoss),
    payoff: avgWin !== null && avgLoss !== null && avgLoss > 0 ? r2(avgWin / avgLoss) : null,
    profitFactor: acc.grossLoss > 0 ? r2(acc.grossWin / acc.grossLoss) : (acc.grossWin > 0 ? null : (acc.n ? 0 : null)),
    sumRet: r2(acc.sumRet), grossWin: r2(acc.grossWin), grossLoss: r2(acc.grossLoss),
    wins: acc.wins, bigLoss: acc.bigLoss
  };
}
function mergeRelay(acc, r) {
  if (!r) return;
  acc.cand += r.cand || 0;
  acc.filled += r.n || 0;
  acc.n += r.n || 0;
  acc.wins += r.wins || 0;
  acc.bigLoss += r.bigLoss || 0;
  acc.sumRet += r.sumRet || 0;
  acc.grossWin += r.grossWin || 0;
  acc.grossLoss += r.grossLoss || 0;
}

function normThresholds(opts) {
  const th = {};
  Object.keys(DEFAULT_THRESHOLDS).forEach(k => {
    const v = num(opts && opts[k]);
    th[k] = v === null ? DEFAULT_THRESHOLDS[k] : v;
  });
  th.recentDays = clamp(Math.round(th.recentDays), 1, 20);
  return th;
}

/** 构建 code → date → 日K 的快速索引 */
function buildKlineIndex(klines) {
  const idx = new Map();
  Object.keys(klines || {}).forEach(code => {
    const rows = (klines[code] || []).filter(b => b && fmtD(b.date) && num(b.open) > 0 && num(b.close) > 0);
    if (!rows.length) return;
    const byDate = new Map();
    rows.forEach(b => byDate.set(fmtD(b.date), b));
    idx.set(String(code), byDate);
  });
  return idx;
}

/** 计算逐日指标 */
function computeDailyRows(history, kIdx, fee) {
  const dates = (history && history.dates) || [];
  const byDate = (history && history.byDate) || {};
  const sources = (history && history.sources) || {};
  const emDays = Number.isFinite(Number(sources.emDays)) ? Number(sources.emDays) : 0;
  const rows = [];

  for (let i = 0; i < dates.length; i++) {
    const date = fmtD(dates[i].date || dates[i]);
    const nextDate = i > 0 ? fmtD(dates[i - 1].date || dates[i - 1]) : null;
    const next2Date = i > 1 ? fmtD(dates[i - 2].date || dates[i - 2]) : null;
    const day = byDate[date] || {};
    const ztRaw = day.zt || [], zbRaw = day.zb || [], dtRaw = day.dt || [];
    const zt = ztRaw.filter(x => x && /^\d{6}$/.test(String(x.code)) && !isST(x));
    const zb = zbRaw.filter(x => x && /^\d{6}$/.test(String(x.code)) && !isST(x));
    const hasZb = emDays > 0 ? i < emDays : zbRaw.length > 0;
    const nextZtMap = new Map();
    if (nextDate) {
      ((byDate[nextDate] || {}).zt || []).forEach(x => {
        if (x && /^\d{6}$/.test(String(x.code)) && !isST(x)) nextZtMap.set(String(x.code), x);
      });
    }
    const breakRate = hasZb ? rateOf(zb.length, zt.length + zb.length) : null;
    const sealRate = breakRate === null ? null : r1(100 - breakRate);
    const openBroken = zt.filter(x => (Number(x.brokenCount) || 0) > 0).length;
    const openRate = rateOf(openBroken, zt.length);
    const ladder = {};
    let maxBoards = 0;
    zt.forEach(x => {
      const b = Math.max(1, Math.round(num(x.boards) || 1));
      ladder[b] = (ladder[b] || 0) + 1;
      if (b > maxBoards) maxBoards = b;
    });
    let gap = false;
    for (let b = 2; b < maxBoards; b++) if (!ladder[b]) { gap = true; break; }

    const all = { n: 0, lu: 0 }, p12 = { n: 0, lu: 0 }, lb = { n: 0, lu: 0 }, high = { n: 0, lu: 0 };
    const lbRet = [], brokenRet = [];
    let brokenLimitDown = 0, brokenBigLoss = 0;
    const relayOpen = newRelayAcc(), relayBoard = newRelayAcc();

    if (nextDate) {
      zt.forEach(r => {
        const code = String(r.code), st = isST(r);
        const b = Math.max(1, Math.round(num(r.boards) || 1));
        const k0map = kIdx.get(code), k0 = k0map && k0map.get(date);
        const k1 = k0map && k0map.get(nextDate);
        const k2 = k0map && k0map.get(next2Date);
        const nextRow = nextZtMap.get(code) || null;
        // 晋级判定：日K优先，避免涨停池漏票；无日K则回退次日涨停池连板数
        let promoted;
        if (k0 && k1) promoted = (num(k1.close) / num(k0.close) - 1) * 100 >= limitTol(code, st);
        else if (nextRow) promoted = b === 1
          ? (Math.round(num(nextRow.boards) || 1) >= 2)
          : (Math.round(num(nextRow.boards) || 0) >= b + 1);
        else promoted = false;

        all.n++; if (promoted) all.lu++;
        if (b === 1) { p12.n++; if (promoted) p12.lu++; }
        if (b >= 2) {
          lb.n++; if (promoted) lb.lu++;
          if (b >= 3) { high.n++; if (promoted) high.lu++; }
          const d1Ret = (k0 && k1) ? r2((num(k1.close) / num(k0.close) - 1) * 100) : (nextRow ? num(nextRow.pct) : null);
          if (d1Ret !== null) lbRet.push(d1Ret);
          if (!promoted) {
            if (d1Ret !== null) {
              brokenRet.push(d1Ret);
              if (d1Ret <= BIG_LOSS_PCT) brokenBigLoss++;
              if (d1Ret <= -(limitTol(code, false) - 0.5)) brokenLimitDown++;
            }
            // 断板个股也纳入接力盈亏（打板接力常接到次日炸板股）
          }
          if (k0 && k1 && k2) {
            const oneWord = promoted && num(k1.open) >= num(k1.high) - 0.001 && num(k1.low) >= num(k1.high) - 0.001;
            const openFill = !oneWord && num(k1.open) > 0 && num(k2.close) > 0
              ? r2((num(k2.close) / num(k1.open) - 1) * 100 - fee) : null;
            pushRelay(relayOpen, openFill, true);
            const limPrice = Math.round(num(k0.close) * (1 + limitRate(code, st) / 100) * 100) / 100;
            const touched = num(k1.high) >= limPrice * 0.996 && num(k2.close) > 0;
            const boardFill = (!oneWord && touched)
              ? r2((num(k2.close) / limPrice - 1) * 100 - fee) : null;
            pushRelay(relayBoard, boardFill, true);
          }
        }
      });
    }

    rows.push({
      date, nextDate, hasNext: !!nextDate, hasZb,
      ztCount: zt.length, zbCount: zb.length, dtCount: dtRaw.length,
      openBroken, openRate, breakRate, sealRate,
      maxBoards, gap, ladder,
      promoAll: promoOf(all), promo1to2: promoOf(p12), promoLb: promoOf(lb), promoHigh: promoOf(high),
      lbNextAvgRet: lbRet.length ? r2(mean(lbRet)) : null,
      lbNextWinRate: rateOf(lbRet.filter(x => x > 0).length, lbRet.length),
      brokenAvgRet: brokenRet.length ? r2(mean(brokenRet)) : null,
      brokenWinRate: rateOf(brokenRet.filter(x => x > 0).length, brokenRet.length),
      brokenBigLossRate: rateOf(brokenBigLoss, brokenRet.length),
      brokenLimitDownRate: rateOf(brokenLimitDown, brokenRet.length),
      brokenN: brokenRet.length,
      relayOpen: finishRelay(relayOpen),
      relayBoard: finishRelay(relayBoard)
    });
  }
  return rows;
}

/** 汇总一组交易日的指标（按样本量加权，避免简单平均被小样本扭曲） */
function aggregateRows(rows) {
  const acc = {
    promoAll: { n: 0, lu: 0 }, promo1to2: { n: 0, lu: 0 }, promoLb: { n: 0, lu: 0 }, promoHigh: { n: 0, lu: 0 },
    breakVals: [], sealVals: [], openVals: [], lbRetVals: [], brokenRetVals: [],
    maxBoards: null, relayOpen: newRelayAcc(), relayBoard: newRelayAcc(),
    days: rows.length, breakDays: 0
  };
  rows.forEach(r => {
    ['promoAll', 'promo1to2', 'promoLb', 'promoHigh'].forEach(k => {
      acc[k].n += r[k].n || 0; acc[k].lu += r[k].promoted || 0;
    });
    if (r.breakRate !== null) { acc.breakVals.push(r.breakRate); acc.breakDays++; }
    if (r.sealRate !== null) acc.sealVals.push(r.sealRate);
    if (r.openRate !== null) acc.openVals.push(r.openRate);
    if (r.lbNextAvgRet !== null) acc.lbRetVals.push(r.lbNextAvgRet);
    if (r.brokenAvgRet !== null) acc.brokenRetVals.push(r.brokenAvgRet);
    if (r.maxBoards !== null && (acc.maxBoards === null || r.maxBoards > acc.maxBoards)) acc.maxBoards = r.maxBoards;
    mergeRelay(acc.relayOpen, r.relayOpen);
    mergeRelay(acc.relayBoard, r.relayBoard);
  });
  return {
    days: acc.days, breakDays: acc.breakDays,
    promoAll: promoOf(acc.promoAll), promo1to2: promoOf(acc.promo1to2),
    promoLb: promoOf(acc.promoLb), promoHigh: promoOf(acc.promoHigh),
    breakRate: acc.breakVals.length ? r1(mean(acc.breakVals)) : null,
    sealRate: acc.sealVals.length ? r1(mean(acc.sealVals)) : null,
    openRate: acc.openVals.length ? r1(mean(acc.openVals)) : null,
    maxBoards: acc.maxBoards,
    lbNextAvgRet: acc.lbRetVals.length ? r2(mean(acc.lbRetVals)) : null,
    brokenAvgRet: acc.brokenRetVals.length ? r2(mean(acc.brokenRetVals)) : null,
    relayOpen: finishRelay(acc.relayOpen),
    relayBoard: finishRelay(acc.relayBoard)
  };
}

/** 按当前阈值对一组汇总指标评分 / 评级 */
function evaluate(agg, th, meta) {
  const dims = [
    { key: 'promoLb', label: '连板晋级率', value: agg.promoLb.rate, threshold: th.promoMin, dir: 'up', span: 30, weight: 22, unit: '%',
      fmt: v => (v === null ? '—' : v.toFixed(1) + '%') },
    { key: 'breakRate', label: '炸板率', value: agg.breakRate, threshold: th.breakMax, dir: 'down', span: 30, weight: 10, unit: '%',
      fmt: v => (v === null ? '—（回补日无炸板池）' : v.toFixed(1) + '%') },
    { key: 'sealRate', label: '封板率', value: agg.sealRate, threshold: th.sealMin, dir: 'up', span: 30, weight: 6, unit: '%',
      fmt: v => (v === null ? '—' : v.toFixed(1) + '%') },
    { key: 'relayRet', label: '接力平均收益', value: agg.relayOpen.avgRet, threshold: th.relayRetMin, dir: 'up', span: 6, weight: 22, unit: '%',
      fmt: v => (v === null ? '—' : (v > 0 ? '+' : '') + v.toFixed(2) + '%') },
    { key: 'brokenRet', label: '断板后次日反馈', value: agg.brokenAvgRet, threshold: th.brokenFeedbackMin, dir: 'up', span: 8, weight: 12, unit: '%',
      fmt: v => (v === null ? '—' : (v > 0 ? '+' : '') + v.toFixed(2) + '%') },
    { key: 'bigLoss', label: '接力大面率', value: agg.relayOpen.bigLossRate, threshold: th.bigLossMax, dir: 'down', span: 25, weight: 13, unit: '%',
      fmt: v => (v === null ? '—' : v.toFixed(1) + '%') },
    { key: 'maxBoard', label: '最高连板高度', value: agg.maxBoards, threshold: th.maxBoardMin, dir: 'up', span: 3, weight: 15, unit: '板',
      fmt: v => (v === null ? '—' : v + ' 板') }
  ].map(d => {
    const score = scoreMetric(d.value, d.threshold, d.span, d.dir === 'down');
    const passed = d.value === null ? null : (d.dir === 'up' ? d.value >= d.threshold : d.value <= d.threshold);
    const cmp = d.dir === 'up' ? '≥' : '≤';
    return {
      key: d.key, label: d.label, value: d.value, threshold: d.threshold, dir: d.dir,
      unit: d.unit, weight: d.weight, score, passed,
      text: d.label + ' ' + d.fmt(d.value) + '（阈值 ' + cmp + ' ' + d.fmt(d.threshold) + '）'
    };
  });

  const valid = dims.filter(d => d.score !== null);
  const wsum = valid.reduce((s, d) => s + d.weight, 0);
  let score = wsum > 0 ? Math.round(valid.reduce((s, d) => s + d.score * d.weight, 0) / wsum) : null;
  const vetoes = [];
  if (agg.breakRate !== null && agg.breakRate >= th.breakMax + 15) vetoes.push('炸板率 ' + agg.breakRate + '% 显著越过阈值 ' + th.breakMax + '%（+15pp 硬否决）');
  if (agg.relayOpen.avgRet !== null && agg.relayOpen.bigLossRate !== null &&
      agg.relayOpen.avgRet <= -3 && agg.relayOpen.bigLossRate >= th.bigLossMax + 10) {
    vetoes.push('接力平均收益 ' + agg.relayOpen.avgRet + '% 且大面率 ' + agg.relayOpen.bigLossRate + '%，亏钱效应显著');
  }
  if ((meta && meta.consecutiveLossDays) >= 3 && agg.relayOpen.avgRet !== null && agg.relayOpen.avgRet < 0) {
    vetoes.push('接力平均收益已连续 ' + meta.consecutiveLossDays + ' 个交易日为负');
  }
  const lowSample = agg.promoLb.n < 8 || agg.relayOpen.n < 8;
  if (lowSample) vetoes.push('有效样本不足（连板晋级 n=' + agg.promoLb.n + '、接力成交 n=' + agg.relayOpen.n + '），评级强制降级为「谨慎」');

  const trend = (meta && meta.trend) || {};
  const trendNotes = [];
  if (trend.deltaPromoLb !== null && trend.deltaPromoLb <= -5) { score = score === null ? null : Math.max(0, score - 8); trendNotes.push('连板晋级率较前窗下滑 ' + Math.abs(trend.deltaPromoLb).toFixed(1) + 'pp'); }
  if (trend.deltaBreakRate !== null && trend.deltaBreakRate >= 5) { score = score === null ? null : Math.max(0, score - 8); trendNotes.push('炸板率较前窗抬升 ' + trend.deltaBreakRate.toFixed(1) + 'pp'); }
  if (trend.deltaRelayRet !== null && trend.deltaRelayRet <= -2) { score = score === null ? null : Math.max(0, score - 8); trendNotes.push('接力平均收益较前窗恶化 ' + Math.abs(trend.deltaRelayRet).toFixed(2) + 'pp'); }
  if (trend.deltaPromoLb !== null && trend.deltaPromoLb >= 5 && trend.deltaRelayRet !== null && trend.deltaRelayRet >= 1) {
    score = score === null ? null : Math.min(100, score + 5);
    trendNotes.push('晋级率与接力收益同步修复');
  }

  const hardVeto = !!(vetoes.length && !lowSample);
  let rating;
  if (score === null || agg.days === 0) rating = '数据不足';
  else if (hardVeto || score < 45) rating = '不适合';
  else if (lowSample || score < 70) rating = '谨慎';
  else rating = '适合';

  const reasons = dims.filter(d => d.value !== null)
    .sort((a, b) => (a.score === null ? 101 : a.score) - (b.score === null ? 101 : b.score))
    .slice(0, 5)
    .map(d => ({ key: d.key, text: d.text, score: d.score, passed: d.passed }));
  vetoes.forEach(t => reasons.unshift({ key: 'veto', text: t, tone: 'bad' }));
  trendNotes.forEach(t => reasons.push({ key: 'trend', text: t, tone: 'warn' }));

  // 亏钱效应强度（越高越差）：大面率 50% + 断板反馈 30% + 盈亏比/盈利因子 20%
  const lossScore = (() => {
    const parts = [];
    const sBig = scoreMetric(agg.relayOpen.bigLossRate, th.bigLossMax, 25, true);
    if (sBig !== null) parts.push(sBig * 0.5);
    const sBroken = scoreMetric(agg.brokenAvgRet, th.brokenFeedbackMin, 8, false);
    if (sBroken !== null) parts.push(sBroken * 0.3);
    const pf = agg.relayOpen.profitFactor;
    const sPf = pf === null ? null : scoreMetric(pf, 1, 1, false);
    if (sPf !== null) parts.push(sPf * 0.2);
    if (!parts.length) return null;
    const w = (sBig !== null ? 0.5 : 0) + (sBroken !== null ? 0.3 : 0) + (sPf !== null ? 0.2 : 0);
    return Math.round(parts.reduce((a, b) => a + b, 0) / w);
  })();
  const lossEffect = {
    score: lossScore,
    level: lossScore === null ? '—' : (lossScore >= 70 ? '强' : lossScore >= 40 ? '中' : '弱'),
    bigLossRate: agg.relayOpen.bigLossRate,
    brokenAvgRet: agg.brokenAvgRet,
    profitFactor: agg.relayOpen.profitFactor,
    consecutiveLossDays: (meta && meta.consecutiveLossDays) || 0
  };

  return { rating, score, dims, reasons, vetoes, trendNotes, lowSample, lossEffect };
}

/**
 * 主入口：计算日期区间内的历史情绪汇总、趋势与次日接力适配度评级
 */
function computeRelaySentiment(history, klines, opts) {
  const th = normThresholds(opts || {});
  const fee = num(opts && opts.fee);
  const feePct = fee === null ? DEFAULT_FEE_PCT : clamp(fee, 0, 0.5);
  const kIdx = buildKlineIndex(klines);
  const allRows = computeDailyRows(history, kIdx, feePct);
  const availableDates = allRows.map(r => r.date);
  const startDate = fmtD(opts && opts.start);
  const endDate = fmtD(opts && opts.end);
  let rows = allRows.filter(r => (!startDate || r.date >= startDate) && (!endDate || r.date <= endDate));
  if (!rows.length) rows = allRows.slice(0, th.recentDays * 2);

  const dated = rows.filter(r => r.hasNext);
  const recentRows = dated.slice(0, th.recentDays);
  const prevRows = dated.slice(th.recentDays, th.recentDays * 2);
  const agg = aggregateRows(recentRows);

  // 连续亏损交易日：从最近一个完整日往前数，接力平均收益 <0 连续天数
  let consecutiveLossDays = 0;
  for (const r of dated) {
    if (r.relayOpen.avgRet !== null && r.relayOpen.avgRet < 0) consecutiveLossDays++;
    else break;
  }

  const delta = (a, b) => (a === null || b === null ? null : r1(a - b));
  const prevAgg = aggregateRows(prevRows);
  const trend = {
    recentDays: recentRows.length,
    prevDays: prevRows.length,
    recentRange: recentRows.length ? recentRows[recentRows.length - 1].date + ' ~ ' + recentRows[0].date : null,
    prevRange: prevRows.length ? prevRows[prevRows.length - 1].date + ' ~ ' + prevRows[0].date : null,
    recent: agg, prev: prevAgg,
    deltaPromoLb: delta(agg.promoLb.rate, prevAgg.promoLb.rate),
    deltaBreakRate: delta(agg.breakRate, prevAgg.breakRate),
    deltaRelayRet: delta(agg.relayOpen.avgRet, prevAgg.relayOpen.avgRet),
    deltaBrokenRet: delta(agg.brokenAvgRet, prevAgg.brokenAvgRet),
    deltaMaxBoards: (agg.maxBoards === null || prevAgg.maxBoards === null) ? null : agg.maxBoards - prevAgg.maxBoards
  };
  const ev = evaluate(agg, th, { consecutiveLossDays, trend });
  rows.forEach(r => {
    if (!r.hasNext) { r.dayScore = null; r.dayRating = '待验证'; return; }
    const dayEv = evaluate(aggregateRows([r]), th, {});
    r.dayScore = dayEv.score;
    r.dayRating = dayEv.rating;
  });

  return {
    asOf: new Date().toISOString(),
    start: startDate || (availableDates[availableDates.length - 1] || null),
    end: endDate || (availableDates[0] || null),
    availableDates,
    datesCount: rows.length,
    thresholds: th,
    feePct,
    source: (history && history.source) || null,
    sources: (history && history.sources) || null,
    note: (history && history.note) || null,
    klineCoverage: Object.keys(klines || {}).length,
    summary: agg,
    trend,
    consecutiveLossDays,
    rating: ev.rating,
    score: ev.score,
    dims: ev.dims,
    reasons: ev.reasons,
    vetoes: ev.vetoes,
    lowSample: ev.lowSample,
    lossEffect: ev.lossEffect,
    rows,
    method: METHOD
  };
}

module.exports = {
  DEFAULT_THRESHOLDS,
  DEFAULT_FEE_PCT,
  METHOD,
  computeRelaySentiment,
  computeDailyRows,
  aggregateRows,
  evaluate
};
