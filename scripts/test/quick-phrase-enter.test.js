'use strict';

// 快捷短语发送：优先聚焦发真实 Enter，3 秒内清空即成功；仅聚焦失败或明确未清空才回退点击。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function slice(from, to) {
  const start = daemonSource.indexOf(from);
  assert.ok(start > 0, '起点不存在: ' + from);
  const end = daemonSource.indexOf(to, start + from.length);
  assert.ok(end > start, '终点不存在: ' + to);
  return daemonSource.slice(start, end);
}

const helpers = (() => {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(
    slice('const QUICK_PHRASE_ENTER_CONFIRM_TIMEOUT_MS = 3000;', '/**\n * 新版 WorkBuddy')
      + '\nthis.api = { quickPhraseEnterOrClick, quickPhraseEnterFocusExpr, composerContentStateExpr, isRendererNavigationRace };',
    sandbox
  );
  return sandbox.api;
})();

function createDom(initialText, options = {}) {
  const state = { text: String(initialText || ''), focused: false };
  const editor = {
    tagName: 'DIV', value: state.text,
    get innerText() { return state.text; }, get textContent() { return state.text; },
    focus() { state.focused = true; }, scrollIntoView() {},
    closest(selector) { return selector === '.cr-input-box,.wb-home-composer' ? {} : null; },
    getBoundingClientRect() { return { width: 300, height: 40, top: 100, bottom: 140, left: 0, right: 300, x: 0, y: 100 }; },
    cloneNode() {
      const text = state.text;
      return { get innerText() { return text; }, get textContent() { return text; }, querySelectorAll() { return []; } };
    },
    querySelector() { return null; },
  };
  const document = {
    querySelector() { return null; },
    querySelectorAll(selector) { return options.missingEditor ? [] : (selector === '[contenteditable="true"],textarea' ? [editor] : []); },
  };
  const window = { getSelection() { return { selectAllChildren() {}, collapseToEnd() {} }; } };
  return { state, editor, document, window, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) };
}

function runExpression(expression, dom) {
  const sandbox = { document: dom.document, window: dom.window, getComputedStyle: dom.getComputedStyle };
  vm.createContext(sandbox);
  return vm.runInContext(expression, sandbox);
}

function setup(dom, sendOptions = {}, extra = {}) {
  const calls = [];
  const clicks = [];
  const clock = { now: 0, sleeps: [], nowFn: () => clock.now, sleep: async (ms) => { clock.sleeps.push(ms); clock.now += ms; } };
  const guardedSend = async (method, params = {}) => {
    calls.push({ method, params });
    if (method === 'Runtime.evaluate') {
      const error = sendOptions.evaluateError && sendOptions.evaluateError(params, dom);
      if (error) throw error;
      return { result: { value: runExpression(params.expression, dom) } };
    }
    if (method === 'Input.dispatchKeyEvent') {
      const error = sendOptions.keyError && sendOptions.keyError(params, dom);
      if (error) throw error;
      if (params.type === 'keyDown' && sendOptions.onEnter) sendOptions.onEnter(dom, params);
      return {};
    }
    throw new Error('unexpected CDP method ' + method);
  };
  const options = Object.assign({
    guardedSend, record: {}, focusExpr: helpers.quickPhraseEnterFocusExpr(), contentExpr: helpers.composerContentStateExpr(),
    isRendererNavigationRace: helpers.isRendererNavigationRace,
    click: async () => { clicks.push(1); }, log: () => {}, now: clock.nowFn, sleep: clock.sleep,
  }, extra);
  return { options, clock, calls, clicks };
}

test('Enter 发送成功：聚焦后发真实 Enter，清空即成功且不点击鼠标', async () => {
  const dom = createDom('继续执行');
  const h = setup(dom, { onEnter: (target) => { target.state.text = ''; } });
  const result = await helpers.quickPhraseEnterOrClick(h.options);
  assert.deepEqual([result.sent, result.reason, result.clicked, h.clicks.length, dom.state.focused, h.clock.sleeps.length], [true, 'cleared', false, 0, true, 0]);
  const keys = h.calls.filter((call) => call.method === 'Input.dispatchKeyEvent');
  assert.deepEqual(keys.map((event) => [event.params.type, event.params.key, event.params.code, event.params.windowsVirtualKeyCode]), [['keyDown', 'Enter', 'Enter', 13], ['keyUp', 'Enter', 'Enter', 13]]);
});

test('Enter 未清空、异常、导航竞争与聚焦失败的分支决策', async () => {
  const cases = [
    { name: '3 秒未清空回退点击', wait: 3000, expected: [false, 'not-cleared', true, 1] },
    { name: '确认阶段导航竞争不补点击', expected: [false, 'navigation-race', false, 0], send: { evaluateError: (params) => String(params.expression || '').includes('composer-after-submit') ? new Error('Execution context was destroyed') : null } },
    { name: 'keyDown 导航竞争不补点击', expected: [false, 'navigation-race', false, 0], send: { keyError: (params) => params.type === 'keyDown' ? new Error('Promise was collected') : null } },
    { name: 'Enter 普通异常不补点击', expected: [false, 'enter-error', false, 0], send: { keyError: () => new Error('CDP 请求超时: Input.dispatchKeyEvent') } },
    { name: '聚焦失败可回退点击', dom: { missingEditor: true }, expected: [false, 'focus-failed', true, 1] },
  ];
  for (const item of cases) {
    const dom = createDom('继续执行', item.dom || {});
    const h = setup(dom, item.send || {});
    const result = await helpers.quickPhraseEnterOrClick(h.options);
    assert.deepEqual([result.sent, result.reason, result.clicked, h.clicks.length], item.expected, item.name);
    if (item.wait) assert.equal(h.clock.now, item.wait, '确认窗口等满 3 秒再回退');
    if (item.dom && item.dom.missingEditor) assert.equal(h.calls.filter((call) => call.method === 'Input.dispatchKeyEvent').length, 0, '聚焦失败不能发送 Enter');
  }
});

