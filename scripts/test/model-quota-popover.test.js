'use strict';
// 小窗模型额度：当前模型单行、重置倒计时、宿主兜底、额度灯与悬浮浮层行为。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function functionBlock(marker) {
  const start = injectSource.indexOf(marker);
  assert.ok(start > 0, `缺少 ${marker}`);
  let depth = 0;
  for (let i = injectSource.indexOf('{', start); i < injectSource.length; i++) {
    if (injectSource[i] === '{') depth += 1;
    else if (injectSource[i] === '}' && --depth === 0) return injectSource.slice(start, i + 1);
  }
  throw new Error(`花括号不配对: ${marker}`);
}
function makeNodes() {
  const body = { innerHTML: '' };
  const headReset = { textContent: '', hidden: true };
  const section = { hidden: true, querySelector: (selector) => (selector === '.wbs-session-usage-quota-body' ? body : selector === '.wbs-session-usage-quota-reset' ? headReset : null) };
  const popover = { querySelector: (selector) => (selector === '.wbs-session-usage-quota' ? section : null) };
  return { popover, section, body, headReset };
}
function renderPopoverQuota(state) {
  const nodes = makeNodes();
  const sandbox = {
    isFinite, Number, String, Math, Object, Array, Date, WBS_LANGUAGE: 'zh', wbsTranslateString: (value) => value, fmtCredits: (value) => Number(value).toFixed(2),
    usageNumber: (value) => { const number = Number(value); return isFinite(number) && number >= 0 ? number : 0; }, formatUsageTokens: (value) => String(Math.round(value || 0)), esc: String, escAttr: String,
    api: () => ({ then() { return this; }, catch() { return this; } }), usageProviderBridge: () => sandbox.__bridge, __bridge: state.bridge || null,
    wbsUsagePlacement: (key) => (state.placement && state.placement[key]) || 'pop',
    conversationUsage: { popover: nodes.popover, modelOfficial: state.official || null, configuring: !!state.configuring, quotaHasRows: true },
  };
  vm.createContext(sandbox);
  const helpersStart = injectSource.indexOf('function usageModelFreeQuota(');
  const helpersEnd = injectSource.indexOf('function usageOfficialContext(');
  assert.ok(helpersStart > 0 && helpersEnd > helpersStart);
  vm.runInContext(injectSource.slice(helpersStart, helpersEnd), sandbox);
  for (const marker of ['function usageModelQuotaNum(', 'function usageModelQuotaRows(', 'function usageQuotaConvertParts(', 'function usageQuotaResetTextForRow(',
    'function usageModelQuotaRowHtml(', 'function usagePopoverQuotaKey(', 'function usagePopoverQuotaRows(', 'function renderUsagePopoverQuota(']) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  sandbox.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models: state.models || [], account: state.account || null, pending: false };
  sandbox.renderUsagePopoverQuota();
  return Object.assign(nodes, { sandbox });
}
function quotaLights(models) {
  const sandbox = { isFinite, Number, String, Math, Object, Array, Date, WBS_LANGUAGE: 'zh', wbsTranslateString: (value) => value, api: () => ({ then() { return this; }, catch() { return this; } }) };
  vm.createContext(sandbox);
  for (const marker of ['function usageModelQuotaNum(', 'function usageModelQuotaRows(', 'function usagePopoverQuotaKey(', 'function usageModelQuotaLightFor(', 'function usageModelQuotaLightLabel(']) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  sandbox.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models: models || [], account: null, pending: false };
  return { kind: (id) => sandbox.usageModelQuotaLightFor(id), label: (id) => sandbox.usageModelQuotaLightLabel(sandbox.usageModelQuotaLightFor(id)) };
}
const now = Date.now();
test('小窗只显示当前模型一行，无数据时给出提示且不展示账户积分', () => {
  const models = [
    { id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, todayCredits: 12 },
    { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 74, resetAt: now + 3 * 60 * 60 * 1000, status: 'normal', creditRate: 0 },
    { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62, limitResetAt: now + 30 * 60 * 1000, limitReason: 6000 },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11, estimateQuota: 500, estimateUsed: 300, estimatePercent: 40 },
  ];
  const { body } = renderPopoverQuota({ official: { modelId: 'hy4flash-free', modelName: 'Hy4 flash' }, models, account: { credits: 1234.5, todayCredits: 88.8 } });
  const rows = body.innerHTML.split('class="wbs-model-quota-row').slice(1);
  assert.equal(rows.length, 1);
  assert.match(rows[0], /^ is-current"/);
  assert.match(rows[0], /Hy4 flash/);
  assert.match(rows[0], /剩余 74%/);
  for (const hidden of ['Kimi-K3', 'DeepSeek-V4.1-Flash', '积分']) assert.equal(body.innerHTML.includes(hidden), false, `非当前模型或积分不应进入小窗: ${hidden}`);

  const empty = renderPopoverQuota({
    official: { modelId: 'kimi-k3-1', modelName: 'Kimi-K3' },
    models: [{ id: 'a', name: 'Model A', estimatePercent: 80, estimateQuota: 100 }, { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62 }],
  });
  const only = empty.body.innerHTML;
  assert.equal(only.split('class="wbs-model-quota-row').slice(1).length, 1);
  assert.match(only, /Kimi-K3/);
  assert.match(only, /该模型额度需使用一天后达到限额后估算/);
  assert.equal(only.includes('Model A'), false);
});
test('重置倒计时只在 6004 或免费官方刷新时刻生效，6000 与过期时刻不显示', () => {
  const busy = renderPopoverQuota({
    official: { modelId: 'kimi-k3-1', modelName: 'Kimi-K3' },
    models: [{ id: 'kimi-k3-1', name: 'Kimi-K3', limitResetAt: now + 30 * 60 * 1000, limitReason: 6000 }],
  });
  assert.match(busy.body.innerHTML, /请求受限/);
  assert.equal(busy.headReset.hidden, true);
  assert.equal(busy.headReset.textContent, '');
  assert.equal(busy.body.innerHTML.includes('约 30 分钟后重置'), false);

  const paid = renderPopoverQuota({
    official: { modelId: 'glm-5.4', modelName: 'GLM-5.4' },
    models: [{ id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, estimatePercent: 60, estimateResetAt: now + 20 * 60 * 60 * 1000, limitResetAt: now + 45 * 60 * 1000, limitReason: 6004 }],
  });
  assert.equal(paid.headReset.textContent, '约 45 分钟后重置');
  assert.equal(paid.headReset.hidden, false);
  assert.equal(paid.body.innerHTML.includes('后重置'), false);

  const free = renderPopoverQuota({
    official: { modelId: 'hy4flash-free', modelName: 'Hy4 flash' },
    models: [{ id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 36, resetAt: now + 90 * 60 * 1000, status: 'low', estimateResetAt: now + 20 * 60 * 60 * 1000 }],
  });
  assert.equal(free.headReset.textContent, '约 1 小时 30 分后重置');
  assert.equal(free.headReset.hidden, false);
  assert.equal(free.body.innerHTML.includes('约 20 小时后重置'), false);
  assert.match(free.body.innerHTML, /剩余 36%/);

  const cleared = renderPopoverQuota({ official: { modelId: 'glm-5.4', modelName: 'GLM-5.4' }, models: [{ id: 'glm-5.4', name: 'GLM-5.4', limitResetAt: now - 60 * 1000, limitReason: 6004 }] });
  assert.equal(cleared.headReset.hidden, true);
  const expired = renderPopoverQuota({ official: { modelId: 'hy4flash-free', modelName: 'Hy4 flash' }, models: [{ id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 100, resetAt: now - 60 * 1000, status: 'normal' }] });
  assert.equal(expired.headReset.hidden, true);
});
test('整张表读不到时按宿主 freeQuota 顶一行，都没有就整块收起', () => {
  const fallback = renderPopoverQuota({ models: [], bridge: { model: { selectedModel: { id: 'hy4flash-free' }, options: [{ id: 'hy4flash-free', name: 'Hy4 flash', freeQuota: { status: 'low', remainPercent: 19, resetAt: now + 90 * 60 * 1000 } }] } } });
  assert.equal(fallback.section.hidden, false);
  assert.match(fallback.body.innerHTML, /剩余 19%/);
  assert.equal(fallback.headReset.textContent, '约 1 小时 30 分后重置');
  assert.equal(fallback.headReset.hidden, false);
  assert.equal(fallback.sandbox.conversationUsage.quotaHasRows, true);
  const empty = renderPopoverQuota({ models: [], bridge: null });
  assert.deepEqual([empty.section.hidden, empty.body.innerHTML, empty.headReset.hidden, empty.headReset.textContent, empty.sandbox.conversationUsage.quotaHasRows], [true, '', true, '', false]);
});
test('显隐关掉后整块收起，设置模式里保留置灰形态', () => {
  const models = [{ id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 60, resetAt: 0, status: 'normal' }];
  const official = { modelId: 'hy4flash-free', modelName: 'Hy4 flash' };
  const off = renderPopoverQuota({ models, official, placement: { quota: 'off' } });
  assert.equal(off.section.hidden, true);
  assert.notEqual(off.body.innerHTML, '');
  assert.equal(renderPopoverQuota({ models, official, placement: { quota: 'off' }, configuring: true }).section.hidden, false);
  assert.equal(renderPopoverQuota({ models, official }).section.hidden, false);
});
test('模型下拉额度灯按剩余百分比分五档', () => {
  const lights = quotaLights([
    { id: 'ok-model', remainPercent: 80 }, { id: 'half-model', remainPercent: 50 }, { id: 'warn-model', remainPercent: 10 },
    { id: 'low-model', remainPercent: 9 }, { id: 'out-model', remainPercent: 0 }, { id: 'none-model' },
    { id: 'cap-model', limitResetAt: now + 60 * 1000, limitReason: 6004 }, { id: 'busy-model', limitResetAt: now + 60 * 1000, limitReason: 6000 },
  ]);
  const ids = ['ok-model', 'half-model', 'warn-model', 'low-model', 'out-model', 'none-model', 'cap-model', 'busy-model', 'missing-model'];
  assert.deepEqual(ids.map(lights.kind), ['ok', 'warn', 'warn', 'low', 'out', 'off', 'out', 'off', 'off']);
  assert.deepEqual(['ok-model', 'half-model', 'low-model', 'out-model', 'none-model'].map(lights.label), ['额度充足', '额度偏低', '额度紧张', '额度已耗尽', '额度未估算']);
});
function quotaTipSandbox() {
  const mounted = [];
  const sandbox = {
    esc: String, wbsTranslateString: (value) => value, WBS_LANGUAGE: 'zh',
    el: (tag, cls) => ({ tagName: String(tag).toUpperCase(), className: cls, id: '', hidden: true, innerHTML: '', style: {}, attrs: {}, isConnected: true,
      setAttribute(name, value) { this.attrs[name] = value; }, getBoundingClientRect: () => ({ left: 0, top: 0, right: 306, bottom: 100, width: 306, height: 100 }) }),
    mountPersistentOverlay: (node) => { mounted.push(node); }, document: { querySelector: () => null }, window: { innerWidth: 1440, innerHeight: 900 }, conversationUsage: {},
  };
  vm.createContext(sandbox);
  for (const marker of ['function usageQuotaTipNode(', 'function usageQuotaTipHtml(', 'function positionUsageQuotaTip(', 'function hideUsageQuotaTip(', 'function usageQuotaRowAtPointer(', 'function syncUsageQuotaTip(', 'function showUsageQuotaTip(']) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  return { sandbox, mounted };
}
function quotaTipRow(attrs) {
  return {
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    getBoundingClientRect: () => ({ left: 900, top: 400, right: 1040, bottom: 430, width: 140, height: 30 }),
  };
}
function quotaTipPosition(popRect, rowRect, tipRect, view) {
  const sandbox = { conversationUsage: { popover: { getBoundingClientRect: () => popRect } }, Math, Number, window: view };
  vm.createContext(sandbox);
  vm.runInContext(functionBlock('function positionUsageQuotaTip('), sandbox);
  const tip = { getBoundingClientRect: () => tipRect, style: {} };
  sandbox.positionUsageQuotaTip(tip, { getBoundingClientRect: () => rowRect });
  return tip.style;
}
test('额度行悬浮浮层与积分明细用同一组类名，只给剩余积分与 token 两个数', () => {
  const { sandbox, mounted } = quotaTipSandbox();
  const row = quotaTipRow({ 'data-wbs-quota-credit': '剩余约 7.14 积分', 'data-wbs-quota-token': '约 333.1K token' });
  sandbox.showUsageQuotaTip(row);
  const tip = sandbox.conversationUsage.quotaTip;
  assert.equal(tip.className, 'wbs-status-popover wbs-daily-popover is-credit is-passive');
  assert.equal(mounted.length, 1);
  assert.equal(tip.hidden, false);
  assert.match(tip.innerHTML, /<div class="wbs-credit-tip-value"><i class="credit"><\/i><b>剩余约 7\.14 积分<\/b><span>约 333\.1K token<\/span><\/div>/);
  assert.equal(/wbs-daily-manual|wbs-daily-popover-head|剩余 \d+%/.test(tip.innerHTML), false);
  const html = tip.innerHTML;
  sandbox.showUsageQuotaTip(row);
  assert.equal(tip.innerHTML, html);
  sandbox.hideUsageQuotaTip();
  assert.equal(tip.hidden, true);
  assert.equal(sandbox.conversationUsage.quotaTipRow, null);
});

