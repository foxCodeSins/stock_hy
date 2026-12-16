'use strict';
/**
 * 止血 v2 —— 与旧模块完全隔离的可回退补丁（既定顺序 4 步全部落地）
 *
 * 设计约束（本轮硬要求）：
 *  1. 不修改 lib/analytics.js、lib/datasource.js、public/app.js 的任何既有函数体；
 *     只在 server.js 增加一个「默认关闭」的挂载点，在 public/app.js 增加受开关控制的取值分支。
 *  2. 只新增字段（bsMeta），不覆盖 dtypeMark / dtypeCornerOf / edgeStats 等任何既有字段与语义。
 *  3. 开关关闭、或本模块任何环节异常时，系统逐字回退旧版行为，且不写入 bsMeta。
 *  4. 四步按既定顺序落地：1 止血 → 2 去掉「挑好看的」→ 3 校准分数线 → 4 补安全网。
 *     第 2/3 步的纯计算放在独立的 lib/bleed-stop-steps.js，仅由本模块按配置调用；
 *     第 4 步为离线自检 / 语法检查 / 真实服务 A/B，见 tools/bleed-stop-check.js。
 *
 * 止血内容（对应审查建议「先止血」四项）：
 *  A. 口径显式标识：把封单额来源（收盘 StockAPI / 盘中东财 fund / 上游失败回退）透传到角标提示。
 *  B. 禁止静默回退：口径非「收盘定稿」时明确标「未定稿」，且不让该状态的角标参与晋级率着色。
 *  C. 角标显示样本数 n，n < minSample 时只写「样本不足」且不上色；无统计时写「样本待载入」。
 *  D. 完整池覆盖：不再受 dragonDtypeOf 的 limit=80 / dragonGame 的 limit=60 截断，
 *     用同一套 an.sealProfile 对完整涨停池逐只计算，规则与旧版完全同源。
 */

const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, '..', 'bleed-stop.config.json');
const DEFAULTS = Object.freeze({
  enabled: false,
  minSample: 8,
  fullPool: true,
  explicitCaliber: true,
  noSilentFallback: true,
  showSampleN: true
});
/** 第 2/3 步的配置缺省值：总开关关闭时这些都不生效，故 enabled 可为 true */
const STEP2_DEFAULTS = Object.freeze({
  enabled: true, trainRatio: .7, minRate: 30, baselineLift: 8,
  minSample: 8, maxCandidates: 200, useReplay: true
});
const STEP3_DEFAULTS = Object.freeze({
  enabled: true, amtPEnabled: false, boundaryBand: 3, trainRatio: .7,
  params: { amtPEnabled: false, boundaryBand: 3 },
  grid: [
    { name: '默认参数（与旧版同源）', params: {} },
    { name: '剥离相对放量 amtP', params: { amtPEnabled: false } },
    { name: '剥离 amtP + 良性分歧门槛 60', params: { amtPEnabled: false, th: { divergenceBenign: 60 } } }
  ]
});

/** 北京时间 HHMM（数值，如 1530），用于区分「盘中正常未定稿」与「收盘后上游失败回退」 */
function bjHHMM(now) {
  try {
    const p = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(now || new Date()).reduce((a, x) => (a[x.type] = x.value, a), {});
    const n = Number(p.hour) * 100 + Number(p.minute);
    return Number.isFinite(n) ? n : null;
  } catch (_) { return null; }
}

