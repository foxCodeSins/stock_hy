'use strict';
/**
 * 既定顺序第 2~4 步的计算层（与旧模块完全隔离的纯函数）
 *
 * 第 2 步「去掉挑好看的」：把「在同一批数据里挑高晋级率组合再报告同一批数据的晋级率」
 *   改为「时间切分 + 预设组合 + 样本外确认」。训练段（较早 70%）只负责挑候选，
 *   验证段（较近 30%）只做检验，绝不回看，消除多重比较 / 选择偏差。
 *
 * 第 3 步「校准分数线」：
 *   a) 参数可配置：把 sealProfile 的权重、阈值、clamp 系数收进配置表，
 *      profileWithParams 精确复现旧公式；默认参数下输出与 an.sealProfile 逐字一致（自检保证）。
 *   b) amtP 剥离：相对放量（以当日成交额中位数为分母）可从绝对阈值链路中关闭，
 *      剩余权重归一化，分值域仍是 0~100。
 *   c) 边界带：分数落在阈值 ±band 内标 nearBoundary，避免临界处硬跳级。
 *   d) 参数网格校准：训练段挑参数、验证段只检验，输出训练 / 验证对照，识别过拟合。
 *
 * 第 4 步「补安全网」：本模块只提供可测的纯函数与报告，回归用例在 tools/bleed-stop-check.js。
 *
 * 约束：不修改任何既有函数体、不覆盖既有字段、不发网络请求；任何异常由调用方兜底回退。
 */

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
// 与 analytics.js 的 r1 完全同口径（+v.toFixed(1)），保证默认参数下输出逐字一致
const r1 = v => (v === null || v === undefined || !Number.isFinite(v)) ? null : +v.toFixed(1);

/** 与 analytics.sealMinute 同口径：09:25 起算的连续交易分钟，午休压缩 */
function sealMinute(s) {
  if (!/^\d{2}:\d{2}:\d{2}$/.test(String(s || ''))) return null;
  const p = String(s).split(':').map(Number);
  const t = p[0] * 60 + p[1] + p[2] / 60;
  if (t <= 690) return Math.max(0, t - 565);
  return 125 + Math.max(0, t - 780);
}

/** 默认参数 = 旧版硬编码值，保证 profileWithParams 与 an.sealProfile 逐字等价 */
const DEFAULT_PARAMS = Object.freeze({
  cw: { early: .25, noBreak: .28, sealP: .22, lowTurn: .15, stable: .10 },
  dw: { breakP: .30, turnP: .28, lateP: .18, weakSeal: .16, amtP: .08 },
  th: { consensusHigh: 72, divergenceBenign: 55, divergenceWeak: 40, divergenceCap: 40,
    sealRatioMin: .3, lastMinuteMax: 230, brokenMax: 8 },
  sc: { earlyDiv: 2.45, brokenPenalty: 22, sealDiv: 3, turnPenalty: 2.2, gapPenalty: 2,
    breakScale: 18, turnPscale: 2.6, turnOffset: 5, lateDiv: 2.4, weakSealDiv: 2.5, amtDiv: 2 },
  amtPEnabled: true,
  boundaryBand: 0
});

function mergeParams(p) {
  const q = p && typeof p === 'object' ? p : {};
  const out = {
    cw: { ...DEFAULT_PARAMS.cw }, dw: { ...DEFAULT_PARAMS.dw },
    th: { ...DEFAULT_PARAMS.th }, sc: { ...DEFAULT_PARAMS.sc },
    amtPEnabled: DEFAULT_PARAMS.amtPEnabled, boundaryBand: DEFAULT_PARAMS.boundaryBand
  };
  ['cw', 'dw', 'th', 'sc'].forEach(k => {
    if (q[k] && typeof q[k] === 'object') {
      Object.keys(out[k]).forEach(key => {
        const v = Number(q[k][key]);
        if (Number.isFinite(v) && v >= 0) out[k][key] = v;
      });
    }
  });
  if (typeof q.amtPEnabled === 'boolean') out.amtPEnabled = q.amtPEnabled;
  const band = Number(q.boundaryBand);
  if (Number.isFinite(band) && band >= 0 && band <= 20) out.boundaryBand = band;
  return out;
}

