'use strict';

// 自动化任务的全局范围（x-workdaddy-account-uids: []）：
// 显式空数组是全局任务，同步/切号/保存都不能把它绑定到某个账号；
// 历史无范围字段的任务仍沿用首次同步绑定语义。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const automation = require('../automation.js');
const sync = require('../automation-account-sync.js');
const { readAutomations, writeAutomations, validateTask, isSupportedTaskSchema } = automation;
const {
  ACCOUNT_SCOPE_KEY,
  taskAccountUids,
  taskAccountScopeKind,
  isExplicitGlobalTask,
  normalizeAccountScopeInput,
  applyTaskAccountScopeForSave,
  scopeTaskToAccount,
  taskVisibleToAccount,
  readAccountAutomations,
  readAccountAutomationsForDisplay,
  countScopedTasks,
  syncAutomationsToAccount,
  moveAutomationsToAccount,
  selectScheduledTaskAccount,
} = sync;

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function temporaryDataDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-global-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeTask(id, extra = {}) {
  return Object.assign({
    schemaVersion: 3,
    id,
    name: '任务 ' + id,
    enabled: true,
    trigger: { type: 'manual' },
    schedule: { type: 'manual' },
    steps: [],
  }, extra);
}

function scheduledTask(id, extra = {}) {
  return makeTask(id, Object.assign({ schedule: { type: 'daily', time: '09:00' } }, extra));
}

test('显式 [] 是全局范围：同步与切号都不绑定、不复制，历史缺失范围仍按原语义绑定', (t) => {
  const dataDir = temporaryDataDir(t);
  writeAutomations(dataDir, [
    scheduledTask('task_explicit_global', { [ACCOUNT_SCOPE_KEY]: [] }),
    scheduledTask('task_legacy_global'),
    scheduledTask('task_scoped_a', { [ACCOUNT_SCOPE_KEY]: ['uid-a'] }),
  ]);

  assert.equal(taskAccountScopeKind({ [ACCOUNT_SCOPE_KEY]: [] }), 'global');
  assert.equal(isExplicitGlobalTask({ [ACCOUNT_SCOPE_KEY]: [] }), true);
  assert.equal(taskAccountScopeKind({}), 'legacy');
  assert.equal(isExplicitGlobalTask({}), false);
  assert.deepEqual(taskAccountUids({ [ACCOUNT_SCOPE_KEY]: [] }), []);

  // 显式 [] 不会被 scopeTaskToAccount 改成非空；历史无字段仍绑定当前账号。
  const explicitGlobal = { id: 'g', [ACCOUNT_SCOPE_KEY]: [] };
  assert.deepEqual(scopeTaskToAccount(explicitGlobal, 'uid-a'), explicitGlobal);
  assert.deepEqual(scopeTaskToAccount({ id: 'legacy' }, 'uid-a')[ACCOUNT_SCOPE_KEY], ['uid-a']);

  const synced = syncAutomationsToAccount(dataDir, 'uid-a', 'uid-b');
  assert.equal(synced.copied, 2, '只同步历史全局任务和已限定到来源账号的任务');
  let byId = new Map(readAutomations(dataDir).map((task) => [task.id, task]));
  assert.deepEqual(byId.get('task_explicit_global')[ACCOUNT_SCOPE_KEY], [], '显式全局任务保持 [] 原样');
  assert.deepEqual(byId.get('task_legacy_global')[ACCOUNT_SCOPE_KEY], ['uid-a', 'uid-b'], '历史任务首次同步沿用旧绑定语义');
  assert.deepEqual(byId.get('task_scoped_a')[ACCOUNT_SCOPE_KEY], ['uid-a', 'uid-b']);

  const again = syncAutomationsToAccount(dataDir, 'uid-a', 'uid-b');
  assert.equal(again.copied, 0, '重复同步幂等，显式全局任务仍不参与绑定');
  assert.deepEqual(readAutomations(dataDir).find((task) => task.id === 'task_explicit_global')[ACCOUNT_SCOPE_KEY], []);

  // 切号迁移归属时全局任务保持 []，不被绑定到目标账号。
  const moved = moveAutomationsToAccount(dataDir, 'uid-c');
  assert.equal(moved.moved, 2);
  byId = new Map(readAutomations(dataDir).map((task) => [task.id, task]));
  assert.deepEqual(byId.get('task_explicit_global')[ACCOUNT_SCOPE_KEY], []);
  assert.deepEqual(byId.get('task_legacy_global')[ACCOUNT_SCOPE_KEY], ['uid-c']);
  assert.deepEqual(byId.get('task_scoped_a')[ACCOUNT_SCOPE_KEY], ['uid-c']);

  // 全局任务切到任意账号仍可见、展示与调度都不把它当带范围任务。
  const globalTask = byId.get('task_explicit_global');
  assert.equal(taskVisibleToAccount(globalTask, 'uid-c'), true);
  assert.equal(taskVisibleToAccount(globalTask, 'uid-unknown'), true);
  assert.deepEqual(
    readAccountAutomations(dataDir, 'uid-c').map((task) => task.id).sort(),
    ['task_explicit_global', 'task_legacy_global', 'task_scoped_a']
  );
  const unknownDisplay = readAccountAutomationsForDisplay(dataDir, '');
  assert.equal(unknownDisplay.accountContextUnknown, true);
  assert.equal(unknownDisplay.tasks.length, 3, '账号未知时面板仍展示全部任务');
  assert.equal(unknownDisplay.scoped, 2, '全局任务不计入带范围任务数量');
  assert.equal(countScopedTasks(readAutomations(dataDir)), 2);
  const plan = selectScheduledTaskAccount(globalTask, '', []);
  assert.equal(plan.uid, '');
  assert.equal(plan.scoped, false);
  assert.equal(plan.switched, false);
});

