'use strict';
// 注入目标解析与信任边界：主框架跳转实时更新、URL 白名单、运行时配置与注入即校验。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function readSource(name) {
  return fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}
const daemon = readSource('daemon.js');
const block = daemon.match(/\/\/ __wbsInjectionTargetBlockStart([\s\S]*?)\/\/ __wbsInjectionTargetBlockEnd/);
assert.ok(block, 'daemon injection-target pure-function block must exist');
const context = { URL, path, process };
vm.createContext(context);
vm.runInContext(block[1], context);
const profiles = {
  cn: { id: 'workbuddy-cn', kind: 'workbuddy', appPath: '/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy' },
  ai: { id: 'workbuddy-ai', kind: 'workbuddy', appPath: 'C:\\Program Files\\WorkBuddyAI\\WorkBuddyAI.exe' },
  ide: { id: 'codebuddy-cn', kind: 'codebuddy', appPath: '/Applications/CodeBuddy CN.app/Contents/MacOS/CodeBuddy' },
};

test('主框架跳转立即替换缓存 URL，子框架与无效地址不改变目标', () => {
  const old = { targetUrl: 'file:///Applications/WorkBuddy.app/Contents/Resources/app.asar/agentManager.html', mainFrameId: 'old' };
  const fields = (value) => [value.role, value.changed, value.targetUrl, value.mainFrameId];
  assert.deepEqual(fields(context.applyCdpFrameNavigation(old, { id: 'new', url: 'https://evil.example/phish' })), ['mainframe', true, 'https://evil.example/phish', 'new']);
  const chat = { targetUrl: 'https://www.workbuddy.cn/chat', mainFrameId: 'main' };
  assert.deepEqual(fields(context.applyCdpSameDocumentNavigation(chat, 'main', 'https://evil.example/')), ['mainframe', true, 'https://evil.example/', undefined]);
  assert.deepEqual(fields(context.applyCdpFrameNavigation(chat, { id: 'child', parentId: 'main', url: 'https://evil.example/' })), ['subframe', false, chat.targetUrl, 'main']);
  assert.deepEqual(fields(context.applyCdpSameDocumentNavigation(chat, 'child', 'https://evil.example/')), ['subframe', false, chat.targetUrl, 'main']);
  for (const url of ['', 'not a url', 'javascript:alert(1)', 'about:blank', 'https://user:pass@workbuddy.cn/']) {
    const nav = context.applyCdpFrameNavigation(chat, { id: 'main', url });
    assert.deepEqual([nav.targetUrl, context.isTrustedInjectionUrl(url, profiles.cn)], [url, false], url);
  }
  assert.equal(context.applyCdpFrameNavigation(chat, { id: 'main' }).targetUrl, '');
});
test('注入来源白名单只放行当前产品的登录域名与绑定安装页面', () => {
  const cases = [
    ['https://www.workbuddy.cn/login?next=/chat', profiles.cn, true],
    ['https://accounts.workbuddy.ai/login', profiles.ai, true],
    ['https://www.codebuddy.cn/callback', profiles.ide, true],
    ['https://www.workbuddy.ai/', profiles.cn, false],
    ['https://workbuddy.cn.evil.example/', profiles.cn, false],
    ['http://www.workbuddy.cn/', profiles.cn, false],
    ['file:///Applications/WorkBuddy.app/Contents/Resources/app.asar/agentManager.html', profiles.cn, true],
    ['file:///Applications/WorkBuddy.app.evil/agentManager.html', profiles.cn, false],
    ['file:///C:/Program%20Files/WorkBuddyAI/resources/app.asar/agentManager.html', profiles.ai, true],
    ['vscode-file://vscode-app/c:/CodeBuddy/workbench.html', profiles.ide, true],
    ['vscode-file://evil/c:/CodeBuddy/workbench.html', profiles.ide, false],
    ['vscode-file://vscode-app/c:/CodeBuddy/workbench.html', profiles.cn, false],
    ['file:///C:/Program%20Files/WorkBuddyAI/versions/9.9.9/resources/app.asar/agentManager.html', profiles.ai, true],
    ['file:///C:/Program%20Files/WorkBuddyAI-evil/versions/9.9.9/resources/app.asar/agentManager.html', profiles.ai, false],
  ];
  for (const [url, profile, expected] of cases) assert.equal(context.isTrustedInjectionUrl(url, profile), expected, url);
  const custom = { id: 'workbuddy-cn', kind: 'workbuddy', customTarget: true, apiHost: 'https://buddy.corp.example', appPath: 'D:/Corp/Buddy/Buddy.exe' };
  assert.deepEqual([['https://buddy.corp.example/chat', true], ['https://www.workbuddy.cn/', false], ['file:///D:/Corp/Buddy/resources/app.asar/agentManager.html', true]].map(([url, ok]) => context.isTrustedInjectionUrl(url, custom) === ok), [true, true, true]);
  assert.equal(context.isTrustedInjectionUrl('file:///C:/Program%20Files/WorkBuddyAI/versions/9.9.9/resources/app.asar/agentManager.html', { ...profiles.ai, appPath: 'C:\\Program Files\\WorkBuddyAI\\versions\\9.9.9\\WorkBuddyAI-app.exe' }), true);
  const page = 'file:///D:/%E5%B7%A5%E5%85%B7/WorkBuddy/versions/5.13.1/resources/app.asar/renderer/index.html';
  const stale = { id: 'workbuddy-cn', kind: 'workbuddy', appPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe' };
  const rooted = (installRoot) => ({ ...stale, installRoot });
  assert.deepEqual([
    context.isTrustedInjectionUrl(page, stale),
    context.isTrustedInjectionUrl(page, rooted('D:\\工具\\WorkBuddy\\versions\\5.13.1')),
    context.isTrustedInjectionUrl(page, rooted('D:\\工具\\WorkBuddy')),
    context.isTrustedInjectionUrl(page, rooted('D:\\工具\\WorkBuddy-evil')),
  ], [false, true, true, false]);
});
test('运行时配置只授予精确可信来源', () => {
  const config = context.injectionTargetConfig(profiles.cn);
  assert.deepEqual([Array.from(config.allowedOrigins).sort(), config.installRoot], [['https://accounts.workbuddy.cn', 'https://workbuddy.cn', 'https://www.workbuddy.cn'], '/Applications/WorkBuddy.app']);
  assert.deepEqual(Array.from(context.injectionTargetConfig({ id: 'workbuddy-cn', customTarget: true, apiHost: 'bad', appPath: '' }).allowedOrigins), []);
});
test('注入前实时读取当前 URL，忽略缓存身份并在无 CDP 时失败关闭', async () => {
  const reader = daemon.match(/async function readCurrentInjectionTarget\([\s\S]*?\n}\n\n\/\*\* 通过 CDP/);
  assert.ok(reader, 'live target reader must exist');
  let live = { url: 'https://evil.example/', isTop: true };
  const cdp = { connected: true, ws: { readyState: 1 }, targetUrl: 'https://www.workbuddy.cn/old' };
  const sandbox = { URL, path, process, PROFILE: profiles.cn, log: () => {}, injectionTrustProfile: () => profiles.cn, cdp, cdpSend: async () => ({ result: { value: live } }) };
  vm.createContext(sandbox);
  vm.runInContext(block[1] + '\n' + reader[0].replace(/\n\n\/\*\* 通过 CDP$/, ''), sandbox);
  await assert.rejects(sandbox.readCurrentInjectionTarget(), /拒绝注入/);
  assert.equal(sandbox.cdp.targetUrl, 'https://evil.example/');
  live = { url: 'https://www.workbuddy.cn/chat', isTop: false };
  await assert.rejects(sandbox.readCurrentInjectionTarget(), /主框架/);
  sandbox.cdp.connected = false; await assert.rejects(sandbox.readCurrentInjectionTarget(), /CDP 未连接/);
});
test('inject.js 运行时守卫拒绝子框架与不可信地址且位于令牌赋值之前', () => {
  const inject = readSource('inject.js');
  const guard = inject.match(/var INJECTION_TARGET = __WBS_INJECTION_TARGET__;([\s\S]*?)\n  \/\/ This runs before/);
  assert.ok(guard, 'inject runtime guard must exist before token assignment');
  assert.ok(inject.indexOf('if (!wbsCurrentInjectionTargetIsTrusted()) return;') < inject.indexOf("var WBS_API_TOKEN = '__WBS_API_TOKEN__';"));
  const config = context.injectionTargetConfig(profiles.cn);
  const runtimeGuard = (href, isTop) => {
    const window = {}; window.top = isTop ? window : {};
    const sandbox = { window, location: { href }, URL };
    vm.createContext(sandbox);
    vm.runInContext('var INJECTION_TARGET = ' + JSON.stringify(config) + ';' + guard[1] + '\nthis.check = wbsCurrentInjectionTargetIsTrusted;', sandbox);
    return sandbox.check();
  };
  assert.deepEqual([
    runtimeGuard('https://www.workbuddy.cn/chat', true),
    runtimeGuard('https://evil.example/', true),
    runtimeGuard('https://www.workbuddy.cn/chat', false),
    runtimeGuard('', true),
    runtimeGuard('file:///Applications/WorkBuddy.app/Contents/Resources/app.asar/agentManager.html', true),
  ], [true, false, false, false, true]);
});