/** 读第 2/3 步配置：只做白名单 + 类型/范围校验，任何脏字段都忽略，绝不抛错 */
function readSteps(j) {
  const s2 = { ...STEP2_DEFAULTS }, s3 = { ...STEP3_DEFAULTS, params: { ...STEP3_DEFAULTS.params }, grid: STEP3_DEFAULTS.grid.map(g => ({ ...g })) };
  const num = (v, lo, hi, dft) => {
    const n = Number(v);
    return (v !== undefined && v !== null && v !== '' && Number.isFinite(n) && n >= lo && n <= hi) ? n : dft;
  };
  const a = j && typeof j.step2 === 'object' && j.step2 ? j.step2 : {};
  const b = j && typeof j.step3 === 'object' && j.step3 ? j.step3 : {};
  if (typeof a.enabled === 'boolean') s2.enabled = a.enabled;
  s2.trainRatio = num(a.trainRatio, .1, .9, s2.trainRatio);
  s2.minRate = num(a.minRate, 0, 100, s2.minRate);
  s2.baselineLift = num(a.baselineLift, 0, 100, s2.baselineLift);
  s2.minSample = num(a.minSample, 1, 1000, s2.minSample);
  s2.maxCandidates = num(a.maxCandidates, 1, 200, s2.maxCandidates);
  if (typeof a.useReplay === 'boolean') s2.useReplay = a.useReplay;

  if (typeof b.enabled === 'boolean') s3.enabled = b.enabled;
  s3.trainRatio = num(b.trainRatio, .1, .9, s3.trainRatio);
  if (typeof b.amtPEnabled === 'boolean') s3.amtPEnabled = b.amtPEnabled;
  s3.boundaryBand = num(b.boundaryBand, 0, 20, s3.boundaryBand);
  if (b.params && typeof b.params === 'object' && !Array.isArray(b.params)) s3.params = b.params;
  if (Array.isArray(b.grid) && b.grid.length && b.grid.length <= 20) {
    s3.grid = b.grid.filter(g => g && typeof g === 'object').map(g => ({ name: String(g.name || '未命名'), params: (g.params && typeof g.params === 'object') ? g.params : {} }));
  }
  // 保证 bsMeta 参数与顶层开关一致（顶层为准，避免两处配置打架）
  s3.params = { ...s3.params, amtPEnabled: s3.amtPEnabled, boundaryBand: s3.boundaryBand };
  // 单个步骤可用环境变量单独关闭，便于 A/B 与逐项回退
  if (process.env.BLEED_STOP_STEP2 === '1' || process.env.BLEED_STOP_STEP2 === '0') s2.enabled = process.env.BLEED_STOP_STEP2 === '1';
  if (process.env.BLEED_STOP_STEP3 === '1' || process.env.BLEED_STOP_STEP3 === '0') s3.enabled = process.env.BLEED_STOP_STEP3 === '1';
  return { step2: s2, step3: s3 };
}

/** 读配置：文件不存在 / JSON 损坏 / 字段类型不合法 → 全部按 DEFAULTS，绝不抛错 */
function readConfig() {
  let cfg = { ...DEFAULTS };
  let error = null;
  let raw = null;
  try {
    const p = process.env.BLEED_STOP_CONFIG || CONFIG_PATH;
    if (fs.existsSync(p)) {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j && typeof j === 'object' && !Array.isArray(j)) {
        raw = j;
        ['fullPool', 'explicitCaliber', 'noSilentFallback', 'showSampleN'].forEach(k => {
          if (typeof j[k] === 'boolean') cfg[k] = j[k];
        });
        if (typeof j.enabled === 'boolean') cfg.enabled = j.enabled;
        const n = Number(j.minSample);
        if (Number.isFinite(n) && n >= 0 && n <= 100000) cfg.minSample = Math.floor(n);
      } else error = '配置根节点不是对象';
    }
  } catch (e) { error = String((e && e.message) || e); }
  Object.assign(cfg, readSteps(raw));
  // 环境变量覆盖（便于不重启做灰度 / 回退）
  ['minSample'].forEach(k => {
    const v = process.env['BLEED_STOP_' + k.toUpperCase()];
    if (v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0) cfg[k] = Math.floor(Number(v));
  });
  ['FULL_POOL', 'EXPLICIT_CALIBER', 'NO_SILENT_FALLBACK', 'SHOW_SAMPLE_N'].forEach(k => {
    const v = process.env['BLEED_STOP_' + k];
    if (v === '1' || v === '0') cfg[k.toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = v === '1';
  });
  return { cfg, error, path: process.env.BLEED_STOP_CONFIG || CONFIG_PATH };
}

/**
 * 解析开关（优先级：单次请求 query > 环境变量 > 配置文件 > 默认 false）
 * query.bs = '1' 开启、'0' 强制关闭；便于同一份数据在浏览器里直接 A/B 对比与随时回退。
 */
function resolveSwitch(read, query) {
  const cfg = read.cfg;
  let enabled = !!cfg.enabled, source = 'config';
  const env = String(process.env.BLEED_STOP || '').trim();
  if (env === '1' || env === '0') { enabled = env === '1'; source = 'env'; }
  const q = query && (query.bs === undefined ? query.bleedStop : query.bs);
  if (q !== undefined && q !== null && String(q) !== '') {
    const s = String(q).trim();
    if (s === '1' || s === '0') { enabled = s === '1'; source = 'query'; }
  }
  return { enabled, source, cfg, configError: read.error, configPath: read.path };
}

/**
 * 封单口径分类：只用 datasource 已写入的既有字段，不臆造、不重新取数。
 * expectStockSeal=true 表示显式启用了「收盘后用 StockAPI 覆盖」（STOCK_SEAL=1）：
 * 此时收盘后仍拿不到 StockAPI = 静默回退，必须标未定稿。
 * 默认（false）以东财涨停池 fund 为正式口径，盘后 fund 即当日最终快照，视为已定稿。
 */