test('POST /api/automations 范围规范化：区分未传、显式 [] 与非空数组，并拒绝非法值', () => {
  assert.deepEqual(normalizeAccountScopeInput(undefined), { provided: false, uids: [] });
  assert.deepEqual(normalizeAccountScopeInput([]), { provided: true, uids: [] });
  assert.deepEqual(normalizeAccountScopeInput([' uid-a ', 'uid-b', 'uid-a']), { provided: true, uids: ['uid-a', 'uid-b'] });
  for (const bad of [null, 'uid-a', 123, {}]) {
    assert.throws(() => normalizeAccountScopeInput(bad), /适用账号必须是账号 UID 数组/);
  }
  for (const bad of [[1], [null], ['bad uid'], ['a/b'], ['']]) {
    assert.throws(() => normalizeAccountScopeInput(bad), /适用账号 UID 格式无效/);
  }
  assert.throws(() => normalizeAccountScopeInput(new Array(201).fill('uid-a')), /适用账号数量不能超过 200 个/);
});

test('保存范围决策：新建默认绑当前账号，显式 [] 全局，更新未传保留原范围', () => {
  const newDefault = applyTaskAccountScopeForSave(makeTask('new'), null, 'uid-a', { provided: false, uids: [] });
  assert.deepEqual(newDefault[ACCOUNT_SCOPE_KEY], ['uid-a']);
  const newUnknown = applyTaskAccountScopeForSave(makeTask('new'), null, '', { provided: false, uids: [] });
  assert.equal(Object.prototype.hasOwnProperty.call(newUnknown, ACCOUNT_SCOPE_KEY), false, '账号未知时不能误绑');
  const newGlobal = applyTaskAccountScopeForSave(makeTask('new'), null, 'uid-a', { provided: true, uids: [] });
  assert.deepEqual(newGlobal[ACCOUNT_SCOPE_KEY], []);

  const existingScoped = makeTask('old', { [ACCOUNT_SCOPE_KEY]: ['uid-a', 'uid-b'] });
  assert.deepEqual(
    applyTaskAccountScopeForSave(makeTask('old'), existingScoped, 'uid-a', { provided: false, uids: [] })[ACCOUNT_SCOPE_KEY],
    ['uid-a', 'uid-b'],
    '更新未传范围字段时保留原任务范围'
  );
  assert.deepEqual(
    applyTaskAccountScopeForSave(makeTask('old'), existingScoped, 'uid-a', { provided: true, uids: [] })[ACCOUNT_SCOPE_KEY],
    [],
    '更新显式传 [] 时改为全局'
  );
  const existingGlobal = makeTask('old', { [ACCOUNT_SCOPE_KEY]: [] });
  assert.deepEqual(
    applyTaskAccountScopeForSave(makeTask('old'), existingGlobal, 'uid-a', { provided: true, uids: ['uid-a'] })[ACCOUNT_SCOPE_KEY],
    ['uid-a'],
    '更新时可以从全局改回指定账号'
  );
  const existingLegacy = makeTask('old');
  const keptLegacy = applyTaskAccountScopeForSave(makeTask('old'), existingLegacy, 'uid-a', { provided: false, uids: [] });
  assert.equal(Object.prototype.hasOwnProperty.call(keptLegacy, ACCOUNT_SCOPE_KEY), false, '历史无范围任务更新后不被误绑');

  assert.deepEqual(validateTask(makeTask('v', { [ACCOUNT_SCOPE_KEY]: [] }))[ACCOUNT_SCOPE_KEY], [], 'validateTask 保留显式全局范围');
  assert.deepEqual(validateTask(makeTask('v', { [ACCOUNT_SCOPE_KEY]: ['uid-a'] }))[ACCOUNT_SCOPE_KEY], ['uid-a'], 'validateTask 保留账号范围');
});

