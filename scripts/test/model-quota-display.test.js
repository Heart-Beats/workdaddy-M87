'use strict';
// 模型额度展示行为锁：字段归一化、百分比优先级、额度行渲染、颜色阈值与悬浮换算。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const QUOTA_SLICE = ['function usageModelFreeQuota(', 'function usageOfficialContext('];

function sliceBetween(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, '源码切片失败: ' + from);
  return injectSource.slice(start, end);
}

function functionBlock(marker) {
  const start = injectSource.indexOf(marker);
  assert.ok(start > 0, '缺少 ' + marker);
  let depth = 0;
  for (let i = injectSource.indexOf('{', start); i < injectSource.length; i++) {
    if (injectSource[i] === '{') depth += 1;
    else if (injectSource[i] === '}' && --depth === 0) return injectSource.slice(start, i + 1);
  }
  throw new Error('花括号不配对: ' + marker);
}

function makeSandbox(extra) {
  const sandbox = {
    isFinite, Number, String, Math, Object, Date,
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    fmtCredits: (value) => Number(value).toFixed(2),
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; },
    formatUsageTokens: (value) => String(Math.round(value || 0)),
    esc: (value) => String(value),
    escAttr: (value) => String(value),
    ...extra,
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceBetween(QUOTA_SLICE[0], QUOTA_SLICE[1]), sandbox);
  return sandbox;
}

const helpers = makeSandbox({ usageProviderBridge: () => helpers.__bridge, __bridge: null });

function loadBlocks(sandbox, markers) {
  for (const marker of markers) vm.runInContext(functionBlock(marker), sandbox);
  return sandbox;
}

function renderQuotaRows(state) {
  const now = state.now === undefined ? 0 : state.now;
  const sandbox = makeSandbox({
    Date: { now: () => now },
    usageProviderBridge: () => sandbox.__bridge,
    __bridge: state.bridge || null,
    api: () => ({ then() { return this; }, catch() { return this; } }),
  });
  loadBlocks(sandbox, ['function usageModelQuotaNum(', 'function usageModelQuotaRows(', 'function usageQuotaConvertParts(', 'function usageQuotaResetTextForRow(', 'function usageModelQuotaRowHtml(']);
  sandbox.modelQuotaOfficial = { at: 1, retryAt: 0, models: state.models || [], account: state.account || null, pending: false };
  return { html: sandbox.usageModelQuotaRows().map((row) => sandbox.usageModelQuotaRowHtml(row, now)).join('') };
}

function convertParts(row, percent) {
  const sandbox = loadBlocks(makeSandbox({}), ['function usageModelQuotaNum(', 'function usageQuotaConvertParts(']);
  return sandbox.usageQuotaConvertParts(row, percent);
}

function rowHtml(row, convert) {
  const sandbox = loadBlocks(makeSandbox({ Date: { now: () => 0 } }), ['function usageModelQuotaNum(', 'function usageQuotaConvertParts(', 'function usageQuotaResetTextForRow(', 'function usageModelQuotaRowHtml(']);
  return sandbox.usageModelQuotaRowHtml(row, 0, '', convert);
}

test('freeQuota 归一化只认官方字段，状态与上下限不猜数', () => {
  for (const raw of [null, {}, { freeQuota: {} }, { freeQuota: { remainPercent: 'abc' } }]) {
    assert.deepEqual(helpers.usageModelFreeQuota(raw), null);
  }
  const normal = helpers.usageModelFreeQuota({ freeQuota: { status: 'normal', remainPercent: 22.9, resetAt: 1797215549000 } });
  assert.deepEqual([normal.percent, normal.exhausted, normal.resetAt], [22, false, 1797215549000]);
  const low = helpers.usageModelFreeQuota({ freeQuota: { status: 'low', remainPercent: 5 } });
  const exhausted = helpers.usageModelFreeQuota({ freeQuota: { status: 'exhausted', remainPercent: 0 } });
  const creditUsing = helpers.usageModelFreeQuota({ freeQuota: { status: 'creditUsing', remainPercent: 0 } });
  assert.deepEqual([low.exhausted, exhausted.exhausted, creditUsing.exhausted, creditUsing.creditUsing], [false, true, true, true]);
  assert.equal(helpers.usageModelFreeQuota({ freeQuota: { status: 'normal', remainPercent: 180 } }).percent, 100);
  const floored = helpers.usageModelFreeQuota({ freeQuota: { status: 'normal', remainPercent: -4 } });
  assert.deepEqual([floored.percent, floored.exhausted], [0, true]);
});