function caliberOf(row, hhmm, poolDate, today, expectStockSeal) {
  const src = row && row.sealFundSource ? String(row.sealFundSource) : null;
  const asOf = row && row.sealFundAsOf ? String(row.sealFundAsOf) : null;
  const original = row && row.sealFundOriginalRatio;
  if (src) return { caliber: 'close', label: '收盘封单额（StockAPI）· 已定稿', source: src, asOf, provisional: false, original };
  // 无收盘源：盘中属正常未定稿；收盘后按当前口径决定是「正式口径」还是「上游失败回退」
  const afterClose = hhmm !== null && hhmm >= 1530;
  const isToday = !poolDate || !today || String(poolDate) === String(today);
  if (afterClose && isToday) {
    if (!expectStockSeal) {
      return { caliber: 'close', label: '东财涨停池收盘 fund · 已定稿（默认口径）',
        source: '东方财富涨停池 fund（收盘快照）', asOf, provisional: false, original };
    }
    return { caliber: 'fallback', label: '收盘源未覆盖，回退东财实时值 · 未定稿', source: '东方财富涨停池 fund（回退）', asOf, provisional: true, original };
  }
  return { caliber: 'intraday', label: '盘中实时快照（东财 fund）· 未定稿', source: null, asOf, provisional: true, original };
}

/** 完整池的成交额中位数，口径与 dragonGame 内 medAmount 完全一致 */
function medianAmount(zt) {
  const a = zt.map(x => Number(x && x.amount) || 0).sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : 0;
}

/**
 * 主入口：给 ladderPool 的每只票附加 bsMeta（新增字段），返回状态摘要供 meta 下发。
 *
 * 触发条件：开关开启 + pools.zt 非空数组 + ladderPool 非空数组。任一不满足 → 不写任何字段。
 * 处理流程：先全部算到临时 map，全部成功后再一次性挂载；中途异常则整体放弃，保证不残留半截状态。
 *
 * @param {Object} ctx { pools, ladderPool, edgeStats, query, analytics, now, history, steps, cache }
 *   analytics 由调用方注入（默认 require('./analytics')），便于自检脚本用桩数据测试。
 * @returns {Object} 状态摘要（可直接放进 meta.bleedStop）
 */
