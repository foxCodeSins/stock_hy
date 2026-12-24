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

const sleep = ms => new Promise(r => setTimeout(r, ms));

function httpJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs || 4000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

/** 读 PNG 头里的宽高，用于校验截图没有被裁切 */
function pngSize(buf) {
  if (buf.length < 24 || buf.toString('hex', 0, 8) !== '89504e470d0a1a0a') return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

/**
 * 整页截图（CDP）。
 * 命令行 --screenshot 只截窗口视口，页面长到一万多像素时下半部分会被直接裁掉；
 * 这里先等前端渲染完成，再按页面真实高度用 captureBeyondViewport 截完整页，
 * 最后用 PNG 头校验输出尺寸，确保「首板晋级潜力前 5」等末段模块完整、不裁切。
 */
async function runChrome(chrome, url, png, scale) {
  const cdpPort = await freePort();
  const profile = path.join(os.tmpdir(), 'stockhy-shot-' + Date.now());
  const args = [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--user-data-dir=' + profile,
    '--window-size=1280,4200',
    '--remote-debugging-port=' + cdpPort,
    'about:blank'
  ];
  const proc = spawn(chrome, args, { stdio: 'ignore' });
  let ws = null;
  try {
    let ver = null;
    const cdpDeadline = Date.now() + 30000;
    while (Date.now() < cdpDeadline) {
      try { ver = await httpJson('http://127.0.0.1:' + cdpPort + '/json/version'); break; }
      catch (e) { await sleep(250); }
    }
    if (!ver || !ver.webSocketDebuggerUrl) throw new Error('调试通道未就绪');
    ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('调试通道连接失败'));
      setTimeout(() => reject(new Error('调试通道连接超时')), 10000);
    });
    let seq = 0;
    const pending = new Map();
    ws.onmessage = e => {
      let m;
      try { m = JSON.parse(e.data); } catch (_) { return; }
      if (!m.id || !pending.has(m.id)) return;
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || '调试指令失败'));
      else p.resolve(m.result);
    };
    const cmd = (method, params, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
      setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); reject(new Error(method + ' 超时')); }
      }, 45000);
    });

    const list = await httpJson('http://127.0.0.1:' + cdpPort + '/json/list');
    const page = list.find(x => x.type === 'page');
    if (!page) throw new Error('未找到浏览器页面');
    const { sessionId } = await cmd('Target.attachToTarget', { targetId: page.id, flatten: true });
    await cmd('Page.enable', {}, sessionId);
    await cmd('Runtime.enable', {}, sessionId);
    // 固定布局宽度 1280，与原视口一致，避免响应式布局变化
    await cmd('Emulation.setDeviceMetricsOverride',
      { width: 1280, height: 4200, deviceScaleFactor: scale, mobile: false }, sessionId);
    await cmd('Page.navigate', { url }, sessionId);

    // 等真实数据渲染完成：loading 遮罩消失、复盘各章节和两张回测对照卡片都已加载
    const probe = "(()=>{const ld=document.querySelector('#loading'),f=document.querySelector('.fpp-sec'),rs=document.querySelector('.rs-verdict'),dip=document.querySelector('.ldip-conclusion');return {" +
      "ready:document.readyState,loading:!!(ld&&getComputedStyle(ld).display!=='none')," +
      "h:document.documentElement.scrollHeight,secs:document.querySelectorAll('.sec').length," +
      "fpp:!!f,fppBottom:f?Math.round(f.getBoundingClientRect().bottom+scrollY):null," +
      "cards:document.querySelectorAll('.fpp-card').length," +
      "rs:!!rs,rsBottom:rs?Math.round(rs.closest('.rs-sec').getBoundingClientRect().bottom+scrollY):null," +
      "rsRating:rs?rs.querySelector('.rs-v-badge')?.innerText:null," +
      "dip:!!dip,dipBottom:dip?Math.round(dip.closest('.ldip-sec').getBoundingClientRect().bottom+scrollY):null}})()";
    let st = null;
    const waitDeadline = Date.now() + 120000;
    while (Date.now() < waitDeadline) {
      const r = await cmd('Runtime.evaluate', { expression: probe, returnByValue: true }, sessionId);
      const v = r.result && r.result.value;
      if (v && v.ready === 'complete' && !v.loading && v.secs >= 5 && v.rs && v.dip) { st = v; break; }
      await sleep(500);
    }
    if (!st) throw new Error('页面渲染超时（含接力情绪与龙头低吸对照卡片）');
    await sleep(800); // 等图表/字体等布局稳定后再测高度
    const h2 = await cmd('Runtime.evaluate',
      { expression: 'document.documentElement.scrollHeight', returnByValue: true }, sessionId);
    const contentH = Math.max(st.h, Number(h2.result && h2.result.value) || 0);
    // 底部留一点余量，避免末段说明文字贴边被截
    const shotH = contentH + 48;
    const shot = await cmd('Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: true,
      // 缩放由 setDeviceMetricsOverride 的 deviceScaleFactor 统一控制，clip.scale 必须为 1，
      // 否则会叠加成 scale² 倍，产出超大图片
      clip: { x: 0, y: 0, width: 1280, height: shotH, scale: 1 }
    }, sessionId);
    const buf = Buffer.from(shot.data, 'base64');
    const dim = pngSize(buf);
    if (!dim) throw new Error('截图数据异常');
    const needH = Math.round(shotH * scale), needW = Math.round(1280 * scale);
    if (dim.h < needH - 8) throw new Error('截图高度不足，可能被裁切：' + dim.h + ' < ' + needH);
    if (dim.w < needW - 8) throw new Error('截图宽度不足：' + dim.w + ' < ' + needW);
    // 末段模块底部必须落在截图范围内，且留有余量
    if (st.fpp && st.fppBottom !== null && st.fppBottom > shotH - 16) {
      throw new Error('末段模块超出截图范围：底部 ' + st.fppBottom + ' > ' + (shotH - 16));
    }
    if (st.rs && st.rsBottom !== null && st.rsBottom > shotH - 16) {
      throw new Error('历史接力情绪卡片超出截图范围：底部 ' + st.rsBottom + ' > ' + (shotH - 16));
    }
    if (st.dip && st.dipBottom !== null && st.dipBottom > shotH - 16) {
      throw new Error('龙头低吸对照卡片超出截图范围：底部 ' + st.dipBottom + ' > ' + (shotH - 16));
    }
    fs.writeFileSync(png, buf);
    return {
      size: buf.length, width: dim.w, height: dim.h, pageHeight: contentH,
      fpp: st.fpp, fppBottom: st.fppBottom, cards: st.cards,
      rs: st.rs, rsBottom: st.rsBottom, rsRating: st.rsRating,
      dip: st.dip, dipBottom: st.dipBottom
    };
  } finally {
    try { if (ws) ws.close(); } catch (e) { /* 已关闭 */ }
    try { proc.kill(); } catch (e) { /* 已退出 */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* 占用则忽略 */ }
  }
}

