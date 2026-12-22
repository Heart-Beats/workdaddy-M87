'use strict';

// 快捷短语发送：优先聚焦输入框发送真实 Enter，3 秒内清空即成功；
// 只有聚焦失败或明确 3 秒未清空且非导航竞争时才回退一次坐标点击。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function slice(from, to) {
  const start = daemonSource.indexOf(from);
  assert.ok(start > 0, '起点不存在: ' + from);
  const end = daemonSource.indexOf(to, start + from.length);
  assert.ok(end > start, '终点不存在: ' + to);
  return daemonSource.slice(start, end);
}

const helperSource = slice(
  'const QUICK_PHRASE_ENTER_CONFIRM_TIMEOUT_MS = 3000;',
  '/**\n * 新版 WorkBuddy'
);

function loadHelpers() {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(
    helperSource + '\n' +
      'this.tryQuickPhraseEnterSubmit = tryQuickPhraseEnterSubmit;' +
      'this.quickPhraseEnterOrClick = quickPhraseEnterOrClick;' +
      'this.quickPhraseEnterFocusExpr = quickPhraseEnterFocusExpr;' +
      'this.composerContentStateExpr = composerContentStateExpr;' +
      'this.isRendererNavigationRace = isRendererNavigationRace;',
    sandbox
  );
  return sandbox;
}

const helpers = loadHelpers();

function createDom(initialText, options = {}) {
  const state = { text: String(initialText || ''), focused: false, focusCalls: 0 };
  const editor = {
    tagName: 'DIV',
    value: state.text,
    get innerText() { return state.text; },
    get textContent() { return state.text; },
    focus() { state.focused = true; state.focusCalls++; },
    scrollIntoView() {},
    closest(selector) {
      if (selector === '.wbs-root') return null;
      if (selector === '.cr-input-box,.wb-home-composer') return {};
      return null;
    },
    getBoundingClientRect() {
      return { width: 300, height: 40, top: 100, bottom: 140, left: 0, right: 300, x: 0, y: 100 };
    },
    cloneNode() {
      const text = state.text;
      return {
        get innerText() { return text; },
        get textContent() { return text; },
        querySelectorAll() { return []; },
      };
    },
    querySelector() { return null; },
  };
  const document = {
    querySelector() { return null; },
    querySelectorAll(selector) {
      if (options.missingEditor) return [];
      if (selector === '[contenteditable="true"],textarea') return [editor];
      return [];
    },
  };
  const window = {
    getSelection() {
      return { selectAllChildren() {}, collapseToEnd() {} };
    },
  };
  return {
    state,
    editor,
    document,
    window,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
  };
}

function runExpression(expression, dom) {
  const sandbox = {
    document: dom.document,
    window: dom.window,
    getComputedStyle: dom.getComputedStyle,
  };
  vm.createContext(sandbox);
  return vm.runInContext(expression, sandbox);
}

function makeGuardedSend(dom, options = {}) {
  const calls = [];
  const guardedSend = async (method, params = {}) => {
    calls.push({ method, params });
    if (method === 'Runtime.evaluate') {
      if (options.evaluateError) {
        const error = options.evaluateError(params, dom);
        if (error) throw error;
      }
      return { result: { value: runExpression(params.expression, dom) } };
    }
    if (method === 'Input.dispatchKeyEvent') {
      if (options.keyError) {
        const error = options.keyError(params, dom);
        if (error) throw error;
      }
      if (params.type === 'keyDown' && options.onEnter) options.onEnter(dom, params);
      return {};
    }
    throw new Error('unexpected CDP method ' + method);
  };
  return { guardedSend, calls };
}

function fakeClock() {
  const clock = { now: 0, sleeps: [] };
  clock.nowFn = () => clock.now;
  clock.sleep = async (ms) => {
    clock.sleeps.push(ms);
    clock.now += ms;
  };
  return clock;
}

function baseOptions(guardedSend, clock, click, extra = {}) {
  const logs = [];
  return Object.assign({
    guardedSend,
    record: {},
    focusExpr: helpers.quickPhraseEnterFocusExpr(),
    contentExpr: helpers.composerContentStateExpr(),
    isRendererNavigationRace: helpers.isRendererNavigationRace,
    click,
    log: (message) => logs.push(message),
    now: clock.nowFn,
    sleep: clock.sleep,
    logs,
  }, extra);
}

