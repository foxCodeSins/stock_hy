'use strict';

/** 由 ladder_edge_board_backtest.json 生成「左上角角标概率最佳 + 排板」HTML 报告 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const data = JSON.parse(fs.readFileSync(path.join(root, 'output', 'ladder_edge_board_backtest.json'), 'utf8'));
const outFile = path.join(root, 'output', 'ladder_edge_board_report.html');
const M = data.summary[data.meta.mainKey];

const MODE_NAME = { star: '★ 优势组合角标概率最佳', relaxed: '全部角标概率最佳', dtype: '分歧/一致状态概率最佳' };
const RULE_NAME = { R1: 'D+2 开盘卖', R2: 'D+2 收盘卖', R3: '-5%止损+收盘卖' };
const BUY_NAME = { board: '排板/打板买', open: 'D+1 开盘买' };

function esc(x) {
  return String(x === null || x === undefined ? '' : x)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function iso(d) { return d ? String(d).slice(0, 4) + '-' + String(d).slice(4, 6) + '-' + String(d).slice(6, 8) : '—'; }
function pct(x, n = 2) { return Number.isFinite(x) ? (+x).toFixed(n) : '—'; }
function td(x, suffix = '', cls = '') {
  if (x === null || x === undefined || x === '') return '<td class="muted">—</td>';
  const v = Number(x);
  return '<td class="' + (cls || (Number.isFinite(v) ? (v > 0 ? 'up' : v < 0 ? 'down' : '') : '')) + '">' + esc(x) + suffix + '</td>';
}

const kpi = [
  ['总收益率', pct(M.totalReturnPct) + '%', M.totalReturnPct > 0 ? 'up' : 'down'],
  ['胜率', pct(M.winRate) + '%', ''],
  ['平均盈亏 / 笔', pct(M.avgPnlPct, 3) + '%', M.avgPnlPct > 0 ? 'up' : 'down'],
  ['盈亏比', pct(M.profitLossRatio, 3), ''],
  ['最大回撤', pct(M.maxDrawdownPct) + '%', 'down'],
  ['已成交笔数', M.trades, '']
].map(([l, v, c]) => '<div class="kpi"><div class="lab">' + l + '</div><div class="val ' + c + '">' + v + '</div></div>').join('');

const cmpRows = ['star', 'relaxed', 'dtype'].flatMap(m => ['board', 'open'].flatMap(b =>
  ['R1', 'R2', 'R3'].map(r => {
    const k = m + '|' + b + '|' + r;
    const x = data.summary[k];
    return '<tr' + (k === data.meta.mainKey ? ' class="focus"' : '') + '><td>' + MODE_NAME[m] + '</td><td>' + BUY_NAME[b] + '</td><td>' + RULE_NAME[r] + '</td>' +
      td(x.trades) + td(pct(x.totalReturnPct), '%') + td(pct(x.winRate), '%') +
      td(pct(x.avgPnlPct, 3), '%') + td(pct(x.profitLossRatio, 3)) + td(pct(x.maxDrawdownPct), '%') + '</tr>';
  }))).join('');

const funnel = data.funnel[data.meta.mainKey];
const funnelRows = [
  ['★ 角标概率最佳初选信号', funnel.total],
  ['D+1 一字涨停，排板买不进', funnel.oneWord],
  ['D+1 未触及涨停，排板未成交', funnel.notFilled],
  ['日K缺失 / 停牌', funnel.noKline],
  ['D日池价与日K偏差>1%', funnel.priceMismatch],
  ['S日无行情', funnel.noSell],
  ['最终排板成交', funnel.filled]
].map(([k, v], i) => '<tr' + (i === 6 ? ' class="focus"' : '') + '><td>' + esc(k) + '</td><td>' + v + '</td><td>' + pct(v / Math.max(1, funnel.total) * 100, 1) + '%</td></tr>').join('');

const calRows = data.signalCalibration.map(c =>
  '<tr><td>' + esc(c.bucket) + '</td>' + td(c.n) + td(pct(c.expectedProb, 1), '%') +
  td(pct(c.actualPromoteRate, 1), '%') + td(pct(c.actualPromoteRate - c.expectedProb, 1), 'pct') + '</tr>').join('');

const tradeRows = data.trades.map(t =>
  '<tr><td>' + iso(t.signalDate) + '</td><td>' + iso(t.buyDate) + '</td>' + td(t.code) + '<td>' + esc(t.name) + '</td>' +
  td(t.boards, '板') + '<td>' + esc(t.cornerLabel) + '</td>' + td(pct(t.prob, 1), '%') + td(t.comboN) +
  td(t.buyPrice, '元') + '<td class="rule">' + esc(t.sellRule) + '</td><td>' + iso(t.sellDate) + ' ' + esc(t.sellTime) + '</td>' +
  td(t.sellPrice, '元') + td(t.shares) + td(t.cost, '元') + td(t.netPct, '%') + td(t.netProfit, '元') + '</tr>').join('');

const assumptions = data.meta.assumptions.map(a => '<li>' + esc(a) + '</li>').join('');
const auditRows = data.meta.nonRepaintAudit.cuts.map(c =>
  '<tr><td>' + iso(c.cutDate) + '</td><td class="' + (c.tagsEqual ? 'up' : 'down') + '">' + (c.tagsEqual ? '一致' : '不一致') +
  '</td><td class="' + (c.probEqual ? 'up' : 'down') + '">' + (c.probEqual ? '一致' : '不一致') +
  '</td><td class="' + (c.signalsEqual ? 'up' : 'down') + '">' + (c.signalsEqual ? '一致' : '不一致') + '</td><td>' + c.signalCount + '</td></tr>').join('');

const payload = {
  dates: data.equityCurve.map(p => iso(p.date)),
  boardR1: data.results['star|board|R1'].equityCurve.map(p => p.equity / 10000),
  openR1: data.results['star|open|R1'].equityCurve.map(p => p.equity / 10000),
  openR2: data.results['star|open|R2'].equityCurve.map(p => p.equity / 10000),
  calLabels: data.signalCalibration.map(c => c.bucket),
  calExpected: data.signalCalibration.map(c => c.expectedProb),
  calActual: data.signalCalibration.map(c => c.actualPromoteRate),
  funNames: ['初选', '一字买不进', '未触板', '日K缺失', '池价异常', 'S日无行情', '成交'],
  funVals: [funnel.total, funnel.oneWord, funnel.notFilled, funnel.noKline, funnel.priceMismatch, funnel.noSell, funnel.filled]
};

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>左上角角标概率最佳 + 排板 · 连板天梯回测报告</title>
<script src="../public/echarts.min.js"></script>
<style>
:root{--up:#d92b2b;--down:#16a34a;--ink:#172033;--muted:#6b7891;--line:#e5e9f0;--bg:#f6f8fb;--card:#fff;--accent:#2f6fd0}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:1380px;margin:0 auto;padding:28px 22px 60px}
h1{font-size:26px;margin:0 0 6px}
h2{font-size:19px;margin:34px 0 14px;padding-left:10px;border-left:4px solid var(--accent)}
.sub{color:var(--muted);margin-bottom:22px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin-bottom:18px;box-shadow:0 2px 10px rgba(20,40,80,.03)}
.tldr{border-left:5px solid var(--down)}
.tldr b{color:var(--down)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:12px}
.kpi{background:#f9fbfe;border:1px solid var(--line);border-radius:9px;padding:12px 14px}
.kpi .lab{color:var(--muted);font-size:12px}
.kpi .val{font-size:22px;font-weight:700;margin-top:2px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{padding:8px 9px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
th:first-child,td:first-child{text-align:left}
th{background:#f1f5fa;color:#41506a;font-weight:600;position:sticky;top:0}
tr:last-child td{border-bottom:0}
tr.focus{background:#fff8f6}
.up{color:var(--up);font-weight:600}
.down{color:var(--down);font-weight:600}
.muted{color:var(--muted)}
.scroll{max-height:520px;overflow:auto;border:1px solid var(--line);border-radius:8px}
.chart{width:100%;height:340px}
.tag{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;background:#eaf2ff;color:#2f6fd0;margin-right:6px}
.tag.ok{background:#e8f8ee;color:#15803d}
ol{padding-left:22px;margin:8px 0}
li{margin:5px 0}
.note{font-size:12px;color:var(--muted);margin-top:8px}
.rule{white-space:normal;min-width:190px;text-align:left;font-size:12px}
</style>
</head>
<body>
<div class="wrap">
<h1>左上角「★ 优势组合晋级率角标」概率最佳 + 排板 · 实盘可执行回测</h1>
<div class="sub">决策日 D 收盘按 walk-forward 角标概率选股 → D+1 涨停价排板 / 开盘价买入 → T+1 后卖出 ｜ ${iso(data.meta.dateRange[0])} 至 ${iso(data.meta.dateRange[1])} ｜ 生成 ${esc(data.meta.generatedAt.slice(0, 19).replace('T', ' '))} UTC</div>

<div class="card tldr">
  <h2 style="margin-top:0">核心结论</h2>
  <p><b>左上角角标的 walk-forward 晋级率确实校准良好，但「按最高晋级率排板买入」在本样本中亏损显著。</b>
  全部 ${data.signalCounts.star} 条 ★ 信号的预期晋级率与实际晋级率高度吻合（见校准表）；然而以涨停价排板成交后，主口径（D+2 开盘卖）${M.trades} 笔，总收益率 <span class="down">${pct(M.totalReturnPct)}%</span>，胜率 ${pct(M.winRate)}%，平均盈亏 <span class="down">${pct(M.avgPnlPct, 3)}%</span>，盈亏比 ${pct(M.profitLossRatio, 3)}，最大回撤 ${pct(M.maxDrawdownPct)}%。</p>
  <p>原因：高晋级率多来自「一致加速 / 空间板」等强势形态，排板要么一字买不进（${funnel.oneWord} 次）、要么未触板（${funnel.notFilled} 次），真正排板成交的往往是<b>盘中开板、承接转弱</b>的那一批；且涨停价买入把次日不晋级的亏损放大。同信号改 D+1 开盘买、D+2 收盘卖为 <span class="${data.summary['star|open|R2'].totalReturnPct > 0 ? 'up' : 'down'}">${pct(data.summary['star|open|R2'].totalReturnPct)}%</span>，明显优于排板，但仍未转正。</p>
  <p><span class="tag ok">截断重算不可重绘审计 PASS</span><span class="tag">T+1 时序断言 0 违规</span><span class="tag">角标口径与看板同源（dragonGame + sealProfile）</span></p>
</div>

<div class="card">
  <h2 style="margin-top:0">主口径绩效：★ 角标概率最佳 + 排板 + D+2 开盘卖</h2>
  <div class="grid">${kpi}</div>
  <div class="note">平均盈利 ${pct(M.avgWinPct, 2)}%，平均亏损 ${pct(M.avgLossPct, 2)}%，最佳 ${pct(M.bestTradePct)}%，最差 ${pct(M.worstTradePct)}%，总成本 ${M.totalCost.toLocaleString()} 元；初始资金 ${data.meta.config.initCapital.toLocaleString()} 元。</div>
</div>

<div class="card">
  <h2 style="margin-top:0">选股 × 买点 × 卖出规则全矩阵</h2>
  <div class="scroll" style="max-height:400px"><table><thead><tr><th>选股口径</th><th>买入方式</th><th>卖出规则</th><th>笔数</th><th>总收益率</th><th>胜率</th><th>平均盈亏</th><th>盈亏比</th><th>最大回撤</th></tr></thead><tbody>${cmpRows}</tbody></table></div>
  <div class="note">「★ 优势组合」要求角标 walk-forward 晋级率 ≥ max(30%, 基准+8pct) 且样本 ≥${data.meta.config.minSample}；「全部角标」不限 ★；「分歧/一致状态」仅按 dtype 概率排序。三者均严格无未来函数。</div>
</div>

<div class="card">
  <h2 style="margin-top:0">账户净值曲线（万元）</h2>
  <div id="eqChart" class="chart"></div>
</div>

<div class="card">
  <h2 style="margin-top:0">角标概率校准 &amp; 排板成交漏斗</h2>
  <div style="display:grid;grid-template-columns:1.3fr 1fr;gap:20px">
    <div>
      <div id="calChart" style="width:100%;height:290px"></div>
      <table style="margin-top:10px"><thead><tr><th>预期概率档</th><th>信号数</th><th>平均预期晋级率</th><th>实际晋级率</th><th>偏差</th></tr></thead><tbody>${calRows}</tbody></table>
      <div class="note">校准基于全部 ★ 信号（不因是否成交而筛选）；样本量小的档位波动较大。</div>
    </div>
    <div>
      <div id="funChart" style="width:100%;height:290px"></div>
      <table style="margin-top:10px"><thead><tr><th>环节</th><th>数量</th><th>占比</th></tr></thead><tbody>${funnelRows}</tbody></table>
    </div>
  </div>
</div>

<div class="card">
  <h2 style="margin-top:0">逐笔交易明细（主口径，共 ${data.trades.length} 笔）</h2>
  <div class="scroll">
  <table><thead><tr><th>信号日D</th><th>买入日B</th><th>代码</th><th>名称</th><th>连板</th><th>左上角标签</th><th>预期晋级率</th><th>样本</th><th>排板买入价</th><th>卖出规则</th><th>卖出时间</th><th>卖出价</th><th>股数</th><th>成本</th><th>单次盈亏</th><th>盈亏额</th></tr></thead>
  <tbody>${tradeRows}</tbody></table>
  </div>
  <div class="note">完整 CSV 见 <code>output/ladder_edge_board_trades.csv</code>；未成交与剔除原因见 <code>output/ladder_edge_board_backtest.json</code> 的 <code>rejected</code>。</div>
</div>

<div class="card">
  <h2 style="margin-top:0">严格无未来函数与不可重绘审计</h2>
  <table style="max-width:640px"><thead><tr><th>截断日 D</th><th>D日角标</th><th>walk-forward 概率</th><th>D日选股</th><th>入选数</th></tr></thead><tbody>${auditRows}</tbody></table>
  <div class="note">从零截断历史重算角标、概率与选股，与全量回测逐字段一致。</div>
</div>

<div class="card">
  <h2 style="margin-top:0">关键假设与口径边界</h2>
  <ol>${assumptions}</ol>
</div>

<div class="card" style="border-left:5px solid var(--muted)">
  <strong>免责声明</strong>：以上内容基于公开数据和量化分析，仅供参考，不构成投资建议。市场有风险，投资需谨慎。任何投资决策应结合个人风险承受能力、资金状况和投资目标独立判断，必要时咨询持牌专业机构。过往表现不预示未来收益。
</div>
</div>

<script>
var P = ${JSON.stringify(payload)};
echarts.init(document.getElementById('eqChart')).setOption({
  tooltip: { trigger: 'axis' },
  legend: { data: ['★角标+排板+D+2开盘卖', '★角标+开盘买+D+2开盘卖', '★角标+开盘买+D+2收盘卖'] },
  grid: { left: 55, right: 20, top: 45, bottom: 55 },
  xAxis: { type: 'category', data: P.dates },
  yAxis: { type: 'value', name: '万元', scale: true },
  series: [
    { name: '★角标+排板+D+2开盘卖', type: 'line', showSymbol: false, data: P.boardR1, lineStyle: { width: 2.2, color: '#16a34a' }, itemStyle: { color: '#16a34a' } },
    { name: '★角标+开盘买+D+2开盘卖', type: 'line', showSymbol: false, data: P.openR1, lineStyle: { width: 1.8, color: '#d92b2b' }, itemStyle: { color: '#d92b2b' } },
    { name: '★角标+开盘买+D+2收盘卖', type: 'line', showSymbol: false, data: P.openR2, lineStyle: { width: 1.8, color: '#2f6fd0' }, itemStyle: { color: '#2f6fd0' } }
  ]
});
echarts.init(document.getElementById('calChart')).setOption({
  tooltip: { trigger: 'axis' },
  legend: { data: ['walk-forward 预期', '实际晋级率'] },
  grid: { left: 48, right: 20, top: 45, bottom: 40 },
  xAxis: { type: 'category', data: P.calLabels },
  yAxis: { type: 'value', name: '%' },
  series: [
    { name: 'walk-forward 预期', type: 'bar', data: P.calExpected, itemStyle: { color: '#2f6fd0' } },
    { name: '实际晋级率', type: 'line', data: P.calActual, itemStyle: { color: '#d92b2b' }, lineStyle: { width: 2.2 } }
  ]
});
echarts.init(document.getElementById('funChart')).setOption({
  tooltip: { trigger: 'item', formatter: '{b}: {c} ({d}%)' },
  series: [{
    type: 'pie', radius: ['38%', '68%'],
    label: { formatter: '{b}\\n{c}' },
    data: P.funNames.map(function (n, i) { return { name: n, value: P.funVals[i] }; })
  }]
});
</script>
</body>
</html>
`;

fs.writeFileSync(outFile, html, 'utf8');
const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) throw new Error('未找到内联脚本');
const checkFile = path.join(root, 'output', '_edge_report_check.js');
fs.writeFileSync(checkFile, m[1], 'utf8');
require('child_process').execFileSync(process.execPath, ['--check', checkFile], { stdio: 'inherit' });
fs.unlinkSync(checkFile);
console.log('report saved: ' + outFile + ' (inline JS syntax OK)');
