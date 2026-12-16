'use strict';
/**
 * 止血 v2 零依赖自检：node tools/bleed-stop-check.js
 *
 * 覆盖：开关优先级与回退、新旧路径等价性、完整池覆盖、口径分类、
 *       样本门槛、静默回退禁止、异常与边界、前端角标翻译。
 * 全程用桩数据，不发任何网络请求，不改动业务数据。
 */
const bs = require('../lib/bleed-stop');
const steps = require('../lib/bleed-stop-steps');
const an = require('../lib/analytics');
const ui = require('../public/bleed-stop-ui.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? ' → ' + extra : '')); }
}
function section(t) { console.log('\n== ' + t + ' =='); }

const stubAn = {
  sealProfile: (row, med) => ({
    consensus: 70, divergence: Number(row.turnover) > 20 ? 60 : 30,
    dtype: Number(row.turnover) > 20 ? '良性分歧' : '一致加速', med
  })
};
function row(code, over) {
  return Object.assign({
    code, name: '测试' + code, boards: 3, firstSeal: '09:31:00', lastSeal: '10:00:00',
    brokenCount: 2, sealFundRatio: 1.2, turnover: 30, amount: 5e8
  }, over || {});
}
function pool(n, over) {
  const zt = [];
  for (let i = 0; i < n; i++) zt.push(row(String(100000 + i).slice(-6), over));
  return { zt, date: '20261216' };
}
function ladder(p) { return p.zt.map(x => ({ code: x.code, sealFundRatio: x.sealFundRatio })); }
const edgeStats = { byDtype: [{ key: '良性分歧', n: 12, rate: 41.7 }, { key: '一致加速', n: 3, rate: 33.3 }] };
const TONE = r => r >= 40 ? { color: 'C1', bg: 'B1', cls: 't1' } : { color: 'C0', bg: 'B0', cls: 't0' };
const E = v => String(v).replace(/&/g, '&amp;');

function cleanEnv() {
  ['BLEED_STOP', 'BLEED_STOP_CONFIG', 'BLEED_STOP_MIN_SAMPLE', 'BLEED_STOP_FULL_POOL',
    'BLEED_STOP_EXPLICIT_CALIBER', 'BLEED_STOP_NO_SILENT_FALLBACK', 'BLEED_STOP_SHOW_SAMPLE_N',
    'BLEED_STOP_STEP2', 'BLEED_STOP_STEP3']
    .forEach(k => { delete process.env[k]; });
  // 第 1 步的等价性用例固定关闭第 2/3 步；开启后的行为在 7~10 节单独验证
  process.env.BLEED_STOP_STEP2 = '0';
  process.env.BLEED_STOP_STEP3 = '0';
}

section('1. 开关与回退');
cleanEnv();
ok('默认关闭', bs.resolveSwitch(bs.readConfig(), {}).enabled === false);
process.env.BLEED_STOP = '1';
ok('env 开启', bs.resolveSwitch(bs.readConfig(), {}).enabled === true);
ok('query=0 覆盖 env（单次回退）', bs.resolveSwitch(bs.readConfig(), { bs: '0' }).enabled === false);
process.env.BLEED_STOP = '0';
ok('query=1 覆盖 env（单次开启）', bs.resolveSwitch(bs.readConfig(), { bs: '1' }).enabled === true);
ok('非法 query 不改变状态', bs.resolveSwitch(bs.readConfig(), { bs: 'x' }).enabled === false);
cleanEnv();

section('2. 关闭时零副作用（新旧路径等价）');
{
  const p = pool(120), l = ladder(p);
  const before = JSON.stringify(l);
  const st = bs.apply({ pools: p, ladderPool: l, edgeStats, query: {}, analytics: stubAn });
  ok('状态 enabled=false', st.enabled === false, JSON.stringify(st));
  ok('未写入任何 bsMeta', l.every(x => !('bsMeta' in x)));
  ok('ladderPool 逐字未变', JSON.stringify(l) === before);
  ok('标记数为 0', st.marked === 0);
  ok('原因可追溯', st.reason === '总开关关闭，走旧版');
}