// 把 POST /api/automations 的真实处理器与真实 accountContextGuardError 放进沙箱执行。
function createAutomationsRouteSandbox(t, currentUid) {
  const dataDir = temporaryDataDir(t);
  const start = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/automations') {");
  const end = daemonSource.indexOf("\n  }\n\n  if (req.method === 'POST' && p === '/api/automations/run') {", start);
  assert.ok(start > 0 && end > start, 'POST /api/automations 路由必须可定位');
  const block = daemonSource.slice(start, end + 4);
  const guardMatch = daemonSource.match(/function accountContextGuardError\(task\) \{[\s\S]*?\n\}/);
  assert.ok(guardMatch, 'accountContextGuardError 必须存在');
  const state = { currentAccount: currentUid ? { uid: currentUid } : null, writes: 0, invalidated: 0, woken: 0 };
  const sandbox = {
    validateTask,
    readAutomations,
    writeAutomations: (dir, tasks) => { writeAutomations(dir, tasks); state.writes++; },
    readAccountAutomations,
    currentAccount: () => state.currentAccount,
    readBuiltinAutomationMarkers: () => ({}),
    isSupportedTaskSchema,
    applyAutomationTaskAccountScopeForSave: applyTaskAccountScopeForSave,
    automationNormalizeAccountScopeInput: normalizeAccountScopeInput,
    AUTOMATION_ACCOUNT_SCOPE_KEY: ACCOUNT_SCOPE_KEY,
    scopeTaskToAccount,
    automationTaskAccountUids: taskAccountUids,
    PROFILE: { id: 'workbuddy-ai' },
    DATA_DIR: dataDir,
    invalidateAutomationsCache: () => { state.invalidated++; },
    wakeAutomationScheduler: () => { state.woken++; },
    log: () => {},
    json: (res, code, obj) => { res.code = code; res.body = obj; return { code, body: obj }; },
  };
  vm.createContext(sandbox);
  vm.runInContext(guardMatch[0], sandbox);
  vm.runInContext('this.handle = function (req, res, p, readBody) {' + block + '\n};', sandbox);
  return {
    dataDir,
    state,
    readAll: () => readAutomations(dataDir),
    run: async (body) => {
      const res = {};
      const result = await sandbox.handle({ method: 'POST' }, res, '/api/automations', async () => body);
      return result && typeof result.code === 'number' ? result : { code: res.code, body: res.body };
    },
  };
}