test('没有换算时不弹空壳，缺 token 时第二段显示未知', () => {
  const { sandbox, mounted } = quotaTipSandbox();
  sandbox.showUsageQuotaTip(quotaTipRow({}));
  assert.equal(sandbox.conversationUsage.quotaTip, undefined);
  assert.equal(mounted.length, 0);
  sandbox.showUsageQuotaTip(quotaTipRow({ 'data-wbs-quota-credit': '剩余约 300.00 积分' }));
  const html = sandbox.conversationUsage.quotaTip.innerHTML;
  assert.match(html, /<b>剩余约 300\.00 积分<\/b>/);
  assert.match(html, /<span>未知<\/span>/);
});

test('额度浮层贴小窗外侧显示，两侧放不下时夹回视口', () => {
  const view = { innerWidth: 1440, innerHeight: 900 };
  const tip = { width: 306, height: 100 };
  const left = quotaTipPosition({ left: 1120, top: 120, right: 1360, bottom: 700 }, { left: 1140, top: 400, right: 1340, bottom: 430 }, tip, view);
  assert.equal(left.left, (1120 - 10 - 306) + 'px');
  assert.equal(left.top, '400px');
  assert.ok(parseInt(left.left, 10) + tip.width <= 1120);
  const right = quotaTipPosition({ left: 40, top: 120, right: 280, bottom: 700 }, { left: 60, top: 400, right: 260, bottom: 430 }, tip, view);
  assert.equal(right.left, (280 + 10) + 'px');
  const wide = { width: 1200, height: 100 };
  const clamped = quotaTipPosition({ left: 120, top: 120, right: 1320, bottom: 700 }, { left: 140, top: 400, right: 1340, bottom: 430 }, wide, view);
  assert.ok(parseInt(clamped.left, 10) >= 8 && parseInt(clamped.left, 10) + wide.width <= 1440 - 8);
});

