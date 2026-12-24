'use strict';

// CDP 目标归属判定与链路安全契约（超时、断线兜底、IDE 回落白名单、主题快照字段）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { classifyTarget, isTargetForProfile, selectPageTarget, looksLikeWbFamilyTarget } = require('../cdp-targets.js');

const root = path.join(__dirname, '..');
const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function cdpSendBlock() {
  const match = daemon.match(/function cdpSend\(method, params = \{\}, _retry = 0\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'cdpSend 必须存在');
  return match[0];
}

const AI = { id: 'workbuddy-ai', kind: 'workbuddy', appPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\WorkBuddyAI\\WorkBuddyAI.exe' };
const CN = { id: 'workbuddy-cn', kind: 'workbuddy', appPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe' };
const IDE = { id: 'codebuddy-cn', kind: 'codebuddy', appPath: 'C:\\Program Files\\CodeBuddy CN\\CodeBuddy CN.exe' };
const IDE_INTL = { id: 'codebuddy-intl', kind: 'codebuddy', appPath: 'C:\\Program Files\\CodeBuddy\\CodeBuddy.exe' };
const page = (url, title = '') => ({ type: 'page', url, title });

const INSTALL_MATRIX = [
  ['workbuddy-cn', CN, 'C:/Users/me/AppData/Local/Programs/WorkBuddy', 'resources/app.asar/agentManager.html'],
  ['workbuddy-ai', AI, 'C:/Users/me/AppData/Local/Programs/WorkBuddyAI', 'resources/app.asar/agentManager.html'],
  ['codebuddy-cn', IDE, 'C:/Program Files/CodeBuddy CN', 'resources/app/out/vs/code/electron-sandbox/workbench/workbench.html'],
  ['codebuddy-intl', IDE_INTL, 'C:/Program Files/CodeBuddy', 'resources/app/out/vs/code/electron-sandbox/workbench/workbench.html'],
];

function withProfile(profile, fn) {
  const previous = process.env.WBSWITCH_PROFILE;
  if (profile === undefined) delete process.env.WBSWITCH_PROFILE;
  else process.env.WBSWITCH_PROFILE = profile;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.WBSWITCH_PROFILE;
    else process.env.WBSWITCH_PROFILE = previous;
  }
}

test('四个产品版本化与扁平安装都可归属且互不认领', () => {
  for (const [id, owner, base, tail] of INSTALL_MATRIX) {
    const versioned = `file:///${base}/versions/9.9.9/${tail}`;
    const flat = `file:///${base}/${tail}`;
    assert.equal(isTargetForProfile(page(versioned), owner), true, id);
    assert.equal(isTargetForProfile(page(flat), owner), true, id);
    for (const [otherId, other] of INSTALL_MATRIX) {
      if (otherId !== id) assert.equal(isTargetForProfile(page(versioned), other), false, `${id} 不应被 ${otherId} 认领`);
    }
  }
});

test('版本层通配任意版本号，旧安装结构与标题兜底保持可用', () => {
  for (const version of ['5.12.3', '12.0.1', '5.12.3-beta.2', '99.999.999']) {
    const url = `file:///C:/Program%20Files/WorkBuddyAI/versions/${version}/resources/app.asar/agentManager.html`;
    assert.equal(classifyTarget(url, ''), 'workbuddy-ai', version);
  }
  for (const url of [
    'file:///C:/Program%20Files/WorkBuddyAI/resources/app.asar/agentManager.html',
    'file:///C:/Program%20Files/WorkBuddy%20AI/resources/app.asar/agentManager.html',
  ]) {
    assert.equal(classifyTarget(url, ''), 'workbuddy-ai');
    assert.equal(isTargetForProfile(page(url), AI), true);
  }
  assert.equal(isTargetForProfile(page('file:///C:/x/index.html', 'WorkBuddy AI'), CN), false);
  assert.equal(isTargetForProfile(page('file:///E:/WorkBuddyAI/versions/5.12.4/resources/app.asar/renderer/index.html?locale=zh-CN', 'WorkBuddy AI'), AI), true);
  assert.equal(looksLikeWbFamilyTarget(page('file:///C:/Users/me/AppData/Local/Programs/WorkBuddyAI/versions/5.12.3/resources/app.asar/agentManager.html')), true);
});

test('版本层只在 resources/app.asar 前生效，不放大信任范围', () => {
  const rejected = [
    'file:///C:/Program%20Files/WorkBuddyAI-evil/resources/app.asar/agentManager.html',
    'file:///C:/Program%20Files/WorkBuddyAIX/versions/5.12.3/resources/app.asar/agentManager.html',
    'file:///C:/Program%20Files/WorkBuddyAI/versions/5.12.3/extra/resources/app.asar/agentManager.html',
    'file:///C:/Program%20Files/WorkBuddyAI/versions/5.12.3/resources/app.asar.evil/agentManager.html',
    'file:///C:/Program%20Files/WorkBuddyAI/versions/5.12.3/resources/app/agentManager.html',
  ];
  for (const url of rejected) {
    assert.equal(classifyTarget(url, ''), null, url);
    assert.equal(isTargetForProfile(page(url), AI), false, url);
  }
});

test('CN 与 AI 标题兜底互不越界，AI 预览版可自证归属', () => {
  const cnUrl = 'file:///E:/workbuddy/versions/5.13.1/resources/app.asar/renderer/index.html?locale=zh-CN';
  const cnPage = page(cnUrl, 'WorkBuddy');
  assert.equal(classifyTarget(cnUrl, 'WorkBuddy'), null);
  assert.equal(isTargetForProfile(cnPage, CN), true);
  assert.equal(isTargetForProfile(cnPage, AI), false);
  withProfile('workbuddy-ai', () => {
    assert.equal(isTargetForProfile(cnPage, AI), false);
    assert.equal(isTargetForProfile(page(cnUrl, 'WorkBuddy AI'), CN), true);
    const preview = page('file:///C:/Users/me/AppData/Local/Programs/WorkBuddy/versions/9.9.9/resources/app.asar/renderer/index.html', 'WorkBuddy AI');
    assert.equal(isTargetForProfile(preview, AI), true);
  });
  assert.equal(isTargetForProfile(page('file:///E:/WorkBuddyAI/versions/5.12.4/resources/app.asar/renderer/index.html?locale=zh-CN', 'WorkBuddy AI'), CN), false);
});

test('官方更名后的 WorkBuddy Code CN 与 WorkBuddy Code 安装路径可归属且互不认领', () => {
  const cnWin = page('file:///C:/Users/me/AppData/Local/Programs/WorkBuddy%20Code%20CN/resources/app/out/vs/code/electron-sandbox/workbench/workbench.html');
  const intlWin = page('file:///C:/Users/me/AppData/Local/Programs/WorkBuddy%20Code/resources/app/out/vs/code/electron-sandbox/workbench/workbench.html');
  const cnMac = page('file:///Applications/WorkBuddy%20Code%20CN.app/Contents/Resources/app/out/vs/code/electron-sandbox/workbench/workbench.html');
  const intlMac = page('file:///Applications/WorkBuddy%20Code.app/Contents/Resources/app/out/vs/code/electron-sandbox/workbench/workbench.html');
  assert.equal(classifyTarget(cnWin.url, ''), 'codebuddy-cn');
  assert.equal(classifyTarget(intlWin.url, ''), 'codebuddy-intl');
  assert.equal(classifyTarget(cnMac.url, ''), 'codebuddy-cn');
  assert.equal(classifyTarget(intlMac.url, ''), 'codebuddy-intl');
  assert.equal(isTargetForProfile(cnWin, IDE), true);
  assert.equal(isTargetForProfile(cnWin, IDE_INTL), false);
  assert.equal(isTargetForProfile(intlWin, IDE_INTL), true);
  assert.equal(isTargetForProfile(intlWin, IDE), false);
  assert.equal(isTargetForProfile(cnMac, IDE), true);
  assert.equal(isTargetForProfile(cnMac, IDE_INTL), false);
  assert.equal(isTargetForProfile(intlMac, IDE_INTL), true);
  assert.equal(isTargetForProfile(intlMac, IDE), false);
  assert.equal(looksLikeWbFamilyTarget(cnWin), true);
  assert.equal(looksLikeWbFamilyTarget(intlMac), true);
});

test('设置工具窗让位给会话主页面', () => {
  const main = 'file:///C:/Program%20Files/WorkBuddyAI/versions/5.12.3/resources/app.asar/agentManager.html';
  const picked = selectPageTarget([page(main + '?windowAppId=settings', 'WorkBuddy AI'), page(main, 'WorkBuddy AI')], AI);
  assert.equal(picked.url, main);
});

// CDP 链路的安全契约：主连接必须有超时与断线兜底，IDE 回落只允许页面级只读命令，
// 真实点击/输入不得因为主连接断开而发到别的窗口。
test('主 CDP 请求有单条超时，超时后清理 pending 并 reject', () => {
  const block = cdpSendBlock();
  assert.match(daemon, /const CDP_COMMAND_TIMEOUT_MS = \d+;/, '必须声明主 CDP 单条超时');
  assert.match(block, /const timer = setTimeout\(\(\) => \{[\s\S]*?cdp\.pending\.delete\(id\);[\s\S]*?reject\(new Error\('CDP 请求超时: ' \+ method\)\);/, '超时必须删除 pending 并 reject');
  assert.match(block, /cdp\.pending\.set\(id, \{ resolve, reject, timer \}\);/, 'pending 必须记录 timer 以便响应时清理');
  assert.match(block, /cdp\.pending\.delete\(id\);\s*\n\s*clearTimeout\(timer\);\s*\n\s*reject\(error\);/, '同步发送失败也必须清理 pending');
});

test('主 CDP 断线时 reject 全部在途请求并清空队列', () => {
  const block = daemon.match(/ws\.onclose = \(\) => \{[\s\S]*?\n    \};/);
  assert.ok(block, '主连接 onclose 必须存在');
  assert.match(block[0], /const pending = \[\.\.\.cdp\.pending\.values\(\)\];/, '断线必须取走在途请求');
  assert.match(block[0], /cdp\.pending\.clear\(\);/, '断线必须清空 pending');
  assert.match(block[0], /entry\.reject\(new Error\('CDP 连接已断开'\)\)/, '断线必须 reject 而不是让调用方永久挂起');
  assert.match(block[0], /if \(cdp\.ws && cdp\.ws !== ws\) return;/, '旧连接的迟到 close 不能清掉新连接');
  assert.match(daemon, /if \(p\.timer\) clearTimeout\(p\.timer\);/, '响应到达时必须清理超时计时器');
});

test('IDE 回落只允许页面级方法，Input/Page 命令必须显式失败', () => {
  const whitelist = daemon.match(/const IDE_FALLBACK_METHODS = new Set\(\[([^\]]*)\]\);/);
  assert.ok(whitelist, '必须声明 IDE 回落白名单');
  assert.match(whitelist[1], /'Runtime\.evaluate'/, '主题注入依赖 Runtime.evaluate 回落');
  assert.doesNotMatch(whitelist[1], /'Input\./, 'Input.* 不得隐式回落到 IDE 窗口');
  assert.doesNotMatch(whitelist[1], /'Page\./, 'Page.* 不得隐式回落到 IDE 窗口');
  const block = cdpSendBlock();
  assert.match(block, /if \(!IDE_FALLBACK_METHODS\.has\(method\)\) \{[\s\S]*?不允许回落到 IDE 窗口/, '非白名单方法必须直接拒绝');
});

test('真实点击要求主 CDP 在线，不能落到 workbench', () => {
  const route = daemon.match(/p === '\/api\/cdp-click'[\s\S]*?\n  \}/);
  assert.ok(route, '/api/cdp-click 路由必须存在');
  assert.match(route[0], /if \(!cdp\.ws \|\| cdp\.ws\.readyState !== 1\) \{[\s\S]*?409/, '主 CDP 断开时必须返回可诊断错误');
  assert.ok(route[0].indexOf('主页面 CDP 未连接') < route[0].indexOf("Input.dispatchMouseEvent"), '守卫必须在派发鼠标事件之前');
});

test('主题回落作用于所有已挂载 IDE 窗口', () => {
  assert.match(daemon, /function activeIdePages\(\) \{/, '必须提供多窗口枚举');
  assert.match(daemon, /return Promise\.allSettled\(pages\.map\(\(entry\) => ideSend\(entry, method, params\)\)\)/, '页面级命令必须广播到全部窗口');
  assert.match(daemon, /const fulfilled = results\.find\(\(item\) => item\.status === 'fulfilled'\);/, '单个窗口失败不能让整次主题应用失败');
});

test('/api/themes 返回面板消费的完整契约字段', () => {
  assert.match(daemon, /function themeStatusSnapshot\(\) \{/);
  const block = daemon.match(/function themeStatusSnapshot\(\) \{[\s\S]*?\n\}/);
  assert.ok(block, 'themeStatusSnapshot 必须存在');
  for (const field of ['applied', 'appliedThemeId', 'state', 'retryable', 'reason']) {
    assert.match(block[0], new RegExp(field + ':'), '响应必须包含 ' + field);
  }
  assert.match(block[0], /state: 'applied'/, '已连接时必须返回 applied 态');
  assert.match(block[0], /state: 'saved'/, '未连接或失败时必须返回 saved 态');
  assert.match(daemon, /json\(res, 200, \{ ok: true, themes: listThemes\(\), \.\.\.themeStatusSnapshot\(\) \}\)/, '路由必须使用统一快照');
});