test('重置时间按分钟、小时、天降级，到点显示即将重置', () => {
  const minute = 60 * 1000, hour = 60 * minute, day = 24 * hour;
  const parts = (resetAt, now) => {
    const value = helpers.usageQuotaResetParts(resetAt, now);
    return value ? { unit: value.unit, n: value.n, m: value.m } : null;
  };
  assert.deepEqual(parts(30 * 1000, 0), { unit: 'minutes', n: 1, m: 0 });
  assert.deepEqual(parts(90 * minute, 0), { unit: 'hours', n: 1, m: 30 });
  assert.deepEqual(parts(2 * day, 0), { unit: 'days', n: 2, m: 0 });
  assert.deepEqual(parts(hour, hour), { unit: 'soon', n: 0, m: 0 }, '到点显示即将重置');
  assert.equal(parts(0, 0), null);
  assert.equal(helpers.usageQuotaResetText({ resetAt: 90 * minute }, 0), '约 1 小时 30 分后重置');
  assert.equal(helpers.usageQuotaResetText({ resetAt: 30 * 1000 }, 0), '约 1 分钟后重置');
  assert.equal(helpers.usageQuotaResetText({ resetAt: 2 * day }, 0), '约 2 天后重置');
});

test('当前模型额度：宿主 freeQuota 优先，缺失时回落官方免费行，付费行不挂额度', () => {
  const options = [
    { id: 'hy4std', name: 'Hy4' },
    { id: 'hy4flash-free', name: 'Hy4 flash', freeQuota: { status: 'normal', remainPercent: 22, resetAt: 1797215549000 } },
  ];
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options } };
  const snapshot = helpers.usageModelQuotaSnapshot();
  assert.deepEqual([snapshot.modelId, snapshot.modelName, snapshot.quota.percent], ['hy4flash-free', 'Hy4 flash', 22]);
  helpers.__bridge = { model: { selectedModel: { id: 'hy4std' }, options } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '这个模型没有免费额度');
  helpers.__bridge = { model: { selectedModel: { id: 'missing' }, options } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '选中项不在目录里时不猜额度');
  helpers.__bridge = null;
  assert.equal(helpers.usageModelQuotaSnapshot(), null);

  const line = { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', paidId: 'hy4flash', remainPercent: 19, resetAt: 1797215549000, status: 'low' };
  const official = (models) => { helpers.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models, account: null, pending: false }; };
  official([line]);
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options: [{ id: 'hy4flash-free', name: 'Hy4 flash' }, { id: 'hy4flash', name: 'Hy4 flash' }] } };
  const fallback = helpers.usageModelQuotaSnapshot();
  assert.deepEqual([fallback.fromOfficial, fallback.quota.percent, fallback.quota.resetAt], [true, 19, 1797215549000]);
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash' }, options: [{ id: 'hy4flash', name: 'Hy4 flash' }] } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '付费行不挂免费额度');
  helpers.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models: [], account: null, pending: false };
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options: [{ id: 'hy4flash-free', name: 'Hy4 flash' }] } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '官方没有额度行时整块隐藏');

  official([{ ...line, remainPercent: 90, resetAt: 0, status: 'normal' }]);
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options: [{ id: 'hy4flash-free', name: 'Hy4 flash', freeQuota: { status: 'low', remainPercent: 19, resetAt: 1797215549000 } }] } };
  const hostFirst = helpers.usageModelQuotaSnapshot();
  assert.deepEqual([hostFirst.fromOfficial, hostFirst.quota.percent], [false, 19], '宿主字段优先');
  assert.equal(helpers.usageModelQuotaFromOfficial({ freeId: 'x-free' }), null, '缺百分比不能编造');
});