test('指针离开额度行后浮层立刻收起，判定以命中测试为准', () => {
  const { sandbox } = quotaTipSandbox();
  const row = quotaTipRow({ 'data-wbs-quota-credit': '剩余约 7.14 积分' });
  sandbox.conversationUsage.quotaPointer = { x: 10, y: 10 };
  sandbox.document.elementFromPoint = () => ({ closest: (selector) => (selector === '.wbs-model-quota-row' ? row : null) });
  sandbox.syncUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, false);
  sandbox.document.elementFromPoint = () => ({ closest: () => null });
  sandbox.syncUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, true);
  assert.equal(sandbox.conversationUsage.quotaTipRow, null);
  sandbox.conversationUsage.quotaPointer = null;
  sandbox.syncUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, true);
});

test('进入设置模式时额度浮层收起且悬浮不再弹出', () => {
  assert.match(injectSource, /if \(on\) \{\s*closeUsageModelMenu\(\);\s*hideUsageContextGrid\(\);[\s\S]{0,160}conversationUsage\.quotaPointer = null;\s*hideUsageQuotaTip\(\);\s*\}/);
  const { sandbox } = quotaTipSandbox();
  const row = quotaTipRow({ 'data-wbs-quota-credit': '剩余约 7.14 积分' });
  sandbox.conversationUsage.configuring = true;
  sandbox.showUsageQuotaTip(row);
  assert.equal(sandbox.conversationUsage.quotaTip, undefined);
  assert.ok(!sandbox.conversationUsage.quotaTipRow);
  sandbox.conversationUsage.configuring = false;
  sandbox.showUsageQuotaTip(row);
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, false);
  sandbox.conversationUsage.configuring = true;
  sandbox.hideUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, true);
});

