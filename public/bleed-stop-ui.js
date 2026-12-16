'use strict';
/**
 * 止血 v2 前端角标（独立模块，与 app.js 的 dtypeCornerOf 完全隔离）
 *
 * 只有服务端下发了 x.bsMeta（即开关开启且规则执行成功）时才会被调用；
 * 否则 app.js 原样走旧的 dtypeCornerOf，逐字回退。
 * 本模块不读取 / 不修改任何既有状态，只把 bsMeta 翻译成与旧角标同结构的对象。
 */
(function (global) {
  function enabled(d) {
    return !!(d && d.meta && d.meta.bleedStop && d.meta.bleedStop.enabled);
  }

  /** 与旧角标同结构：{ text, color, bg, cls, n, tip }；edgeTone / E 由 app.js 注入，避免重复实现色板 */
  function corner(bs, edgeTone, E) {
    if (!bs || !bs.dtype) return null;
    const esc = E || (v => String(v === null || v === undefined ? '' : v));
    const tone = (bs.colorable && bs.rate !== null && Number.isFinite(Number(bs.rate)))
      ? edgeTone(Number(bs.rate)) : edgeTone(0);

    let tail;
    if (bs.n === null) tail = '样本待载入';
    else if (bs.n < bs.minSample) tail = '样本不足';
    else if (bs.rate === null) tail = '暂无晋级率';
    else tail = Number(bs.rate).toFixed(1) + '%';
    const mark = bs.provisional ? ' ·未定稿' : '';

    const tipParts = [
      (bs.caliber === 'close' ? '收盘口径' : (bs.caliber === 'fallback' ? '上游失败回退口径' : '盘中口径')),
      bs.caliberLabel ? bs.caliberLabel : null,
      bs.sealFundSource ? '封单来源：' + bs.sealFundSource : null,
      bs.sealFundAsOf ? '口径时点：' + bs.sealFundAsOf : null,
      bs.sealFundOriginalRatio !== null && bs.sealFundOriginalRatio !== undefined
        ? '覆盖前封单比：' + bs.sealFundOriginalRatio + '%' : null,
      '一致度 ' + bs.consensus + ' / 分歧度 ' + bs.divergence,
      bs.n === null ? '历史样本：统计尚未载入' : '历史样本 n=' + bs.n + '（着色门槛 ' + bs.minSample + '）',
      bs.rate !== null ? '历史同状态次日晋级 ' + Number(bs.rate).toFixed(1) + '%' : '暂无历史晋级率',
      bs.colorable ? '颜色按晋级率分档（与组合角标同一色板）' : '口径未定稿或样本不足，不着色（取统一色板最低档）',
      bs.fullPool ? '当日完整涨停池口径（池 ' + bs.poolSize + ' 只），不受截断限制' : null,
      '仅为历史样本，不代表未来收益'
    ].filter(Boolean);

    return {
      text: bs.short + ' ' + tail + mark,
      color: tone.color, bg: tone.bg, cls: tone.cls,
      n: bs.n === null ? 0 : bs.n,
      tip: esc(tipParts.join(' · '))
    };
  }

  const api = { enabled: enabled, corner: corner };
  global.BleedStopUI = api;
  // 供零依赖自检脚本在 Node 下 require；浏览器中 module 未定义，不影响全局挂载
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