test('Enter 发送成功：聚焦后发真实 Enter，输入框清空即成功且不点击鼠标', async () => {
  const dom = createDom('继续执行');
  const { guardedSend, calls } = makeGuardedSend(dom, {
    onEnter: (target) => { target.state.text = ''; },
  });
  const clock = fakeClock();
  let clicks = 0;
  const options = baseOptions(guardedSend, clock, async () => { clicks++; });
  const result = await helpers.quickPhraseEnterOrClick(options);

  assert.equal(result.sent, true);
  assert.equal(result.reason, 'cleared');
  assert.equal(result.clicked, false);
  assert.equal(clicks, 0, 'Enter 已发送成功时不能回退坐标点击');
  assert.equal(dom.state.focused, true, '发送前必须聚焦输入框');
  assert.equal(clock.sleeps.length, 0, '清空后立刻成功，不空等');
  const keyEvents = calls.filter((call) => call.method === 'Input.dispatchKeyEvent');
  assert.equal(keyEvents.length, 2, '只发一次 keyDown 与一次 keyUp');
  assert.deepEqual(
    keyEvents.map((event) => [event.params.type, event.params.key, event.params.code, event.params.windowsVirtualKeyCode, event.params.nativeVirtualKeyCode]),
    [['keyDown', 'Enter', 'Enter', 13, 13], ['keyUp', 'Enter', 'Enter', 13, 13]]
  );
});

test('Enter 3 秒内未清空：等满 3 秒后回退原坐标点击一次', async () => {
  const dom = createDom('继续执行');
  const { guardedSend, calls } = makeGuardedSend(dom);
  const clock = fakeClock();
  let clicks = 0;
  const options = baseOptions(guardedSend, clock, async () => { clicks++; });
  const result = await helpers.quickPhraseEnterOrClick(options);

  assert.equal(result.sent, false);
  assert.equal(result.reason, 'not-cleared');
  assert.equal(result.clicked, true);
  assert.equal(clicks, 1, '明确未清空时只回退点击一次');
  assert.equal(clock.now, 3000, '确认窗口必须等满 3 秒再回退');
  assert.equal(clock.sleeps.reduce((sum, ms) => sum + ms, 0), 3000);
  assert.equal(calls.filter((call) => call.method === 'Input.dispatchKeyEvent').length, 2, '只发送一次 Enter');
});

test('Enter 导航竞争：渲染器重建时不补点击', async () => {
  const dom = createDom('继续执行');
  let clicks = 0;
  const clock = fakeClock();

  // 情况 1：Enter 按键事件后渲染器导航，CDP 报告执行上下文被销毁。
  const confirmRace = makeGuardedSend(dom, {
    evaluateError: (params) => {
      if (String(params.expression || '').includes('composer-after-submit')) {
        return new Error('Execution context was destroyed');
      }
      return null;
    },
  });
  const result1 = await helpers.quickPhraseEnterOrClick(
    baseOptions(confirmRace.guardedSend, clock, async () => { clicks++; })
  );
  assert.equal(result1.sent, false);
  assert.equal(result1.reason, 'navigation-race');
  assert.equal(result1.clicked, false);
  assert.equal(clicks, 0, '确认阶段导航竞争说明消息可能已发出，不能再补点击');

  // 情况 2：Enter keyDown 直接触发导航竞争。
  const keyRace = makeGuardedSend(dom, {
    keyError: (params) => params.type === 'keyDown' ? new Error('Promise was collected') : null,
  });
  const result2 = await helpers.quickPhraseEnterOrClick(
    baseOptions(keyRace.guardedSend, clock, async () => { clicks++; })
  );
  assert.equal(result2.sent, false);
  assert.equal(result2.reason, 'navigation-race');
  assert.equal(result2.clicked, false);
  assert.equal(clicks, 0, 'Enter 路径导航竞争不能补点击');
});

