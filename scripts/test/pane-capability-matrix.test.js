'use strict';

// 四产品「面板关键单元」能力矩阵守卫。
//
// 与 pane-parity.test.js 的分工：那边用两组手写能力样本锁定主题页的分块拼接；
// 这里直接吃 profiles.js 的**真实能力取值**，逐个产品渲染面板并断言
// 「哪些卡片/入口在哪些产品出现」，用「期望产品集合」表达，而不是匹配源码字符串。
//
// 历史缺陷（本文件要防的复发）：
//   外观页「图标」卡与毛玻璃机器人外观共用 CAPS.avatarLibrary，codebuddy 侧为 false
//   时两张卡一起消失，CodeDaddy 整卡不见了，而当时全部单测是绿的——因为没有任何
//   断言把「能力取值 → 面板单元」的对应关系固定下来。
//   现在键已拆成 shared.programIcon（四产品 true）与 differences.glassRobot
//   （codebuddy 系 false），这里锁住拆分结果。
//
// 运行方式：纯源码渲染，不 require inject.js（浏览器 IIFE），不需要客户端页面，
// CI 可直接跑。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { PROFILES, CAPABILITY_MATRIX } = require('../profiles.js');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const PRODUCTS = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const WORKBUDDY = ['workbuddy-cn', 'workbuddy-ai'];
const CODEDADDY = ['codebuddy-cn', 'codebuddy-intl'];

// 与 pane-parity.test.js 同一套抽取方式：按相邻函数边界切源码，在 vm 沙箱里
// 注入 CAPS / esc / WBS_BRAND 等依赖后执行，取 innerHTML。
function extractRegion(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  assert.notEqual(start, -1, `找不到起始标记: ${startMarker}`);
  const end = injectSource.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `找不到结束标记: ${endMarker}`);
  return injectSource.slice(start, end);
}

const THEME_SOURCE = extractRegion('function buildThemePane()', 'function buildEnhancePane()');
const ENHANCE_SOURCE = extractRegion('function buildEnhancePane()', 'function buildPcPane()');
const PC_SOURCE = extractRegion('function buildPcPane()', 'function wirePcPane()');
const ABOUT_SOURCE = extractRegion('function buildAboutPane()', 'function wireStorageUsage()');

function capsFor(id, overrides) {
  const profile = PROFILES[id];
  assert.ok(profile, `未知产品 ${id}`);
  return { ...profile.capabilities, appName: profile.appName, ...(overrides || {}) };
}