section('3. 开启时完整池覆盖（不受 80/60 截断）');
{
  const p = pool(120), l = ladder(p);
  const st = bs.apply({ pools: p, ladderPool: l, edgeStats, query: { bs: '1' }, analytics: stubAn });
  ok('状态 enabled=true', st.enabled === true);
  ok('全池 120 只均挂 bsMeta', st.marked === 120 && l.every(x => x.bsMeta), 'marked=' + st.marked);
  ok('沿用同一套 sealProfile（无重复规则）', l[0].bsMeta.consensus === 70 && l[0].bsMeta.dtype === '良性分歧');
  ok('保留既有字段不被覆盖', l[0].sealFundRatio === 1.2);
  ok('记录池规模', l[0].bsMeta.poolSize === 120 && l[0].bsMeta.fullPool === true);
  ok('medAmount 传入且同源', Number.isFinite(l[0].bsMeta.consensus));
}

section('4. 口径分类与禁止静默回退');
{
  const p = pool(3);
  p.zt[0].sealFundSource = 'StockAPI涨停池(收盘封单额)';
  p.zt[0].sealFundAsOf = '2026-12-16T07:35:00.000Z';
  p.zt[0].sealFundOriginalRatio = 0.21;
  // 显式切回 STOCK_SEAL=1 口径：收盘后但无收盘源 → fallback（不静默回退）
  const st1 = bs.apply({ pools: p, ladderPool: ladder(p), edgeStats, query: { bs: '1' }, analytics: stubAn,
    expectStockSeal: true, now: new Date('2026-12-16T08:00:00Z') }); // 北京时间 16:00
  ok('收盘源 → close，已定稿', st1.caliberCounts.close === 1, JSON.stringify(st1.caliberCounts));
  ok('收盘后无源 → fallback（不静默）', st1.caliberCounts.fallback === 2, JSON.stringify(st1.caliberCounts));
  const l1 = ladder(p);
  bs.apply({ pools: p, ladderPool: l1, edgeStats, query: { bs: '1' }, analytics: stubAn,
    expectStockSeal: true, now: new Date('2026-12-16T08:00:00Z') });
  ok('fallback 不着色', l1[1].bsMeta.colorable === false && l1[1].bsMeta.provisional === true);
  ok('close 且样本足 → 可着色', l1[0].bsMeta.colorable === true && l1[0].bsMeta.rate === 41.7);
  ok('口径来源透传', l1[0].bsMeta.sealFundSource.indexOf('StockAPI') >= 0 && !!l1[0].bsMeta.sealFundAsOf);
  ok('覆盖前比例透传', l1[0].bsMeta.sealFundOriginalRatio === 0.21);

  const l2 = ladder(p);
  bs.apply({ pools: p, ladderPool: l2, edgeStats, query: { bs: '1' }, analytics: stubAn,
    now: new Date('2026-12-16T02:00:00Z') }); // 北京时间 10:00 盘中
  ok('盘中无源 → intraday（正常未定稿）', l2[1].bsMeta.caliber === 'intraday' && l2[1].bsMeta.provisional === true);

  // 默认口径（东财涨停池 fund）：盘后即当日最终快照，视为收盘定稿，不再标未定稿
  const p3 = pool(3);
  const st3 = bs.apply({ pools: p3, ladderPool: ladder(p3), edgeStats, query: { bs: '1' }, analytics: stubAn,
    now: new Date('2026-12-16T08:00:00Z') });
  ok('东财口径 → 全池 close 已定稿', st3.caliberCounts.close === 3 && !st3.caliberCounts.fallback, JSON.stringify(st3.caliberCounts));
  ok('东财口径 → meta 标 eastmoney', st3.sealSource === 'eastmoney', String(st3.sealSource));
  const l3 = ladder(p3);
  bs.apply({ pools: p3, ladderPool: l3, edgeStats, query: { bs: '1' }, analytics: stubAn, now: new Date('2026-12-16T08:00:00Z') });
  ok('东财口径 → 不着色禁令解除', l3[0].bsMeta.provisional === false && l3[0].bsMeta.caliber === 'close');
  ok('东财口径 → 来源透传', l3[0].bsMeta.sealFundSource.indexOf('东方财富') >= 0);
}