async function captureReview(opts) {
  const o = opts || {};
  const out = o.output || OUT;
  // 设备像素比：默认 1.5。邮件里图片显示宽度固定 900px，1.5 倍已提供 2 倍以上超采样，
  // 文字依旧清晰，但整页截图体积约为 2 倍时的一半，避免邮件正文过大。
  // 需要最高清晰度可设环境变量 SHOT_SCALE=2（或传 scale: 2）。
  const scale = Math.max(1, Math.min(4, Number(o.scale || process.env.SHOT_SCALE || 1.5) || 1.5));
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
      console.log('[快照] 数据准备完成：时点 ' + (meta.poolDate || '—') +
        ' · 版本 ' + (meta.quoteTick || '—') + ' · 耗时 ' + meta.elapsedMs + 'ms');
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    if (fs.existsSync(out)) fs.unlinkSync(out);
    // mailshot=1：邮件截图只展示当日实时数据，隐藏「昨日连板天梯」历史梯队块
    const url = 'http://127.0.0.1:' + port + '/?tab=review&mailshot=1';
    const shot = await runChrome(chrome, url, out, scale);
    console.log('[快照] 已生成：' + shot.width + '×' + shot.height + ' · 页面高 ' + shot.pageHeight +
      ' · 末段模块 ' + (shot.fpp ? '已包含（' + shot.cards + ' 项，底部 ' + shot.fppBottom + '）' : '未出现') +
      ' · 接力情绪 ' + (shot.rs ? '已包含（' + shot.rsRating + '，底部 ' + shot.rsBottom + '）' : '未出现') +
      ' · 龙头低吸 ' + (shot.dip ? '已包含（底部 ' + shot.dipBottom + '）' : '未出现') +
      ' · ' + shot.size + ' bytes');
    return {
      path: out, size: shot.size, scale, meta,
      width: shot.width, height: shot.height, pageHeight: shot.pageHeight,
      fpp: shot.fpp, fppBottom: shot.fppBottom, cards: shot.cards,
      rs: shot.rs, rsBottom: shot.rsBottom, rsRating: shot.rsRating,
      dip: shot.dip, dipBottom: shot.dipBottom
    };
  } finally {
    try { srv.kill(); } catch (e) { /* 已退出 */ }
  }
}

if (require.main === module) {
  captureReview().then(r => {
    console.log('SNAP_OK ' + r.path + ' ' + r.width + 'x' + r.height + ' ' + r.size + ' bytes scale=' + r.scale +
      ' fpp=' + (r.fpp ? r.cards : 'missing'));
    if (r.meta && r.meta.poolDate) {
      console.log('SNAP_INFO ' + r.meta.poolDate + ' v=' + (r.meta.quoteTick || '—') +
        ' at=' + (r.meta.generatedAt || '—'));
    }
  }).catch(e => {
    console.error('SNAP_FAIL ' + (e && e.message || e));
    process.exit(1);
  });
}

module.exports = { captureReview, OUT };