function renderThemePane(caps) {
  const sandbox = {
    CAPS: caps,
    WBS_BRAND: caps.appName || 'WorkDaddy',
    WBS_PROFILE_IS_AI: false,
    themePane: { dataset: {}, innerHTML: '' },
    wireThemePane() {},
    applyAvatar() {},
    esc: (value) => String(value),
    escAttr: (value) => String(value),
    toast() {},
    root: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(THEME_SOURCE + '\nbuildThemePane();', sandbox, { filename: 'buildThemePane.extracted.js' });
  return sandbox.themePane.innerHTML;
}

function renderEnhancePane(caps) {
  const sandbox = {
    CAPS: caps,
    MODEL_COPY_SVG: '<svg data-icon="copy"></svg>',
    EXPORT_ICON: '<svg data-icon="export"></svg>',
    IMPORT_ICON: '<svg data-icon="import"></svg>',
    enhancePane: {
      dataset: {},
      innerHTML: '',
      children: [],
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    wireEnhancePane() {},
    wireSessionControls() {},
    esc: (value) => String(value),
    escAttr: (value) => String(value),
    toast() {},
    root: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(ENHANCE_SOURCE + '\nbuildEnhancePane();', sandbox, { filename: 'buildEnhancePane.extracted.js' });
  return sandbox.enhancePane.innerHTML;
}

function renderPcPane(caps, platform) {
  const sandbox = {
    CAPS: caps,
    WBS_PLATFORM: platform || 'win32',
    WBS_LANGUAGE: 'zh',
    pcPane: { dataset: {}, innerHTML: '' },
    wirePcPane() {},
    esc: (value) => String(value),
    escAttr: (value) => String(value),
    root: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(PC_SOURCE + '\nbuildPcPane();', sandbox, { filename: 'buildPcPane.extracted.js' });
  return sandbox.pcPane.innerHTML;
}

function renderAboutPane(caps, platform) {
  const sandbox = {
    CAPS: caps,
    WBS_BRAND: caps.appName || 'WorkDaddy',
    WBS_PLATFORM: platform || 'win32',
    WBS_VERSION: '1.2.34',
    WBS_LANGUAGE: 'zh',
    hiddenToolsUnlocked: false,
    aboutPane: { dataset: {}, innerHTML: '', querySelector: () => null },
    esc: (value) => String(value),
    escAttr: (value) => String(value),
    api: () => Promise.resolve({ ok: false }),
    setLanguage() {},
    toast() {},
    root: {},
    resumePendingUpdateCheck() {},
    wireClientLaunchSettings() {},
    wireStorageUsage() {},
    acRenderMonitorLogModal() {},
    checkForUpdate() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(ABOUT_SOURCE + '\nbuildAboutPane();', sandbox, { filename: 'buildAboutPane.extracted.js' });
  return sandbox.aboutPane.innerHTML;
}

// ---- 极简选择器匹配：只认 #id / .class / tag[a=b][c=d]，够用且不做源码字符串匹配 ----
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasId(html, id) {
  return new RegExp(`\\bid="${escapeRegExp(id)}"`).test(html);
}

function hasClass(html, name) {
  const classes = html.match(/class=(?:"([^"]*)"|'([^']*)')/g) || [];
  return classes.some((token) => (token.slice(token.indexOf(token[1] ? '"' : "'") + 1, -1) || '')
    .split(/\s+/)
    .includes(name));
}

function hasTagAttrs(html, tag, attrs) {
  const tags = html.match(new RegExp(`<${tag}\\b[^>]*>`, 'g')) || [];
  return tags.some((element) => attrs.every(([name, value]) => element.includes(`${name}="${value}"`)));
}

function matches(html, selector) {
  if (selector.startsWith('#')) return hasId(html, selector.slice(1));
  if (selector.startsWith('.')) return hasClass(html, selector.slice(1));
  const head = /^([a-z]+)/.exec(selector);
  assert.ok(head, `不支持的选择器: ${selector}`);
  const attrs = [...selector.matchAll(/\[([a-zA-Z-]+)=([^\]]+)\]/g)].map((match) => [match[1], match[2]]);
  assert.ok(attrs.length, `不支持的选择器: ${selector}`);
  return hasTagAttrs(html, head[1], attrs);
}

// ---- 期望表：一行一个面板单元，expected 就是「哪些产品应该有它」 ----
// cap 字段声明该单元由哪个能力项驱动，用来校验能力键确实登记在矩阵里；
// platform 字段留给只在 Windows 渲染的设置卡（源码里 WBS_PLATFORM === 'win32' 门禁）。
const EXPECTATIONS = [
  // 主题页
  { pane: 'theme', selector: '.wbs-avatar-card', expected: PRODUCTS, cap: 'programIcon' },
  { pane: 'theme', selector: '#wbs-avatar-edit', expected: PRODUCTS, cap: 'programIcon' },
  { pane: 'theme', selector: '#wbs-avatar-upload', expected: PRODUCTS, cap: 'programIcon' },
  { pane: 'theme', selector: '.wbs-fab-settings', expected: PRODUCTS },
  { pane: 'theme', selector: 'input[name=wbs-robot-style][value=black]', expected: PRODUCTS },
  { pane: 'theme', selector: 'input[name=wbs-robot-style][value=glass]', expected: WORKBUDDY, cap: 'glassRobot' },
  { pane: 'theme', selector: '#wbs-theme-takeover', expected: WORKBUDDY, cap: 'themeTakeover' },
  { pane: 'theme', selector: '#wbs-theme-appearance-options', expected: WORKBUDDY, cap: 'themeTakeover' },
  { pane: 'theme', selector: '#wbs-native-theme-card', expected: CODEDADDY, cap: 'nativeComposer' },
  { pane: 'theme', selector: '#wbs-wallpaper-card', expected: WORKBUDDY, cap: 'videoWallpaper' },
  { pane: 'theme', selector: '#wbs-text-shadow-card', expected: WORKBUDDY, cap: 'videoWallpaper' },
  { pane: 'theme', selector: '.wbs-lite-card', expected: PRODUCTS },
  { pane: 'theme', selector: '#wbs-lite-mode', expected: PRODUCTS },
  { pane: 'theme', selector: '.wbs-usage-card', expected: PRODUCTS },
  // 增强页
  { pane: 'enhance', selector: '#wbs-sess-fork', expected: WORKBUDDY, cap: 'sessionFork' },
  { pane: 'enhance', selector: '#wbs-no-disturb-card', expected: PRODUCTS },
  { pane: 'enhance', selector: '#wbs-ac-card', expected: PRODUCTS },
  { pane: 'enhance', selector: '#wbs-sess-stash', expected: PRODUCTS },
  { pane: 'enhance', selector: '#wbs-sess-phrase', expected: PRODUCTS },
  { pane: 'enhance', selector: '#wbs-devtools-card', expected: PRODUCTS },
  // 电脑页：存储占用卡四产品一致，展示当前程序占用与四类构成 三类清理入口位于管理弹窗内
  { pane: 'pc', selector: '#wbs-storage-card', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-manage', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-refresh', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-total', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-breakdown', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-disk-pct', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-bar', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-seg-temp', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-seg-logs', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-seg-backups', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-seg-client', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-leg-temp', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-leg-logs', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-leg-backups', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-leg-client', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-client-data', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-client-status', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-goto-sessions', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-client-temp-card', expected: [] },
  { pane: 'pc', selector: '#wbs-storage-logs', expected: [] },
  { pane: 'pc', selector: '#wbs-storage-backups', expected: [] },
  // 关于页（Windows）
  { pane: 'about', platform: 'win32', selector: '#wbs-software-rendering', expected: ['workbuddy-ai'], cap: 'softwareRendering' },
  { pane: 'about', platform: 'win32', selector: '.wbs-rendering-card', expected: ['workbuddy-ai'], cap: 'softwareRendering' },
  { pane: 'about', platform: 'win32', selector: '#wbs-update-check-card', expected: PRODUCTS },
  { pane: 'about', platform: 'win32', selector: '.wbs-language-card', expected: PRODUCTS },
  { pane: 'about', platform: 'win32', selector: '#wbs-about-badge', expected: PRODUCTS },
  // 关于页（非 Windows）：设置卡连宿主门禁都过不了，四产品一致缺席
  { pane: 'about', platform: 'darwin', selector: '#wbs-software-rendering', expected: [] },
  { pane: 'about', platform: 'win32', selector: '#wbs-storage-card', expected: [] },
  { pane: 'about', platform: 'darwin', selector: '#wbs-storage-card', expected: [] },
  { pane: 'about', platform: 'win32', selector: '#wbs-storage-manage', expected: [] },
  { pane: 'about', platform: 'darwin', selector: '#wbs-storage-manage', expected: [] },
  { pane: 'about', platform: 'win32', selector: '#wbs-storage-refresh', expected: [] },
  { pane: 'about', platform: 'darwin', selector: '#wbs-storage-refresh', expected: [] },
];

const PANES = [
  { name: 'theme', render: renderThemePane },
  { name: 'enhance', render: renderEnhancePane },
  { name: 'pc', render: renderPcPane },
  { name: 'about', render: renderAboutPane },
];

function renderPane(paneName, productId, platform) {
  const pane = PANES.find((item) => item.name === paneName);
  assert.ok(pane, `未登记 pane: ${paneName}`);
  const caps = capsFor(productId);
  if (paneName === 'about' || paneName === 'pc') return pane.render(caps, platform || 'win32');
  return pane.render(caps);
}

// 每个产品每种 pane 只渲染一次：渲染器是纯函数，重复渲染只会拖慢门禁。
function buildRenderCache() {
  const cache = new Map();
  return (paneName, productId, platform) => {
    const key = `${paneName}:${productId}:${platform || ''}`;
    if (!cache.has(key)) cache.set(key, renderPane(paneName, productId, platform));
    return cache.get(key);
  };
}

test('外框页签集合与顺序四产品一致，且不按能力增删', () => {
  const start = injectSource.indexOf('root.innerHTML = [');
  assert.ok(start > 0, '找不到面板外框的 innerHTML 拼接');
  const arrayStart = injectSource.indexOf('[', start);
  const arrayEnd = injectSource.indexOf("].join('');", arrayStart);
  assert.ok(arrayEnd > arrayStart, '找不到外框拼接的结束位置');
  const shellExpression = injectSource.slice(arrayStart, arrayEnd + 1) + ".join('')";
  const sandbox = {
    AUTO_TAB_SVG: '<svg data-icon="automation"></svg>',
    WBS_BRAND: 'WorkDaddy',
    WBS_PANEL_TITLE: 'WorkDaddy',
  };
  vm.createContext(sandbox);
  const shellHtml = vm.runInContext(shellExpression, sandbox, { filename: 'panel-shell.extracted.js' });
  const tabOrder = [...shellHtml.matchAll(/data-tab="([a-z]+)"/g)].map((match) => match[1]);
  const paneOrder = [...shellHtml.matchAll(/data-pane="([a-z]+)"/g)].map((match) => match[1]);
  assert.deepEqual(tabOrder, ['account', 'theme', 'sessions', 'enhance', 'automations', 'pc', 'about'], '页签集合与顺序不能变');
  assert.deepEqual(paneOrder, tabOrder, '每个页签必须有同名 pane');

  // 真实的删页签分支：只有 CAPS.theme / accounts / enhance 能移除，
  // 且四产品这四项全为 true，因此四产品实际留下的页签必须完全相同。
  const removalSource = extractRegion('if (!CAPS.theme) {', '// ===== 暂存提示词');
  for (const productId of PRODUCTS) {
    const tabs = tabOrder.slice();
    const panes = paneOrder.slice();
    const queryStub = (attribute, list) => (selector) => {
      const match = new RegExp(`^\\[data-${attribute}="([a-z]+)"\\]$`).exec(selector);
      if (!match || !list.includes(match[1])) return null;
      const name = match[1];
      return {
        remove() {
          const index = list.indexOf(name);
          if (index >= 0) list.splice(index, 1);
        },
        classList: { add() {} },
      };
    };
    const rootStub = {
      querySelector(selector) {
        const tabResult = queryStub('tab', tabs)(selector);
        if (tabResult) return tabResult;
        return queryStub('pane', panes)(selector);
      },
    };
    vm.runInNewContext(removalSource, { CAPS: capsFor(productId), root: rootStub });
    assert.deepEqual(tabs, tabOrder, `${productId} 的页签不能被能力项删掉`);
    assert.deepEqual(panes, paneOrder, `${productId} 的 pane 不能被能力项删掉`);
  }
});

test('期望表里的能力键必须登记在 CAPABILITY_MATRIX', () => {
  const declared = new Set([
    ...Object.keys(CAPABILITY_MATRIX.shared || {}),
    ...Object.keys(CAPABILITY_MATRIX.differences || {}),
  ]);
  for (const row of EXPECTATIONS) {
    if (!row.cap) continue;
    assert.ok(declared.has(row.cap), `期望表引用了未登记的能力项 ${row.cap}（${row.pane} ${row.selector}）`);
  }
  assert.ok(EXPECTATIONS.length >= 24, `期望表规模不能缩水，实际 ${EXPECTATIONS.length} 行`);
});

test('用真实能力取值渲染：每张卡/入口只出现在期望的产品上', () => {
  const render = buildRenderCache();
  const mismatches = [];
  for (const row of EXPECTATIONS) {
    for (const productId of PRODUCTS) {
      const html = render(row.pane, productId, row.platform || 'win32');
      const present = matches(html, row.selector);
      const wanted = row.expected.includes(productId);
      if (present !== wanted) {
        mismatches.push(
          `${row.pane}${row.platform && (row.pane === 'about' || row.pane === 'pc') ? `@${row.platform}` : ''} ${row.selector} 在 ${productId} `
          + `${present ? '出现' : '缺席'}，期望${wanted ? '出现' : '缺席'}`
          + (row.cap ? `（cap=${row.cap}=${JSON.stringify(PROFILES[productId].capabilities[row.cap])}）` : '')
        );
      }
    }
  }
  assert.deepEqual(mismatches, [], '面板关键单元与能力矩阵不一致：\n' + mismatches.join('\n'));
});

test('图标卡与毛玻璃选项互不连坐：一个能力项不能背两个用途', () => {
  // (a) 反向断言：强制 programIcon=false，图标卡必须消失——证明这张卡确实由该键驱动，
  //     而不是碰巧四产品都为 true 才出现。其它共用单元不受影响。
  for (const productId of PRODUCTS) {
    const html = renderThemePane(capsFor(productId, { programIcon: false }));
    assert.ok(!matches(html, '.wbs-avatar-card'), `${productId}: programIcon=false 时图标卡必须消失`);
    assert.ok(!matches(html, '#wbs-avatar-upload'), `${productId}: 图标卡关掉后不能再留下添加入口`);
    assert.ok(!matches(html, '#wbs-avatar-edit'), `${productId}: 图标卡关掉后不能再留下编辑入口`);
    // 关一张卡不能顺手带走别的块（历史上就是整块 else 分支被吞掉）。
    assert.ok(matches(html, '.wbs-fab-settings'), `${productId}: programIcon=false 不能影响悬浮机器人卡`);
    assert.ok(matches(html, '.wbs-lite-card'), `${productId}: programIcon=false 不能影响低负载卡`);
    assert.ok(matches(html, '.wbs-usage-card'), `${productId}: programIcon=false 不能影响会话用量卡`);
    const glassEnabled = PROFILES[productId].capabilities.glassRobot !== false;
    assert.equal(matches(html, 'input[name=wbs-robot-style][value=glass]'), glassEnabled,
      `${productId}: programIcon=false 不能连带改变毛玻璃选项（它只看 glassRobot）`);
  }

  // (b) programIcon=true 且 glassRobot=false：图标卡仍在、毛玻璃选项不在。
  for (const productId of PRODUCTS) {
    const html = renderThemePane(capsFor(productId, { programIcon: true, glassRobot: false }));
    assert.ok(matches(html, '.wbs-avatar-card'), `${productId}: programIcon=true 必须渲染图标卡，与 glassRobot 无关`);
    assert.ok(matches(html, '#wbs-avatar-upload'), `${productId}: 图标卡必须保留添加入口`);
    assert.ok(!matches(html, 'input[name=wbs-robot-style][value=glass]'), `${productId}: glassRobot=false 不能出现毛玻璃选项`);
    // 白色/黑色仍然在，说明毛玻璃是「一种外观」而不是整个外观组
    assert.ok(matches(html, 'input[name=wbs-robot-style][value=white]'), `${productId}: 关毛玻璃不能连白色外观一起关`);
    assert.ok(matches(html, 'input[name=wbs-robot-style][value=black]'), `${productId}: 关毛玻璃不能连黑色外观一起关`);
  }
});

test('图标卡不是差异项：四产品能力与渲染都必须为 true', () => {
  assert.equal(CAPABILITY_MATRIX.differences.programIcon, undefined, 'programIcon 四产品一致，不能登记成差异项');
  assert.equal(CAPABILITY_MATRIX.shared.programIcon, true, 'programIcon 必须登记在 shared');
  assert.equal(CAPABILITY_MATRIX.differences.avatarLibrary, undefined, 'avatarLibrary 已拆成 programIcon / glassRobot');
  for (const productId of PRODUCTS) {
    assert.equal(PROFILES[productId].capabilities.programIcon, true, `${productId} 必须支持图标卡`);
    assert.ok(matches(renderThemePane(capsFor(productId)), '#wbs-avatar-upload'), `${productId} 图标卡必须能添加图标`);
  }
});

test('电脑页由电脑睡眠与存储占用两个独立主题框组成 原有约束与入口不丢', () => {
  // 三类清理条件说明已移入「管理」弹窗，文案仍由前端统一维护且不得改写
  const wireStart = injectSource.indexOf('function wireStorageUsage() {');
  const wireEnd = injectSource.indexOf('function wireClientLaunchSettings() {', wireStart);
  assert.ok(wireStart > 0 && wireEnd > wireStart, 'wireStorageUsage 源码必须可定位');
  const wireSource = injectSource.slice(wireStart, wireEnd);
  const requiredCopy = [
    '仅清理 7 天未修改的临时项目 保留近期文件和更新缓存',
    '仅清理旧轮转日志和过期更新日志',
    '仅清理旧会话同步备份 保留待恢复备份和最近一份',
  ];
  for (const copy of requiredCopy) {
    assert.ok(wireSource.includes(copy), `管理弹窗的清理条件说明不得改写或丢失：${copy}`);
  }
  for (const productId of PRODUCTS) {
    const html = renderPcPane(capsFor(productId), 'win32');
    assert.equal((html.match(/class="wbs-pc-box-head"/g) || []).length, 2,
      `${productId}: 电脑页必须恰好有两个独立主题框`);
    assert.match(html, /<div class="wbs-pc-box-head"><span class="wbs-pc-box-title">电脑睡眠<\/span><\/div>/,
      `${productId}: 缺少电脑睡眠主题标题`);
    for (const oldCopy of ['电脑休眠', '允许电脑休眠', '持续禁止休眠', '允许显示器休眠', '禁止休眠时']) {
      assert.ok(!html.includes(oldCopy), `${productId}: 休眠/睡眠用词必须统一为睡眠，不得残留：${oldCopy}`);
    }
    assert.match(html, /<div class="wbs-pc-box-head"><span class="wbs-pc-box-title">存储占用<\/span><\/div>/,
      `${productId}: 缺少存储占用主题标题`);
    for (const oldCopy of ['内存资源', '占用清理', '仅展示 不提供清理']) {
      assert.ok(!html.includes(oldCopy), `${productId}: 存储占用版块不得残留旧文案：${oldCopy}`);
    }
    assert.ok(html.includes('当前程序占用') && html.includes('正式数据 仅统计') && html.includes('去会话页清理') &&
      html.includes('wbs-storage-total') && html.includes('wbs-storage-disk-pct'),
      `${productId}: 存储占用卡必须包含当前程序占用、占磁盘百分比、只读说明与会话页清理入口`);
    for (const oldNode of ['wbs-storage-summary', 'wbs-storage-updated',
      'id="wbs-storage-disk"', 'wbs-client-temp-card', 'wbs-client-temp-clean',
      'id="wbs-storage-logs"', 'id="wbs-storage-backups"']) {
      assert.ok(!html.includes(oldNode), `${productId}: 存储占用卡不得残留旧节点：${oldNode}`);
    }
    assert.ok(html.indexOf('wbs-pc-sleep-box') < html.indexOf('wbs-pc-memory-box'),
      `${productId}: 电脑睡眠框应在存储占用框之前`);
    assert.ok(html.indexOf('value="keep"') < html.indexOf('id="wbs-display-sleep-row"') &&
      html.indexOf('id="wbs-display-sleep-row"') < html.indexOf('value="until-done"'),
      `${productId}: 允许显示器休眠必须紧跟在持续禁止休眠之后、会话结束后自动睡眠之前`);
    assert.ok(html.indexOf('id="wbs-sleep-modes"') < html.indexOf('id="wbs-display-sleep-row"'),
      `${productId}: 允许显示器休眠必须位于休眠模式列表内部`);
    for (const id of ['wbs-sleep-modes', 'wbs-display-sleep-row', 'wbs-storage-card',
      'wbs-storage-manage', 'wbs-storage-refresh', 'wbs-storage-total', 'wbs-storage-breakdown', 'wbs-storage-disk-pct',
      'wbs-storage-bar', 'wbs-storage-seg-temp', 'wbs-storage-seg-logs', 'wbs-storage-seg-backups',
      'wbs-storage-seg-client', 'wbs-storage-leg-temp', 'wbs-storage-leg-logs', 'wbs-storage-leg-backups',
      'wbs-storage-leg-client', 'wbs-storage-leg-temp-val', 'wbs-storage-leg-logs-val',
      'wbs-storage-leg-backups-val', 'wbs-storage-leg-client-val', 'wbs-storage-status',
      'wbs-storage-client-data', 'wbs-storage-client-status', 'wbs-storage-client-detail',
      'wbs-storage-client-retry', 'wbs-storage-goto-sessions']) {
      assert.ok(matches(html, `#${id}`), `${productId}: 存储占用卡交互节点 ${id} 必须保留`);
    }
  }
  assert.match(injectSource, /drow\.style\.display = d\.mode === 'keep' \? '' : 'none'/,
    '允许显示器休眠仅在持续禁止休眠模式下展示，其他模式不展示');
  assert.doesNotMatch(injectSource, /\.wbs-pc-sleep-box\{/,
    '电脑休眠框不得单独使用强调色，颜色须与周边卡片一致');
  assert.match(injectSource, /postSleepMode\(mode, mode === 'keep' && displaySleepSwitch \? displaySleepSwitch\.checked : false\)/,
    '只有持续禁止休眠才提交显示器休眠开关值');
});

test('睡眠模式说明不常驻显示 改为悬停在选项上时以提示展示', () => {
  for (const productId of PRODUCTS) {
    for (const platform of ['win32', 'darwin', 'linux']) {
      const html = renderPcPane(capsFor(productId), platform);
      assert.ok(!html.includes('wbs-sleep-mode-hint') && !html.includes('wbs-ask-hint'),
        `${productId}/${platform}: 选项说明不得再作为常驻文字渲染`);
      const allow = /<label class="wbs-sleep-mode" title="不干预 由系统电源设置决定"><input type="radio" name="wbs-sleep-mode" value="allow">/.exec(html);
      assert.ok(allow, `${productId}/${platform}: 允许电脑睡眠的说明必须挂在选项悬停 title 上`);
      const keepCopy = platform === 'darwin' ? '保持唤醒 防黑屏锁屏' : '保持唤醒 锁屏由系统策略决定';
      const keep = new RegExp(`<label class="wbs-sleep-mode" title="${keepCopy}"><input type="radio" name="wbs-sleep-mode" value="keep">`).exec(html);
      assert.ok(keep, `${productId}/${platform}: 持续禁止睡眠的说明必须挂在选项悬停 title 上`);
      const untilDone = /<label class="wbs-sleep-mode" title="任一会话运行中保持唤醒 全部结束后且距最后一次操作满 5 分钟 自动睡眠并熄屏"><input type="radio" name="wbs-sleep-mode" value="until-done">/.exec(html);
      assert.ok(untilDone, `${productId}/${platform}: 会话结束后自动睡眠的说明必须挂在选项悬停 title 上`);
      const display = /<label class="wbs-display-sleep-option" for="wbs-display-switch" title="禁止睡眠时 是否允许显示器单独黑屏 开启后仅阻止系统睡眠 显示器可黑屏省电"><input type="checkbox" class="wbs-display-radio" id="wbs-display-switch">/.exec(html);
      assert.ok(display, `${productId}/${platform}: 允许显示器睡眠的说明必须挂在选项悬停 title 上`);
    }
  }
});

test('持续禁止休眠的平台说明与实际防锁屏能力一致', () => {
  for (const productId of PRODUCTS) {
    const mac = renderPcPane(capsFor(productId), 'darwin');
    assert.ok(mac.includes('保持唤醒 防黑屏锁屏'), `${productId}: macOS 保留防黑屏锁屏说明`);
    for (const platform of ['win32', 'linux']) {
      const html = renderPcPane(capsFor(productId), platform);
      assert.ok(html.includes('保持唤醒 锁屏由系统策略决定'), `${productId}/${platform}: 使用系统策略说明`);
      assert.ok(!html.includes('防黑屏锁屏'), `${productId}/${platform}: 不得继续承诺防黑屏锁屏`);
    }
  }
});

test('立即休眠已下线：不再提供手动睡眠按钮与接口调用', () => {
  for (const productId of PRODUCTS) {
    const html = renderPcPane(capsFor(productId), 'win32');
    assert.ok(!html.includes('wbs-sleep-now'), `${productId}: 电脑休眠框不得保留立即休眠按钮`);
    assert.ok(!html.includes('立即休眠'), `${productId}: 电脑休眠框不得残留立即休眠文案`);
  }
  assert.ok(!injectSource.includes('立即休眠'), '注入脚本不得残留立即休眠文案');
  assert.ok(!injectSource.includes('/api/sleep-now'), '注入脚本不得调用立即休眠接口');
  assert.ok(!injectSource.includes('wbs-pc-sleep-box{'), '不得残留旧强调色样式');
});

test('会话结束后自动睡眠无运行中会话也可开启 判定与恢复统一由 daemon 负责', () => {
  for (const productId of PRODUCTS) {
    const html = renderPcPane(capsFor(productId), 'win32');
    assert.ok(html.includes('会话结束后自动睡眠'), `${productId}: 必须使用会话结束后自动睡眠作为选项名`);
    assert.ok(!html.includes('所有会话结束允许休眠'), `${productId}: 旧选项名不得残留`);
    assert.ok(html.includes('任一会话运行中保持唤醒 全部结束后且距最后一次操作满 5 分钟 自动睡眠并熄屏'),
      `${productId}: 说明中必须体现 5 分钟无操作与自动睡眠熄屏`);
    assert.ok(html.includes('全部结束后且距最后一次操作满 5 分钟'), `${productId}: 5 分钟口径必须写明从最后一次操作起算`);
    assert.ok(html.indexOf('value="keep"') < html.indexOf('value="until-done"'), `${productId}: 会话结束后自动睡眠排在最后`);
    assert.ok(matches(html, '#wbs-sleep-status'), `${productId}: 必须提供休眠状态行`);
    assert.ok(html.includes('class="wbs-sleep-note"'), `${productId}: 必须说明本页睡眠均指系统睡眠`);
    assert.ok(html.includes('本页睡眠均指系统睡眠 不会进入硬盘休眠'), `${productId}: 术语说明必须统一为睡眠并注明不进入硬盘休眠`);
  }
  assert.ok(!injectSource.includes('当前没有进行中的会话 无法开启所有会话结束允许休眠'),
    '无运行中会话时不得拒绝开启会话结束后自动睡眠');
  assert.ok(!injectSource.includes('当前没有进行中的会话'), '不得重新加入无会话拒绝开启的校验');
  const fnStart = injectSource.indexOf('function startUntilDoneCheck()');
  const fnEnd = injectSource.indexOf('function stopUntilDoneCheck()', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, '必须能定位前端 until-done 轮询函数');
  const fnBody = injectSource.slice(fnStart, fnEnd);
  assert.ok(!/method:\s*'POST'/.test(fnBody), '前端轮询不得直接 POST 切回允许休眠从而绕过 daemon 判定');
  assert.ok(fnBody.includes("api('/api/sleep-mode')"), '前端轮询只同步 daemon 的休眠模式');
  assert.ok(fnBody.includes('已自动睡眠 当前为允许电脑睡眠'), '前端在自动睡眠后给出提示');
  assert.ok(fnBody.includes('本次未主动睡眠'), '无法确认回退时不得提示已自动睡眠');
  assert.ok(fnBody.includes('change.type === \'fallback\''), '前端按 daemon 记录的切换原因区分提示');
  assert.ok(fnBody.includes('if (d.pendingSleep)'), '发起睡眠后等待唤醒校验期间不得提前当作已切换模式');
  assert.ok(fnBody.includes('updateSleepStatus(d)'), '轮询必须刷新监控状态行');
  const statusStart = injectSource.indexOf('function updateSleepStatus(');
  const statusEnd = injectSource.indexOf('function syncSleepState()', statusStart);
  assert.ok(statusStart > 0 && statusEnd > statusStart, '必须能定位状态行渲染函数');
  const statusBody = injectSource.slice(statusStart, statusEnd);
  for (const copy of ['监控中 会话运行中 保持唤醒', '距自动睡眠还差 ', '后回退', '后重试',
    '正在进入睡眠', '保持唤醒未生效 请重新选择模式', '保持唤醒进程异常退出 请重新选择模式']) {
    assert.ok(statusBody.includes(copy), `状态行必须覆盖该状态文案：${copy}`);
  }
  assert.ok(statusBody.includes('wbsTranslateString(text, WBS_LANGUAGE)'), '状态行动态文案必须走英文翻译');
});

test('允许电脑休眠不承诺按空闲自动睡 文案与实际行为一致', () => {
  for (const productId of PRODUCTS) {
    const html = renderPcPane(capsFor(productId), 'win32');
    assert.ok(html.includes('不干预 由系统电源设置决定'), `${productId}: 允许电脑休眠必须说明由系统电源设置决定`);
    assert.ok(!html.includes('空闲后正常休眠'), `${productId}: 系统设为从不睡眠时该承诺不成立`);
  }
  assert.ok(!injectSource.includes('系统默认 空闲后正常休眠'), '旧误导文案不得残留在词典或界面');
  const fnStart = injectSource.indexOf('function syncSleepState()');
  const fnEnd = injectSource.indexOf('// 决策开关绑定迁移', fnStart);
  const syncBody = injectSource.slice(fnStart, fnEnd);
  assert.ok(syncBody.includes('if (d.pendingSleep) { updateSleepStatus(d); return; }'),
    '全局状态同步在睡眠校验期间不得把界面切回允许电脑休眠');
  assert.ok(syncBody.includes('drow.style.display = d.mode === \'keep\' ? \'\' : \'none\''),
    '允许显示器休眠仍只在持续禁止休眠下展示');
});

test('存储占用卡顶部为当前程序占用与管理入口 弹窗包含三类一键清理', () => {
  const wireStart = injectSource.indexOf('function wireStorageUsage() {');
  const wireEnd = injectSource.indexOf('function wireClientLaunchSettings() {', wireStart);
  assert.ok(wireStart > 0 && wireEnd > wireStart, 'wireStorageUsage 源码必须可定位');
  const wireSource = injectSource.slice(wireStart, wireEnd);
  for (const productId of PRODUCTS) {
    const html = renderPcPane(capsFor(productId), 'win32');
    const top = /<div class="wbs-storage-topline"><span class="wbs-storage-title">当前程序占用<\/span>\s*<button[^>]*id="wbs-storage-manage"[^>]*>管理<\/button><\/div>/.exec(html);
    assert.ok(top, `${productId}: 当前程序占用标题行右侧必须是管理按钮`);
    assert.doesNotMatch(html, /wbs-storage-updated/, `${productId}: 不再保留统计时间`);
    const barIdx = html.indexOf('id="wbs-storage-bar"');
    const refreshIdx = html.indexOf('id="wbs-storage-refresh"');
    const legendIdx = html.indexOf('id="wbs-storage-legend"');
    assert.ok(barIdx > 0 && refreshIdx > barIdx && legendIdx > refreshIdx,
      `${productId}: 刷新图标必须紧贴可视化条右侧 位于图例之前`);
    assert.doesNotMatch(/<button[^>]*id="wbs-storage-refresh"[^>]*>[^<]*刷新/.exec(html) || '', /刷新/, `${productId}: 刷新入口必须是图标不带文字`);
    assert.match(html, /<div class="wbs-storage-pct" id="wbs-storage-disk-pct"/, `${productId}: 可视化左上角保留占磁盘百分比文字位`);
    const headIndex = html.indexOf('wbs-storage-card');
    const barIndex = html.indexOf('id="wbs-storage-bar"');
    const pctIndex = html.indexOf('id="wbs-storage-disk-pct"');
    assert.ok(headIndex > 0 && pctIndex > headIndex && barIndex > pctIndex,
      `${productId}: 占磁盘百分比文字必须位于分段条上方`);
    for (const label of ['临时文件', '运行日志', '备份', '客户端数据']) {
      assert.ok(html.includes(label), `${productId}: 四类构成图例缺少 ${label}`);
    }
  }
  for (const copy of ['存储空间', '用户的临时文件', '日志', '备份', '一键清理', 'AUTO_REFRESH_MS',
    'setInterval',
    'data-storage-action="clean"', 'data-storage-action="close"', 'wbs-storage-manage-modal']) {
    assert.ok(wireSource.includes(copy), `管理弹窗必须包含：${copy}`);
  }
  for (const row of [
    "{ kind: 'temp', category: 'clientTemp', name: '用户的临时文件'",
    "{ kind: 'logs', category: 'logs', name: '日志'",
    "{ kind: 'backups', category: 'backups', name: '备份'",
  ]) {
    assert.ok(wireSource.includes(row), `管理弹窗必须包含三类清理行：${row}`);
  }
  assert.equal((wireSource.match(/data-storage-action="clean"/g) || []).length, 1,
    '三行共用一个一键清理按钮模板');
  assert.equal((wireSource.match(/data-storage-action="retry"/g) || []).length, 1,
    '三行共用一个单项重试按钮模板');
  assert.ok(wireSource.includes("'/api/storage/client-temp/cleanup'") &&
    wireSource.includes("'/api/storage/logs/cleanup'") &&
    wireSource.includes("'/api/storage/backups/cleanup'"),
    '三类一键清理分别对应三个后端接口');
  assert.match(wireSource, /load\(true\);\s*\}\s*function openStorageConfirm/,
    '点击管理打开弹窗时必须重新刷新一次统计');
});