test('POST /api/automations 新建：未传范围绑当前账号，显式 [] 保存为全局，非空数组清洗后保存', async (t) => {
  const box = createAutomationsRouteSandbox(t, 'uid-a');
  const defaultSaved = await box.run({ task: makeTask('task_default') });
  assert.equal(defaultSaved.code, 200);
  assert.deepEqual(defaultSaved.body.task[ACCOUNT_SCOPE_KEY], ['uid-a']);
  assert.deepEqual(box.readAll().find((task) => task.id === 'task_default')[ACCOUNT_SCOPE_KEY], ['uid-a']);

  const globalSaved = await box.run({ task: makeTask('task_global', { [ACCOUNT_SCOPE_KEY]: [] }) });
  assert.equal(globalSaved.code, 200);
  assert.deepEqual(globalSaved.body.task[ACCOUNT_SCOPE_KEY], []);
  assert.deepEqual(box.readAll().find((task) => task.id === 'task_global')[ACCOUNT_SCOPE_KEY], []);
  assert.ok(readAccountAutomations(box.dataDir, 'uid-b').some((task) => task.id === 'task_global'),
    '全局任务切到其他账号后仍可见');

  const multiSaved = await box.run({
    task: makeTask('task_multi', { [ACCOUNT_SCOPE_KEY]: [' uid-b ', 'uid-c', 'uid-b'] }),
  });
  assert.equal(multiSaved.code, 200);
  assert.deepEqual(multiSaved.body.task[ACCOUNT_SCOPE_KEY], ['uid-b', 'uid-c']);
  assert.ok(readAccountAutomations(box.dataDir, 'uid-c').some((task) => task.id === 'task_multi'));

  const invalidArray = await box.run({ task: makeTask('task_bad1', { [ACCOUNT_SCOPE_KEY]: ['bad uid'] }) });
  assert.equal(invalidArray.code, 400);
  assert.match(invalidArray.body.error, /适用账号 UID 格式无效/);
  const invalidType = await box.run({ task: makeTask('task_bad2', { [ACCOUNT_SCOPE_KEY]: 'uid-a' }) });
  assert.equal(invalidType.code, 400);
  assert.match(invalidType.body.error, /适用账号必须是账号 UID 数组/);
  assert.equal(box.readAll().some((task) => task.id === 'task_bad1' || task.id === 'task_bad2'), false, '非法范围不能落盘');
});

test('POST /api/automations 编辑：显式传入范围按值更新，未传保留原任务范围', async (t) => {
  const box = createAutomationsRouteSandbox(t, 'uid-a');
  writeAutomations(box.dataDir, [
    makeTask('task_scoped', { [ACCOUNT_SCOPE_KEY]: ['uid-a', 'uid-b'] }),
    makeTask('task_global', { [ACCOUNT_SCOPE_KEY]: [] }),
    makeTask('task_legacy'),
  ]);

  const preserved = await box.run({ task: makeTask('task_scoped') });
  assert.equal(preserved.code, 200);
  assert.deepEqual(preserved.body.task[ACCOUNT_SCOPE_KEY], ['uid-a', 'uid-b'], '未传字段时保留原有多账号范围');

  const toGlobal = await box.run({ task: makeTask('task_scoped', { [ACCOUNT_SCOPE_KEY]: [] }) });
  assert.equal(toGlobal.code, 200);
  assert.deepEqual(toGlobal.body.task[ACCOUNT_SCOPE_KEY], []);
  assert.deepEqual(box.readAll().find((task) => task.id === 'task_scoped')[ACCOUNT_SCOPE_KEY], []);

  const toCurrent = await box.run({ task: makeTask('task_global', { [ACCOUNT_SCOPE_KEY]: ['uid-a'] }) });
  assert.equal(toCurrent.code, 200);
  assert.deepEqual(toCurrent.body.task[ACCOUNT_SCOPE_KEY], ['uid-a']);
  assert.equal(taskVisibleToAccount(box.readAll().find((task) => task.id === 'task_global'), 'uid-b'), false, '从全局改回指定账号后对其他账号不可见');

  const legacyKept = await box.run({ task: makeTask('task_legacy') });
  assert.equal(legacyKept.code, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(legacyKept.body.task, ACCOUNT_SCOPE_KEY), false, '历史任务未被误绑');
});

