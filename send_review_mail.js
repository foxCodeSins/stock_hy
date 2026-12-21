'use strict';
/**
 * 复盘计划邮件 · 独立发送脚本
 * 双击 send_review_mail.bat 即可运行；无需启动网页服务。
 * 先把「复盘计划」整页截成 PNG，再随邮件正文一起发送。
 * 邮件配置与网页「✉ 邮箱设置」共用 data/mail-config.json（该文件不进代码仓库）。
 */
const { getDashboard } = require('./server');
const mailer = require('./lib/mailer');
const { captureReview } = require('./capture_review');

(async () => {
  const cfg = mailer.loadConfig();
  const bad = mailer.validateConfig(cfg);
  if (bad) {
    console.error('[任务] 配置不完整：' + bad);
    console.error('[任务] 请先在设置中填写并保存配置，再运行本脚本。');
    process.exitCode = 1;
    return;
  }

  console.log('[任务] 正在同步数据（可能需要几十秒）…');
  const d = await getDashboard({}, false);

  let shot = '';
  try {
    console.log('[任务] 正在生成报表快照…');
    shot = (await captureReview()).path;
    console.log('[任务] 快照完成：' + shot);
  } catch (e) {
    console.warn('[任务] 快照失败，本次只发送文字版（不会附带旧快照）：' + (e && e.message || e));
  }

  const mail = mailer.buildReviewMail(d, { reviewShot: shot });
  console.log('[任务] 报表已生成（内嵌快照：' + (mail.inlineImages.length ? '是' : '否') + '）');
  const r = await mailer.sendMail(cfg, mail);
  console.log('[任务] 发送成功：' + r.to.join('、'));
  console.log('[任务] 数据时点：' + ((d.meta && d.meta.poolDate) || '—') +
    ' · 快照：' + ((d.meta && d.meta.quoteTick) || '—'));
  console.log('[任务] 生成时间：' + ((d.meta && d.meta.generatedAt) || '—'));
})().catch(e => {
  console.error('[任务] 发送失败：' + (e && e.message || e));
  process.exitCode = 1;
});