test('Enter 路径普通异常：不补点击，避免重复发送或点到停止按钮', async () => {
  const dom = createDom('继续执行');
  let clicks = 0;
  const clock = fakeClock();
  const { guardedSend } = makeGuardedSend(dom, {
    keyError: () => new Error('CDP 请求超时: Input.dispatchKeyEvent'),
  });
  const result = await helpers.quickPhraseEnterOrClick(
    baseOptions(guardedSend, clock, async () => { clicks++; })
  );
  assert.equal(result.sent, false);
  assert.equal(result.reason, 'enter-error');
  assert.equal(result.clicked, false);
  assert.equal(clicks, 0, 'Enter 键异常后消息可能已发出，不补点击');
});

test('找不到输入框：聚焦失败可安全回退原坐标点击一次', async () => {
  const dom = createDom('继续执行', { missingEditor: true });
  const { guardedSend, calls } = makeGuardedSend(dom);
  const clock = fakeClock();
  let clicks = 0;
  const result = await helpers.quickPhraseEnterOrClick(
    baseOptions(guardedSend, clock, async () => { clicks++; })
  );
  assert.equal(result.sent, false);
  assert.equal(result.reason, 'focus-failed');
  assert.equal(result.clicked, true);
  assert.equal(clicks, 1, '聚焦失败可回退点击');
  assert.equal(calls.filter((call) => call.method === 'Input.dispatchKeyEvent').length, 0, '聚焦失败不能发送 Enter');
});

test('聚焦与取消守卫：record.guard 与 record.isCancelled 仍然生效', async () => {
  const dom = createDom('继续执行');
  const { guardedSend } = makeGuardedSend(dom, {
    onEnter: (target) => { target.state.text = ''; },
  });
  const clock = fakeClock();
  let guardCalls = 0;
  const options = baseOptions(guardedSend, clock, async () => {}, {
    record: {
      guard: async () => { guardCalls++; },
      isCancelled: () => false,
    },
  });
  const ok = await helpers.quickPhraseEnterOrClick(options);
  assert.equal(ok.sent, true);
  assert.ok(guardCalls >= 2, '聚焦前与发 Enter 前都要执行 guard');

  const cancelled = baseOptions(guardedSend, clock, async () => {}, {
    record: { isCancelled: () => true },
  });
  await assert.rejects(() => helpers.quickPhraseEnterOrClick(cancelled), /任务已停止/);
});

function loadSendStashHarness(overrides = {}, config = {}) {
  const sendFn = slice('async function sendStashToComposer(record) {', '// 读取当前会话输入框纯文本');
  const sendSelector = config.sendSelector || 'official-send-button';
  const calls = [];
  const clickCalls = [];
  let phraseOptions = null;
  const cdpSend = async (method, params = {}) => {
    calls.push({ method, params });
    if (method === 'Input.insertText') return {};
    if (method === 'Runtime.evaluate') {
      const expression = String(params.expression || '');
      if (expression === 'store-expr') return { result: { value: { unavailable: true } } };
      if (expression.includes('codebuddy-submit-once')) return { result: { value: { ok: true } } };
      if (expression.includes('未找到输入框')) return { result: { value: { ok: true, hasContent: false } } };
      if (expression.includes('未找到发送按钮')) {
        return { result: { value: { ok: true, x: 100, y: 200, selector: sendSelector } } };
      }
      if (expression.includes('composer-after-submit')) {
        return { result: { value: { ok: true, hasContent: false } } };
      }
    }
    throw new Error('unexpected CDP call ' + method + ' ' + String(params.expression || '').slice(0, 80));
  };
  const sandbox = Object.assign({
    cdp: { connected: true, targetUrl: 'file:///test' },
    PROFILE: { id: 'workbuddy-cn' },
    COMPOSER_SUBMIT_CONFIRM_ATTEMPTS: 3,
    COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS: 0,
    cdpSend,
    waitAiIdle: async () => true,
    composerStoreTransferExpr: () => 'store-expr',
    quickPhraseEnterFocusExpr: helpers.quickPhraseEnterFocusExpr,
    composerContentStateExpr: helpers.composerContentStateExpr,
    quickPhraseEnterOrClick: async (options) => {
      phraseOptions = options;
      return { sent: true, clicked: false, reason: 'cleared' };
    },
    cdpMouseClick: async (tag, x, y, options) => {
      clickCalls.push({ tag, x, y, options });
    },
    isRendererNavigationRace: helpers.isRendererNavigationRace,
    log: () => {},
    setTimeout: (fn) => { fn(); return 0; },
  }, overrides);
  vm.createContext(sandbox);
  vm.runInContext(sendFn + '\nthis.sendStashToComposer = sendStashToComposer;', sandbox);
  return { sandbox, calls, clickCalls, getPhraseOptions: () => phraseOptions };
}

