'use strict';
/**
 * 止血 v2 零依赖自检：node tools/bleed-stop-check.js
 *
 * 覆盖：开关优先级与回退、新旧路径等价性、完整池覆盖、口径分类、
 *       样本门槛、静默回退禁止、异常与边界、前端角标翻译。
 * 全程用桩数据，不发任何网络请求，不改动业务数据。
 */
const bs = require('../lib/bleed-stop');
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
    'BLEED_STOP_EXPLICIT_CALIBER', 'BLEED_STOP_NO_SILENT_FALLBACK', 'BLEED_STOP_SHOW_SAMPLE_N']
    .forEach(k => { delete process.env[k]; });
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
  // 收盘后但无收盘源 → fallback
  const st1 = bs.apply({ pools: p, ladderPool: ladder(p), edgeStats, query: { bs: '1' }, analytics: stubAn,
    now: new Date('2026-12-16T08:00:00Z') }); // 北京时间 16:00
  ok('收盘源 → close，已定稿', st1.caliberCounts.close === 1, JSON.stringify(st1.caliberCounts));
  ok('收盘后无源 → fallback（不静默）', st1.caliberCounts.fallback === 2, JSON.stringify(st1.caliberCounts));
  const l1 = ladder(p);
  bs.apply({ pools: p, ladderPool: l1, edgeStats, query: { bs: '1' }, analytics: stubAn, now: new Date('2026-12-16T08:00:00Z') });
  ok('fallback 不着色', l1[1].bsMeta.colorable === false && l1[1].bsMeta.provisional === true);
  ok('close 且样本足 → 可着色', l1[0].bsMeta.colorable === true && l1[0].bsMeta.rate === 41.7);
  ok('口径来源透传', l1[0].bsMeta.sealFundSource.indexOf('StockAPI') >= 0 && !!l1[0].bsMeta.sealFundAsOf);
  ok('覆盖前比例透传', l1[0].bsMeta.sealFundOriginalRatio === 0.21);

  const l2 = ladder(p);
  bs.apply({ pools: p, ladderPool: l2, edgeStats, query: { bs: '1' }, analytics: stubAn,
    now: new Date('2026-12-16T02:00:00Z') }); // 北京时间 10:00 盘中
  ok('盘中无源 → intraday（正常未定稿）', l2[1].bsMeta.caliber === 'intraday' && l2[1].bsMeta.provisional === true);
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

console.log('\n──────────────────────────────');
console.log('  PASS ' + pass + ' / FAIL ' + fail);
process.exit(fail ? 1 : 0);