test('账号未知时：全局任务可保存且不被拦截，带范围任务仍被拦截，新建不误绑', async (t) => {
  const box = createAutomationsRouteSandbox(t, '');
  writeAutomations(box.dataDir, [
    makeTask('task_scoped', { [ACCOUNT_SCOPE_KEY]: ['uid-a'] }),
    makeTask('task_global', { [ACCOUNT_SCOPE_KEY]: [] }),
  ]);

  const newGlobal = await box.run({ task: makeTask('task_new_global', { [ACCOUNT_SCOPE_KEY]: [] }) });
  assert.equal(newGlobal.code, 200, '账号未知时新建全局任务不应被当成带范围任务拦截');
  assert.deepEqual(newGlobal.body.task[ACCOUNT_SCOPE_KEY], []);

  const editGlobal = await box.run({ task: makeTask('task_global', { [ACCOUNT_SCOPE_KEY]: [] }) });
  assert.equal(editGlobal.code, 200, '账号未知时编辑全局任务不被拦截');
  assert.deepEqual(editGlobal.body.task[ACCOUNT_SCOPE_KEY], []);

  const editScoped = await box.run({ task: makeTask('task_scoped') });
  assert.equal(editScoped.code, 400);
  assert.match(editScoped.body.error, /账号未识别 请先登录/);

  const newDefaultUnknown = await box.run({ task: makeTask('task_new_default') });
  assert.equal(newDefaultUnknown.code, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(newDefaultUnknown.body.task, ACCOUNT_SCOPE_KEY), false, '账号未知时新建默认任务不写入范围');
});

