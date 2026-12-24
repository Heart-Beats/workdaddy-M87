'use strict';
// 主题切换状态机行为：合并并发选择、CDP 不可用时保存待应用并重试、不暴露内部错误。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const block = inject.match(/\/\/ __wbsThemeStateBlockStart([\s\S]*?)\/\/ __wbsThemeStateBlockEnd/);
assert.ok(block, 'inject theme state block must exist');

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function fakeTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { if (listeners.has(type)) listeners.get(type).delete(fn); },
    dispatchEvent(event) { const set = listeners.get(event.type); if (set) for (const fn of Array.from(set)) fn(event); return true; },
  };
}
function fakeClock() {
  let serial = 0;
  const timers = new Map();
  const add = (fn, delay, repeat) => { const id = ++serial; timers.set(id, { fn, delay: Number(delay) || 0, repeat: !!repeat }); return id; };
  return {
    setTimeout: (fn, delay) => add(fn, delay, false), clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, delay) => add(fn, delay, true), clearInterval: (id) => timers.delete(id),
    runNext() {
      const entry = Array.from(timers.entries()).sort((a, b) => a[1].delay - b[1].delay || a[0] - b[0])[0];
      if (!entry) return false;
      const [id, timer] = entry;
      if (timer.repeat) timers.set(id, timer); else timers.delete(id);
      timer.fn(); return true;
    },
  };
}
function createHarness(options = {}) {
  const clock = fakeClock();
  const window = fakeTarget();
  const document = fakeTarget();
  document.visibilityState = 'visible';
  const status = { textContent: '', dataset: {}, setAttribute(name, value) { this.dataset[name] = value; } };
  const inputs = ['system', 'default', 'dark', 'eye-care', 'cyber-purple', 'nebula'].map((value) => ({
    value, checked: false, closest() { return { classList: { toggle() {} } }; },
  }));
  const storage = new Map();
  const calls = []; const toasts = []; const dismissed = []; const disposers = [];
  let apiHandler = options.api || (() => Promise.resolve({ ok: true, current: 'default', themes: [] }));
  const sandbox = {
    CAPS: options.caps || { nativeComposer: false, themeTakeover: true }, PROFILE_ID: options.profileId || 'codebuddy-cn',
    sessState: { themeTakeover: true }, root: {}, status, window, document,
    themePane: {
      querySelector: (selector) => (selector === '#wbs-theme-status' ? status : null),
      querySelectorAll: (selector) => (selector.indexOf('input[name="wbs-theme"]') >= 0 ? inputs : []),
    },
    localStorage: { getItem: (key) => (storage.has(key) ? storage.get(key) : null), setItem: (key, value) => storage.set(key, String(value)), removeItem: (key) => storage.delete(key) },
    api(path, opts) { calls.push({ path, opts }); return apiHandler(path, opts); },
    toast(message, isErr, targetRoot, level, id) { toasts.push({ message, isErr: !!isErr, level, id }); return id || String(toasts.length); },
    dismissToast(id) { dismissed.push(id); }, readNativeThemeId: () => null,
    syncGlassComposerTriggerBackgrounds() {}, syncWallpaperCardVisibility() {},
    wbsTranslateString: (value) => value, WBS_LANGUAGE: 'zh', alive: true,
    setBuildTimeout: (fn, delay) => clock.setTimeout(fn, delay), setBuildInterval: (fn, delay) => clock.setInterval(fn, delay),
    clearTimeout: (id) => clock.clearTimeout(id), clearInterval: (id) => clock.clearInterval(id),
    listen(target, type, handler) { target.addEventListener(type, handler); disposers.push(() => target.removeEventListener(type, handler)); },
    registerDisposer(fn) { disposers.push(fn); },
  };
  vm.createContext(sandbox);
  vm.runInContext(block[1] + `
    this.themeTest = {
      selectTheme, loadThemes, refreshThemeStatus,
      state: () => ({
        currentThemeId, themeSelectionSerial, themeApplyInFlight: themeApplyInFlight && themeApplyInFlight.id,
        themeQueuedThemeId, themePendingThemeId, themePendingPersisted, themeSavedThemeId,
        themeAppliedThemeId, themeStatus, themeToastPending, themeRetryTimer, themeSyncTimer,
      }),
      pendingKey: THEME_PENDING_KEY,
    };
  `, sandbox);
  return {
    ...sandbox.themeTest, clock, window, status, storage, calls, toasts, dismissed,
    setApi(handler) { apiHandler = handler; },
    dispose() { for (const fn of disposers) fn(); },
  };
}
async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}
const applyCalls = (h) => h.calls.filter((call) => call.path === '/api/theme-apply');
const lastBody = (h) => JSON.parse(applyCalls(h).at(-1).opts.body);
const themesOk = () => Promise.resolve({ ok: true, current: 'default', themes: [] });
const apiOf = (apply) => (path) => (path === '/api/themes' ? themesOk() : apply(path));
const appliedOk = (id, extra = {}) => Promise.resolve({ ok: true, id, saved: true, applied: true, ...extra });
const states = (h, keys) => keys.map((key) => h.state()[key]);