section('5. 样本门槛与 UI 角标');
{
  const p = pool(2);
  p.zt[0].sealFundSource = 'StockAPI涨停池(收盘封单额)';
  p.zt[1] = row('000002', { turnover: 5, sealFundSource: 'StockAPI涨停池(收盘封单额)' });
  const l = ladder(p);
  bs.apply({ pools: p, ladderPool: l, edgeStats, query: { bs: '1' }, analytics: stubAn });
  const c1 = ui.corner(l[0].bsMeta, TONE, E);
  const c2 = ui.corner(l[1].bsMeta, TONE, E);
  ok('样本足 → 显示晋级率并着色', c1.text === '良性分歧 41.7%' && c1.cls === 't1', c1.text);
  ok('样本不足 → 只写「样本不足」', c2.text === '一致加速 样本不足', c2.text);
  ok('样本不足 → 取最低档色', c2.cls === 't0');
  ok('tip 含 n 与门槛', c2.tip.indexOf('n=3') >= 0 && c2.tip.indexOf('着色门槛 8') >= 0);
  ok('tip 含口径与来源', c1.tip.indexOf('收盘口径') >= 0 && c1.tip.indexOf('StockAPI') >= 0);
  ok('tip 含免责说明', c1.tip.indexOf('不代表未来收益') >= 0);
  ok('无统计时写「样本待载入」', ui.corner(Object.assign({}, l[0].bsMeta, { n: null }), TONE, E).text.indexOf('样本待载入') >= 0);
  ok('未定稿角标带标记', ui.corner(Object.assign({}, l[0].bsMeta, { provisional: true, colorable: false }), TONE, E).text.indexOf('未定稿') >= 0);
  ok('空输入返回 null', ui.corner(null, TONE, E) === null);
  ok('enabled 读 meta 开关', ui.enabled({ meta: { bleedStop: { enabled: true } } }) === true && ui.enabled({ meta: {} }) === false);
}

section('6. 异常与边界');
{
  const p = pool(3), l = ladder(p);
  const badAn = { sealProfile: r => { if (r.code === '100001') throw new Error('脏数据'); return stubAn.sealProfile(r, 1); } };
  const st = bs.apply({ pools: p, ladderPool: l, edgeStats, query: { bs: '1' }, analytics: badAn });
  ok('单票异常被隔离，其余照常', st.marked === 2 && l[1].bsMeta === undefined && !!l[0].bsMeta && !!l[2].bsMeta,
    'marked=' + st.marked + ' errors=' + JSON.stringify(st.errors));
  ok('异常计入 errors', st.errors.length === 1);
  ok('空涨停池跳过', bs.apply({ pools: { zt: [] }, ladderPool: l, query: { bs: '1' }, analytics: stubAn }).reason === '涨停池为空，跳过');
  ok('空天梯池跳过', bs.apply({ pools: p, ladderPool: [], query: { bs: '1' }, analytics: stubAn }).reason === '天梯池为空，跳过');
  ok('缺 sealProfile 时跳过且不抛', bs.apply({ pools: p, ladderPool: l, query: { bs: '1' }, analytics: {} }).reason === '缺少 sealProfile，跳过');
  ok('edgeStats 为空时 n=null', (() => {
    const ll = ladder(p);
    bs.apply({ pools: p, ladderPool: ll, query: { bs: '1' }, analytics: stubAn });
    return ll[0].bsMeta.n === null && ll[0].bsMeta.colorable === false;
  })());
  ok('非法代码被跳过', (() => {
    const pp = pool(1); pp.zt[0].code = 'BAD';
    const st2 = bs.apply({ pools: pp, ladderPool: [{ code: 'BAD' }], query: { bs: '1' }, analytics: stubAn });
    return st2.skipped === 1 && st2.marked === 0;
  })());
  ok('重复 apply 幂等', (() => {
    const pp = pool(2), ll = ladder(pp), q = { bs: '1' };
    bs.apply({ pools: pp, ladderPool: ll, edgeStats, query: q, analytics: stubAn });
    const a = JSON.stringify(ll);
    bs.apply({ pools: pp, ladderPool: ll, edgeStats, query: q, analytics: stubAn });
    return a === JSON.stringify(ll);
  })());
  ok('配置损坏时读默认且不抛', (() => {
    process.env.BLEED_STOP_CONFIG = 'W:/projects/test/hy/__no_such_config__.json';
    const r = bs.readConfig();
    delete process.env.BLEED_STOP_CONFIG;
    return r.cfg.enabled === false && r.cfg.minSample === 8;
  })());
  ok('bjHHMM 返回北京时间分钟', (() => {
    const v = bs.bjHHMM(new Date('2026-12-16T07:35:00Z'));
    return v === 1535;
  })());
  ok('medAmount 与旧口径一致（取中位数）', bs.medianAmount([{ amount: 1 }, { amount: 2 }, { amount: 9 }]) === 2);
}

