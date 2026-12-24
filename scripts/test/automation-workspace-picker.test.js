'use strict';
// 自动化工作区选择器：表面解析、cwd 匹配、导航流程、发送后复核与 profile 校验。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
function extract(startMarker, endMarker) {
  const start = daemonSource.indexOf(startMarker);
  const end = daemonSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(start > 0 && end > start, `找不到区间: ${startMarker} -> ${endMarker}`);
  return daemonSource.slice(start, end);
}
function surfaceExpression(focusComposer = false) {
  const factory = new Function(extract('function automationAgentSurfaceExpression', 'async function readAutomationAgentSurface') + '\nreturn automationAgentSurfaceExpression;')();
  return factory(focusComposer);
}
function node(props = {}) {
  const attrs = props.attrs || {};
  const item = {
    tagName: props.tagName || 'DIV', className: props.className || '', innerText: props.text || '', textContent: props.text || '', children: props.children || [],
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    getBoundingClientRect: () => props.rect || { left: 10, top: 10, width: 100, height: 30, right: 110, bottom: 40 },
    closest: (selector) => (props.closest && props.closest[selector]) || null,
    querySelector: (selector) => (props.querySelector && props.querySelector[selector]) || null,
    querySelectorAll: (selector) => (props.querySelectorAll && props.querySelectorAll[selector]) || [],
    contains: (other) => other === item || (props.children || []).includes(other),
    cloneNode: () => ({ querySelectorAll: () => [], innerText: '', textContent: '' }),
    focus() {},
  };
  if (props.fiber) item.__reactFiber$ = props.fiber;
  return item;
}
const WORKSPACES = [
  { label: 'other', tooltip: 'D:\\Coding\\Project\\other' }, { label: 'redmiK40', tooltip: 'D:\\Coding\\Project\\other\\redmiK40' },
  { label: 'njgl', tooltip: 'D:\\Coding\\Project\\other\\njgl' }, { label: 'Switch2Android', tooltip: 'D:\\Coding\\Project\\other\\Switch2Android' },
  { label: 'CodexUsageMonitor', tooltip: 'D:\\Coding\\Project\\other\\CodexUsageMonitor' }, { label: 'rpa-ui_detection_model', tooltip: 'D:\\Coding\\Project\\python\\rpa-ui_detection_model' },
];
function menuItem(label, index, selected, options = {}) {
  const attrs = { role: 'menuitemradio', 'aria-checked': selected ? 'true' : 'false' };
  if (!options.omitPosinset) attrs['aria-posinset'] = String(options.posinset || index + 1);
  const items = options.items || WORKSPACES.map((item) => ({ ...item, selected: false }));
  const fiber = { memoizedProps: { className: 'wb-dropdown__item cr-workspace-picker-popover__item' }, return: { type: { name: 'DropdownMenuList' }, memoizedProps: { items } } };
  return node({ tagName: 'LI', className: 'wb-dropdown__item cr-workspace-picker-popover__item' + (selected ? ' wb-dropdown__item--selected' : ''), text: label, attrs,
    rect: { left: 670, top: 261 + index * 34, width: 222, height: 32, right: 892, bottom: 293 + index * 34 }, fiber });
}
function pickerDocument(options = {}) {
  const label = node({ className: 'cr-input-footer-item__label', text: options.boundLabel || '', attrs: { 'data-text': options.boundLabel || '' }, rect: { left: 700, top: 590, width: 80, height: 20 } });
  const picker = options.noPicker ? null : node({ tagName: 'BUTTON', className: 'cr-input-footer-item cr-workspace-picker', rect: { left: 677, top: 590, width: 120, height: 32 }, querySelector: { '.cr-input-footer-item__label': label } });
  const composer = options.newTask ? node({ className: '_editable_1cxd2_1', rect: { left: 200, top: 600, width: 600, height: 80 }, closest: { '.wb-home-composer': {} } }) : null;
  const tab = options.newTask || options.topButton ? node({ tagName: 'BUTTON', className: 'conversation-list-tab-button conversation-list-tab-button-box' + (options.newTask ? ' active' : ''), text: '新建任务', attrs: { 'aria-label': '新建任务' }, rect: { left: 113, top: 97.5, width: 120, height: 28 } }) : null;
  const menuItems = options.menuItems || [];
  const selectors = {
    '.cr-workspace-picker': picker ? [picker] : [],
    'li.cr-workspace-picker-popover__item': menuItems,
    'button.conversation-list-tab-button.active,button.conversation-list-tab-button.conversation-list-tab-button-box': tab ? [tab] : [],
    '[contenteditable="true"],textarea': composer ? [composer] : [],
    'button.conversation-list-tab-button.conversation-list-tab-button-box,button.conversation-list-tab-button,button[aria-label="新建任务"],button[aria-label="New Task"]': tab ? [tab] : [],
  };
  const documentValue = {
    querySelector: (selector) => (selector === '.cr-workspace-picker' ? picker : null),
    querySelectorAll: (selector) => selectors[selector] || [],
    elementFromPoint: () => options.elementAtPoint || null,
  };
  return { documentValue };
}
function probe(documentValue) {
  return new Function('document', 'getComputedStyle', 'window', 'return ' + surfaceExpression(false))(documentValue, () => ({ display: 'block', visibility: 'visible' }), {});
}
function navHarness(initial, handlers = {}) {
  const source = extract('// 归一化工作目录：统一分隔符', 'async function ensureAutomationNewTask');
  const calls = []; const logs = []; let state = JSON.parse(JSON.stringify(initial)); let fakeNow = 1000000;
  const apply = (patch) => { state = Object.assign({}, state, patch); };
  const stubs = {
    readAutomationAgentSurface: async () => JSON.parse(JSON.stringify(state)),
    cdpMouseClick: async (from, x, y) => { calls.push({ type: 'click', from, x, y }); if (handlers.click) handlers.click(from, x, y, apply, stubs); },
    cdpMouseMove: async (from, x, y) => { calls.push({ type: 'move', from, x, y }); if (handlers.move) handlers.move(from, x, y, apply, stubs); },
    cdpSend: async (method, params) => { calls.push({ type: 'send', method, params }); if (handlers.send) handlers.send(method, params, apply, stubs); return {}; },
    sleep: async (ms) => { fakeNow += Number(ms) || 0; if (handlers.sleep) await handlers.sleep(ms); },
    Date: { now: () => fakeNow }, log: () => {}, appendRunLog: (line) => { logs.push(String(line)); },
    sqliteQuery: async (sql, params) => { calls.push({ type: 'sql', sql, params }); return handlers.sqliteQuery ? handlers.sqliteQuery(sql, params, () => state) : []; },
  };
  const factory = new Function(...Object.keys(stubs), source + '\nreturn { normalizeAutomationWorkspaceCwd, automationPickerItemMatches, navigateAutomationWorkspace, verifyAutomationSessionWorkspaceCwd };');
  return { api: factory(...Object.values(stubs)), calls, logs, getState: () => state };
}
const SURFACE_BASE = { ready: true, newTaskReady: true, activeNewTask: true, hasComposer: true, boundWorkspace: '选择分组', boundWorkspaceFull: '选择分组', pickerTrigger: { x: 737, y: 606 }, pickerItems: [], button: null };
function pickerItemsFromMenu(selectedLabel) {
  return WORKSPACES.map((item, index) => ({ label: item.label, cwd: item.tooltip, selected: item.label === selectedLabel, x: 781, y: 261 + index * 34 + 16, clickable: true }));
}
test('选择分组下拉读取 label/cwd/选中态/坐标，posinset 缺失或错位时按 label 回退', () => {
  const items = WORKSPACES.map((item) => ({ ...item, selected: item.label === 'other' }));
  const menu = WORKSPACES.map((item, index) => menuItem(item.label, index, item.label === 'other', { items }));
  const parsed = probe(pickerDocument({ newTask: true, boundLabel: 'other', menuItems: menu, elementAtPoint: menu[0] }).documentValue);
  assert.deepEqual([parsed.newTaskReady, parsed.boundWorkspace, parsed.pickerTrigger], [true, 'other', { x: 737, y: 606 }]);
  assert.deepEqual(parsed.pickerItems.map((item) => item.label), ['other', 'redmiK40', 'njgl', 'Switch2Android', 'CodexUsageMonitor', 'rpa-ui_detection_model']);
  assert.deepEqual([parsed.pickerItems[0].cwd, parsed.pickerItems[0].selected, parsed.pickerItems[0].clickable, parsed.pickerItems[0].x, parsed.pickerItems[0].y], ['D:\\Coding\\Project\\other', true, true, 781, 277]);
  assert.equal('workspaces' in parsed, false);
  const reversed = WORKSPACES.map((item) => ({ ...item, selected: false })).reverse();
  const fallback = probe(pickerDocument({ newTask: true, boundLabel: '选择分组', menuItems: [menuItem('njgl', 0, false, { items: reversed, omitPosinset: true }), menuItem('other', 1, false, { items: reversed, posinset: 99 })] }).documentValue);
  assert.deepEqual(fallback.pickerItems.map((item) => [item.label, item.cwd]), [['njgl', 'D:\\Coding\\Project\\other\\njgl'], ['other', 'D:\\Coding\\Project\\other']]);
  const collapsed = probe(pickerDocument({ newTask: true, boundLabel: 'other' }).documentValue);
  assert.deepEqual([collapsed.pickerItems, collapsed.pickerTrigger, collapsed.boundWorkspace], [[], { x: 737, y: 606 }, 'other']);
});
test('未在新建任务页时只暴露顶部常驻入口，不混入侧栏 hover 入口', () => {
  const result = probe(pickerDocument({ topButton: true, noPicker: true }).documentValue);
  assert.deepEqual([result.newTaskReady, result.button, result.pickerTrigger, result.pickerItems, result.legacyWorkspaces], [false, { x: 173, y: 111.5 }, null, [], []]);
  const expression = surfaceExpression(false);
  const candidatesLine = expression.split('\n').find((line) => line.includes('var candidates=')) || '';
  assert.equal(candidatesLine.includes('workspace-new-task-button'), false);
  assert.match(expression, /legacyWorkspaces:legacyWorkspaceList/);
});
test('cwd 匹配归一化分隔符与大小写，workspace 名只比 label', () => {
  const { api } = navHarness(SURFACE_BASE);
  const item = { label: 'njgl', cwd: 'D:\\Coding\\Project\\other\\njgl' };
  assert.deepEqual(['D:\\Coding\\Project\\other\\njgl\\', 'D:/Coding/Project/other/njgl/', 'D:////Coding//Project///other/njgl//'].map(api.normalizeAutomationWorkspaceCwd),
    ['D:/Coding/Project/other/njgl', 'D:/Coding/Project/other/njgl', 'D:/Coding/Project/other/njgl']);
  assert.equal(api.normalizeAutomationWorkspaceCwd('\\\\server\\share\\\\dir\\'), '//server/share/dir');
  for (const cwd of ['D:/Coding/Project/other/njgl', 'D:\\Coding\\Project\\other\\njgl', 'd:/coding/project/other/NJGL/']) assert.equal(api.automationPickerItemMatches(item, cwd, ''), true, cwd);
  assert.equal(api.automationPickerItemMatches(item, 'D:/Coding/Project/other/other', ''), false);
  assert.equal(api.automationPickerItemMatches(item, '', 'njgl'), true);
  assert.equal(api.automationPickerItemMatches(item, '', 'nj'), false);
  assert.equal(api.automationPickerItemMatches(item, 'D:/Coding/Project/other/njgl', 'other'), false);
  assert.equal(api.automationPickerItemMatches({ label: 'x', cwd: '/Home/User/proj' }, '/home/user/proj', ''), false);
  assert.equal(api.automationPickerItemMatches({ label: 'x', cwd: '/Home/User/proj' }, '/Home/User/proj', ''), true);
});
test('cwd 模式依次点页签与选择器，已绑定与已选中时直接返回', async () => {
  const harness = navHarness({ ready: false, newTaskReady: false, hasComposer: false, button: { x: 173, y: 111.5 }, boundWorkspace: null, pickerTrigger: null, pickerItems: [] }, {
    click(from, x, y, apply) {
      if (from === 'automation:ensureNewTask') apply({ ready: true, newTaskReady: true, hasComposer: true, button: null, boundWorkspace: '选择分组', pickerTrigger: { x: 737, y: 606 }, pickerItems: [] });
      else if (from === 'automation:openWorkspacePicker') apply({ pickerItems: pickerItemsFromMenu('other') });
      else if (from === 'automation:workspacePickerItem') apply({ boundWorkspace: 'njgl', boundWorkspaceFull: 'njgl', pickerItems: [] });
    },
  });
  assert.deepEqual(await harness.api.navigateAutomationWorkspace({ cwd: 'D:/Coding/Project/other/njgl', workspace: '' }), { ok: true, bound: 'njgl', label: 'njgl', cwd: 'D:\\Coding\\Project\\other\\njgl' });
  assert.deepEqual(harness.calls.filter((call) => call.type === 'click').map((call) => call.from), ['automation:ensureNewTask', 'automation:openWorkspacePicker', 'automation:workspacePickerItem']);
  const pick = harness.calls.find((call) => call.from === 'automation:workspacePickerItem');
  assert.deepEqual({ x: pick.x, y: pick.y }, { x: 781, y: 261 + 2 * 34 + 16 });
  const bound = navHarness({ ...SURFACE_BASE, boundWorkspace: 'other', boundWorkspaceFull: 'other' });
  assert.deepEqual(await bound.api.navigateAutomationWorkspace({ cwd: '', workspace: 'other' }), { ok: true, already: true, bound: 'other', label: 'other', cwd: '' });
  assert.equal(bound.calls.length, 0);
  const selected = navHarness({ ...SURFACE_BASE, boundWorkspace: 'njgl', boundWorkspaceFull: 'njgl' }, {
    click(from, x, y, apply) { if (from === 'automation:openWorkspacePicker') apply({ pickerItems: pickerItemsFromMenu('njgl') }); if (from === 'automation:workspacePickerItem') throw new Error('不应点击已选中的项'); },
    send(method, params, apply) { if (params && params.key === 'Escape') apply({ pickerItems: [] }); },
  });
  assert.deepEqual(await selected.api.navigateAutomationWorkspace({ cwd: 'D:\\Coding\\Project\\other\\njgl', workspace: '' }), { ok: true, already: true, bound: 'njgl', label: 'njgl', cwd: 'D:\\Coding\\Project\\other\\njgl' });
  assert.equal(selected.calls.some((call) => call.type === 'send' && call.params.key === 'Escape'), true);
  assert.equal(selected.calls.some((call) => call.from === 'automation:workspacePickerItem'), false);
});
test('找不到目标、同名多选与选择器降级按约定报错或延后', async () => {
  const missing = navHarness(SURFACE_BASE, { click(from, x, y, apply) { if (from === 'automation:openWorkspacePicker') apply({ pickerItems: pickerItemsFromMenu('other') }); } });
  await assert.rejects(() => missing.api.navigateAutomationWorkspace({ cwd: '', workspace: 'Hello World' }), /未在分组选择器中找到工作区 Hello World 可选 other, redmiK40/);
  const dupItems = pickerItemsFromMenu('').concat([{ label: 'dup', cwd: 'D:\\Work\\dup-b', selected: false, x: 781, y: 600, clickable: true }, { label: 'dup', cwd: 'D:\\Work\\dup-a', selected: false, x: 781, y: 634, clickable: true }]);
  const dupHandlers = { click(from, x, y, apply) { if (from === 'automation:openWorkspacePicker') apply({ pickerItems: dupItems }); if (from === 'automation:workspacePickerItem') apply({ boundWorkspace: 'dup', boundWorkspaceFull: 'dup', pickerItems: [] }); } };
  await assert.rejects(() => navHarness(SURFACE_BASE, dupHandlers).api.navigateAutomationWorkspace({ cwd: '', workspace: 'dup' }), /分组选择器中有多个匹配的工作区 dup 请改用 cwd 精确指定/);
  const byCwd = navHarness(SURFACE_BASE, dupHandlers);
  assert.deepEqual(await byCwd.api.navigateAutomationWorkspace({ cwd: 'D:/Work/dup-a', workspace: '' }), { ok: true, bound: 'dup', label: 'dup', cwd: 'D:\\Work\\dup-a' });
  const unavailable = navHarness({ ...SURFACE_BASE, pickerTrigger: null, pickerItems: [], boundWorkspace: '选择分组' });
  assert.deepEqual(await unavailable.api.navigateAutomationWorkspace({ cwd: 'D:/Coding/Project/other/njgl', workspace: '' }), { ok: false, deferred: true, reason: 'picker-unavailable', cwd: 'D:/Coding/Project/other/njgl', name: '', label: '' });
  assert.deepEqual([unavailable.calls.filter((call) => call.type === 'click').length, unavailable.logs.includes('session:workspace:picker-unavailable')], [0, true]);
  const notOpen = navHarness(SURFACE_BASE, { click(from) { if (from !== 'automation:openWorkspacePicker') throw new Error('unexpected click ' + from); } });
  assert.deepEqual(await notOpen.api.navigateAutomationWorkspace({ cwd: '', workspace: 'njgl' }), { ok: false, deferred: true, reason: 'picker-not-open', cwd: '', name: 'njgl', label: 'njgl' });
  assert.equal(notOpen.logs.includes('session:workspace:picker-not-open'), true);
});
test('选择器不可用时回退旧版侧栏分组，找不到目标仍降级放行', async () => {
  const entry = { cwd: 'D:\\Old\\proj', displayName: 'proj', groupKey: 'g', header: { x: 60, y: 200 }, button: { x: 200, y: 200 }, clickable: false };
  const harness = navHarness({ ...SURFACE_BASE, pickerTrigger: null, boundWorkspace: '选择分组', legacyWorkspaces: [entry] }, {
    move(from, x, y, apply) { assert.equal(from, 'automation:workspaceHover'); apply({ legacyWorkspaces: [{ ...entry, clickable: true }] }); },
    click(from, x, y, apply) { if (from === 'automation:workspaceNewTask') apply({ boundWorkspace: 'proj', boundWorkspaceFull: 'proj' }); },
  });
  assert.deepEqual(await harness.api.navigateAutomationWorkspace({ cwd: 'D:////Old//proj', workspace: '' }), { ok: true, bound: 'proj', label: 'proj', cwd: 'D:\\Old\\proj' });
  assert.equal(harness.logs.includes('session:workspace:legacy-fallback'), true);
  assert.deepEqual(harness.calls.filter((call) => call.type === 'move' || call.from).slice(0, 2).map((call) => call.type + ':' + call.from), ['move:automation:workspaceHover', 'click:automation:workspaceNewTask']);
  const miss = navHarness({ ...SURFACE_BASE, pickerTrigger: null, legacyWorkspaces: [{ ...entry, clickable: false }] });
  const result = await miss.api.navigateAutomationWorkspace({ cwd: '', workspace: 'missing' });
  assert.deepEqual([result.deferred, result.reason, miss.logs.includes('session:workspace:legacy-miss')], [true, 'picker-unavailable', true]);
});
test('发送后复核跳过空目标，落库一致通过，不一致与超时报错', async () => {
  const skipped = navHarness(SURFACE_BASE);
  assert.deepEqual(await skipped.api.verifyAutomationSessionWorkspaceCwd({ conversationId: 'c-1', expectedCwd: '', deferredReason: 'picker-unavailable' }), { ok: false, skipped: true });
  assert.equal(skipped.calls.some((call) => call.type === 'sql'), false);
  const okHarness = navHarness(SURFACE_BASE, { sqliteQuery(sql, params) { assert.match(sql, /SELECT cwd FROM sessions WHERE id = \?/); assert.deepEqual(params, ['c-9']); return [{ cwd: 'D:\\Coding\\Project\\Other\\NJGL' }]; } });
  assert.deepEqual(await okHarness.api.verifyAutomationSessionWorkspaceCwd({ conversationId: 'c-9', expectedCwd: 'd:////coding//project/other/njgl/', deferredReason: 'picker-not-open' }), { ok: true, cwd: 'D:\\Coding\\Project\\Other\\NJGL' });
  const mismatch = navHarness(SURFACE_BASE, { sqliteQuery() { return [{ cwd: 'D:/Coding/Project/WorkBuddy/2026-12-15-10-00-00' }]; } });
  await assert.rejects(() => mismatch.api.verifyAutomationSessionWorkspaceCwd({ conversationId: 'c-2', expectedCwd: 'D:/Coding/Project/other/njgl', deferredReason: 'picker-unavailable' }),
    /会话已创建 但落库工作目录为 D:\/Coding\/Project\/WorkBuddy\/2026-12-15-10-00-00 与目标 D:\/Coding\/Project\/other\/njgl 不一致/);
  assert.equal(mismatch.logs.includes('session:workspace:db-verify:mismatch'), true);
  const timeout = navHarness(SURFACE_BASE, { sqliteQuery() { return []; } });
  await assert.rejects(() => timeout.api.verifyAutomationSessionWorkspaceCwd({ conversationId: 'c-3', expectedCwd: 'D:/Coding/Project/other', timeoutMs: 2000 }),
    /未能在 2 秒内确认会话落库的工作目录 目标 D:\/Coding\/Project\/other 请手动核对/);
  assert.deepEqual([timeout.logs.some((line) => line.startsWith('session:workspace:db-verify-timeout')), timeout.calls.filter((call) => call.type === 'sql').length], [true, 8]);
});
test('能力协议按传入 profileId 生成 session.create 说明与示例', () => {
  const automation = require('../automation.js');
  assert.match(automation.capabilityText('zh', 'workbuddy-ai'), /WorkBuddy AI 默认目录/);
  assert.match(automation.capabilityText('zh', 'workbuddy-ai'), /"cwd": "\/Users\/me\/project"/);
  const cnZh = automation.capabilityText('zh', 'codebuddy-cn');
  assert.match(cnZh, /WorkBuddy Code CN 默认目录/);
  assert.doesNotMatch(cnZh, /"cwd": "\/Users\/me\/project"/);
  assert.match(automation.capabilityText('en', 'workbuddy-ai'), /WorkBuddy AI default directory/);
  assert.match(automation.capabilityText('zh', 'workbuddy-cn'), /通过新建任务页底部的分组选择器绑定并校验/);
});
test('任务包预检、导入与内置任务校验按 profileId 判断 cwd 支持，环境变量仅兜底', (t) => {
  const automation = require('../automation.js');
  const { previewPackage } = require('../automation-packages.js');
  const { previewImport } = require('../automation-transfer.js');
  const task = { schemaVersion: 3, id: 'profile-validation', name: 'profile validation', enabled: true, trigger: { type: 'manual' }, steps: [{ op: 'session.create', message: '你好', cwd: '/tmp/project' }] };
  const document = { task };
  const oldProfileEnv = process.env.WBSWITCH_PROFILE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-profile-validation-'));
  t.after(() => {
    if (oldProfileEnv === undefined) delete process.env.WBSWITCH_PROFILE; else process.env.WBSWITCH_PROFILE = oldProfileEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.WBSWITCH_PROFILE = 'workbuddy-cn';
  const blocked = previewPackage(document, { runtime: { profileId: 'codebuddy-cn' } });
  assert.deepEqual([blocked.compatible, blocked.issues.some((issue) => issue.code === 'invalid_task' && /不支持为自动化新会话指定工作目录或工作区/.test(issue.message))], [false, true]);
  assert.equal(previewPackage(document, { runtime: { profileId: 'workbuddy-cn' } }).compatible, true);
  const payload = { content: JSON.stringify(task), encoding: 'utf8' };
  assert.deepEqual([previewImport(payload, [], { profileId: 'codebuddy-cn' }).entries[0].compatible, previewImport(payload, [], { profileId: 'workbuddy-cn' }).entries[0].compatible], [false, true]);
  assert.equal(previewPackage(document, { runtime: {} }).compatible, true);
  process.env.WBSWITCH_PROFILE = 'codebuddy-cn';
  assert.equal(previewPackage(document, { runtime: {} }).compatible, false);
  process.env.WBSWITCH_PROFILE = 'workbuddy-cn';
  const presetFile = path.join(dir, 'preset.json');
  fs.writeFileSync(presetFile, JSON.stringify(task));
  assert.throws(() => automation.installBuiltinTask(dir, presetFile, { id: 'codebuddy-cn', kind: 'codebuddy', apiHost: 'https://www.codebuddy.cn' }), /不支持为自动化新会话指定工作目录或工作区/);
});
test('session.create 回执确认后复核落库目录，ensure 对 deferred 结果不抛绑定不符', () => {
  const sessionSlice = extract("if (op === 'session.create' && !isCodeBuddyProfile() && (detail.cwd || detail.workspace)) {", 'return lastReceipt;');
  for (const token of ['verifyAutomationSessionWorkspaceCwd({', 'expectedWorkspaceCwd', 'workspaceVerified', 'session:workspace:unverified']) assert.ok(sessionSlice.includes(token), token);
  const ensureSlice = extract('async function ensureAutomationNewTask', 'const originalDraftText = surface.composerText;');
  for (const token of ['if (navigated && navigated.deferred)', 'deferredWorkspace', '新建任务页当前绑定工作区为']) assert.ok(ensureSlice.includes(token), token);
});