test('daemon 快照的 accountContext 暴露当前 uid，供面板打开编辑器时读取', () => {
  const match = daemonSource.match(/function buildAutomationAccountContext\(display\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'buildAutomationAccountContext 必须存在');
  let account = { uid: 'uid-a' };
  const sandbox = {
    DATA_DIR: '',
    currentAccount: () => account,
    listAccounts: () => [],
    primaryAccountStore: { get: () => '' },
    cachedAuthResolutionSummary: () => ({ reason: 'no-auth' }),
    automationTaskAccountUids: taskAccountUids,
    selectScheduledTaskAccount,
    automationIsScheduledTask: sync.isScheduledTask,
  };
  vm.createContext(sandbox);
  vm.runInContext(match[0], sandbox);
  const known = sandbox.buildAutomationAccountContext({ accountContextUnknown: false, tasks: [], scoped: 0 });
  assert.equal(known.unknown, false);
  assert.equal(known.uid, 'uid-a');
  account = null;
  const unknown = sandbox.buildAutomationAccountContext({ accountContextUnknown: true, tasks: [], scoped: 0 });
  assert.equal(unknown.unknown, true);
  assert.equal(unknown.uid, '', '账号未知时不能暴露过期 uid');
});

function loadInjectScopeHelpers() {
  const start = injectSource.indexOf('var WBS_AUTOMATION_ACCOUNT_SCOPE_KEY');
  const end = injectSource.indexOf('// ===== 全局错误钩子', start);
  assert.ok(start > 0 && end > start, 'inject 自动化范围辅助函数必须可定位');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(
    injectSource.slice(start, end) + '\n' +
      'this.scopeChoice = wbsAutomationScopeChoice;' +
      'this.applyScopeChoice = wbsAutomationApplyScopeChoice;' +
      'this.currentUid = wbsAutomationCurrentUid;',
    sandbox
  );
  return sandbox;
}

test('面板编辑弹窗范围选择：新任务默认当前账号，全局任务显示所有账号，未知账号不误绑', () => {
  const helpers = loadInjectScopeHelpers();
  assert.equal(helpers.scopeChoice(undefined, 'uid-a'), 'current', '新任务默认当前账号');
  assert.equal(helpers.scopeChoice(makeTask('legacy'), 'uid-a'), 'global', '历史无范围任务显示所有账号');
  assert.equal(helpers.scopeChoice(makeTask('global', { [ACCOUNT_SCOPE_KEY]: [] }), 'uid-a'), 'global', '显式全局任务显示所有账号');
  assert.equal(helpers.scopeChoice(makeTask('mine', { [ACCOUNT_SCOPE_KEY]: ['uid-a'] }), 'uid-a'), 'current');
  assert.equal(helpers.scopeChoice(makeTask('shared', { [ACCOUNT_SCOPE_KEY]: ['uid-a', 'uid-b'] }), 'uid-a'), 'keep', '多账号范围保持原样');
  assert.equal(helpers.scopeChoice(makeTask('other', { [ACCOUNT_SCOPE_KEY]: ['uid-b'] }), ''), 'keep');

  assert.deepEqual(Array.from(helpers.applyScopeChoice({}, 'global', 'uid-a')[ACCOUNT_SCOPE_KEY]), []);
  assert.deepEqual(Array.from(helpers.applyScopeChoice({}, 'current', ' uid-a ')[ACCOUNT_SCOPE_KEY]), ['uid-a']);
  const unknownTarget = helpers.applyScopeChoice({ [ACCOUNT_SCOPE_KEY]: [] }, 'current', '');
  assert.equal(Object.prototype.hasOwnProperty.call(unknownTarget, ACCOUNT_SCOPE_KEY), false, '当前账号未知时清除范围字段，不能误绑');
  const invalidTarget = helpers.applyScopeChoice({}, 'current', '../bad');
  assert.equal(Object.prototype.hasOwnProperty.call(invalidTarget, ACCOUNT_SCOPE_KEY), false, '非法 uid 不能写进任务范围');
  const unchanged = helpers.applyScopeChoice({ [ACCOUNT_SCOPE_KEY]: ['uid-a', 'uid-b'] }, 'keep', 'uid-a');
  assert.deepEqual(Array.from(unchanged[ACCOUNT_SCOPE_KEY]), ['uid-a', 'uid-b']);

  assert.equal(helpers.currentUid({ unknown: false, uid: 'uid-a' }, 'uid-fallback'), 'uid-a');
  assert.equal(helpers.currentUid({ unknown: true, uid: 'uid-a' }, 'uid-fallback'), '', '账号上下文未知时优先不信任旧 uid');
  assert.equal(helpers.currentUid({ unknown: false, uid: '' }, 'uid-fallback'), 'uid-fallback');
  assert.equal(helpers.currentUid(null, 'uid-fallback'), 'uid-fallback');

  const editorStart = injectSource.indexOf('function showEditor(task) {');
  const saveStart = injectSource.indexOf('function saveEditor() {', editorStart);
  const editorEnd = injectSource.indexOf('\n      function mountAutomationModal(mask) {', saveStart);
  assert.ok(editorStart > 0 && saveStart > editorStart && editorEnd > saveStart);
  const editorSource = injectSource.slice(editorStart, editorEnd);
  assert.match(editorSource, /data-auto-field="accountScope"/);
  assert.match(editorSource, /<select class="wbs-sess-select" data-auto-field="accountScope"/,
    '适用账号下拉必须复用 .wbs-sess-select 自绘样式');
  assert.match(editorSource, /<option value="current">当前账号<\/option><option value="global">所有账号<\/option>/);
  assert.match(editorSource, /wbsAutomationScopeChoice\(task, scopeUid\)/);
  assert.match(editorSource, /wbsAutomationCurrentUid\(automationState\.accountContext/);
  assert.match(editorSource, /wbsAutomationApplyScopeChoice\(task, saveScopeChoice, saveScopeUid\)/);
});

test('新增界面文案在英文词典有对应译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(', start);
  assert.ok(start > 0 && end > start);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  const cases = [
    ['适用账号', 'Applies to'],
    ['所有账号', 'All accounts'],
    ['保持原范围', 'Keep current scope'],
    ['当前账号', 'Current account'],
  ];
  for (const [source, expected] of cases) {
    const translated = sandbox.wbsTranslateString(source, 'en');
    assert.equal(translated, expected, '英文译文匹配：' + source);
    assert.doesNotMatch(translated, /[\u4e00-\u9fff]/);
  }
});
