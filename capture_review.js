'use strict';
/**
 * 截取「复盘计划」整页为 PNG，供复盘邮件内嵌。
 * 自启动一个临时本地服务（随机可用端口），用无头 Chrome 打开 ?tab=review，
 * 等待 dashboard 数据渲染完成后截整页，输出到 data/review-shot.png。
 * 不改动常驻服务；截图完成后自动关闭临时服务。
 * 可作为模块 require：const { captureReview } = require('./capture_review');
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'data', 'review-shot.png');
const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
];

function findChrome() {
  for (const p of CHROME_CANDIDATES) if (fs.existsSync(p)) return p;
  for (const cmd of ['chrome', 'google-chrome', 'msedge']) {
    try {
      const r = execSync(process.platform === 'win32' ? 'where ' + cmd : 'which ' + cmd, { stdio: ['ignore', 'pipe', 'ignore'] });
      const line = String(r).split(/\r?\n/)[0].trim();
      if (line && fs.existsSync(line)) return line;
    } catch (e) { /* 继续找 */ }
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

// 探活只请求轻量静态页：/api/dashboard 冷启动要几十秒，拿它探活会把慢接口误判为「服务未启动」。
function waitForHttp(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 4000 }, res => {
        res.resume();
        res.on('end', () => resolve());
      });
      req.on('error', () => {
        if (Date.now() > deadline) return reject(new Error('本地服务启动超时'));
        setTimeout(tick, 250);
      });
      req.on('timeout', () => req.destroy());
    };
    tick();
  });
}

// 预热 dashboard：等真实数据返回后再让 Chrome 打开页面，避免截到「加载中」的空白页。
// 服务端 9 秒缓存可保证页面首屏的 /api/dashboard 秒回；上游慢时需要几十秒，故给足超时。
function prewarmDashboard(port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/dashboard', timeout: timeoutMs }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('dashboard 预热返回 HTTP ' + res.statusCode));
        try {
          const d = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(d && d.meta ? d.meta : null);
        } catch (e) { resolve(null); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('dashboard 预热超时（' + Math.round(timeoutMs / 1000) + 's）')));
    req.on('error', reject);
  });
}

function runChrome(chrome, url, png, scale) {
  return new Promise((resolve, reject) => {
    const profile = path.join(os.tmpdir(), 'stockhy-shot-' + Date.now());
    const args = [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
      '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--user-data-dir=' + profile,
      '--force-device-scale-factor=' + scale,
      '--virtual-time-budget=10000',
      '--window-size=1280,4200',
      '--screenshot=' + png,
      url
    ];
    const p = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', code => {
      if (fs.existsSync(png) && fs.statSync(png).size > 10000) return resolve(fs.statSync(png).size);
      reject(new Error('截图失败（退出码 ' + code + '）：' + err.slice(-400)));
    });
  });
}

async function captureReview(opts) {
  const o = opts || {};
  const out = o.output || OUT;
  // 设备像素比：默认 2（输出约 2560px 宽），放大镜也清晰；可用环境变量 SHOT_SCALE 覆盖
  const scale = Math.max(1, Math.min(4, Number(o.scale || process.env.SHOT_SCALE || 2) || 2));
  const chrome = findChrome();
  if (!chrome) throw new Error('未找到 Chrome / Edge 浏览器，无法截图');
  const port = await freePort();
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(port) }),
    stdio: 'ignore'
  });
  try {
    await waitForHttp(port, 30000);
    const meta = await prewarmDashboard(port, 150000);
    if (meta) {
      console.log('[截图] 数据预热完成：交易日 ' + (meta.poolDate || '—') +
        ' · 快照 ' + (meta.quoteTick || '—') + ' · 耗时 ' + meta.elapsedMs + 'ms');
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    if (fs.existsSync(out)) fs.unlinkSync(out);
    // mailshot=1：邮件截图只展示当日实时数据，隐藏「昨日连板天梯」历史梯队块
    const url = 'http://127.0.0.1:' + port + '/?tab=review&mailshot=1';
    const size = await runChrome(chrome, url, out, scale);
    return { path: out, size, scale, meta };
  } finally {
    try { srv.kill(); } catch (e) { /* 已退出 */ }
  }
}

if (require.main === module) {
  captureReview().then(r => {
    console.log('SHOT_OK ' + r.path + ' ' + r.size + ' bytes scale=' + r.scale);
    if (r.meta && r.meta.poolDate) {
      console.log('SHOT_DATE ' + r.meta.poolDate + ' quoteTick=' + (r.meta.quoteTick || '—') +
        ' generatedAt=' + (r.meta.generatedAt || '—'));
    }
  }).catch(e => {
    console.error('SHOT_FAIL ' + (e && e.message || e));
    process.exit(1);
  });
}

module.exports = { captureReview, OUT };