/**
 * 参数化版 sealProfile，与旧公式同源；默认参数下与 an.sealProfile 完全一致。
 * 返回 { consensus, divergence, dtype, nearBoundary, parts }，不改动任何输入。
 */
function profileWithParams(row, medAmount, params) {
  const P = mergeParams(params);
  const fm = sealMinute(row && row.firstSeal), lm = sealMinute(row && row.lastSeal);
  const broken = Number(row && row.brokenCount) || 0;
  const sealRatio = Number(row && row.sealFundRatio) || 0;
  const turn = Number(row && row.turnover) || 0;
  const amount = Number(row && row.amount) || 0;
  const S = P.sc, W = P.cw, V = P.dw, T = P.th;

  const early = clamp(100 - (fm === null ? 120 : fm) / (S.earlyDiv || 2.45), 0, 100);
  const noBreak = broken === 0 ? 100 : clamp(100 - broken * (S.brokenPenalty || 22), 0, 100);
  const sealP = clamp(sealRatio / (S.sealDiv || 3) * 100, 0, 100);
  const lowTurn = clamp(100 - turn * (S.turnPenalty || 2.2), 0, 100);
  const gap = (fm !== null && lm !== null) ? Math.max(0, lm - fm) : null;
  const stable = gap === null ? 60 : clamp(100 - gap * (S.gapPenalty || 2), 0, 100);
  const consensus = r1(early * W.early + noBreak * W.noBreak + sealP * W.sealP + lowTurn * W.lowTurn + stable * W.stable);

  const breakP = clamp(broken * (S.breakScale || 18), 0, 100);
  const turnP = clamp(turn * (S.turnPscale || 2.6) - (S.turnOffset || 5), 0, 100);
  const lateP = clamp((fm === null ? 120 : fm) / (S.lateDiv || 2.4), 0, 100);
  const weakSeal = clamp(100 - sealRatio / (S.weakSealDiv || 2.5) * 100, 0, 100);
  const amtP = medAmount > 0 ? clamp(amount / medAmount / (S.amtDiv || 2) * 100, 0, 100) : 50;

  // amtPEnabled=false：剥离相对量，剩余权重归一化后求和，保持 0~100 分值域
  let dw = { ...V };
  if (!P.amtPEnabled) {
    delete dw.amtP;
    const sum = Object.values(dw).reduce((a, b) => a + b, 0);
    if (sum > 0) Object.keys(dw).forEach(k => { dw[k] = dw[k] / sum; });
  }
  const parts = { breakP, turnP, lateP, weakSeal, amtP };
  const divergence = r1(Object.keys(dw).reduce((a, k) => a + (parts[k] || 0) * dw[k], 0));

  let dtype = '中性';
  if (consensus >= T.consensusHigh && divergence < T.divergenceCap) dtype = '一致加速';
  else if (divergence >= T.divergenceBenign && sealRatio >= T.sealRatioMin && lm !== null && lm <= T.lastMinuteMax && broken <= T.brokenMax) dtype = '良性分歧';
  else if (divergence >= T.divergenceBenign) dtype = '恶性分歧';
  else if (divergence >= T.divergenceWeak) dtype = '分歧偏弱';

  // 边界带：靠近任一分类阈值的分数视为「待确认」，不参与着色 / 优势组合。
  // 注意单位：consensus/divergence 是 0~100 分值，sealRatio 是百分数（0~3 量级），
  // 因此封单比阈值用 band/100 缩放，避免把「±3 分」误当成「±3 个百分点」。
  const band = P.boundaryBand;
  const near = [T.consensusHigh, T.divergenceCap, T.divergenceBenign, T.divergenceWeak]
    .some(t => (Math.abs(consensus - t) <= band || Math.abs(divergence - t) <= band)) ||
    Math.abs(sealRatio - T.sealRatioMin) <= band / 100;

  return { consensus, divergence, dtype, nearBoundary: band > 0 && near, parts, params: P };
}

/** 完整池成交额中位数，与 dragonGame / bleed-stop 同源 */
function medianAmount(zt) {
  const a = (zt || []).map(x => Number(x && x.amount) || 0).sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : 0;
}