function apply(ctx) {
  const c = ctx || {};
  const sw = resolveSwitch(readConfig(), c.query);
  const base = {
    enabled: sw.enabled, step: 1, stepName: '止血', completed: [1],
    source: sw.source, configPath: sw.configPath, configError: sw.configError,
    sealSource: (process.env.STOCK_SEAL === '1') ? 'stockapi' : 'eastmoney',
    minSample: sw.cfg.minSample,
    options: {
      fullPool: sw.cfg.fullPool, explicitCaliber: sw.cfg.explicitCaliber,
      noSilentFallback: sw.cfg.noSilentFallback, showSampleN: sw.cfg.showSampleN
    },
    stepOptions: { step2: { ...sw.cfg.step2 }, step3: { ...sw.cfg.step3, grid: undefined } },
    marked: 0, skipped: 0, errors: [], caliberCounts: {}, reason: null
  };
  if (!sw.enabled) {
    base.reason = '总开关关闭，走旧版';
    base.steps = { step: 1, completed: [1], enabled: false, step2: { enabled: false }, step3: { enabled: false } };
    return base;
  }

  const pools = c.pools, ladderPool = c.ladderPool;
  const zt = pools && Array.isArray(pools.zt) ? pools.zt : [];
  if (!zt.length) { base.reason = '涨停池为空，跳过'; return base; }
  if (!Array.isArray(ladderPool) || !ladderPool.length) { base.reason = '天梯池为空，跳过'; return base; }

  const an = c.analytics || require('./analytics');
  if (!an || typeof an.sealProfile !== 'function') { base.reason = '缺少 sealProfile，跳过'; base.errors.push('analytics.sealProfile 不可用'); return base; }

  try {
    const now = c.now || new Date();
    const hhmm = bjHHMM(now);
    const today = (() => {
      try {
        const p = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
          .formatToParts(now).reduce((a, x) => (a[x.type] = x.value, a), {});
        return p.year + p.month + p.day;
      } catch (_) { return null; }
    })();
    const poolDate = pools.date ? String(pools.date).replace(/\D/g, '') : null;
    // 与 datasource 的 STOCK_SEAL 开关同源；自检脚本可用 ctx.expectStockSeal 显式指定
    const expectStockSeal = c.expectStockSeal === undefined ? (process.env.STOCK_SEAL === '1') : !!c.expectStockSeal;
    const med = medianAmount(zt);
    const byDtype = new Map();
    const rows = (c.edgeStats && Array.isArray(c.edgeStats.byDtype)) ? c.edgeStats.byDtype : [];
    rows.forEach(r => { if (r && r.key !== undefined) byDtype.set(String(r.key), r); });
    const hasStats = !!(c.edgeStats && Array.isArray(c.edgeStats.byDtype));

    // 2~3 步：独立计算层（同源回放 + 样本外确认 + 参数网格校准），异常隔离不影响第 1 步
    const steps = c.steps || require('./bleed-stop-steps');
    let stepsOut;
    try {
      stepsOut = steps.apply({
        enabled: true, config: { step2: sw.cfg.step2, step3: sw.cfg.step3 },
        history: c.history, analytics: an, cache: c.cache
      });
    } catch (e) {
      stepsOut = { step: 1, completed: [1], enabled: true, error: String((e && e.message) || e),
        step2: { enabled: false }, step3: { enabled: false } };
      base.errors.push('步骤计算异常: ' + String((e && e.message) || e));
    }
    base.steps = stepsOut;
    base.step = stepsOut.step || 1;
    base.completed = stepsOut.completed || [1];
    base.stepName = ({ 1: '止血', 2: '去挑好看的', 3: '校准分数线' })[base.step] || '止血';

    // 第 3 步：仅当 step3 开启时用参数化评分，剥离相对放量并加阈值边界带
    const useParams = !!(sw.cfg.step3 && sw.cfg.step3.enabled);
    const P = useParams ? steps.mergeParams(sw.cfg.step3.params) : null;

    // 1) 完整池逐只算：默认与旧版同一套 sealProfile；step3 开启时切到同源参数化评分
    const marks = new Map();
    zt.forEach(row => {
      const code = row && row.code ? String(row.code) : '';
      if (!/^\d{6}$/.test(code)) { base.skipped++; return; }
      try {
        const prof = useParams ? steps.profileWithParams(row, med, P) : an.sealProfile(row, med);
        if (!prof || !prof.dtype) { base.skipped++; return; }
        const nearBoundary = !!(useParams && prof.nearBoundary);
        const cal = caliberOf(row, hhmm, poolDate, today, expectStockSeal);
        const stat = byDtype.get(String(prof.dtype)) || null;
        const n = stat && Number.isFinite(Number(stat.n)) ? Number(stat.n) : (hasStats ? 0 : null);
        const rate = stat && stat.rate !== null && stat.rate !== undefined && Number.isFinite(Number(stat.rate))
          ? Number(stat.rate) : null;
        const provisional = !!cal.provisional && !!sw.cfg.noSilentFallback;
        const colorable = !provisional && !nearBoundary && n !== null && n >= sw.cfg.minSample && rate !== null;
        marks.set(code, {
          dtype: String(prof.dtype),
          short: String(prof.dtype),
          consensus: Number(prof.consensus) || 0,
          divergence: Number(prof.divergence) || 0,
          boards: Number(row.boards) || 1,
          caliber: sw.cfg.explicitCaliber ? cal.caliber : 'close',
          caliberLabel: sw.cfg.explicitCaliber ? cal.label : null,
          sealFundSource: sw.cfg.explicitCaliber ? cal.source : null,
          sealFundAsOf: sw.cfg.explicitCaliber ? cal.asOf : null,
          sealFundOriginalRatio: cal.original === undefined ? null : cal.original,
          provisional,
          n: sw.cfg.showSampleN ? n : null,
          rate,
          minSample: sw.cfg.minSample,
          colorable,
          nearBoundary,
          calibrated: useParams,
          boundaryBand: useParams ? P.boundaryBand : 0,
          fullPool: !!sw.cfg.fullPool,
          poolSize: zt.length
        });
      } catch (e) { base.skipped++; if (base.errors.length < 10) base.errors.push(code + ': ' + String((e && e.message) || e)); }
    });

    // 2) 全部算完后一次性挂载，避免异常时留下半截状态
    ladderPool.forEach(x => {
      if (!x || !x.code) return;
      const m = marks.get(String(x.code));
      if (!m) return;
      // 只写新字段；不触碰 dtypeMark / dragonEdge / seedMark 等既有字段
      x.bsMeta = m;
      base.marked++;
      base.caliberCounts[m.caliber] = (base.caliberCounts[m.caliber] || 0) + 1;
    });
    base.reason = '已启用';
    return base;
  } catch (e) {
    // 整体异常：不回滚已挂载字段（挂载发生在最后一步且为纯赋值，无副作用），
    // 但明确把 enabled 置回 false，让前端走旧角标，等价于回退。
    return { ...base, enabled: false, reason: '模块异常，已回退旧版', error: String((e && e.message) || e) };
  }
}

module.exports = {
  DEFAULTS, STEP2_DEFAULTS, STEP3_DEFAULTS, CONFIG_PATH,
  readConfig, readSteps, resolveSwitch, caliberOf, medianAmount, bjHHMM, apply
};
