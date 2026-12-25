'use strict';

/**
 * 龙头股「低开买入 / 盘中回踩低吸」回测（复盘计划页，与接力情绪同窗口对照）
 *
 * 时间轴（与 lib/relay-sentiment.js 完全一致）：
 *   D  = 决策日，收盘后按涨停池机械选出龙头候选（≥2板），不含任何未来信息
 *   D+1 = 买入日，按所选策略用真实日K判定成交（低开按开盘价；回踩按挂单价）
 *   D+2 = 卖出日，A股 T+1 最早可卖日，按收盘（或开盘）卖出
 *
 * 策略：
 *   lowOpen：D+1 低开幅度落在 [openMin, openMax] 时按开盘价成交，一字涨停剔除
 *   dip：D+1 开盘不高于 maxOpenPct 且高于 stopPct，盘中最低价触及 D 收盘×(1+dipPct)
 *       时按挂单价成交（开盘价更优则按开盘价）；入场不用全天最低价做事后过滤，无未来函数；未触发不计收益分母
 *   对照基准 relay：同一 D 日龙头候选，D+1 开盘买（剔一字）→ D+2 收盘卖，扣同样费用
 *
 * 所有数字均为历史统计，不构成投资建议。
 */

const DEFAULT_OPTS = {
  pool: 'top3',        // top3 | space | allLb
  topN: 3,
  mode: 'both',        // both | lowOpen | dip（展示/汇总主策略，两条路径始终都算）
  openMin: -6,         // 低开下限 %
  openMax: -1,         // 低开上限 %（<-1% 才算低开，-1%~0 不算）
  dipPct: -2,          // 回踩挂单价相对 D 收盘 %
  stopPct: -5,         // 开盘破位放弃线相对 D 收盘 %（只在开盘时判定，不用日内最低价做事后过滤）
  maxOpenPct: 5,       // 回踩模式允许的最高开盘涨幅 %
  sell: 'c2',          // c2 = D+2 收盘卖，o2 = D+2 开盘卖
  fee: 0.09,
  start: '',
  end: ''
};