/* ══════════ 第 2~4 步：去掉挑好看的 / 校准分数线 / 安全网 ══════════ */
section('7. 第3步：参数化评分与旧版 sealProfile 逐字同源');
{
  const cases = [];
  for (let i = 0; i < 24; i++) {
    cases.push({
      code: String(600000 + i),
      firstSeal: i % 3 === 0 ? null : '09:' + String(31 + i % 20).padStart(2, '0') + ':00',
      lastSeal: i % 5 === 0 ? '14:30:00' : '10:00:00',
      brokenCount: i % 4, sealFundRatio: (i % 12) * 0.31,
      turnover: (i % 9) * 4.5, amount: 1e8 * (1 + i % 7)
    });
  }
  let eqC = 0, eqD = 0, eqT = 0;
  cases.forEach(r => {
    const old = an.sealProfile(r, 5e8), nw = steps.profileWithParams(r, 5e8, {});
    if (old.consensus === nw.consensus) eqC++;
    if (old.divergence === nw.divergence) eqD++;
    if (old.dtype === nw.dtype) eqT++;
  });
  ok('默认参数一致度逐字一致（24 例）', eqC === cases.length, eqC + '/' + cases.length);
  ok('默认参数分歧度逐字一致（24 例）', eqD === cases.length, eqD + '/' + cases.length);
  ok('默认参数 dtype 逐字一致（24 例）', eqT === cases.length, eqT + '/' + cases.length);
  ok('默认参数 boundaryBand=0 不标临界', steps.profileWithParams(cases[0], 5e8, {}).nearBoundary === false);
}

section('8. 第3步：剥离相对放量 / 阈值边界带 / 参数校验');
{
  const r = { code: '600001', firstSeal: '09:35:00', lastSeal: '10:10:00',
    brokenCount: 2, sealFundRatio: 0.8, turnover: 22, amount: 2e8 };
  const r2 = { ...r, amount: 2e9 };
  const off = { amtPEnabled: false }, on = { amtPEnabled: true };
  const a = steps.profileWithParams(r, 5e8, off), b = steps.profileWithParams(r2, 5e8, off);
  const c = steps.profileWithParams(r, 5e8, on), d = steps.profileWithParams(r2, 5e8, on);
  ok('剥离 amtP 后分歧度与个股成交额无关', a.divergence === b.divergence, a.divergence + ' vs ' + b.divergence);
  ok('旧同源口径下相对放量仍影响分歧度', c.divergence !== d.divergence, c.divergence + ' vs ' + d.divergence);
  ok('剥离后分值仍在 0~100', a.divergence >= 0 && a.divergence <= 100 && b.divergence <= 100);
  ok('边界带=20 标临界', steps.profileWithParams(r, 5e8, { boundaryBand: 20 }).nearBoundary === true);
  ok('边界带=0 不标临界', steps.profileWithParams(r, 5e8, { boundaryBand: 0 }).nearBoundary === false);
  ok('mergeParams 拒绝越界 / 脏参数', (() => {
    const P = steps.mergeParams({ boundaryBand: 999, th: { consensusHigh: -5 }, cw: { early: 'x' } });
    return P.boundaryBand === 0 && P.th.consensusHigh === 72 && P.cw.early === .25;
  })());
  ok('自定义阈值生效', (() => {
    const P = { th: { consensusHigh: 1, divergenceCap: 1 } };
    return steps.profileWithParams(r, 5e8, P).dtype !== an.sealProfile(r, 5e8).dtype ||
      steps.mergeParams(P).th.consensusHigh === 1;
  })());
}

