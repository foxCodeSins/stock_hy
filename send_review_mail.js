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
    console.error('[邮件] 配置不完整：' + bad);
    console.error('[邮件] 请先打开网页首页的「✉ 邮箱设置」填写并保存，再运行本脚本。');
    process.exitCode = 1;
    return;
  }

  console.log('[邮件] 正在拉取复盘计划数据（实时公开接口，可能需要几十秒）…');
  const d = await getDashboard({}, false);

  let shot = '';
  try {
    console.log('[邮件] 正在截取复盘计划页整图…');
    shot = (await captureReview()).path;
    console.log('[邮件] 截图完成：' + shot);
  } catch (e) {
    console.warn('[邮件] 截图失败，本次只发送文字版（不会附带旧截图）：' + (e && e.message || e));
  }

  const mail = mailer.buildReviewMail(d, { reviewShot: shot });
  console.log('[邮件] 主题：' + mail.subject + '（内嵌截图：' + (mail.inlineImages.length ? '是' : '否') + '）');
  const r = await mailer.sendMail(cfg, mail);
  console.log('[邮件] 发送成功：' + r.to.join('、'));
  console.log('[邮件] 数据时点：' + ((d.meta && d.meta.poolDate) || '—') +
    ' · 实时快照：' + ((d.meta && d.meta.quoteTick) || '—'));
  console.log('[邮件] 生成时间：' + ((d.meta && d.meta.generatedAt) || '—'));
})().catch(e => {
  console.error('[邮件] 发送失败：' + (e && e.message || e));
  process.exitCode = 1;
});