test('聚焦与取消守卫仍然生效', async () => {
  let guardCalls = 0;
  const okBox = setup(createDom('继续执行'), { onEnter: (target) => { target.state.text = ''; } }, {
    record: { guard: async () => { guardCalls += 1; }, isCancelled: () => false },
  });
  assert.equal((await helpers.quickPhraseEnterOrClick(okBox.options)).sent, true);
  assert.ok(guardCalls >= 2, '聚焦前与发 Enter 前都要执行 guard');
  const cancelBox = setup(createDom('继续执行'), {}, { record: { isCancelled: () => true } });
  await assert.rejects(() => helpers.quickPhraseEnterOrClick(cancelBox.options), /任务已停止/);
});

function loadSendStashHarness(sendSelector = 'official-send-button') {
  const calls = [];
  const clickCalls = [];
  let phraseOptions = null;
  const cdpSend = async (method, params = {}) => {
    calls.push({ method, params });
    if (method === 'Input.insertText') return {};
    if (method !== 'Runtime.evaluate') throw new Error('unexpected CDP call ' + method);
    const expression = String(params.expression || '');
    if (expression === 'store-expr') return { result: { value: { unavailable: true } } };
    if (expression.includes('codebuddy-submit-once')) return { result: { value: { ok: true } } };
    if (expression.includes('未找到输入框')) return { result: { value: { ok: true, hasContent: false } } };
    if (expression.includes('未找到发送按钮')) return { result: { value: { ok: true, x: 100, y: 200, selector: sendSelector } } };
    if (expression.includes('composer-after-submit')) return { result: { value: { ok: true, hasContent: false } } };
    throw new Error('unexpected CDP expression ' + expression.slice(0, 80));
  };
  const sandbox = {
    cdp: { connected: true, targetUrl: 'file:///test' }, PROFILE: { id: 'workbuddy-cn' },
    COMPOSER_SUBMIT_CONFIRM_ATTEMPTS: 3, COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS: 0, cdpSend,
    waitAiIdle: async () => true, composerStoreTransferExpr: () => 'store-expr',
    quickPhraseEnterFocusExpr: helpers.quickPhraseEnterFocusExpr, composerContentStateExpr: helpers.composerContentStateExpr,
    quickPhraseEnterOrClick: async (options) => { phraseOptions = options; return { sent: true, clicked: false, reason: 'cleared' }; },
    cdpMouseClick: async (tag, x, y, options) => { clickCalls.push({ tag, x, y, options }); },
    isRendererNavigationRace: helpers.isRendererNavigationRace, log: () => {}, setTimeout: (fn) => { fn(); return 0; },
  };
  vm.createContext(sandbox);
  vm.runInContext(slice('async function sendStashToComposer(record) {', '// 读取当前会话输入框纯文本') + '\nthis.sendStashToComposer = sendStashToComposer;', sandbox);
  return { sandbox, calls, clickCalls, phraseOptions: () => phraseOptions };
}

test('非 CodeDaddy 分支接入 Enter 优先并保留确认循环与点击回退参数', async () => {
  const h = loadSendStashHarness();
  const result = await h.sandbox.sendStashToComposer({ content: { text: '你好', items: [] }, skipIdle: true });
  assert.deepEqual([result.sent, result.textLen], [true, 2]);
  const options = h.phraseOptions();
  assert.ok(options, '官方按钮分支必须调用 quickPhraseEnterOrClick');
  assert.deepEqual([options.focusExpr, options.contentExpr, options.isRendererNavigationRace], [
    helpers.quickPhraseEnterFocusExpr(), helpers.composerContentStateExpr(), helpers.isRendererNavigationRace,
  ]);
  await options.click();
  assert.deepEqual(JSON.parse(JSON.stringify(h.clickCalls)), [{ tag: 'automation:sendPhrase', x: 100, y: 200, options: { textLen: 2, button: { ok: true, x: 100, y: 200, selector: 'official-send-button' } } }], '点击回退必须带原发送按钮坐标与文案长度');
  assert.ok(h.calls.some((call) => call.method === 'Runtime.evaluate' && String(call.params.expression || '').includes('composer-after-submit')));
});

test('CodeDaddy Agents 与官方按钮保持原发送方式，不走 Enter 优先', async () => {
  const cases = [
    { selector: 'codebuddy-agents-send-button', clicks: 1, marker: 'composer-after-submit' },
    { selector: 'codebuddy-official-send-button', clicks: 0, marker: 'codebuddy-submit-once' },
  ];
  for (const item of cases) {
    const h = loadSendStashHarness(item.selector);
    const result = await h.sandbox.sendStashToComposer({ content: { text: '你好', items: [] }, skipIdle: true });
    assert.deepEqual([result.sent, result.textLen], [true, 2]);
    assert.equal(h.phraseOptions(), null, item.selector + ' 不能进入 Enter 优先');
    assert.equal(h.clickCalls.length, item.clicks);
    if (item.clicks) assert.deepEqual(JSON.parse(JSON.stringify(h.clickCalls)), [{ tag: 'automation:sendPhrase', x: 100, y: 200, options: { textLen: 2, button: { ok: true, x: 100, y: 200, selector: item.selector } } }]);
    for (const marker of [item.marker, 'composer-after-submit']) {
      assert.ok(h.calls.some((call) => call.method === 'Runtime.evaluate' && String(call.params.expression || '').includes(marker)), item.selector + ' 缺少 ' + marker);
    }
  }
});
