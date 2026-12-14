'use strict';

/**
 * 轻量 SMTP 邮件发送：仅用 Node 内置 net/tls，不引入第三方依赖。
 * 配置保存在 data/mail-config.json（data/ 已在 .gitignore），密码不对外回显。
 * 支持 SSL(465) / STARTTLS(587) / 明文(25)，AUTH LOGIN / AUTH PLAIN。
 */
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const CFG_PATH = path.join(__dirname, '..', 'data', 'mail-config.json');
const DEFAULT_PORT = { ssl: 465, starttls: 587, none: 25 };

const trim = v => String(v === null || v === undefined ? '' : v).trim();
const b64 = s => Buffer.from(String(s), 'utf8').toString('base64');
const b64Wrap = s => {
  const raw = Buffer.from(String(s), 'utf8').toString('base64');
  return raw.match(/.{1,76}/g).join('\r\n');
};
// 已编码的 base64（如二进制图片）只做按行折行，不再二次编码
const wrapB64 = s => String(s).match(/.{1,76}/g).join('\r\n');
const esc = s => String(s === null || s === undefined ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const fmtDay = v => {
  const s = String(v || '').replace(/\D/g, '').slice(0, 8);
  return /^\d{8}$/.test(s) ? s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) : '—';
};
const fmtTime = v => {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  try { return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }); }
  catch (e) { return d.toISOString(); }
};

function normalizeConfig(input, prev) {
  const p = prev || {};
  const rawSecure = trim(input && input.secure || p.secure || 'ssl').toLowerCase();
  const secure = ['ssl', 'starttls', 'none'].includes(rawSecure) ? rawSecure : 'ssl';
  const rawPort = Number(input && input.port);
  const port = Number.isFinite(rawPort) && rawPort > 0 && rawPort <= 65535
    ? Math.round(rawPort) : DEFAULT_PORT[secure];
  const password = trim(input && input.password) || trim(p.password);
  const user = trim(input && input.user !== undefined ? input.user : p.user);
  const from = trim(input && input.from !== undefined ? input.from : p.from) || user;
  return {
    host: trim(input && input.host !== undefined ? input.host : p.host),
    port, secure, user, password,
    fromName: trim(input && input.fromName !== undefined ? input.fromName : p.fromName) || 'A股实时复盘系统',
    from,
    to: trim(input && input.to !== undefined ? input.to : p.to),
    updatedAt: new Date().toISOString()
  };
}

function publicConfig(cfg) {
  const c = cfg || {};
  return {
    host: c.host || '', port: c.port || DEFAULT_PORT[c.secure || 'ssl'],
    secure: c.secure || 'ssl', user: c.user || '',
    fromName: c.fromName || '', from: c.from || '', to: c.to || '',
    passwordSet: !!c.password, updatedAt: c.updatedAt || null
  };
}

function loadConfig() {
  try {
    const j = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
    return normalizeConfig(j, {});
  } catch (e) {
    return normalizeConfig({}, {});
  }
}

function saveConfig(input) {
  const cfg = normalizeConfig(input, loadConfig());
  fs.mkdirSync(path.dirname(CFG_PATH), { recursive: true });
  fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
  return publicConfig(cfg);
}

function parseRecipients(to) {
  return String(to || '').split(/[,;\s]+/).map(x => x.trim()).filter(x => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x));
}

function validateConfig(cfg) {
  const c = cfg || {};
  if (!c.host) return '请填写 SMTP 服务器地址';
  if (!Number.isFinite(Number(c.port)) || Number(c.port) <= 0) return '请填写有效的 SMTP 端口';
  if (!c.from || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.from)) return '请填写有效的发件邮箱';
  if (!parseRecipients(c.to).length) return '请填写至少一个有效收件邮箱';
  if (!c.user) return '请填写 SMTP 账号';
  if (!c.password) return '请填写 SMTP 密码 / 授权码';
  return null;
}

class SmtpClient {
  constructor(cfg) {
    this.cfg = cfg;
    this.host = String(cfg.host).trim();
    this.port = Number(cfg.port);
    this.secure = cfg.secure || 'ssl';
    this.buf = '';
    this.queue = [];
    this.waiters = [];
    this.socket = null;
    this.fatal = null;
    this.caps = '';
    this._handlers = null;
  }