test('sendStashToComposer：非 CodeDaddy 分支接入 Enter 优先并保留原有确认循环', async () => {
  const harness = loadSendStashHarness();
  const result = await harness.sandbox.sendStashToComposer({
    content: { text: '你好', items: [] },
    skipIdle: true,
  });
  assert.equal(result.sent, true);
  assert.equal(result.textLen, 2);
  const phraseOptions = harness.getPhraseOptions();
  assert.ok(phraseOptions, '非 CodeDaddy 官方按钮分支必须调用 quickPhraseEnterOrClick');
  assert.equal(phraseOptions.focusExpr, helpers.quickPhraseEnterFocusExpr());
  assert.equal(phraseOptions.contentExpr, helpers.composerContentStateExpr());
  assert.equal(phraseOptions.isRendererNavigationRace, helpers.isRendererNavigationRace,
    '必须复用 daemon 真实导航竞争判定');
  assert.equal(phraseOptions.isRendererNavigationRace(new Error('Execution context was destroyed')), true);
  assert.equal(phraseOptions.isRendererNavigationRace(new Error('CDP 请求超时')), false);
  await phraseOptions.click();
  assert.deepEqual(JSON.parse(JSON.stringify(harness.clickCalls)), [{
    tag: 'automation:sendPhrase',
    x: 100,
    y: 200,
    options: { textLen: 2, button: { ok: true, x: 100, y: 200, selector: 'official-send-button' } },
  }], '点击回退必须带原发送按钮坐标与文案长度');
  assert.ok(harness.calls.some((call) => call.method === 'Runtime.evaluate' &&
    String(call.params.expression || '').includes('composer-after-submit')), '发送后仍执行输入框清空确认循环');
});

test('sendStashToComposer：CodeDaddy Agents 发送按钮保持直接坐标点击，不走 Enter 优先', async () => {
  const harness = loadSendStashHarness({}, { sendSelector: 'codebuddy-agents-send-button' });
  const result = await harness.sandbox.sendStashToComposer({
    content: { text: '你好', items: [] },
    skipIdle: true,
  });
  assert.equal(result.sent, true);
  assert.equal(result.textLen, 2);
  assert.equal(harness.getPhraseOptions(), null, 'CodeDaddy Agents 页面不能进入 Enter 优先分支');
  assert.deepEqual(JSON.parse(JSON.stringify(harness.clickCalls)), [{
    tag: 'automation:sendPhrase',
    x: 100,
    y: 200,
    options: { textLen: 2, button: { ok: true, x: 100, y: 200, selector: 'codebuddy-agents-send-button' } },
  }], 'CodeDaddy Agents 必须直接按原坐标点击发送按钮');
  assert.ok(harness.calls.some((call) => call.method === 'Runtime.evaluate' &&
    String(call.params.expression || '').includes('composer-after-submit')), '发送后仍执行输入框清空确认循环');
});

test('sendStashToComposer：CodeDaddy 官方按钮保持 onClick 单次提交，不走 Enter 优先', async () => {
  const harness = loadSendStashHarness({}, { sendSelector: 'codebuddy-official-send-button' });
  const result = await harness.sandbox.sendStashToComposer({
    content: { text: '你好', items: [] },
    skipIdle: true,
  });
  assert.equal(result.sent, true);
  assert.equal(result.textLen, 2);
  assert.equal(harness.getPhraseOptions(), null, 'CodeDaddy 官方按钮不能进入 Enter 优先分支');
  assert.equal(harness.clickCalls.length, 0, 'CodeDaddy 官方按钮不能走鼠标坐标点击');
  assert.ok(harness.calls.some((call) => call.method === 'Runtime.evaluate' &&
    String(call.params.expression || '').includes('codebuddy-submit-once')), 'CodeDaddy 官方按钮应走 button.click() 单次提交');
  assert.ok(harness.calls.some((call) => call.method === 'Runtime.evaluate' &&
    String(call.params.expression || '').includes('composer-after-submit')), '发送后仍执行输入框清空确认循环');
});