test('额度行渲染：免费行显示官方剩余与倒计时，颜色阈值与下拉灯一致', () => {
  const { html } = renderQuotaRows({ now: 0, account: { credits: 1234.5, todayCredits: 1838.78 }, models: [
    { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', paidId: 'hy4flash', remainPercent: 19, resetAt: 90 * 60 * 1000, status: 'low', creditRate: 0, todayCredits: 0 },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11, todayCredits: 1838.78 },
    { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62, todayCredits: 0 },
  ] });
  assert.match(html, /剩余 19%/);
  assert.match(html, /约 1 小时 30 分后重置/);
  assert.match(html, /class="wbs-model-quota-row is-low"/);
  assert.equal((html.match(/wbs-model-quota-row/g) || []).length, 3, '所有模型都要出现');
  assert.equal((html.match(/剩余 \d+%/g) || []).length, 1, '只有免费行有剩余百分比');
  assert.doesNotMatch(html, /额度已耗尽/);

  const rowClass = (pct) => {
    const out = renderQuotaRows({ now: 0, models: [{ id: 'm', name: 'M', freeId: 'm', paidId: 'm-paid', remainPercent: pct, resetAt: 0, status: 'normal', creditRate: 0 }] }).html;
    return (out.match(/class="([^"]*wbs-model-quota-row[^"]*)"/) || [])[1];
  };
  assert.equal(rowClass(60), 'wbs-model-quota-row', '高于50绿');
  assert.equal(rowClass(50), 'wbs-model-quota-row is-low');
  assert.equal(rowClass(29), 'wbs-model-quota-row is-low');
  assert.equal(rowClass(10), 'wbs-model-quota-row is-low');
  assert.equal(rowClass(9), 'wbs-model-quota-row is-crit');
  assert.equal(rowClass(0), 'wbs-model-quota-row is-exhausted');

  const paid = renderQuotaRows({ now: 0, models: [
    { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 0, resetAt: 0, status: 'exhausted', creditRate: 0 },
    { id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, remainPercent: null, resetAt: 0, status: '' },
  ] }).html;
  assert.equal((paid.match(/额度已耗尽/g) || []).length, 1);
  assert.doesNotMatch(paid, /剩余 0%/);
});

test('限流状态：6004 显示耗尽与官方重置倒计时，6000 只显示请求受限', () => {
  const row = (over) => Object.assign({ id: 'm', name: 'M', creditRate: 0.11 }, over);
  const both = renderQuotaRows({ now: 0, models: [
    row({ id: 'kimi', name: 'Kimi', limitResetAt: 30 * 60 * 1000, limitReason: 6000 }),
    row({ id: 'glm', name: 'GLM', limitResetAt: 5 * 60 * 1000, limitReason: 6004 }),
  ] }).html;
  assert.match(both, /请求受限/);
  assert.match(both, /额度已耗尽/);
  assert.match(both, /约 5 分钟后重置/);
  assert.doesNotMatch(both, /约 30 分钟后重置/, '6000 不显示重置倒计时');
  assert.equal((both.match(/额度已耗尽/g) || []).length, 1);

  const noOfficial = renderQuotaRows({ now: 0, models: [
    row({ remainPercent: 100, resetAt: 20 * 60 * 60 * 1000, status: 'normal' }),
    row({ id: 'n', estimateQuota: 500, estimateUsed: 50, estimatePercent: 90, estimateResetAt: 20 * 60 * 60 * 1000 }),
  ] }).html;
  assert.doesNotMatch(noOfficial, /后重置/, '没有官方限流不显示倒计时');
  const limited = renderQuotaRows({ now: 0, models: [row({ limitResetAt: 3 * 60 * 60 * 1000, limitReason: 6004, estimateQuota: 500, estimateUsed: 200, estimatePercent: 60, estimateResetAt: 20 * 60 * 60 * 1000 })] }).html;
  assert.match(limited, /约 3 小时后重置/, '官方 6004 重置时刻优先于反推估值');
  assert.doesNotMatch(limited, /约 20 小时后重置/);
  const cleared = renderQuotaRows({ now: 4 * 60 * 60 * 1000, models: [row({ limitResetAt: 3 * 60 * 60 * 1000, limitReason: 6004 })] }).html;
  assert.doesNotMatch(cleared, /后重置/, '限流提前解除后倒计时立即清掉');
});

test('反推额度按行显示，官方百分比优先，字段缺失不出现 undefined', () => {
  const est = renderQuotaRows({ now: 0, models: [
    { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 40, resetAt: 0, status: 'normal', creditRate: 0 },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek', creditRate: 0.11, estimateQuota: 500, estimateUsed: 200, estimatePercent: 60, estimateResetAt: 90 * 60 * 1000 },
    { id: 'kimi', name: 'Kimi', creditRate: 1.62, estimateQuota: 300, estimateUsed: 300, estimatePercent: 0, estimateResetAt: 30 * 60 * 1000 },
  ] }).html;
  assert.equal((est.match(/剩余 40%/g) || []).length, 1);
  assert.match(est, /剩余 60%/);
  assert.match(est, /width:60%/);
  assert.doesNotMatch(est, /width:0%/);
  assert.doesNotMatch(est, /后重置/, '反推估值不显示重置倒计时');
  assert.equal((est.match(/is-exhausted/g) || []).length, 1);

  const missing = renderQuotaRows({ now: 0, models: [{ id: 'glm', name: 'GLM', creditRate: 0.69 }] }).html;
  assert.doesNotMatch(missing, /undefined/);
  assert.match(missing, /该模型额度需使用一天后达到限额后估算/);
  assert.doesNotMatch(missing, /wbs-model-quota-track/);
});

test('悬浮换算：按落库总额度乘剩余比例，缺额度或耗尽不编数字', () => {
  const credit = convertParts({ estimateQuota: 500 }, 60);
  assert.deepEqual([credit.credit, credit.token], ['剩余约 300.00 积分', '未知']);
  const full = convertParts({ estimateQuota: 500, estimateQuotaTokens: 1_000_000 }, 60);
  assert.deepEqual([full.credit, full.token], ['剩余约 300.00 积分', '约 600000 token']);
  const free = convertParts({ estimateQuota: 0, estimateQuotaTokens: 2_000_000 }, 82);
  assert.deepEqual([free.credit, free.token], ['剩余约 0.00 积分', '约 1640000 token'], '0 积分也照常换算');
  assert.equal(convertParts({ estimateQuota: 0 }, 82).token, '未知');
  assert.equal(convertParts({ estimateQuota: null }, 60), null);
  assert.equal(convertParts({ estimateQuota: 500 }, 0), null);
  assert.equal(convertParts({ estimateQuota: 500, estimateQuotaTokens: 0 }, 60).token, '未知');
  assert.equal(convertParts({ estimateQuota: 500, dayTokens: 500000, today: 250 }, 60).token, '未知', '不再用当日 token 比值换算');
});

test('换算提示挂在额度行上，无原生 title，无换算时不写空属性', () => {
  const row = { id: 'm', name: 'M', free: false, percent: null, estimatePercent: 60, estimateQuota: 500, resetAt: 0, estimateResetAt: 0, exhausted: false, limitResetAt: 0, limitReason: 0 };
  const html = rowHtml(row, { credit: '剩余约 300.00 积分', token: '约 600000 token' });
  assert.match(html, /class="wbs-model-quota-row[^"]*" data-wbs-quota-credit="剩余约 300\.00 积分" data-wbs-quota-token="约 600000 token"/);
  assert.doesNotMatch(html, / title=/);
  assert.doesNotMatch(rowHtml(row, null), /data-wbs-quota-credit/);
});

test('模型页不再有额度块，额度只在 daddy 小窗里显示', () => {
  assert.doesNotMatch(injectSource, /id="wbs-model-quota"|function renderModelQuota\(\)/);
  assert.match(injectSource, /function usageModelQuotaRowHtml\(/);
});