  _attach(socket) {
    this.socket = socket;
    const onData = chunk => {
      this.buf += chunk.toString('utf8').replace(/\r\n/g, '\n');
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).replace(/\r$/, '');
        this.buf = this.buf.slice(idx + 1);
        const w = this.waiters.shift();
        if (w) { clearTimeout(w.t); w.resolve(line); }
        else this.queue.push(line);
      }
    };
    const onError = err => this._fail(new Error('SMTP 连接错误：' + (err && err.message || err)));
    const onClose = () => this._fail(new Error('SMTP 连接被服务器关闭'));
    this._handlers = { onData, onError, onClose };
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  }

  _detach(socket) {
    if (!socket || !this._handlers) return;
    socket.removeListener('data', this._handlers.onData);
    socket.removeListener('error', this._handlers.onError);
    socket.removeListener('close', this._handlers.onClose);
    this._handlers = null;
  }

  _fail(err) {
    if (!this.fatal) this.fatal = err;
    while (this.waiters.length) {
      const w = this.waiters.shift();
      clearTimeout(w.t);
      w.reject(this.fatal);
    }
  }

  _nextLine() {
    if (this.fatal) return Promise.reject(this.fatal);
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w.t !== t);
        const e = new Error('SMTP 响应超时');
        this._fail(e);
        reject(e);
      }, 30000);
      this.waiters.push({ resolve, reject, t });
    });
  }

  async _read(codes) {
    const lines = [];
    let line, code;
    do {
      line = await this._nextLine();
      lines.push(line);
      code = parseInt(String(line).slice(0, 3), 10);
      if (!codes.includes(code)) throw new Error('SMTP 响应异常：' + line);
    } while (/^\d{3}-/.test(line));
    return lines;
  }

  async _cmd(cmd, codes) {
    if (!this.socket || this.socket.destroyed) throw new Error('SMTP 连接不可用');
    await new Promise(resolve => this.socket.write(cmd + '\r\n', resolve));
    return this._read(codes);
  }

  async _connectSocket() {
    const opts = { host: this.host, port: this.port };
    let socket;
    if (this.secure === 'ssl') {
      socket = tls.connect({ ...opts, servername: this.host, rejectUnauthorized: true });
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
    } else {
      socket = net.connect(opts);
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
    }
    this._attach(socket);
    return socket;
  }

  async connect() {
    await this._connectSocket();
    await this._read([220]);
    const ehloHost = os.hostname().replace(/[^\w.-]/g, '') || 'localhost';
    let ehlo = await this._cmd('EHLO ' + ehloHost, [250]);

    if (this.secure === 'starttls') {
      if (!ehlo.join('\n').toUpperCase().includes('STARTTLS')) throw new Error('SMTP 服务器不支持 STARTTLS');
      await this._cmd('STARTTLS', [220]);
      const old = this.socket;
      this._detach(old);
      this.buf = ''; this.queue = [];
      const secureSocket = tls.connect({ socket: old, servername: this.host, rejectUnauthorized: true });
      await new Promise((resolve, reject) => {
        secureSocket.once('secureConnect', resolve);
        secureSocket.once('error', reject);
      });
      this._attach(secureSocket);
      ehlo = await this._cmd('EHLO ' + ehloHost, [250]);
    }
    this.caps = ehlo.join('\n').toUpperCase();

    if (this.cfg.user && this.cfg.password) {
      if (this.caps.includes('AUTH LOGIN')) {
        await this._cmd('AUTH LOGIN', [334]);
        await this._cmd(b64(this.cfg.user), [334]);
        await this._cmd(b64(this.cfg.password), [235]);
      } else if (this.caps.includes('AUTH PLAIN')) {
        await this._cmd('AUTH PLAIN ' + b64('\0' + this.cfg.user + '\0' + this.cfg.password), [235]);
      } else {
        throw new Error('SMTP 服务器未声明 AUTH LOGIN / AUTH PLAIN，无法使用账号密码登录');
      }
    }
  }

  async send(mail) {
    await this.connect();
    const from = String(mail.from || this.cfg.from).trim();
    const tos = parseRecipients(mail.to || this.cfg.to);
    if (!tos.length) throw new Error('没有有效收件人');

    await this._cmd('MAIL FROM:<' + from + '>', [250]);
    for (const to of tos) await this._cmd('RCPT TO:<' + to + '>', [250, 251]);
    await this._cmd('DATA', [354]);

    const boundary = '----stockhy_' + crypto.randomBytes(8).toString('hex');
    const altBoundary = '----alt_' + crypto.randomBytes(8).toString('hex');
    const fromName = String(mail.fromName || this.cfg.fromName || 'A股实时复盘系统');
    const subject = b64(String(mail.subject || '(无主题)'));
    // 内嵌图片：mail.inlineImages = [{ cid, path, filename }]，HTML 中用 cid:<cid> 引用
    const inlines = (mail.inlineImages || []).filter(x => x && x.cid && x.path && fs.existsSync(x.path));
    const head = [
      'From: =?UTF-8?B?' + b64(fromName) + '?= <' + from + '>',
      'To: ' + tos.join(', '),
      'Subject: =?UTF-8?B?' + subject + '?=',
      'Date: ' + new Date().toUTCString(),
      'Message-ID: <' + Date.now() + '.' + crypto.randomBytes(6).toString('hex') + '@stockhy.local>',
      'MIME-Version: 1.0'
    ];
    // text + html 两个 alternative 部分（b 为实际使用的 boundary）
    const alternativeLines = b => [
      '--' + b,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64Wrap(mail.text || ''),
      '',
      '--' + b,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64Wrap(mail.html || ''),
      ''
    ];

    let headers;
    if (inlines.length) {
      // multipart/related：alternative 部分 + 按 cid 内嵌的图片
      head.push('Content-Type: multipart/related; boundary="' + boundary + '"');
      const parts = head.concat([
        '', '--' + boundary,
        'Content-Type: multipart/alternative; boundary="' + altBoundary + '"',
        ''
      ]).concat(alternativeLines(altBoundary)).concat(['--' + altBoundary + '--', '']);
      for (const img of inlines) {
        const data = fs.readFileSync(img.path);
        const mime = /\.jpe?g$/i.test(img.path) ? 'image/jpeg' : /\.gif$/i.test(img.path) ? 'image/gif' : 'image/png';
        const filename = img.filename || path.basename(img.path);
        parts.push(
          '--' + boundary,
          'Content-Type: ' + mime + '; name="' + filename + '"',
          'Content-Transfer-Encoding: base64',
          'Content-ID: <' + img.cid + '>',
          'Content-Disposition: inline; filename="' + filename + '"',
          '',
          wrapB64(data.toString('base64')),
          ''
        );
      }
      parts.push('--' + boundary + '--', '');
      headers = parts.join('\r\n');
    } else {
      head.push('Content-Type: multipart/alternative; boundary="' + boundary + '"');
      headers = head.concat(['']).concat(alternativeLines(boundary)).concat(['--' + boundary + '--', '']).join('\r\n');
    }
    await new Promise(resolve => this.socket.write(headers + '.\r\n', resolve));
    await this._read([250]);
    try { await this._cmd('QUIT', [221]); } catch (e) { /* 发信成功后 QUIT 失败不影响结果 */ }
    return { ok: true, to: tos, from, subject: mail.subject || '', at: new Date().toISOString() };
  }

  close() {
    if (this.socket && !this.socket.destroyed) {
      this._detach(this.socket);
      this.socket.destroy();
    }
  }
}