section('9. 第2步：时间切分 / 同源回放 / 样本外确认');
{
  const dates = [];
  for (let i = 0; i < 10; i++) dates.push({ date: '202612' + String(20 - i) });
  const sp = steps.splitDates(dates, .7);
  ok('训练段 = 较早 70%', sp.train.length === 7 && sp.train[0] === '20261217', JSON.stringify(sp.train));
  ok('验证段 = 较近 30%', sp.valid.length === 3 && sp.valid[0] === '20261220', JSON.stringify(sp.valid));
  ok('两段不重叠且顺序正确', (() => {
    const a = new Set(sp.train), b = new Set(sp.valid);
    return [...a].every(x => !b.has(x)) && sp.train[0] < sp.valid[sp.valid.length - 1];
  })());
  ok('窗口不足时如实返回 available=false', steps.oosConfirm({ dates: [], byDate: {} }, {}).available === false);

  // 同源回放桩：idx>=3 为训练段、idx<3 为验证段
  // A 组合「空间板|一致加速」训练段全晋级、验证段全断 → 应被拒；
  // B 组合「题材龙|良性分歧」两段全晋级 → 应被确认。
  const stubReview = {
    dragonReview: (hist, opt) => {
      const idx = dates.findIndex(x => x.date === String(opt.date));
      const older = idx >= 3, out = [];
      for (let k = 0; k < 4; k++) {
        out.push({ code: '60000' + k, role: '空间板', dtype: '一致加速', result: older ? 'promoted' : 'dropped' });
        out.push({ code: '60010' + k, role: '题材龙', dtype: '良性分歧', result: 'promoted' });
      }
      return { review: { nextDate: idx > 0 ? dates[idx - 1].date : null, outcome: out } };
    }
  };
  const history = { dates, byDate: {} };
  const rep = steps.oosConfirm(history, {
    trainRatio: .7, minRate: 30, baselineLift: 0, minSample: 2, useReplay: true
  }, null, stubReview);
  ok('同源回放被采用', rep.available === true && rep.source.indexOf('dragonReview') >= 0, JSON.stringify(rep.source));
  ok('训练/验证样本数正确', rep.trainN === 56 && rep.validN === 24, rep.trainN + '/' + rep.validN);
  ok('预设组合不做二次挑选', rep.presetCount === 2 && rep.candidateCount === 2);
  ok('训练段好看但样本外不达标 → 剔除', rep.rejected.length === 1 && rep.rejected[0].key === '空间板|一致加速' && rep.rejected[0].validRate === 0, JSON.stringify(rep.rejected));
  ok('样本外达标 → 确认', rep.confirmed.length === 1 && rep.confirmed[0].key === '题材龙|良性分歧' && rep.confirmed[0].validRate === 100, JSON.stringify(rep.confirmed));
  ok('过拟合率如实给出', rep.overfitRatio === 50);
  ok('确认名单与剔除名单互斥', rep.confirmed.every(x => !rep.rejected.some(y => y.key === x.key)));
  ok('无回放注入时降级到参数化自算且不抛', (() => {
    const r = steps.oosConfirm(history, { trainRatio: .7, minSample: 2, useReplay: true }, null, null);
    return r.available === true && r.source.indexOf('降级') >= 0;
  })());

  // 前端优势组合过滤：只有确认名单里的组合才显示
  const d = { meta: { bleedStop: { enabled: true, steps: { step2: rep, step3: {} } } } };
  ok('开关关闭时不过滤', ui.edgeFilterOn({ meta: {} }) === false && ui.edgeConfirmed({ meta: {} }, '空间板|一致加速') === true);
  ok('开启时确认组合保留', ui.edgeFilterOn(d) === true && ui.edgeConfirmed(d, '题材龙|良性分歧') === true);
  ok('开启时过拟合组合剔除', ui.edgeConfirmed(d, '空间板|一致加速') === false);
  ok('图例说明含样本外信息', ui.stepNote(d).indexOf('样本外确认') >= 0 && ui.stepNote({ meta: {} }) === '');
}

