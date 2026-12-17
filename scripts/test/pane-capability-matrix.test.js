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
const ABOUT_SOURCE = extractRegion('function buildAboutPane()', 'function wireClientTempCleanup()');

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
    wireClientTempCleanup() {},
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
  // 电脑页：占用清理卡四产品一致，客户端临时文件子项四产品在 Windows 显示
  { pane: 'pc', selector: '#wbs-storage-card', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-logs', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-backups', expected: PRODUCTS },
  { pane: 'pc', selector: '#wbs-storage-client-data', expected: PRODUCTS },
  { pane: 'pc', platform: 'win32', selector: '#wbs-client-temp-card', expected: PRODUCTS, cap: 'clientTempCleanup' },
  { pane: 'pc', platform: 'win32', selector: '#wbs-client-temp-clean', expected: PRODUCTS },
  { pane: 'pc', platform: 'darwin', selector: '#wbs-client-temp-card', expected: [] },
  // 关于页（Windows）
  { pane: 'about', platform: 'win32', selector: '#wbs-software-rendering', expected: ['workbuddy-ai'], cap: 'softwareRendering' },
  { pane: 'about', platform: 'win32', selector: '.wbs-rendering-card', expected: ['workbuddy-ai'], cap: 'softwareRendering' },
  { pane: 'about', platform: 'win32', selector: '#wbs-update-check-card', expected: PRODUCTS },
  { pane: 'about', platform: 'win32', selector: '.wbs-language-card', expected: PRODUCTS },
  { pane: 'about', platform: 'win32', selector: '#wbs-about-badge', expected: PRODUCTS },
  // 关于页（非 Windows）：设置卡连宿主门禁都过不了，四产品一致缺席
  { pane: 'about', platform: 'darwin', selector: '#wbs-software-rendering', expected: [] },
  { pane: 'about', platform: 'win32', selector: '#wbs-client-temp-card', expected: [] },
  { pane: 'about', platform: 'darwin', selector: '#wbs-client-temp-card', expected: [] },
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
  assert.deepEqual(tabOrder, ['account', 'theme', 'sessions', 'models', 'enhance', 'automations', 'pc', 'about'], '页签集合与顺序不能变');
  assert.deepEqual(paneOrder, tabOrder, '每个页签必须有同名 pane');

  // 真实的删页签分支：只有 CAPS.theme / models / accounts / enhance 能移除，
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

test('客户端临时文件按钮与日志备份一样位于标题右侧', () => {
  for (const productId of PRODUCTS) {
    const html = renderPcPane(capsFor(productId), 'win32');
    const head = /<div class="wbs-storage-head"><span class="wbs-storage-name">客户端临时文件<\/span>([\s\S]*?)<\/div>/.exec(html);
    assert.ok(head, `${productId}: 客户端临时文件标题必须存在`);
    assert.match(head[1], /id="wbs-client-temp-clean"/, `${productId}: 下次启动清理按钮必须在标题行内`);
    assert.doesNotMatch(html, /id="wbs-client-temp-scan"/, `${productId}: 不提供独立的临时文件统计按钮，统一由刷新统计触发`);
    assert.doesNotMatch(html, /统计占用/, `${productId}: 客户端临时文件标题行不能出现统计占用文案`);
    assert.doesNotMatch(html, /wbs-client-temp-actions/, `${productId}: 按钮不能留在标题下方单独换行`);
  }
});