async function sendMail(cfg, mail) {
  const err = validateConfig(cfg);
  if (err) throw new Error(err);
  const client = new SmtpClient(cfg);
  try { return await client.send(mail || {}); }
  finally { client.close(); }
}

const DISCLAIMER = '以上内容基于公开数据和量化分析，仅供参考，不构成投资建议。市场有风险，投资需谨慎。任何投资决策应结合个人风险承受能力、资金状况和投资目标独立判断，必要时咨询持牌专业机构。过往表现不预示未来收益。';

/** 当日实时连板天梯：直接取 dashboard 的涨停池（含完整 ladderZt），按连板数分组 */
function liveLadderRows(data) {
  const opps = (data && data.opportunities) || {};
  const zt = opps.ladderZt || opps.zt || [];
  const byBoard = new Map();
  zt.forEach(x => {
    const b = Math.max(1, Number(x.boards) || 1);
    if (!byBoard.has(b)) byBoard.set(b, []);
    byBoard.get(b).push(x);
  });
  return [...byBoard.entries()].sort((a, b) => b[0] - a[0]).map(([boards, list]) => {
    const names = list.slice(0, 6).map(x => String(x.name || x.code)).join('、');
    const top = list.filter(x => x.sealFundRatio !== null && x.sealFundRatio !== undefined)
      .sort((a, b) => Number(b.sealFundRatio) - Number(a.sealFundRatio))[0];
    return {
      boards: boards + ' 板',
      total: list.length + ' 家',
      stocks: names + (list.length > 6 ? ' 等' : ''),
      seal: top ? String(top.name || top.code) + ' ' + Number(top.sealFundRatio).toFixed(1) + '%' : '—'
    };
  });
}