/**
 * 时间切分：dates 为降序 [最新,...,最早]。
 * 训练段 = 较早的 trainRatio（时间上前向训练），验证段 = 较近的剩余部分（样本外）。
 * 返回 { train, valid, splitAt }，两段都保持降序，且不重叠。
 */
function splitDates(dates, trainRatio) {
  const d = (dates || []).map(x => String(x && x.date ? x.date : x)).filter(Boolean);
  const ratio = Number(trainRatio);
  const r = Number.isFinite(ratio) && ratio > 0 && ratio < 1 ? ratio : .7;
  // cut = 验证段（较近的 1-r）长度；train 取剩余较早的 r，valid 取较近的 1-r
  const cut = Math.floor(d.length * (1 - r));
  return { train: d.slice(cut), valid: d.slice(0, cut), splitAt: cut, ratio: r };
}

/**
 * 逐日结果（纯计算、无网络）：用参数化评分得到 dtype，用次日真实涨停池判晋级。
 * 与 dragonReview 的晋级判定同口径：次日仍涨停且连板数增加 = promoted。
 * roleOf 可注入（默认不取角色），便于自检用桩数据。
 */
function dailyOutcomes(history, params, roleOf) {
  const byDate = (history && history.byDate) || {};
  const dates = (history && history.dates) || [];
  const P = mergeParams(params);
  const out = [];
  for (let i = 1; i < dates.length; i++) {
    const d = String(dates[i].date || dates[i]);
    const next = String(dates[i - 1].date || dates[i - 1]);
    const day = byDate[d] || {}, zt = day.zt || [];
    const nextZt = (byDate[next] || {}).zt || [];
    if (!zt.length || !nextZt.length) continue;
    const nextMap = new Map(nextZt.map(x => [String(x.code), Number(x.boards) || 1]));
    const med = medianAmount(zt);
    zt.forEach(row => {
      try {
        const code = String(row && row.code || '');
        if (!/^\d{6}$/.test(code)) return;
        const p = profileWithParams(row, med, P);
        const boards = Number(row.boards) || 1;
        const nb = nextMap.get(code);
        const result = nb !== undefined && nb > boards ? 'promoted' : (nb !== undefined ? 'held' : 'dropped');
        const role = roleOf ? roleOf(d, code) : null;
        out.push({
          date: d, nextDate: next, code, boards, dtype: p.dtype,
          consensus: p.consensus, divergence: p.divergence, nearBoundary: p.nearBoundary,
          role, key: (role ? role + '|' : '') + p.dtype, result
        });
      } catch (_) { /* 单只异常隔离 */ }
    });
  }
  return out;
}

function tally(rows) {
  const m = new Map();
  rows.forEach(o => {
    const k = o.key || ((o.role ? o.role + '|' : '') + o.dtype);
    if (!m.has(k)) m.set(k, { key: k, n: 0, promoted: 0 });
    const b = m.get(k); b.n++; if (o.result === 'promoted') b.promoted++;
  });
  return [...m.values()].map(b => ({ ...b, rate: b.n ? r1(b.promoted / b.n * 100) : null }));
}

/**
 * 第 2 步同源回放：调用方注入 analytics，用 dragonReview 逐日重放「明日龙头」当日规则。
 * 与 dragonEdgeStats 完全是同一条回放链（同 role / dtype / result 口径），
 * 因此样本外确认的组合键可以直接与旧版 edgeStats.marks 对照，不引入第二套判定标准。
 * 返回 null 表示注入不可用（由 oosConfirm 降级到参数化自算，绝不抛错）。
 */
function replayOutcomes(history, cfg, analytics) {
  const an = analytics;
  if (!an || typeof an.dragonReview !== 'function') return null;
  const c = cfg || {};
  const dates = (history && history.dates) || [];
  const limit = Math.min(200, Math.max(1, Number(c.maxCandidates) || 200));
  const out = [];
  dates.forEach(d => {
    const date = String(d && d.date ? d.date : d);
    try {
      const g = an.dragonReview(history, { date, days: dates.length, showAll: '1', limit, maxCandidates: limit });
      if (g.error || !g.review) return;
      const rows = (g.review.outcome || []).filter(o => o.result !== 'pending');
      rows.forEach(o => out.push({
        date, nextDate: g.review.nextDate || null, code: String(o.code || ''),
        role: String(o.role || '未分类'), dtype: String(o.dtype || '未分类'),
        key: String(o.role || '未分类') + '|' + String(o.dtype || '未分类'),
        result: o.result
      }));
    } catch (_) { /* 单日回放异常隔离，不影响其余日期 */ }
  });
  return out;
}