test('快速连续选择合并为最新主题，旧响应不能报告成功', async () => {
  const first = deferred(); const second = deferred(); const queue = [first, second];
  const h = createHarness({ api: apiOf(() => queue.shift().promise) });
  h.selectTheme('dark'); h.selectTheme('nebula'); h.selectTheme('eye-care');
  await flush();
  assert.deepEqual([applyCalls(h).length, lastBody(h).id, h.state().currentThemeId], [1, 'dark', 'eye-care']);
  first.resolve({ ok: true, id: 'dark', saved: true, applied: true, dark: true });
  await flush();
  assert.deepEqual([applyCalls(h).length, lastBody(h).id, h.toasts.length], [2, 'eye-care', 0], '过期主题不得弹成功提示');
  second.resolve({ ok: true, id: 'eye-care', saved: true, applied: true });
  await flush();
  assert.deepEqual(states(h, ['themeAppliedThemeId']), ['eye-care']);
  assert.match(h.toasts[0].message, /已应用主题/);
});
test('相同主题在途去重，旧请求失败不覆盖新选择', async () => {
  const first = deferred(); const second = deferred(); const queue = [first, second];
  const h = createHarness({ api: apiOf(() => queue.shift().promise) });
  h.selectTheme('dark'); h.selectTheme('dark');
  await flush();
  assert.equal(applyCalls(h).length, 1);
  h.selectTheme('nebula');
  first.reject(new Error('CDP 未连接'));
  await flush();
  assert.deepEqual([h.state().currentThemeId, h.toasts.length, applyCalls(h).length], ['nebula', 0, 2], '被取代的错误不提示');
  second.resolve({ ok: true, id: 'nebula', saved: true, applied: true });
  await flush();
  assert.equal(h.state().themeAppliedThemeId, 'nebula');
});
test('CDP 不可用时保存待应用主题，只提示一次并在重试成功后清除', async () => {
  let attempts = 0;
  const h = createHarness({
    api: apiOf(() => {
      attempts++;
      if (attempts === 1) {
        const error = new Error('CDP 未连接');
        error.payload = { ok: false, error: 'CDP 未连接' };
        return Promise.reject(error);
      }
      return appliedOk('dark', { dark: true });
    }),
  });
  h.selectTheme('dark');
  await flush();
  assert.deepEqual(states(h, ['currentThemeId', 'themePendingThemeId', 'themePendingPersisted', 'themeStatus']),
    ['dark', 'dark', true, 'saved']);
  assert.equal(h.toasts.length, 1);
  assert.match(h.toasts[0].message, /CDP 未连接/);
  assert.doesNotMatch(h.toasts[0].message, /Error|stack|at /i);
  assert.ok(h.storage.get(h.pendingKey));
  h.refreshThemeStatus(); h.refreshThemeStatus();
  await flush();
  assert.equal(h.toasts.length, 1, '状态刷新不得重复弹提示');
  assert.ok(h.clock.runNext(), '待应用主题自动重试');
  await flush();
  assert.deepEqual(states(h, ['themePendingThemeId', 'themeAppliedThemeId', 'themeStatus']), [null, 'dark', 'applied']);
  assert.equal(h.storage.has(h.pendingKey), false);
  assert.deepEqual(h.dismissed, ['wbs-theme-cdp-pending']);
  assert.match(h.status.textContent, /已应用主题/);
});
test('daemon 已保存但未应用时显示双态不虚报成功，旧 daemon 浅色 applied=false 仍算已应用', async () => {
  const saved = createHarness({
    api: (path) => (path === '/api/themes'
      ? Promise.resolve({ ok: true, current: 'dark', saved: true, applied: false, state: 'saved', retryable: true, themes: [] })
      : Promise.resolve({ ok: true, id: 'dark', saved: true, applied: false, state: 'saved', reason: 'cdp-unavailable', retryable: true })),
  });
  saved.selectTheme('dark');
  await flush();
  assert.deepEqual(states(saved, ['themeStatus', 'themeAppliedThemeId']), ['saved', null]);
  assert.match(saved.status.textContent, /已保存主题/);
  assert.match(saved.status.textContent, /未应用/);
  assert.doesNotMatch(saved.toasts[0].message, /已应用主题/);

  const legacy = createHarness({ api: apiOf(() => Promise.resolve({ ok: true, id: 'default', applied: false, dark: false })) });
  legacy.selectTheme('default');
  await flush();
  assert.deepEqual(states(legacy, ['themeStatus', 'themeAppliedThemeId', 'themePendingThemeId']), ['applied', 'default', null]);
});
test('导航销毁按可恢复处理，未知失败回退选择且只显示通用错误', async () => {
  const recovery = createHarness({
    api: apiOf(() => {
      const error = new Error('Execution context was destroyed at secret/internal/path.js:42');
      error.payload = { ok: false, error: error.message };
      return Promise.reject(error);
    }),
  });
  recovery.selectTheme('nebula');
  await flush();
  assert.deepEqual(states(recovery, ['themeStatus', 'themePendingThemeId']), ['saved', 'nebula']);
  assert.equal(recovery.toasts.length, 1);
  assert.doesNotMatch(recovery.toasts[0].message, /secret|internal|path\.js|Execution context/i);

  const failure = createHarness({ api: apiOf(() => Promise.reject(new Error('secret/internal/path.js:42'))) });
  failure.selectTheme('dark');
  await flush();
  assert.deepEqual(states(failure, ['currentThemeId', 'themePendingThemeId', 'themeStatus']), ['default', null, 'error']);
  assert.match(failure.toasts[0].message, /主题应用失败 请重试/);
  assert.doesNotMatch(failure.toasts[0].message, /secret|internal|path\.js/);
});
test('daemon 取消的过期主题静默刷新，过期主题列表不覆盖新选择', async () => {
  const superseded = createHarness({
    api: apiOf(() => {
      const error = new Error('主题切换已被后续操作取消');
      error.payload = { ok: false, error: error.message, code: 'THEME_SUPERSEDED' };
      return Promise.reject(error);
    }),
  });
  superseded.selectTheme('dark');
  await flush();
  assert.deepEqual(states(superseded, ['currentThemeId', 'themePendingThemeId']), ['default', null]);
  assert.equal(superseded.toasts.length, 0);

  const themes = deferred();
  const stale = createHarness({ api: (path) => (path === '/api/themes' ? themes.promise : appliedOk('dark', { dark: true })) });
  const loading = stale.loadThemes();
  stale.selectTheme('dark');
  themes.resolve({ ok: true, current: 'default', themes: [] });
  await Promise.all([loading, flush()]);
  assert.deepEqual(states(stale, ['currentThemeId', 'themeAppliedThemeId']), ['dark', 'dark']);
});
test('CDP 请求挂起时先显示单条保存提示且不重复发送请求', async () => {
  const request = deferred();
  let attempts = 0;
  const h = createHarness({ api: apiOf(() => { attempts++; return request.promise; }) });
  h.selectTheme('dark');
  await flush();
  assert.equal(h.toasts.length, 0);
  assert.ok(h.clock.runNext());
  await flush();
  assert.deepEqual([attempts, h.state().themeStatus, h.toasts.length], [1, 'saved', 1]);
  assert.match(h.toasts[0].message, /主题已保存/);
  request.resolve({ ok: true, id: 'dark', saved: true, applied: true, dark: true });
  await flush();
  assert.deepEqual(states(h, ['themeStatus', 'themePendingThemeId']), ['applied', null]);
});
test('重连事件刷新状态并恢复导航前保存的主题', async () => {
  const h = createHarness({ api: apiOf(() => Promise.reject(new Error('本地 API 尚未连接'))) });
  h.selectTheme('dark');
  await flush();
  assert.equal(h.state().themePendingThemeId, 'dark');
  h.setApi(() => appliedOk('dark', { dark: true }));
  h.window.dispatchEvent({ type: 'workdaddy:cdp-status', detail: { connected: true } });
  await flush();
  assert.ok(h.clock.runNext());
  await flush();
  assert.deepEqual(states(h, ['themeAppliedThemeId', 'themePendingThemeId']), ['dark', null]);
});