/** 把 /api/dashboard 的复盘计划页数据转成邮件正文（HTML + 纯文本） */
function buildReviewMail(d, opts) {
  const data = d || {}, m = data.meta || {}, rv = data.review || {};
  const o = opts || {};
  const day = fmtDay(m.poolDate || m.date);
  const gen = fmtTime(m.generatedAt);
  // 截图以 cid 内嵌：opts.reviewShot 为 PNG 路径；存在则随邮件发送并在正文顶部展示
  const shotPath = o.reviewShot || path.join(__dirname, '..', 'data', 'review-shot.png');
  const hasShot = !!(shotPath && fs.existsSync(shotPath));
  const shotHtml = hasShot
    ? '<div style="margin:10px 0 16px"><div style="font-size:13px;color:#344054;font-weight:600;margin-bottom:6px">复盘计划页完整截图（与网页一致）</div>' +
      '<img src="cid:reviewShot" alt="复盘计划页截图" style="width:100%;max-width:900px;border:1px solid #d7dee8;border-radius:6px;display:block"></div>'
    : '';
  const rows = (list, cols) => (list || []).map(item =>
    '<tr>' + cols.map(c => '<td style="padding:5px 8px;border:1px solid #d7dee8;vertical-align:top">' + esc(c(item)) + '</td>').join('') + '</tr>'
  ).join('');
  const table = (head, body) => '<table style="border-collapse:collapse;width:100%;font-size:13px;margin:6px 0 12px">' +
    '<thead><tr>' + head.map(h => '<th style="padding:6px 8px;border:1px solid #d7dee8;background:#eef3f8;text-align:left">' + esc(h) + '</th>').join('') + '</tr></thead>' +
    '<tbody>' + (body || '<tr><td colspan="' + head.length + '" style="padding:8px;border:1px solid #d7dee8;color:#7b8794">暂无数据</td></tr>') + '</tbody></table>';

  const facts = rows(rv.facts, [x => x.label, x => x.value, x => x.note]);
  const themes = rows(rv.topThemes, [x => x.name, x => x.count + ' 只 / 最高 ' + x.maxBoard + ' 板', x => x.stage + ' / 预期' + x.outlook, x => x.stageBasis]);
  const concepts = rows((data.conceptThemes || []).slice(0, 8), [x => x.name, x => x.count + ' 只 / 最高 ' + x.maxBoard + ' 板', x => x.stage + ' / 预期' + x.outlook]);
  const focus = rows(rv.focus, [x => x.title, x => x.text]);
  const plan = rows(rv.playbook, [x => x.condition, x => x.action, x => x.risk]);
  const risks = (rv.risks || []).map(x => '<li>' + esc(x) + '</li>').join('');
  // 邮件里的连板天梯用当日实时涨停池，不再展示昨日梯队
  const ladder = rows(liveLadderRows(data), [x => x.boards, x => x.total, x => x.stocks, x => x.seal]);
  const prevBrief = ((data.prevLadder || {}).tiers || []).slice(0, 5)
    .map(x => x.boards + '板 ' + x.promoted + '/' + x.total + '（' + x.rate + '%）').join('；');
  const flow = data.fundFlow || {};
  const flowTop = (flow.boards || []).slice(0, 6).map(x =>
    x.name + ' ' + (x.net === null || x.net === undefined ? '—' : (x.net / 1e8).toFixed(2) + '亿')
  ).join('；');

  const html = '<div style="font-family:-apple-system,Segoe UI,Microsoft YaHei,sans-serif;color:#1d2939;max-width:900px;margin:auto">' +
    '<h2 style="margin:0 0 4px;font-size:20px">A股复盘计划 · ' + esc(day) + '</h2>' +
    '<div style="color:#7b8794;font-size:12px;margin-bottom:14px">数据时点：' + esc(day) +
      (m.quoteTick ? ' · 实时快照：' + esc(m.quoteTick) : '') +
      ' · 生成时间：' + esc(gen) + ' · 来源：新浪财经 / 腾讯证券 / 东方财富公开接口</div>' +
    shotHtml +
    '<h3 style="font-size:15px;margin:16px 0 6px">一、盘面结构与状态诊断</h3>' +
    table(['项目', '数值', '说明'], facts) +
    '<h4 style="font-size:13px;margin:12px 0 4px">主线题材与生命周期（Top4）</h4>' +
    table(['题材', '结构', '阶段 / 预期', '依据'], themes) +
    '<h4 style="font-size:13px;margin:12px 0 4px">概念主线（Top8）</h4>' +
    table(['概念', '结构', '阶段 / 预期'], concepts) +
    '<h3 style="font-size:15px;margin:16px 0 6px">二、资金方向 · 板块与概念</h3>' +
    '<div style="font-size:13px;line-height:1.7">' + (esc(flowTop) || '暂无资金流数据') + '</div>' +
    '<h3 style="font-size:15px;margin:16px 0 6px">三、连板天梯（当日实时）</h3>' +
    table(['层级', '家数', '代表个股', '最高封单/流通市值'], ladder) +
    '<div style="font-size:12px;color:#7b8794;margin:4px 0 12px">昨日梯队今日晋级：' + esc(prevBrief || '暂无') + '</div>' +
    '<h3 style="font-size:15px;margin:16px 0 6px">四、明日博弈焦点</h3>' +
    table(['焦点', '观察要点'], focus) +
    '<h3 style="font-size:15px;margin:16px 0 6px">五、条件化操作框架（研究框架，非买卖指令）</h3>' +
    table(['触发条件', '对应动作', '风险 / 反例'], plan) +
    '<h3 style="font-size:15px;margin:16px 0 6px">六、风险提示与数据边界</h3>' +
    '<ul style="font-size:13px;line-height:1.7">' + (risks || '<li>暂无</li>') + '</ul>' +
    '<div style="font-size:11px;color:#7b8794;border-top:1px solid #e3e8ef;padding-top:8px;margin-top:14px">' +
      esc(m.dataSourceNote || '') + '<br>' + esc(DISCLAIMER) +
    '</div></div>';

  const textLines = [
    'A股复盘计划 ' + day, '实时快照：' + (m.quoteTick || '—'), '生成时间：' + gen, '', '一、盘面结构与状态诊断'
  ];
  (rv.facts || []).forEach(x => textLines.push('· ' + x.label + '：' + x.value + '（' + (x.note || '') + '）'));
  textLines.push('', '主线题材与生命周期（Top4）');
  (rv.topThemes || []).forEach(x => textLines.push('· ' + x.name + '：' + x.count + '只 / 最高' + x.maxBoard + '板 / ' + x.stage + ' / 预期' + x.outlook + ' / 依据：' + (x.stageBasis || '—')));
  textLines.push('', '概念主线（Top8）');
  ((data.conceptThemes || []).slice(0, 8)).forEach(x => textLines.push('· ' + x.name + '：' + x.count + '只 / 最高' + x.maxBoard + '板 / ' + x.stage + ' / 预期' + x.outlook));
  textLines.push('', '二、资金方向 · 板块与概念');
  textLines.push(flowTop || '暂无资金流数据');
  textLines.push('', '三、连板天梯（当日实时）');
  liveLadderRows(data).forEach(x =>
    textLines.push('· ' + x.boards + '：' + x.total + '，代表 ' + x.stocks + '，最高封单/流通市值 ' + x.seal)
  );
  textLines.push('昨日梯队今日晋级：' + (prevBrief || '暂无'));
  textLines.push('', '四、明日博弈焦点');
  (rv.focus || []).forEach(x => textLines.push('· ' + x.title + '：' + x.text));
  textLines.push('', '五、条件化操作框架（研究框架，非买卖指令）');
  (rv.playbook || []).forEach(x => textLines.push('· 条件：' + x.condition + '；动作：' + x.action + '；风险：' + x.risk));
  textLines.push('', '六、风险提示与数据边界');
  (rv.risks || []).forEach(x => textLines.push('· ' + x));
  textLines.push('', m.dataSourceNote || '', DISCLAIMER);

  return {
    subject: '【A股复盘计划】' + day, html, text: textLines.join('\n'),
    inlineImages: hasShot ? [{ cid: 'reviewShot', path: shotPath, filename: '复盘计划页.png' }] : []
  };
}

module.exports = {
  CFG_PATH, DEFAULT_PORT, DISCLAIMER,
  loadConfig, saveConfig, publicConfig, normalizeConfig, validateConfig,
  parseRecipients, sendMail, buildReviewMail
};