/**
 * 第 2 步：预设组合 + 样本外确认。
 * 训练段按 minRate 挑候选（允许在训练段挑），验证段只统计并确认，不回看、不重新挑。
 * 输出 confirmed（验证段仍达标）、rejected（训练段好但验证段不达标 = 过拟合候选）、note。
 */
function oosConfirm(history, cfg, roleOf, analytics) {
  const c = cfg || {};
  const trainRatio = Number(c.trainRatio) > 0 && Number(c.trainRatio) < 1 ? Number(c.trainRatio) : .7;
  const minRate = Number.isFinite(Number(c.minRate)) ? Number(c.minRate) : 30;
  const minSample = Number.isFinite(Number(c.minSample)) ? Number(c.minSample) : 8;
  const dates = (history && history.dates) || [];
  const sp = splitDates(dates, trainRatio);
  if (!sp.train.length || !sp.valid.length) {
    return { available: false, reason: '窗口不足以切分训练 / 验证段', split: { ratio: trainRatio, trainDays: sp.train.length, validDays: sp.valid.length } };
  }
  // 优先同源回放（与旧版优势组合键口径一致）；不可用才降级到参数化自算
  const replay = (c.useReplay !== false) ? replayOutcomes(history, c, analytics) : null;
  const all = (replay && replay.length) ? replay : dailyOutcomes(history, c.params, roleOf);
  const trainSet = new Set(sp.train), validSet = new Set(sp.valid);
  const trainRows = all.filter(o => trainSet.has(o.date));
  const validRows = all.filter(o => validSet.has(o.date));
  const trainStats = tally(trainRows), validStats = tally(validRows);
  const validMap = new Map(validStats.map(x => [x.key, x]));
  const base = trainRows.length ? r1(trainRows.filter(o => o.result === 'promoted').length / trainRows.length * 100) : 0;
  // 显式 0 必须生效（不能用 || 兜底，否则配置里写 0 会被吞成默认 8）
  const lift = Number.isFinite(Number(c.baselineLift)) ? Number(c.baselineLift) : 8;
  const threshold = r1(Math.max(minRate, base + lift));

  // 预设组合：训练段出现过的全部组合都是候选，不做「同一窗口挑高率再报告率」的循环
  const candidates = trainStats.filter(x => (x.rate || 0) >= threshold && x.n >= minSample).map(x => x.key);
  const confirmed = [], rejected = [];
  candidates.forEach(key => {
    const v = validMap.get(key);
    const rec = { key, trainRate: (trainStats.find(x => x.key === key) || {}).rate,
      validN: v ? v.n : 0, validRate: v ? v.rate : null };
    if (v && v.n >= minSample && (v.rate || 0) >= threshold) confirmed.push(rec);
    else rejected.push(rec);
  });
  return {
    available: true,
    source: (replay && replay.length) ? 'dragonReview 同源回放（与旧版优势组合键口径一致）' : '参数化自算（降级口径）',
    split: { ratio: trainRatio, trainDays: sp.train.length, validDays: sp.valid.length,
      trainFrom: sp.train[sp.train.length - 1], trainTo: sp.train[0], validFrom: sp.valid[sp.valid.length - 1], validTo: sp.valid[0] },
    baselineRate: base, threshold, minSample,
    trainN: trainRows.length, validN: validRows.length,
    presetCount: trainStats.length, candidateCount: candidates.length,
    confirmed: confirmed.sort((a, b) => (b.validRate || 0) - (a.validRate || 0)),
    rejected: rejected.sort((a, b) => (b.trainRate || 0) - (a.trainRate || 0)),
    overfitRatio: candidates.length ? r1(rejected.length / candidates.length * 100) : null,
    note: '训练段（较早 ' + r1(trainRatio * 100) + '%）只挑候选，验证段（较近 ' + r1((1 - trainRatio) * 100) + '%）只检验；' +
      '验证段不参与挑选，消除在同一批数据里既筛选又报告的选择偏差。历史回补日字段为归一化估算，样本不独立、只判晋级不判收益，仅为复盘统计。'
  };
}

