'use strict';

/** 由 ladder_t1_backtest.json 生成可视化 HTML 回测报告（浅底研报风，红涨绿跌） */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const data = JSON.parse(fs.readFileSync(path.join(root, 'output', 'ladder_t1_backtest.json'), 'utf8'));
const outFile = path.join(root, 'output', 'ladder_t1_report.html');

const RULE_LABEL = { R1: 'R1 次日开盘卖出（主口径）', R2: 'R2 次日收盘卖出', R3: 'R3 止损+收盘卖出' };
const M = data.results.R1.metrics;

function esc(x) {
  return String(x === null || x === undefined ? '' : x)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function iso(d) { return d ? String(d).slice(0, 4) + '-' + String(d).slice(4, 6) + '-' + String(d).slice(6, 8) : '—'; }
function td(x, suffix = '', cls = '') {
  if (x === null || x === undefined || x === '') return '<td class="muted">—</td>';
  const n = Number(x);
  const c = cls || (Number.isFinite(n) ? (n > 0 ? 'up' : n < 0 ? 'down' : '') : '');
  return '<td class="' + c + '">' + esc(x) + suffix + '</td>';
}
function pct(x, digits = 2) { return Number.isFinite(x) ? (+x).toFixed(digits) : '—'; }

const kpi = [
  ['总收益率', pct(M.totalReturnPct) + '%', M.totalReturnPct > 0 ? 'up' : 'down'],
  ['胜率', pct(M.winRate) + '%', ''],
  ['平均盈亏 / 笔', pct(M.avgPnlPct, 3) + '%', M.avgPnlPct > 0 ? 'up' : 'down'],
  ['盈亏比', pct(M.profitLossRatio, 3), ''],
  ['最大回撤', pct(M.maxDrawdownPct) + '%', 'down'],
  ['已平仓笔数', M.trades, '']
].map(([lab, val, cls]) => '<div class="kpi"><div class="lab">' + lab + '</div><div class="val ' + cls + '">' + val + '</div></div>').join('');

const ruleRows = ['R1', 'R2', 'R3'].map(k => {
  const m = data.results[k].metrics;
  return '<tr' + (k === 'R1' ? ' class="focus"' : '') + '><td><strong>' + RULE_LABEL[k] + '</strong></td>' +
    td(m.trades) + td(pct(m.totalReturnPct), '%') + td(pct(m.winRate), '%') +
    td(pct(m.avgPnlPct, 3), '%') + td(pct(m.profitLossRatio, 3)) +
    td(pct(m.maxDrawdownPct), '%') + td(pct(m.sharpe, 3)) + td(pct(m.avgWinPct, 2), '%') +
    td(pct(m.avgLossPct, 2), '%') + td(m.totalCost, ' 元');
}).join('');

const f = data.funnel;
const funnelRows = [
  ['D 日连板梯队初选信号', f.total],
  ['B 日开盘涨停/一字（不可成交，放弃）', f.openLimitUp],
  ['B 日高开 > ' + data.meta.config.maxGap + '%（放弃接力）', f.gapTooHigh],
  ['B/S 日停牌或无行情', f.klineMissing + f.noSellData],
  ['D 日收盘价与涨停池价偏差 > 1%', f.priceMismatch],
  ['最终可成交并计入回测', f.executable]
].map(([k, v], i) => '<tr' + (i === 5 ? ' class="focus"' : '') + '><td>' + esc(k) + '</td><td>' + v + '</td><td>' +
  pct(v / Math.max(1, f.total) * 100, 1) + '%</td></tr>').join('');

const tradeRows = data.trades.map(t =>
  '<tr><td>' + iso(t.signalDate) + '</td><td>' + iso(t.buyDate) + '</td><td>' + esc(t.buyTime) + '</td>' +
  '<td>' + esc(t.code) + '</td><td>' + esc(t.name) + '</td><td>' + t.boards + '板</td><td>#' + t.rank + '</td>' +
  td(t.sealFundRatio) + td(t.gapPct, '%') + td(t.buyPrice, ' 元') +
  '<td class="rule">' + esc(t.sellRule) + '</td><td>' + iso(t.sellDate) + ' ' + esc(t.sellTime) + '</td>' +
  td(t.sellPrice, ' 元') + td(t.shares) + td(t.cost, ' 元') + td(t.netPct, '%') + td(t.netProfit, ' 元') +
  '</tr>').join('');

const boardRows = data.byBoards.map(b =>
  '<tr><td>' + b.boards + ' 板</td>' + td(b.n) + td(pct(b.winRate), '%') + td(pct(b.avgPnlPct, 3), '%') + '</tr>').join('');

const monthRows = data.monthly.map(m =>
  '<tr><td>' + esc(m.month) + '</td>' + td(m.n) + td(pct(m.winRate), '%') + td(pct(m.avgPnlPct, 3), '%') + '</tr>').join('');

const ladderRows = data.dayDecisions.slice(-12).reverse().map(d => {
  const ladder = Object.keys(d.ladder).sort((a, b) => b - a).map(b => b + '板×' + d.ladder[b]).join(' / ');
  return '<tr><td>' + iso(d.date) + '</td><td>' + d.maxBoard + ' 板</td><td>' + esc(ladder) + '</td>' +
    '<td class="' + (d.gap ? 'down' : '') + '">' + (d.gap ? '有断层' : '完整') + '</td>' +
    td(d.totalLimitUp) + td(d.picked) + '<td class="muted">' + esc(d.reason) + '</td></tr>';
}).join('');

const assumptions = data.meta.assumptions.map((a, i) => '<li>' + esc(a) + '</li>').join('');
const audit = data.meta.nonRepaintAudit;
const auditRows = audit.cuts.map(c =>
  '<tr><td>' + iso(c.cutDate) + '</td><td class="' + (c.ladderEqual ? 'up' : 'down') + '">' + (c.ladderEqual ? '一致' : '不一致') +
  '</td><td class="' + (c.signalsEqual ? 'up' : 'down') + '">' + (c.signalsEqual ? '一致' : '不一致') + '</td><td>' + c.signalCount + '</td></tr>').join('');

const chartPayload = {
  dates: data.equityCurve.map(p => iso(p.date)),
  r1: data.results.R1.equityCurve.map(p => p.equity / 10000),
  r2: data.results.R2.equityCurve.map(p => p.equity / 10000),
  r3: data.results.R3.equityCurve.map(p => p.equity / 10000),
  months: data.monthly.map(m => m.month),
  monthWin: data.monthly.map(m => m.winRate),
  monthAvg: data.monthly.map(m => m.avgPnlPct),
  funnelNames: ['初选信号', '开盘涨停放弃', '高开超限放弃', '停牌/无行情', '复权异常', '实际成交'],
  funnelVals: [f.total, f.openLimitUp, f.gapTooHigh, f.klineMissing + f.noSellData, f.priceMismatch, f.executable]
};

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>连板天梯 · T+1 次日买入实盘可执行回测报告</title>
<script src="../public/echarts.min.js"></script>
<style>
:root{--up:#d92b2b;--down:#16a34a;--ink:#172033;--muted:#6b7891;--line:#e5e9f0;--bg:#f6f8fb;--card:#fff;--accent:#2f6fd0}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:1360px;margin:0 auto;padding:28px 22px 60px}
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
ol,ul{padding-left:22px;margin:8px 0}
li{margin:5px 0}
.note{font-size:12px;color:var(--muted);margin-top:8px}
.rule{white-space:normal;min-width:190px;text-align:left;font-size:12px}
.tabs{display:flex;gap:8px;margin-bottom:10px}
.tab{border:1px solid var(--line);background:#f9fbfe;border-radius:6px;padding:5px 12px;cursor:pointer;font-size:13px}
.tab.on{background:var(--accent);color:#fff;border-color:var(--accent)}
.hide{display:none}
</style>
</head>
<body>
<div class="wrap">
<h1>连板天梯 · T+1 次日买入实盘可执行回测</h1>
<div class="sub">决策日 D 收盘生成梯队 → D+1 开盘集合竞价买入 → T+1 后卖出 ｜ 样本区间 ${iso(data.meta.dateRange[0])} 至 ${iso(data.meta.dateRange[1])} ｜ 报告生成 ${esc(data.meta.generatedAt.slice(0, 19).replace('T', ' '))} UTC</div>

<div class="card tldr">
  <h2 style="margin-top:0">核心结论</h2>
  <p><b>在严格「无未来函数 + D+1 开盘价可成交 + T+1 卖出 + 含滑点佣金印花税」约束下，本参数组（2–4 板、封单比优先、每日 Top3）并未产生正期望。</b>
  主口径 R1（次日开盘卖出）共 ${M.trades} 笔，总收益率 <span class="down">${pct(M.totalReturnPct)}%</span>，胜率 ${pct(M.winRate)}%，平均盈亏 <span class="down">${pct(M.avgPnlPct, 3)}%</span>，盈亏比 ${pct(M.profitLossRatio, 3)}，最大回撤 ${pct(M.maxDrawdownPct)}%。</p>
  <p>关键约束：${f.total} 个初选信号中，<b>${f.openLimitUp} 个（${pct(f.openLimitUp / f.total * 100, 1)}%）因 D+1 开盘即涨停无法保证成交而被剔除</b>，另有 ${f.gapTooHigh} 个高开超 ${data.meta.config.maxGap}% 放弃，最终仅 ${f.executable} 笔可执行。该「不可成交损耗」是连板接力策略实盘与理想回测差异的主要来源。</p>
  <p><span class="tag ok">不可重绘审计 PASS</span><span class="tag">因果连板数与同花顺 high_days 一致率 ${pct(data.meta.sourceValidity.causalBoardsVsThsHighDays.ratePct, 2)}%</span><span class="tag">数据源：同花顺历史涨停池（分页全量）+ 腾讯前复权日K</span></p>
</div>

<div class="card">
  <h2 style="margin-top:0">主口径 R1 绩效指标</h2>
  <div class="grid">${kpi}</div>
  <div class="note">总收益率与最大回撤基于账户日终盯市净值曲线（初始 ${data.meta.config.initCapital.toLocaleString()} 元）；胜率、平均盈亏、盈亏比基于逐笔已平仓交易扣成本后的净收益率。平均盈利 ${pct(M.avgWinPct, 2)}%，平均亏损 ${pct(M.avgLossPct, 2)}%，最佳单笔 ${pct(M.bestTradePct)}%，最差单笔 ${pct(M.worstTradePct)}%，总交易成本 ${M.totalCost.toLocaleString()} 元。</div>
</div>

<div class="card">
  <h2 style="margin-top:0">卖出规则对比（同一买入信号集）</h2>
  <table><thead><tr><th>卖出规则</th><th>笔数</th><th>总收益率</th><th>胜率</th><th>平均盈亏</th><th>盈亏比</th><th>最大回撤</th><th>夏普(年化)</th><th>平均盈利</th><th>平均亏损</th><th>总成本</th></tr></thead>
  <tbody>${ruleRows}</tbody></table>
  <div class="note">R2/R3 因持仓过夜占用资金，同一交易日可新开仓笔数少于 R1，故三者的资金周转率不同；此差异为真实的仓位约束，而非信号差异。</div>
</div>

<div class="card">
  <h2 style="margin-top:0">账户净值曲线（单位：万元）</h2>
  <div class="tabs"><button class="tab on" onclick="switchChart('chart','curves',this)">图</button><button class="tab" onclick="switchChart('chart','curveTable',this)">表</button></div>
  <div id="chart"><div id="curves" class="chart"></div><div id="curveTable" class="scroll hide"></div></div>
</div>

<div class="card">
  <h2 style="margin-top:0">可执行性漏斗 &amp; 分月表现</h2>
  <div style="display:grid;grid-template-columns:1fr 1.4fr;gap:20px">
    <div><div id="funnelChart" style="width:100%;height:300px"></div>
      <table style="margin-top:10px"><thead><tr><th>环节</th><th>数量</th><th>占比</th></tr></thead><tbody>${funnelRows}</tbody></table>
    </div>
    <div><div id="monthChart" style="width:100%;height:300px"></div>
      <table style="margin-top:10px"><thead><tr><th>月份</th><th>笔数</th><th>胜率</th><th>平均盈亏</th></tr></thead><tbody>${monthRows}</tbody></table>
    </div>
  </div>
  <div class="note">按连板高度分组：${data.byBoards.map(b => b.boards + '板 ' + b.n + '笔 / 胜率' + pct(b.winRate) + '% / 均盈' + pct(b.avgPnlPct, 2) + '%').join('；')}</div>
</div>

<div class="card">
  <h2 style="margin-top:0">逐笔交易明细（主口径 R1，共 ${data.trades.length} 笔）</h2>
  <div class="scroll">
  <table><thead><tr><th>信号日D</th><th>买入日B</th><th>买入时间</th><th>代码</th><th>名称</th><th>D日连板</th><th>梯队位次</th><th>封单比%</th><th>高开%</th><th>买入价</th><th>卖出规则</th><th>卖出时间</th><th>卖出价</th><th>股数</th><th>成本</th><th>单次盈亏</th><th>单次盈亏额</th></tr></thead>
  <tbody>${tradeRows}</tbody></table>
  </div>
  <div class="note">同一 CSV 明细另存于 <code>output/ladder_t1_trades.csv</code>；被剔除信号及其原因见 <code>output/ladder_t1_backtest.json</code> 的 <code>rejected</code> 字段。</div>
</div>

<div class="card">
  <h2 style="margin-top:0">决策日连板梯队快照（最近 12 个交易日）</h2>
  <table><thead><tr><th>交易日</th><th>最高板</th><th>连板梯队</th><th>完整性</th><th>涨停家数</th><th>入选数</th><th>梯队过滤</th></tr></thead>
  <tbody>${ladderRows}</tbody></table>
  <div class="note">梯队过滤要求最高板 ≥ ${data.meta.config.minMaxBoard} 且 2 板至最高板之间无断层；全部字段取自决策日 D 收盘快照。</div>
</div>

<div class="card">
  <h2 style="margin-top:0">严格无未来函数与不可重绘审计</h2>
  <p><span class="tag ok">T+1 时序断言 PASS</span> 每笔交易均满足 买入日 B &gt; 信号日 D、卖出日 S &gt; 买入日 B；选股与排序仅访问 D 日快照字段，买入可行性仅访问 B 日 09:25 开盘价。</p>
  <table style="max-width:640px"><thead><tr><th>截断日 D</th><th>D 日梯队</th><th>D 日选股</th><th>入选数</th></tr></thead><tbody>${auditRows}</tbody></table>
  <div class="note">审计方法：将历史数据截断至各 D 日，从零重算因果连板梯队与选股排序，与全量回测中 D 日的信号指纹逐一比对。${audit.pass ? '全部一致，信号不可重绘。' : '存在不一致。'}</div>
</div>

<div class="card">
  <h2 style="margin-top:0">关键假设与口径边界</h2>
  <ol>${assumptions}</ol>
  <div class="note">数据来源与时点：同花顺涨停池历史（date=YYYYMMDD，分页全量，近 ${data.meta.sourceValidity.emVsThs.length} 个交易日与东方财富涨停池交叉校验，交集内连续涨停样本一致率 ${(() => { const c = data.meta.sourceValidity.emVsThs; const s = c.reduce((a, x) => a + x.consecutiveSamples, 0), m = c.reduce((a, x) => a + x.boardsMatch, 0); return pct(m / Math.max(1, s) * 100, 2); })()}%）；腾讯前复权日K（异常时降级新浪不复权）。决策日截至 ${iso(data.meta.lastClosedTradeDate)} 收盘。</div>
</div>

<div class="card" style="border-left:5px solid var(--muted)">
  <strong>免责声明</strong>：以上内容基于公开数据和量化分析，仅供参考，不构成投资建议。市场有风险，投资需谨慎。任何投资决策应结合个人风险承受能力、资金状况和投资目标独立判断，必要时咨询持牌专业机构。过往表现不预示未来收益。
</div>
</div>

<script>
var DATA = ${JSON.stringify(chartPayload)};
function switchChart(boxId, showId, btn) {
  var box = document.getElementById(boxId);
  var kids = box.querySelectorAll('#curves, #curveTable');
  for (var i = 0; i < kids.length; i++) kids[i].classList.add('hide');
  document.getElementById(showId).classList.remove('hide');
  var tabs = btn.parentNode.querySelectorAll('.tab');
  for (var j = 0; j < tabs.length; j++) tabs[j].classList.remove('on');
  btn.classList.add('on');
  if (showId === 'curves') echarts.getInstanceByDom(document.getElementById('curves')).resize();
}
echarts.init(document.getElementById('curves')).setOption({
  tooltip: { trigger: 'axis' },
  legend: { data: ['R1 次日开盘卖', 'R2 次日收盘卖', 'R3 止损+收盘卖'] },
  grid: { left: 55, right: 20, top: 45, bottom: 55 },
  xAxis: { type: 'category', data: DATA.dates },
  yAxis: { type: 'value', name: '万元', scale: true },
  series: [
    { name: 'R1 次日开盘卖', type: 'line', showSymbol: false, data: DATA.r1, lineStyle: { width: 2.2, color: '#d92b2b' }, itemStyle: { color: '#d92b2b' } },
    { name: 'R2 次日收盘卖', type: 'line', showSymbol: false, data: DATA.r2, lineStyle: { width: 1.8, color: '#2f6fd0' }, itemStyle: { color: '#2f6fd0' } },
    { name: 'R3 止损+收盘卖', type: 'line', showSymbol: false, data: DATA.r3, lineStyle: { width: 1.8, color: '#e29413' }, itemStyle: { color: '#e29413' } }
  ]
});
echarts.init(document.getElementById('funnelChart')).setOption({
  tooltip: { trigger: 'item', formatter: '{b}: {c} ({d}%)' },
  series: [{
    type: 'pie', radius: ['38%', '68%'],
    label: { formatter: '{b}\\n{c}' },
    data: DATA.funnelNames.map(function (n, i) { return { name: n, value: DATA.funnelVals[i] }; })
  }]
});
echarts.init(document.getElementById('monthChart')).setOption({
  tooltip: { trigger: 'axis' },
  legend: { data: ['胜率(%)', '平均盈亏(%)'] },
  grid: { left: 48, right: 48, top: 45, bottom: 40 },
  xAxis: { type: 'category', data: DATA.months },
  yAxis: [
    { type: 'value', name: '胜率%' },
    { type: 'value', name: '均盈%' }
  ],
  series: [
    { name: '胜率(%)', type: 'bar', data: DATA.monthWin, itemStyle: { color: '#2f6fd0' } },
    { name: '平均盈亏(%)', type: 'line', yAxisIndex: 1, data: DATA.monthAvg, itemStyle: { color: '#d92b2b' }, lineStyle: { width: 2 } }
  ]
});
var rows = DATA.dates.map(function (d, i) {
  return '<tr><td>' + d + '</td><td>' + DATA.r1[i].toFixed(2) + '</td><td>' + DATA.r2[i].toFixed(2) + '</td><td>' + DATA.r3[i].toFixed(2) + '</td></tr>';
}).join('');
document.getElementById('curveTable').innerHTML = '<table><thead><tr><th>日期</th><th>R1(万元)</th><th>R2(万元)</th><th>R3(万元)</th></tr></thead><tbody>' + rows + '</tbody></table>';
</script>
</body>
</html>
`;

fs.writeFileSync(outFile, html, 'utf8');

// 内联 JS 语法自检
const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) throw new Error('未找到内联脚本');
const checkFile = path.join(root, 'output', '_ladder_report_check.js');
fs.writeFileSync(checkFile, m[1], 'utf8');
require('child_process').execFileSync(process.execPath, ['--check', checkFile], { stdio: 'inherit' });
fs.unlinkSync(checkFile);
console.log('report saved: ' + outFile + ' (inline JS syntax OK)');
