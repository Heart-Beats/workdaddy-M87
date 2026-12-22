'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createCreditUsageStore } = require('../credit-usage-store.js');
const automation = require('../automation.js');
const { validateTask, reAdmitBuiltinTask, capabilityText, CAPABILITIES } = automation;

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function temporaryStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-rate-limit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return createCreditUsageStore({ dbPath: path.join(root, 'usage.db'), profileId: 'workbuddy-cn' });
}

test('reset_at 为 NULL 的限流记录按观察时间兜底过期，徽标可恢复健康', async t => {
  const store = temporaryStore(t);
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const stale = now - 6 * 60 * 60 * 1000 - 1000;
  const base = { modelName: '', source: 'test', reasonCode: 6004 };
  await store.saveModelRateLimit({ ...base, uid: 'account-a', modelId: 'stale-null', resetAt: null, observedAt: stale });
  await store.saveModelRateLimit({ ...base, uid: 'account-a', modelId: 'fresh-null', resetAt: null, observedAt: now - 60 * 1000 });
  await store.saveModelRateLimit({ ...base, uid: 'account-a', modelId: 'future', resetAt: now + 3600 * 1000, observedAt: now - 60 * 1000 });
  await store.saveModelRateLimit({ ...base, uid: 'account-a', modelId: 'expired', resetAt: now - 1000, observedAt: now - 60 * 1000 });
  await store.saveModelRateLimit({ ...base, uid: 'account-b', modelId: 'other-stale-null', resetAt: null, observedAt: stale });

  const limits = await store.listModelRateLimits(['account-a'], now);
  assert.deepEqual(limits['account-a'].map((record) => record.modelId).sort(), ['fresh-null', 'future']);

  // 只有被查询的账号参与清理；真实在期的限流不被误删。
  const other = await store.listModelRateLimits(['account-b'], now - 2 * 60 * 60 * 1000);
  assert.deepEqual(other['account-b'].map((record) => record.modelId), ['other-stale-null']);

  await store.saveModelRateLimit({ ...base, uid: 'account-c', modelId: 'only-stale-null', resetAt: null, observedAt: stale });
  const cleared = await store.listModelRateLimits(['account-c'], now);
  assert.equal(cleared['account-c'], undefined, '全部过期后不再返回限流记录');
});

function waitUntilTask(innerSteps) {
  return {
    schemaVersion: 3,
    id: 'wait-until-safety',
    name: '等待条件安全测试',
    enabled: true,
    trigger: { type: 'manual' },
    steps: [{
      op: 'logic.waitUntil',
      timeoutMs: 1000,
      intervalMs: 100,
      steps: innerSteps,
      condition: { left: '{{vars.ready}}', operator: 'truthy' },
    }],
    onSuccess: [],
    onFailure: [],
  };
}

test('waitUntil 内的会话来发送/创建任务被校验拒绝，避免每轮轮询重复发消息', () => {
  assert.throws(() => validateTask(waitUntilTask([{ op: 'session.send', message: 'hi' }])), /waitUntil/);
  assert.throws(() => validateTask(waitUntilTask([{ op: 'session.create' }])), /waitUntil/);
  assert.throws(() => validateTask(waitUntilTask([{ op: 'session.sendCurrent', message: 'hi' }])), /waitUntil/);
  assert.doesNotThrow(() => validateTask(waitUntilTask([{ op: 'vars.set', key: 'ready', value: true }])));
});