/**
 * 第 3 步：参数网格校准。训练段挑参数、验证段只检验，输出训练 / 验证对照。
 * grid 为候选参数组（配置里给），默认只含「默认参数」与「剥离 amtP」两组，避免过度搜索。
 */
function calibrate(history, cfg) {
  const c = cfg || {};
  const sp = splitDates((history && history.dates) || [], c.trainRatio);
  if (!sp.train.length || !sp.valid.length) return { available: false, reason: '窗口不足以切分' };
  const trainSet = new Set(sp.train), validSet = new Set(sp.valid);
  const grid = Array.isArray(c.grid) && c.grid.length ? c.grid : [
    { name: '默认参数（与旧版同源）', params: {} },
    { name: '剥离相对放量 amtP', params: { amtPEnabled: false } }
  ];
  const rows = grid.map(g => {
    try {
      const all = dailyOutcomes(history, g.params);
      const tr = all.filter(o => trainSet.has(o.date)), va = all.filter(o => validSet.has(o.date));
      const rate = a => a.length ? r1(a.filter(o => o.result === 'promoted').length / a.length * 100) : null;
      const benign = a => a.filter(o => o.dtype === '良性分歧');
      return {
        name: String(g.name || '未命名'), params: g.params || {},
        trainN: tr.length, trainRate: rate(tr), trainBenignRate: rate(benign(tr)),
        validN: va.length, validRate: rate(va), validBenignRate: rate(benign(va)),
        boundaryCount: all.filter(o => o.nearBoundary).length
      };
    } catch (e) { return { name: String(g.name || '未命名'), error: String((e && e.message) || e) }; }
  });
  return {
    available: true, split: { trainDays: sp.train.length, validDays: sp.valid.length, ratio: sp.ratio },
    rows,
    note: '参数只在训练段挑选、验证段只做检验；训练 / 验证差距过大提示过拟合，不应据此继续加因子。' +
      '仅为晋级率口径的历史统计，不代表收益或可交易胜率。'
  };
}

/* 与 edgeStatsCache 同周期（10 分钟）的轻量缓存：同源回放逐日跑 dragonReview，成本较高，
   按「历史窗口 + 配置」缓存，避免开启开关后每次刷新都重算；仅本模块内部使用，不碰任何既有缓存。 */
const CACHE_TTL = 600000;
const CACHE = new Map();
function cacheKey(c) {
  const d = ((c.history && c.history.dates) || []);
  const first = d[0] && (d[0].date || d[0]), last = d.length && (d[d.length - 1].date || d[d.length - 1]);
  return [d.length, first, last, JSON.stringify(c.config || {})].join('|');
}

/** 汇总入口：按配置决定跑哪些步骤，异常由内部隔离，调用方仍需 try/catch */
function apply(ctx) {
  const c = ctx || {};
  const cfg = (c.config && c.config) || {};
  const s2 = cfg.step2 || {}, s3 = cfg.step3 || {};
  const out = {
    step: 1, completed: [1], enabled: !!c.enabled,
    step2: { enabled: !!s2.enabled }, step3: { enabled: !!s3.enabled }
  };
  if (!c.enabled) return out;
  const key = cacheKey(c);
  const hit = c.cache === false ? null : CACHE.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.value;
  if (s2.enabled) {
    try { out.step2 = { enabled: true, ...oosConfirm(c.history, s2, c.roleOf, c.analytics) }; out.completed.push(2); }
    catch (e) { out.step2 = { enabled: true, error: String((e && e.message) || e) }; }
  }
  if (s3.enabled) {
    try { out.step3 = { enabled: true, ...calibrate(c.history, s3) }; out.completed.push(3); }
    catch (e) { out.step3 = { enabled: true, error: String((e && e.message) || e) }; }
  }
  out.step = Math.max.apply(null, out.completed);
  if (c.cache !== false) CACHE.set(key, { at: Date.now(), value: out });
  return out;
}

module.exports = {
  DEFAULT_PARAMS, clamp, r1, sealMinute, mergeParams, profileWithParams, medianAmount,
  splitDates, dailyOutcomes, replayOutcomes, tally, oosConfirm, calibrate, apply
};
