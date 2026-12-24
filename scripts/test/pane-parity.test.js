'use strict';

// 设置面板跨产品一致性：低负载卡四产品都渲染，图标卡只看 programIcon，壁纸与接管主题按能力分叉。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function buildThemePaneSource() {
  const start = injectSource.indexOf('function buildThemePane()');
  const end = injectSource.indexOf('function buildEnhancePane()', start);
  assert.ok(start > 0 && end > start, '找不到 buildThemePane');
  return injectSource.slice(start, end);
}

const WORKBUDDY_CAPS = { nativeComposer: false, themeTakeover: true, videoWallpaper: true, hostScrollbar: 'webkit', programIcon: true, glassRobot: true };
const CODEDADDY_CAPS = { nativeComposer: true, themeTakeover: false, videoWallpaper: false, hostScrollbar: 'vscode', programIcon: true, glassRobot: false };

function renderThemePane(caps) {
  const sandbox = {
    CAPS: caps, WBS_BRAND: caps.nativeComposer ? 'CodeDaddy' : 'WorkDaddy',
    themePane: { dataset: {}, innerHTML: '' },
    wireThemePane() {}, applyAvatar() {}, esc: (value) => String(value), escAttr: (value) => String(value),
    toast() {}, root: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(
    buildThemePaneSource() + '\nbuildThemePane();',
    sandbox,
    { filename: 'buildThemePane.extracted.js' }
  );
  return sandbox.themePane.innerHTML;
}

test('低负载卡片两产品都渲染，壁纸与接管主题按能力分叉', () => {
  for (const [label, caps] of [['WorkDaddy', WORKBUDDY_CAPS], ['CodeDaddy', CODEDADDY_CAPS]]) {
    const html = renderThemePane(caps);
    assert.match(html, /class="wbs-pcard wbs-lite-card"/, `${label} 缺少低负载卡片`);
    assert.match(html, /id="wbs-lite-mode"/, `${label} 缺少低负载开关`);
    assert.match(html, /id="wbs-lite-help"/, `${label} 缺少低负载说明`);
    assert.doesNotMatch(html, /多会话并行或内存紧张时开启/, `${label} 不应出现旧提示小字`);
  }
  const workbuddy = renderThemePane(WORKBUDDY_CAPS);
  for (const pattern of [/wbs-avatar-card/, /id="wbs-theme-takeover"/, /id="wbs-wallpaper-card"/, /wbs-fab-settings/]) assert.match(workbuddy, pattern);
  const codedaddy = renderThemePane(CODEDADDY_CAPS);
  for (const pattern of [/wbs-avatar-card/, /id="wbs-avatar-upload"/, /id="wbs-native-theme-card"/, /wbs-fab-settings/]) assert.match(codedaddy, pattern);
  for (const pattern of [/id="wbs-theme-takeover"/, /id="wbs-wallpaper-card"/, /id="wbs-text-shadow-card"/]) assert.doesNotMatch(codedaddy, pattern);
});

test('图标卡只看 programIcon，毛玻璃只看 glassRobot', () => {
  assert.match(renderThemePane({ ...CODEDADDY_CAPS, programIcon: true }), /wbs-avatar-card/);
  const noIcon = renderThemePane({ ...WORKBUDDY_CAPS, programIcon: false });
  assert.doesNotMatch(noIcon, /wbs-avatar-card/);
  assert.match(noIcon, /value="glass"/, '毛玻璃选项只看 glassRobot');
  const noGlass = renderThemePane({ ...WORKBUDDY_CAPS, programIcon: true, glassRobot: false });
  assert.doesNotMatch(noGlass, /value="glass"/);
  assert.match(noGlass, /wbs-avatar-card/);
});

test('用矩阵里的真实能力渲染，四产品都有图标卡且能力项一致', () => {
  const { PROFILES } = require('../profiles.js');
  for (const id of ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']) {
    const caps = PROFILES[id].capabilities;
    const html = renderThemePane({ ...caps, appName: PROFILES[id].appName });
    assert.match(html, /wbs-avatar-card/, `${id} 必须有图标卡`);
    assert.equal(/value="glass"/.test(html), caps.glassRobot, `${id} 毛玻璃`);
    assert.equal(/id="wbs-wallpaper-card"/.test(html), caps.videoWallpaper, `${id} 壁纸`);
    assert.equal(/id="wbs-theme-takeover"/.test(html), caps.themeTakeover, `${id} 接管主题`);
  }
});

test('四个产品共用同一套 Tab，懒加载 pane 成对登记', () => {
  const first = injectSource.indexOf('data-tab="account"');
  const last = injectSource.indexOf('data-tab="about"');
  assert.ok(first > 0 && last > first, '找不到 Tab 定义');
  assert.doesNotMatch(injectSource.slice(first, last), /CAPS\.nativeComposer|codeBuddyTheme/);
  const panes = {
    theme: 'themePane',
    sessions: 'sessionsPane',
    enhance: 'enhancePane',
    automations: 'automationPane',
    pc: 'pcPane',
    about: 'aboutPane',
  };
  for (const [name, pane] of Object.entries(panes)) {
    const builder = 'build' + pane[0].toUpperCase() + pane.slice(1);
    assert.match(injectSource, new RegExp(`data-tab="${name}"`), `缺少 ${name} Tab`);
    assert.match(injectSource, new RegExp(`${name}: ${pane},`), `${name} 未登记 pane`);
    assert.match(injectSource, new RegExp(`${name}: ${builder},`), `${name} 未登记构建函数`);
  }
});

test('低负载开关接线与持久化不依赖主题接管', () => {
  assert.match(injectSource, /var liteSwitch = themePane\.querySelector\('#wbs-lite-mode'\);/);
  assert.match(injectSource, /liteSwitch\.addEventListener\('change', function \(\) \{ setLiteMode\(this\.checked\); \}\);/);
  assert.match(injectSource, /localStorage\.setItem\(WBS_LITE_MODE_KEY/);
  assert.match(injectSource, /window\.__wbsLiteStorageHandler = function \(event\) \{/);
  assert.match(injectSource, /window\.addEventListener\('storage', window\.__wbsLiteStorageHandler\)/);
  assert.match(injectSource, /html\[data-wbs-lite="1"\]/);
});