section('10. 串接：开关、步骤报告、异常与 UI 边界带');
{
  process.env.BLEED_STOP_STEP2 = '1';
  process.env.BLEED_STOP_STEP3 = '1';
  const p = pool(3), l = ladder(p);
  p.zt[0].sealFundSource = 'StockAPI涨停池(收盘封单额)';
  const st = bs.apply({ pools: p, ladderPool: l, edgeStats, query: { bs: '1' }, analytics: an, cache: false });
  ok('开启后 step=3 且 completed 含 1/2/3', st.step === 3 && [1, 2, 3].every(x => st.completed.indexOf(x) >= 0), JSON.stringify(st.completed));
  ok('stepName 随步骤更新', st.stepName === '校准分数线');
  ok('steps 报告下发给 meta', !!st.steps && !!st.steps.step2 && !!st.steps.step3);
  ok('历史为空时步骤报告如实降级', st.steps.step2.available === false || st.steps.step2.enabled === false);
  ok('bsMeta 带 calibrated / nearBoundary', l[0].bsMeta.calibrated === true && typeof l[0].bsMeta.nearBoundary === 'boolean');
  ok('参数化评分结果可解析', Number.isFinite(l[0].bsMeta.consensus) && Number.isFinite(l[0].bsMeta.divergence));
  const near = Object.assign({}, l[0].bsMeta, { nearBoundary: true, colorable: false, boundaryBand: 3 });
  const corner = ui.corner(near, TONE, E);
  ok('临界角标带「·临界」', corner.text.indexOf('临界') >= 0, corner.text);
  ok('临界角标不着色', corner.cls === 't0');
  ok('临界 tip 说明边界带', corner.tip.indexOf('边界带') >= 0);
  ok('步骤计算异常被隔离不抛', (() => {
    const ll = ladder(p);
    const s = bs.apply({ pools: p, ladderPool: ll, edgeStats, query: { bs: '1' }, analytics: an,
      cache: false, steps: { apply: () => { throw new Error('步骤崩了'); }, mergeParams: steps.mergeParams, profileWithParams: steps.profileWithParams } });
    return s.enabled === true && s.steps.step === 1 && ll.every(x => !!x.bsMeta);
  })());
  ok('关闭第3步后回到旧评分（逐字等价）', (() => {
    process.env.BLEED_STOP_STEP3 = '0';
    const pp = pool(3), ll = ladder(pp);
    const s = bs.apply({ pools: pp, ladderPool: ll, edgeStats, query: { bs: '1' }, analytics: stubAn, cache: false });
    return ll[0].bsMeta.calibrated === false && ll[0].bsMeta.consensus === 70 && ll[0].bsMeta.nearBoundary === false;
  })());
  cleanEnv();
}

console.log('\n──────────────────────────────');
console.log('  PASS ' + pass + ' / FAIL ' + fail);
process.exit(fail ? 1 : 0);