const METHOD = {
  title: '龙头股低吸 / 低开买入回测 · 输入字段 / 数据口径 / 风险提示',
  requiredFields: [
    '交易日 date（YYYYMMDD），决定 D / D+1 / D+2 时间轴',
    '涨停池 zt：code、name、boards（连板数）、sealFundRatio（封单/流通市值）、firstSeal（首封时间）、isST',
    '真实日K klines：date、open、close、high、low（成交与卖出判定必需）',
    '接力情绪分档 ratingByDate：来自历史连板接力情绪分析卡片的当日评级，用于分档对照'
  ],
  caliber: [
    '龙头候选＝D 日非 ST 涨停池中 ≥2 板个股，按「连板高度 → 封单比 → 首封时间 → 代码」机械排序：前 N 名（默认 3）/ 空间板（并列最高板）/ 全部连板。',
    '低开买入：D+1 开盘相对 D 收盘跳空落在 [openMin, openMax]（默认 −6%~−1%）按开盘价成交；一字涨停买不进剔除。',
    '盘中回踩低吸：D+1 开盘 ≤ D 收盘×(1+maxOpenPct) 且开盘 > D 收盘×(1+stopPct)，最低价触及 D 收盘×(1+dipPct) 时按挂单价成交（开盘价更优则按开盘价）；未触发计入触发率但不进收益分母。入场判定只用开盘价与「曾触及挂单价」，不用全天最低价做「不跌破」的事后过滤，无未来函数。',
    '卖出与费用：D+2 收盘卖（可选 D+2 开盘卖），扣双边费用 0.09%，与接力卡片同费用、同 T+1 约束，便于横向对照。',
    '接力对照基准：同一 D 日龙头候选，D+1 开盘买（剔一字）→ D+2 收盘卖，与「历史连板接力情绪分析」的接力平均收益同口径。',
    '分档对照：按接力情绪卡片给出的「适合 / 谨慎 / 不适合」把交易日分组，分别统计低开买、回踩低吸与接力的平均收益与胜率，回答「不接力时低吸能否补位」；该分档由当日及之后的历史结果事后评定，仅用于归因对照，不可作为盘前择时信号。'
  ],
  risks: [
    '盘中回踩用日K最低价近似触及，不含分时逐笔时序：同一根K线内「先破位还是先回踩」无法判断；按已成交并持有到 D+2 处理，不做事后剔除，不会虚增收益，但实盘可能先破位或来不及挂单。',
    '低开买入用开盘价成交，实盘集合竞价排队、滑点与冲击成本未计，极端低开或流动性差的个股成交价可能更差。',
    '「一字涨停买不进」用 D+1 全天最高/最低价近似流动性约束（剔除买不进的极端强势票，属保守近似而非收益筛选），不是次日涨跌预测。',
    'T+1 制度下 D+1 买入后当日不能卖出；盘中跌破 D 收盘×(1+stopPct) 的亏损如实计入 D+2 卖出收益，不做事后豁免。stopPct 只用于开盘已破位时放弃入场（开盘信息，非未来函数）。',
    '同一标的跨日重复入选、样本不独立；龙头候选为机械排序，不等同于市场公认龙头，也不含题材强度、资金流、公告与监管异动。',
    '本卡片为历史统计与条件化观察，不预测次日涨跌，不构成投资建议。'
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
function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; }
function isST(row) { return !!(row && (row.isST || /ST/i.test(String(row.name || '')))); }
function rateOf(n, total) { return total > 0 ? +((n / total) * 100).toFixed(1) : null; }
function newAcc() { return { cand: 0, n: 0, wins: 0, bigLoss: 0, sumRet: 0, grossWin: 0, grossLoss: 0 }; }
function pushRet(acc, ret, cand) {
  if (cand) acc.cand++;
  if (ret === null || !Number.isFinite(ret)) return;
  acc.n++; acc.sumRet += ret;
  if (ret > 0) { acc.wins++; acc.grossWin += ret; }
  else acc.grossLoss += Math.abs(ret);
  if (ret <= -5) acc.bigLoss++;
}
function finishAcc(acc) {
  const avgRet = acc.n ? r2(acc.sumRet / acc.n) : null;
  const avgWin = acc.wins ? acc.grossWin / acc.wins : null;
  const avgLoss = acc.n > acc.wins ? acc.grossLoss / (acc.n - acc.wins) : null;
  return {
    cand: acc.cand, n: acc.n,
    triggerRate: rateOf(acc.n, acc.cand),
    avgRet, winRate: rateOf(acc.wins, acc.n), bigLossRate: rateOf(acc.bigLoss, acc.n),
    avgWin: avgWin === null ? null : r2(avgWin),
    avgLoss: avgLoss === null ? null : r2(-avgLoss),
    payoff: avgWin !== null && avgLoss !== null && avgLoss > 0 ? r2(avgWin / avgLoss) : null,
    profitFactor: acc.grossLoss > 0 ? r2(acc.grossWin / acc.grossLoss) : (acc.grossWin > 0 ? null : (acc.n ? 0 : null)),
    sumRet: r2(acc.sumRet), grossWin: r2(acc.grossWin), grossLoss: r2(acc.grossLoss),
    wins: acc.wins, bigLoss: acc.bigLoss
  };
}
function mergeAcc(acc, s) {
  if (!s) return;
  acc.cand += s.cand || 0; acc.n += s.n || 0; acc.wins += s.wins || 0; acc.bigLoss += s.bigLoss || 0;
  acc.sumRet += s.sumRet || 0; acc.grossWin += s.grossWin || 0; acc.grossLoss += s.grossLoss || 0;
}

function normOpts(opts) {
  const o = Object.assign({}, DEFAULT_OPTS, opts || {});
  o.topN = Math.max(1, Math.min(10, Math.round(num(o.topN) || 3)));
  ['openMin', 'openMax', 'dipPct', 'stopPct', 'maxOpenPct', 'fee'].forEach(k => {
    const v = num(o[k]);
    o[k] = v === null ? DEFAULT_OPTS[k] : v;
  });
  if (!['top3', 'space', 'allLb'].includes(o.pool)) o.pool = 'top3';
  if (!['both', 'lowOpen', 'dip'].includes(o.mode)) o.mode = 'both';
  if (!['c2', 'o2'].includes(o.sell)) o.sell = 'c2';
  return o;
}

/** D 日龙头候选：按连板高度 → 封单比 → 首封时间 → 代码机械排序 */
function selectLeaders(zt, pool, topN) {
  const rows = (zt || []).filter(x => x && /^\d{6}$/.test(String(x.code)) && !isST(x) && (Math.round(num(x.boards) || 1) >= 2));
  const bOf = x => Math.round(num(x.boards) || 1);
  const sOf = x => num(x.sealFundRatio) === null ? -1 : num(x.sealFundRatio);
  const fsOf = x => String(x.firstSeal || '99:99:99');
  const sorted = rows.slice().sort((a, b) =>
    (bOf(b) - bOf(a)) || (sOf(b) - sOf(a)) ||
    (fsOf(a) < fsOf(b) ? -1 : fsOf(a) > fsOf(b) ? 1 : 0) ||
    String(a.code).localeCompare(String(b.code)));
  if (pool === 'allLb') return sorted;
  const maxB = sorted.length ? bOf(sorted[0]) : 0;
  if (pool === 'space') return sorted.filter(x => bOf(x) === maxB);
  return sorted.slice(0, topN);
}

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

/**
 * 主入口
 * @param {object} history ds.getLongPoolHistory() 结果
 * @param {object} klines { [code]: [{date,open,close,high,low}] }
 * @param {object} opts 策略参数
 * @param {object} ratingByDate { YYYYMMDD: '适合'|'谨慎'|'不适合' }（来自接力情绪卡片）
 */
function computeLeaderDipBacktest(history, klines, opts, ratingByDate) {
  const o = normOpts(opts);
  const kIdx = buildKlineIndex(klines);
  const dates = (history && history.dates) || [];
  const byDate = (history && history.byDate) || {};
  const ratings = ratingByDate || {};
  const start = fmtD(o.start), end = fmtD(o.end);
  const allRows = [];

  for (let i = 0; i < dates.length; i++) {
    const date = fmtD(dates[i].date || dates[i]);
    if (start && date < start) continue;
    if (end && date > end) continue;
    const nextDate = i > 0 ? fmtD(dates[i - 1].date || dates[i - 1]) : null;
    const next2Date = i > 1 ? fmtD(dates[i - 2].date || dates[i - 2]) : null;
    const leaders = selectLeaders(((byDate[date] || {}).zt) || [], o.pool, o.topN);
    const lowOpen = newAcc(), dip = newAcc(), relay = newAcc();
    const sells = [];

    if (nextDate && next2Date) {
      leaders.forEach(r => {
        const code = String(r.code), map = kIdx.get(code);
        if (!map) return;
        const d0 = map.get(date), d1 = map.get(nextDate), d2 = map.get(next2Date);
        if (!d0 || !d1 || !d2) return;
        const C = num(d0.close), O = num(d1.open), H = num(d1.high), L = num(d1.low), C1 = num(d1.close);
        const sell = o.sell === 'o2' ? num(d2.open) : num(d2.close);
        if (!(C > 0) || !(O > 0) || !(sell > 0) || !(L > 0) || !(H > 0)) return;
        const oneWord = (H - L <= 0.011) && (O >= H - 0.005);
        const gapPct = (O / C - 1) * 100;
        const retOf = fill => +(((sell / fill) - 1) * 100 - o.fee).toFixed(2);

        // 接力对照：D+1 开盘买（剔一字）→ D+2 卖出
        pushRet(relay, oneWord ? null : retOf(O), true);
        // 低开买入
        let loRet = null;
        if (oneWord) loRet = null;
        else if (gapPct > o.openMax || gapPct < o.openMin) loRet = null;
        else loRet = retOf(O);
        pushRet(lowOpen, loRet, true);
        // 盘中回踩低吸
        let dipRet = null;
        const entry = +((C * (1 + o.dipPct / 100))).toFixed(2);
        const stop = +((C * (1 + o.stopPct / 100))).toFixed(2);
        const maxOpen = C * (1 + o.maxOpenPct / 100);
        if (!oneWord && O <= maxOpen && O > stop && L <= entry && entry > 0) {
          dipRet = retOf(Math.min(O, entry));
        }
        pushRet(dip, dipRet, true);
        sells.push({ code, name: r.name, boards: Math.round(num(r.boards) || 1), gapPct: r2(gapPct), lowOpenRet: loRet, dipRet, relayRet: oneWord ? null : retOf(O) });
      });
    }
    const maxBoards = leaders.length ? Math.max(...leaders.map(x => Math.round(num(x.boards) || 1))) : 0;
    allRows.push({
      date, nextDate, hasNext: !!(nextDate && next2Date),
      rating: ratings[date] || '待验证',
      leaders: leaders.length, maxBoards,
      lowOpen: finishAcc(lowOpen), dip: finishAcc(dip), relay: finishAcc(relay),
      trades: sells
    });
  }

  const total = { lowOpen: newAcc(), dip: newAcc(), relay: newAcc() };
  const buckets = { '适合': { days: 0, lowOpen: newAcc(), dip: newAcc(), relay: newAcc() },
                    '谨慎': { days: 0, lowOpen: newAcc(), dip: newAcc(), relay: newAcc() },
                    '不适合': { days: 0, lowOpen: newAcc(), dip: newAcc(), relay: newAcc() } };
  allRows.forEach(r => {
    if (!r.hasNext) return;
    ['lowOpen', 'dip', 'relay'].forEach(k => mergeAcc(total[k], r[k]));
    const b = buckets[r.rating];
    if (b) {
      b.days++;
      ['lowOpen', 'dip', 'relay'].forEach(k => mergeAcc(b[k], r[k]));
    }
  });
  const summary = { lowOpen: finishAcc(total.lowOpen), dip: finishAcc(total.dip), relay: finishAcc(total.relay) };
  Object.keys(buckets).forEach(k => {
    buckets[k] = { days: buckets[k].days, lowOpen: finishAcc(buckets[k].lowOpen), dip: finishAcc(buckets[k].dip), relay: finishAcc(buckets[k].relay) };
  });

  // 主要结论：在「不适合/谨慎」接力的交易日里，低开与回踩是否优于接力
  const weak = (buckets['不适合'].days >= 3 ? buckets['不适合'] : buckets['谨慎']);
  const cands = [
    { key: 'lowOpen', label: '低开买入', s: weak.lowOpen },
    { key: 'dip', label: '盘中回踩低吸', s: weak.dip }
  ].filter(x => x.s.n >= 5 && x.s.avgRet !== null);
  cands.sort((a, b) => b.s.avgRet - a.s.avgRet);
  let conclusion, tone;
  if (!cands.length) {
    conclusion = '样本不足（有效成交 <5 笔），暂无法判断低吸是否优于接力，建议继续观察。'; tone = 'none';
  } else {
    const best = cands[0], relayAvg = weak.relay.avgRet;
    const beatRelay = relayAvg === null || best.s.avgRet > relayAvg;
    const positive = best.s.avgRet > 0;
    const bucketName = buckets['不适合'].days >= 3 ? '不适合' : '谨慎';
    if (beatRelay && positive) {
      conclusion = '在「' + bucketName + '」接力的 ' + weak.days + ' 个交易日中，「' + best.label + '」平均收益 ' + best.s.avgRet +
        '%（n=' + best.s.n + '、胜率 ' + best.s.winRate + '%），优于同期接力 ' + (relayAvg === null ? '—' : relayAvg + '%') + '，可作为低仓位替代观察路径。';
      tone = 'good';
    } else if (beatRelay) {
      conclusion = '在「' + bucketName + '」接力的 ' + weak.days + ' 个交易日中，「' + best.label + '」平均收益 ' + best.s.avgRet +
        '%（n=' + best.s.n + '），亏损小于同期接力 ' + (relayAvg === null ? '—' : relayAvg + '%') + '，但仍为负，更合理的做法是不开新仓而非换一种买法。';
      tone = 'warn';
    } else {
      conclusion = '在「' + bucketName + '」接力的 ' + weak.days + ' 个交易日中，低开买入 ' + (weak.lowOpen.avgRet === null ? '—' : weak.lowOpen.avgRet + '%') +
        '、回踩低吸 ' + (weak.dip.avgRet === null ? '—' : weak.dip.avgRet + '%') + ' 均未优于同期接力 ' + (relayAvg === null ? '—' : relayAvg + '%') +
        '；退潮期回避比换买法更重要。';
      tone = 'bad';
    }
  }

  return {
    asOf: new Date().toISOString(),
    opts: o,
    start: start || (dates.length ? fmtD(dates[dates.length - 1].date || dates[dates.length - 1]) : null),
    end: end || (dates.length ? fmtD(dates[0].date || dates[0]) : null),
    datesCount: allRows.length,
    source: (history && history.source) || null,
    summary, buckets, conclusion, tone,
    rows: allRows,
    method: METHOD
  };
}

module.exports = { DEFAULT_OPTS, METHOD, computeLeaderDipBacktest, selectLeaders };