test('启动调度读取损坏 automations.json 时记录日志并保活，不退出', () => {
  const block = daemonSource.match(/function runAutomationSchedules\(\) \{[\s\S]*?\n\}/);
  assert.ok(block, 'runAutomationSchedules 必须存在');
  assert.match(block[0], /try \{/);
  assert.match(block[0], /catch \(error\) \{\s*\n\s*\/\/[\s\S]*?log\('\[automation\] 调度读取任务失败 保持运行并稍后重试: '/);
  assert.match(block[0], /automationScheduleTimer = setTimeout\(runAutomationSchedules, AUTOMATION_SCHEDULE_MAX_DELAY\)/);
  assert.doesNotMatch(block[0], /process\.exit/);
});

test('账号切换只在页面确认挂载后派发 pageReady，未挂载时留给真实 load 补发', () => {
  const block = daemonSource.match(/function automationSwitchAccount\(account, options = \{\}\) \{[\s\S]*?\n\}/);
  assert.ok(block, 'automationSwitchAccount 必须存在');
  assert.match(block[0], /const mounted = await reloadWorkBuddyPage\(\{ account: acct \}\);/);
  assert.match(block[0], /if \(mounted && pendingAutomationAccountSwitch\) \{/);
  assert.doesNotMatch(block[0], /await reloadWorkBuddyPage\(\{ account: acct \}\);\s*\n\s*if \(pendingAutomationAccountSwitch\) \{/);
});

test('账号切换按钮在请求期间显示加载态，daemon 输出 [switch] 记录', () => {
  assert.match(injectSource, /btn\.disabled = true;[\s\S]{0,600}btn\.setAttribute\('title', '切换中'\)/);
  assert.match(injectSource, /api\('\/api\/switch'/);
  assert.match(daemonSource, /log\('\[switch\] 已通过 CDP 刷新 WorkBuddy 窗口'\)/);
  assert.match(daemonSource, /log\(`\[switch\] 请求切换 from=\$\{sourceUid \|\| 'unknown'\} to=\$\{uid\}/, '切号开始就要留 [switch] 记录，失败也能排查');
});

test('内置任务编辑弹窗只读并明确提示，自定义任务保存入口不受影响', () => {
  const block = injectSource.match(/function showEditor\(task\) \{[\s\S]*?\n      \}/);
  assert.ok(block, 'showEditor 必须存在');
  assert.match(block[0], /wbs-auto-builtin-notice/);
  assert.match(block[0], /内置任务由程序维护 不能直接修改/);
  assert.match(block[0], /if \(builtin\) \{[\s\S]*?control\.disabled = true;/);
  assert.match(block[0], /builtin \? '' : '<button class="wbs-modal-btn wbs-modal-ok" type="button" id="wbs-auto-save">保存<\/button>'/);
  assert.match(injectSource, /if \(wbsIsBuiltinAutomation\(current\)\) \{ toast\('内置任务由程序维护 不能直接修改'/, '保存函数也必须拒绝内置任务');
});

test('内置任务提示写明可以复制后修改，且字号大于定时提示', () => {
  assert.match(
    injectSource,
    /wbs-auto-builtin-notice">内置任务由程序维护 不能直接修改 请复制后修改/,
    '只读提示要告诉用户下一步能做什么，不能只说不给出口'
  );
  assert.match(
    injectSource,
    /'内置任务由程序维护 不能直接修改 请复制后修改': '/,
    '新文案要进英文词典，否则英文界面会露出半句中文'
  );
  const rule = injectSource.match(/'\.wbs-auto-builtin-notice\{([^']*)\}'/);
  assert.ok(rule, '内置任务提示要有独立样式，否则只能继承 10px 的定时提示字号');
  const size = Number((rule[1].match(/font-size:([\d.]+)px/) || [])[1]);
  assert.ok(size >= 12, `内置任务提示字号要读得清，当前 ${size}px`);
});

test('reAdmitBuiltinTask 仅在任务本体不存在时清理旧标记', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-readmit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const markerFile = path.join(root, 'automation-builtins.json');
  const storeFile = path.join(root, 'automations.json');
  fs.writeFileSync(markerFile, JSON.stringify({
    'keep-accounts-active-1-plus-1': { managed: true, revision: 2, contentHash: 'old' },
  }) + '\n');
  fs.writeFileSync(storeFile, '[]\n');
  assert.equal(reAdmitBuiltinTask(root, 'keep-accounts-active-1-plus-1'), true, '任务已被退休时必须清掉旧标记');
  const markers = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.equal(markers['keep-accounts-active-1-plus-1'], undefined);

  fs.writeFileSync(storeFile, JSON.stringify([{ id: 'keep-accounts-active-1-plus-1' }]) + '\n');
  assert.equal(reAdmitBuiltinTask(root, 'keep-accounts-active-1-plus-1'), false, '任务仍存在时不得清标记');
});

test('保存接口同样拒绝覆盖内置任务，不能只靠界面只读', () => {
  const route = daemonSource.match(/req\.method === 'POST' && p === '\/api\/automations'\) \{[\s\S]*?\n  \}/);
  assert.ok(route, 'POST /api/automations 路由必须存在');
  assert.match(route[0], /readBuiltinAutomationMarkers\(\)\[task\.id\]/,
    '接口必须读取内置任务标记');
  assert.match(route[0], /marker === true \|\| \(marker && marker\.managed === true\)/,
    '被安装流程管理的任务必须拒绝整单覆盖');
  assert.match(route[0], /内置任务由程序维护 不能直接修改/);
});

test('连续登录奖励领取任务结构合法，接口与每日闸门齐备，只在两个国产产品安装', () => {
  const file = path.join(__dirname, '..', 'builtin', 'automations', 'daily-growth-streak-claim.json');
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const task = JSON.parse(raw);
  assert.equal(task.id, 'daily-growth-streak-claim');
  assert.equal(task.name, '每日领取连续登录奖励');
  assert.equal(task.enabled, true);
  assert.equal(task.revision, 3);
  assert.equal(task.schemaVersion, 2);
  assert.equal(task.trigger.type, 'clientLoaded');
  assert.deepEqual(task.trigger.types, ['clientLoaded', 'panelOpened']);
  assert.equal(task.trigger.oncePerNavigation, true);
  assert.equal(task.schedule.type, 'interval');
  assert.equal(task.schedule.minutes, 60);
  assert.doesNotThrow(() => validateTask(task), '新任务必须通过 validateTask 校验');

  assert.match(raw, /https:\/\/www\.workbuddy\.cn\/activity\/growth\/streak/, '必须查询官方连续登录状态接口');
  assert.match(raw, /https:\/\/www\.workbuddy\.cn\/activity\/growth\/redeem/, '必须调用官方奖励领取接口');
  for (const tier of ['7d', '14d', '28d']) {
    assert.match(raw, new RegExp(`tier_${tier}_status`), `必须检查 ${tier} 档位状态`);
  }
  assert.match(raw, /"key": "growthStreakClaimDay"/, '必须用账号级状态记录当天已检查');
  assert.match(raw, /"scope": "account"/);

  assert.match(daemonSource, /const presetFiles = builtinAutomationPresetFiles\(PROFILE\);/,
    '内置模板名单必须由能力项计算，不能按产品 id 硬编码');
  const { PROFILES } = require('../profiles.js');
  assert.deepEqual(automation.builtinAutomationPresetFiles(PROFILES['workbuddy-cn']),
    ['close-buddy-popups.json', 'buddy-travel.json', 'daily-account-checkin.json', 'daily-growth-streak-claim.json'],
    'WorkDaddy 安装全部四个内置模板');
  assert.deepEqual(automation.builtinAutomationPresetFiles(PROFILES['codebuddy-cn']),
    ['close-buddy-popups.json', 'buddy-travel.json', 'daily-account-checkin.json', 'daily-growth-streak-claim.json'],
    'CodeDaddy CN 安装全部四个内置模板');
  assert.deepEqual(automation.builtinAutomationPresetFiles(PROFILES['workbuddy-ai']),
    ['daily-account-checkin.json'],
    'WorkBuddy AI 没有成长计划但已上线每日签到，只安装静默签到模板');
  assert.deepEqual(automation.builtinAutomationPresetFiles(PROFILES['codebuddy-intl']), [],
    'CodeDaddy 国际版既无签到也无成长服务，不安装任何内置模板');
  assert.match(injectSource, /"daily-growth-streak-claim": \{\s*"name": \["每日领取连续登录奖励"\],\s*"description": \["使用官方连续登录奖励接口/,
    'inject 内置任务文案必须包含该 id');
});

test('签到与猫猫旅行任务带按账号每日闸门和请求冷却，重复触发不再重复请求', () => {
  const checkin = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'builtin', 'automations', 'daily-account-checkin.json'), 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(checkin.schemaVersion, 2, '失败冷却用到 V2 数值能力');
  assert.equal(checkin.schedule.minutes, 60);
  assert.doesNotThrow(() => validateTask(checkin));
  const checkinGate = checkin.steps[0].steps[1];
  assert.equal(checkinGate.condition.right, '{{runtime.time.localDate}}', '签到必须先过每日闸门');
  const retryGate = checkinGate.then[1];
  assert.equal(retryGate.condition.operator, 'lt');
  assert.equal(retryGate.condition.right, '{{vars.checkinRetryAt}}', '失败账号必须走 30 分钟冷却');
  const attempt = retryGate.else.find((step) => step.op === 'logic.catch');
  assert.ok(attempt.onError.some((step) => step.op === 'state.set' && step.key === 'checkinRetryAt'), '签到失败必须写入冷却时间');
  const cooldown = attempt.onError.find((step) => step.op === 'value.number');
  assert.deepEqual(cooldown.values, ['{{runtime.time.epochMs}}', 1800000]);

  const travel = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'builtin', 'automations', 'buddy-travel.json'), 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(travel.schedule.minutes, 60);
  assert.doesNotThrow(() => validateTask(travel));
  const travelGate = travel.steps[0].steps[1];
  const pollGate = travelGate.then[1];
  assert.equal(pollGate.condition.operator, 'lt');
  assert.equal(pollGate.condition.right, '{{vars.catNextCheckAt}}', '旅行中必须限制状态轮询频率');
  assert.ok(pollGate.else.some((step) => step.op === 'state.set' && step.key === 'catNextCheckAt'), '每次检查后必须写入下次检查时间');
  const pollCooldown = pollGate.else.find((step) => step.op === 'value.number');
  assert.deepEqual(pollCooldown.values, ['{{runtime.time.epochMs}}', 3300000]);

  const streak = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'builtin', 'automations', 'daily-growth-streak-claim.json'), 'utf8').replace(/^\uFEFF/, ''));
  assert.doesNotThrow(() => validateTask(streak));
  const streakDayGate = streak.steps[0].steps[1];
  const streakRetryGate = streakDayGate.then[1];
  assert.equal(streakRetryGate.condition.right, '{{vars.growthStreakRetryAt}}', '领取失败账号必须走 30 分钟冷却');
  const streakAttempt = streakRetryGate.else.find((step) => step.op === 'logic.catch');
  assert.ok(streakAttempt.onError.some((step) => step.op === 'state.set' && step.key === 'growthStreakRetryAt'), '领取失败必须写入冷却时间');
  const streakCooldown = streakAttempt.onError.find((step) => step.op === 'value.number');
  assert.deepEqual(streakCooldown.values, ['{{runtime.time.epochMs}}', 1800000]);
});

test('内置任务默认开启，升级采用新定时，请求域名按产品改写', (t) => {
  const { installBuiltinTask } = require('../automation.js');
  const { PROFILES } = require('../profiles.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-builtin-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(__dirname, '..', 'builtin', 'automations', 'buddy-travel.json');
  assert.equal(installBuiltinTask(root, file, PROFILES['workbuddy-cn']).status, 'installed');
  const storeFile = path.join(root, 'automations.json');
  const read = () => JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  const installed = read().find((task) => task.id === 'daily-growth-and-buddy');
  assert.equal(installed.enabled, true, '内置任务默认开启');
  assert.equal(installed.schedule.minutes, 60);
  assert.match(JSON.stringify(installed.steps), /https:\/\/www\.workbuddy\.cn\/activity\/growth\/buddy\/info/, 'WorkDaddy 保持国产官方域名');

  // 模拟旧版安装：定时 10 分钟、标记 revision 1；升级后必须采用新版的 60 分钟。
  const tasks = read();
  tasks.find((task) => task.id === 'daily-growth-and-buddy').schedule = { type: 'interval', minutes: 10 };
  fs.writeFileSync(storeFile, JSON.stringify(tasks));
  const markerFile = path.join(root, 'automation-builtins.json');
  const markers = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  markers['daily-growth-and-buddy'].revision = 1;
  fs.writeFileSync(markerFile, JSON.stringify(markers));
  assert.equal(installBuiltinTask(root, file, PROFILES['workbuddy-cn']).status, 'upgraded');
  const upgraded = read().find((task) => task.id === 'daily-growth-and-buddy');
  assert.equal(upgraded.schedule.minutes, 60, '升级必须采用新定时，不能保留旧的 10 分钟');
  assert.equal(upgraded.enabled, true);

  // CodeDaddy CN 使用 codebuddy.cn 域名。
  const cnRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-builtin-cn-'));
  t.after(() => fs.rmSync(cnRoot, { recursive: true, force: true }));
  assert.equal(installBuiltinTask(cnRoot, file, PROFILES['codebuddy-cn']).status, 'installed');
  const codecn = JSON.parse(fs.readFileSync(path.join(cnRoot, 'automations.json'), 'utf8')).find((task) => task.id === 'daily-growth-and-buddy');
  assert.match(JSON.stringify(codecn.steps), /https:\/\/www\.codebuddy\.cn\/activity\/growth\/buddy\/info/, 'CodeDaddy CN 必须改写为官方域名');

  for (const name of fs.readdirSync(path.join(__dirname, '..', 'builtin', 'automations'))) {
    const preset = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'builtin', 'automations', name), 'utf8').replace(/^\uFEFF/, ''));
    assert.equal(preset.enabled, true, `${name} 必须默认开启`);
  }
});

test('WorkBuddy AI 首次分发每日签到模板时能越过旧清场标记并装上', (t) => {
  const { installBuiltinTask, reAdmitBuiltinTask } = automation;
  const { PROFILES } = require('../profiles.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-builtin-ai-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(__dirname, '..', 'builtin', 'automations', 'daily-account-checkin.json');
  // 旧版本 builtinAutomations:false 启动清场后只留下托管标记，任务本体已被删。
  fs.writeFileSync(path.join(root, 'automation-builtins.json'), JSON.stringify({
    'daily-account-checkin': { managed: true, revision: 3, contentHash: 'old' },
  }));
  assert.equal(installBuiltinTask(root, file, PROFILES['workbuddy-ai']).status, 'skipped', '没有重新接纳时会被旧标记挡住');
  assert.equal(reAdmitBuiltinTask(root, 'daily-account-checkin'), true, '任务本体不存在时清掉旧标记');
  assert.equal(installBuiltinTask(root, file, PROFILES['workbuddy-ai']).status, 'installed');
  const tasks = JSON.parse(fs.readFileSync(path.join(root, 'automations.json'), 'utf8'));
  const task = tasks.find((item) => item.id === 'daily-account-checkin');
  assert.ok(task && task.enabled === true, '签到模板装上后默认开启');
  assert.equal(reAdmitBuiltinTask(root, 'daily-account-checkin'), false, '任务已存在时重新接纳不得动标记');
  assert.match(daemonSource, /if \(PROFILE\.capabilities\.builtinAutomations === false\) \{\s*const raw = JSON\.parse[\s\S]{0,220}reAdmitBuiltinTask\(DATA_DIR/,
    '启动流程必须在国际版安装预设前先清掉旧清场标记');
});

test('逐账号手动保活任务已下架，启动时清理旧副本且不再安装', () => {
  const file = path.join(__dirname, '..', 'builtin', 'automations', 'keep-accounts-active.json');
  assert.equal(fs.existsSync(file), false, '保活预设不应再随安装包分发');
  assert.doesNotMatch(daemonSource, /keep-accounts-active\.json/, '启动清单不得再安装该任务');
  assert.doesNotMatch(daemonSource, /reAdmitBuiltinTask\(DATA_DIR, 'keep-accounts-active-1-plus-1'\)/,
    '已下架任务不得在启动时重新接纳');
  assert.match(daemonSource, /removeUnlistedBuiltinTasks\(DATA_DIR, presetIds\)/,
    '启动时必须按当前预设名单清理旧版本安装的副本');
  assert.doesNotMatch(injectSource, /['"]keep-accounts-active-1-plus-1['"]\s*:/,
    '文案表不得再维护已下架任务的说明');
});

test('按当前预设名单清理旧版内置任务，用户任务与接管条目保留', (t) => {
  const { removeUnlistedBuiltinTasks } = require('../automation.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-builtin-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storeFile = path.join(root, 'automations.json');
  fs.writeFileSync(storeFile, JSON.stringify([
    { id: 'daily-account-checkin', name: '当前内置', schemaVersion: 3, enabled: true, steps: [] },
    { id: 'activity-close', name: '旧版关闭弹窗', schemaVersion: 3, enabled: false, steps: [] },
    { id: 'my-own-task', name: '用户自建', schemaVersion: 3, enabled: true, steps: [] },
    { id: 'adopted-task', name: '用户接管的内置', schemaVersion: 3, enabled: true, steps: [] },
  ]));
  fs.writeFileSync(path.join(root, 'automation-builtins.json'), JSON.stringify({
    'daily-account-checkin': { managed: true, revision: 2 },
    'activity-close': { managed: true, revision: 1 },
    'adopted-task': { managed: false },
  }));
  assert.deepEqual(removeUnlistedBuiltinTasks(root, ['daily-account-checkin']), ['activity-close']);
  const ids = JSON.parse(fs.readFileSync(storeFile, 'utf8')).map((task) => task.id).sort();
  assert.deepEqual(ids, ['adopted-task', 'daily-account-checkin', 'my-own-task'],
    '用户自建任务与标记为非托管的条目不参与清理');
  assert.deepEqual(removeUnlistedBuiltinTasks(root, ['daily-account-checkin']), [], '清理是幂等的');
});

test('CodeDaddy 自动化不支持为 session.create 指定工作目录：校验阶段拒绝，协议文案不再宣称支持', () => {
  const task = (step, wrapper) => ({
    schemaVersion: 3, id: 'cwd-capability', name: '工作目录能力校验', enabled: true,
    trigger: { type: 'manual' },
    steps: [wrapper ? { op: wrapper, steps: [{ op: 'session.create', message: '你好', ...step }] } : { op: 'session.create', message: '你好', ...step }],
    onSuccess: [], onFailure: [],
  });
  // WorkBuddy 有分组选择器：cwd/workspace 继续放行（默认 profile 即 workbuddy-cn）。
  assert.doesNotThrow(() => validateTask(task({ cwd: '/tmp/project' })));
  assert.doesNotThrow(() => validateTask(task({ workspace: 'project' }), 'workbuddy-ai'));
  // CodeDaddy 两个区域：直接与嵌套步骤都必须在校验阶段拒绝，不能等到运行期。
  for (const profileId of ['codebuddy-cn', 'codebuddy-intl']) {
    for (const step of [{ cwd: '/tmp/project' }, { workspace: 'project' }, { cwd: '' }, { cwd: '/tmp/project', workspace: 'project' }]) {
      assert.throws(() => validateTask(task(step), profileId), /当前客户端不支持为自动化新会话指定工作目录或工作区/);
    }
    assert.throws(() => validateTask(task({ cwd: '/tmp/project' }, 'logic.sequence'), profileId), /不支持为自动化新会话指定工作目录或工作区/);
    assert.doesNotThrow(() => validateTask(task({}), profileId), '不指定目录的 session.create 仍然可用');
  }
  // 协议文档按产品如实说明：CodeDaddy 不再出现选择器绑定步骤与带 cwd 的示例。
  const zhCn = capabilityText('zh', 'codebuddy-cn');
  assert.match(zhCn, /不支持为 session\.create 指定 cwd 或 workspace/);
  assert.doesNotMatch(zhCn, /通过新建任务页底部的分组选择器绑定并校验/);
  assert.doesNotMatch(zhCn, /"cwd": "\/Users\/me\/project"/);
  const enIntl = capabilityText('en', 'codebuddy-intl');
  assert.match(enIntl, /does not support cwd or workspace/);
  assert.doesNotMatch(enIntl, /"cwd": "\/Users\/me\/project"/);
  const zhWb = capabilityText('zh', 'workbuddy-cn');
  assert.match(zhWb, /通过新建任务页底部的分组选择器绑定并校验/);
  assert.match(zhWb, /"cwd": "\/Users\/me\/project"/);
  assert.match(capabilityText('en', 'workbuddy-ai'), /"cwd": "\/Users\/me\/project"/);
  // 能力清单的 session.create 项跟随当前环境 profile，默认 WorkBuddy 仍带 cwd 示例。
  const item = CAPABILITIES.find((entry) => entry.id === 'session.create');
  assert.ok(item && item.example && item.example.cwd, 'WorkBuddy 能力清单示例保留 cwd');
});

test('capabilities 路由按当前产品能力生成 session.create：CodeDaddy 不含 cwd/workspace，WorkBuddy 保留', () => {
  const start = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/automations/capabilities') {");
  assert.ok(start > 0, 'capabilities 路由必须存在');
  const end = daemonSource.indexOf('\n  }\n', start);
  assert.ok(end > start, 'capabilities 路由块必须可定位');
  const block = daemonSource.slice(start, end + 4);
  const call = (profileId) => {
    let captured = null;
    const sandbox = {
      PROFILE: { id: profileId },
      AUTOMATION_CAPABILITIES: automation.CAPABILITIES,
      AUTOMATION_SCHEMA_VERSION: automation.SCHEMA_VERSION,
      automationCapabilityText: automation.capabilityText,
      automationSupportsCapability: automation.supportsAutomationCapability,
      automationAccountStatusCapability: automation.accountStatusCapability,
      automationSessionCreateDescriptions: automation.sessionCreateDescriptions,
      automationSessionCreateExample: automation.sessionCreateExample,
      json: (res, code, body) => { captured = { code, body }; return captured; },
    };
    vm.createContext(sandbox);
    vm.runInContext('this.handle = function (req, res, p) {' + block + '\n};', sandbox);
    sandbox.handle({ method: 'GET' }, {}, '/api/automations/capabilities');
    assert.ok(captured && captured.code === 200, 'capabilities 必须返回 200');
    return captured.body;
  };

  for (const profileId of ['codebuddy-cn', 'codebuddy-intl']) {
    const body = call(profileId);
    const sessionCreate = body.capabilities.find((entry) => entry.id === 'session.create');
    assert.ok(sessionCreate, profileId + ' 必须保留 session.create 能力项');
    assert.equal(sessionCreate.example.cwd, undefined, profileId + ' 能力示例不能带 cwd');
    assert.equal(sessionCreate.example.workspace, undefined, profileId + ' 能力示例不能带 workspace');
    assert.doesNotMatch(JSON.stringify(sessionCreate.example), /\/Users\/me\/project/);
    assert.match(sessionCreate.descriptionZh, /不支持为自动化新会话指定 cwd 或 workspace/);
    assert.match(sessionCreate.descriptionEn, /cwd and workspace are not supported/);
    assert.doesNotMatch(sessionCreate.descriptionZh, /通过新建任务页底部的分组选择器绑定并校验/);
    assert.doesNotMatch(body.protocolZh, /"cwd": "\/Users\/me\/project"/);
    assert.doesNotMatch(body.protocolEn, /"cwd": "\/Users\/me\/project"/);
  }
  for (const profileId of ['workbuddy-cn', 'workbuddy-ai']) {
    const body = call(profileId);
    const sessionCreate = body.capabilities.find((entry) => entry.id === 'session.create');
    assert.equal(sessionCreate.example.cwd, '/Users/me/project', profileId + ' 能力示例保留 cwd');
    assert.match(sessionCreate.descriptionZh, /通过新建任务页底部的分组选择器绑定并校验/);
    assert.match(sessionCreate.descriptionEn, /cwd/);
    assert.match(body.protocolZh, /"cwd": "\/Users\/me\/project"/);
    assert.match(body.protocolEn, /"cwd": "\/Users\/me\/project"/);
  }
});

test('国际版自动化协议按能力矩阵裁剪：WorkBuddy AI 保留签到，CodeDaddy 国际版不宣称签到与成长', () => {
  const task = (steps) => ({
    schemaVersion: 3, id: 'capability-gate-test', name: '能力门禁测试', enabled: true,
    trigger: { type: 'manual' }, steps, onSuccess: [], onFailure: [],
  });
  // WorkBuddy AI 已上线每日签到，但成长计划仍未开放。
  const ai = 'workbuddy-ai';
  assert.doesNotThrow(() => validateTask(task([{ op: 'account.checkin' }]), ai));
  assert.doesNotThrow(() => validateTask(task([{ op: 'account.status', fields: ['checkin.today'] }]), ai));
  assert.throws(() => validateTask(task([{ op: 'account.status', fields: ['activity.today'] }]), ai), /当前客户端不支持成长活跃查询/);
  assert.throws(() => validateTask(task([{ op: 'account.status', fields: ['activity.streak'] }]), ai), /当前客户端不支持成长活跃查询/);
  assert.match(capabilityText('zh', ai), /签到 account\.checkin 使用循环账号的 token/);
  assert.match(capabilityText('en', ai), /account\.checkin/);
  const aiZh = capabilityText('zh', ai);
  const aiEn = capabilityText('en', ai);
  assert.doesNotMatch(aiZh, /activity\.today|activity\.streak/, 'WorkBuddy AI 中文协议不能宣称成长活跃字段');
  assert.doesNotMatch(aiEn, /activity\.today|activity\.streak/, 'WorkBuddy AI 英文协议不能宣称成长活跃字段');
  assert.deepEqual(automation.accountStatusCapability(ai).example.fields, ['checkin.today']);
  const aiExamples = automation.agentExamples(ai);
  assert.match(aiExamples[0].titleZh, /积分/);
  assert.doesNotMatch(JSON.stringify(aiExamples), /活跃天数|连续活跃|activity streak|active days/i, ai + ' 示例提示词不能要求查询成长活跃');

  // CodeDaddy 国际版既没有签到也没有成长服务，协议与校验都不得宣称。
  const intl = 'codebuddy-intl';
  assert.throws(() => validateTask(task([{ op: 'account.checkin' }]), intl), /当前客户端不支持账号签到/);
  assert.throws(() => validateTask(task([{ op: 'account.status', fields: ['checkin.today'] }]), intl), /当前客户端不支持账号签到/);
  assert.throws(() => validateTask(task([{ op: 'account.status', fields: ['activity.today'] }]), intl), /当前客户端不支持成长活跃查询/);
  assert.throws(() => validateTask(task([{ op: 'account.status', fields: ['activity.streak'] }]), intl), /当前客户端不支持成长活跃查询/);
  assert.doesNotThrow(() => validateTask(task([{ op: 'account.status', fields: ['credits'] }]), intl));
  const zh = capabilityText('zh', intl);
  const en = capabilityText('en', intl);
  assert.doesNotMatch(zh, /account\.checkin/, intl + ' 中文协议不能出现 account.checkin');
  assert.doesNotMatch(en, /account\.checkin/, intl + ' 英文协议不能出现 account.checkin');
  assert.doesNotMatch(zh, /checkin\.today|activity\.today|activity\.streak/, intl + ' 中文协议不能宣称签到或活跃字段');
  assert.doesNotMatch(en, /checkin\.today|activity\.today|activity\.streak/, intl + ' 英文协议不能宣称签到或活跃字段');
  assert.match(zh, /账号状态字段 credits 返回 uid isPrimary credits/);
  assert.match(en, /Account fields: credits\. Returns uid, isPrimary, credits\./);
  assert.match(zh, /查询积分等只读状态/);
  assert.deepEqual(automation.accountStatusCapability(intl).example.fields, ['credits']);
  const examples = automation.agentExamples(intl);
  assert.match(examples[0].titleZh, /积分/);
  assert.doesNotMatch(JSON.stringify(examples), /活跃天数|连续活跃|activity streak|active days/i, intl + ' 示例提示词不能要求查询成长活跃');

  for (const profileId of ['workbuddy-cn', 'codebuddy-cn']) {
    assert.doesNotThrow(() => validateTask(task([{ op: 'account.checkin' }]), profileId));
    assert.doesNotThrow(() => validateTask(task([{ op: 'account.status', fields: ['checkin.today', 'activity.today'] }]), profileId));
    const zhCn = capabilityText('zh', profileId);
    assert.match(zhCn, /签到 account\.checkin 使用循环账号的 token/);
    assert.match(zhCn, /账号状态字段 checkin\.today activity\.today activity\.streak credits/);
    assert.match(automation.agentExamples(profileId)[0].titleZh, /活跃天数/);
  }
  // capabilities 接口必须按产品裁剪，today-active 路由也必须保留能力门禁。
  assert.match(daemonSource, /AUTOMATION_CAPABILITIES\.filter\(item => item\.available !== false && automationSupportsCapability\(item\.id, PROFILE\.id\)\)/);
  assert.match(daemonSource, /p === '\/api\/growth\/today-active'\) \{[\s\S]{0,500}PROFILE\.capabilities\.growthDaily !== true/);
});