test('额度模块在排序、显隐、重绘与悬浮事件链路上已接线', () => {
  assert.match(injectSource, /var quotaSection = el\('div', 'wbs-session-usage-quota'\)/);
  assert.match(injectSource, /readUsageOrder\(USAGE_MODULE_ORDER_KEY, \['context', 'model', 'quota', 'controls'\]\)/);
  assert.match(injectSource, /renderUsageModelSelector\(popover, metrics\.official\);[\s\S]{0,80}renderUsagePopoverQuota\(metrics\.official\);/);
  assert.match(injectSource, /quota\.hidden = \(quotaOff \|\| conversationUsage\.quotaHasRows === false\) && !configuring;/);
  assert.match(injectSource, /listen\(quotaSection, 'mouseover', function \(event\) \{[\s\S]{0,200}closest\('\.wbs-model-quota-row'\)[\s\S]{0,80}showUsageQuotaTip\(row\)/);
  assert.match(injectSource, /var hit = document\.elementFromPoint\(point\.x, point\.y\);/);
  assert.match(injectSource, /closeUsageModelMenu\(\);\s*\n\s*hideUsageQuotaTip\(\);/);
  assert.doesNotMatch(injectSource, /wbs-model-quota-row[\s\S]{0,80}addEventListener\('click'/);
});
