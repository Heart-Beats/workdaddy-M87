'use strict';

// 浮层层级与悬浮机器人拖动边界的回归守卫。
//
// 1) daddy 小窗钉住后曾被压到 z-index:9000，低于宿主顶栏
//    #workbuddy-menubar-container 的 10000，于是小窗顶部被窗口按钮盖住。
//    钉住只表示常显，层级仍必须在宿主之上、又低于本面板与模型菜单。
// 2) 机器人水平活动范围限制在会话区内（不遮挡左右侧栏），松手吸附会话区左缘或右缘；
//    侧栏开合改变会话区边界时锚点随之重算。垂直方向仍可在整个窗口内移动。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function cssRule(selector) {
  const needle = selector + '{';
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到样式规则 ${selector}`);
  const end = injectSource.indexOf('}', start);
  assert.notEqual(end, -1, `样式规则 ${selector} 未闭合`);
  return injectSource.slice(start + needle.length, end);
}

function fabPositionApi(overrides) {
  const start = injectSource.indexOf('    var FAB_EDGE_GAP = 22;');
  const end = injectSource.indexOf('    function applyFabPosition(fab, right, bottom) {');
  assert.ok(start > 0 && end > start, '机器人夹取函数必须保持在同一段，便于单测切片');
  const opts = overrides || {};
  const nativeRow = opts.nativeRow == null ? null : opts.nativeRow;
  const sandbox = {
    PROFILE_ID: 'workbuddy-cn',
    window: { innerWidth: 1707, innerHeight: 912 },
    localStorage: {
      getItem(key) {
        if (/wbs-fab-side/.test(key) && opts.side) return opts.side;
        return null;
      },
      setItem() {},
      removeItem() {},
    },
    Math,
    Number,
    isFinite,
    document: {
      querySelector(selector) {
        if (/workbuddy-menubar-container|workbuddy-topbar/.test(selector)) {
          if (!opts.menubar) return null;
          return { getBoundingClientRect() { return Object.assign({ left: 0, top: 0, width: 1200, height: 30, right: 1200 }, opts.menubar); } };
        }
        if (/window-controls-container/.test(selector)) return opts.domControls ? {} : null;
        if (selector === '.titlebar-menu-row') return nativeRow == null ? null : { getBoundingClientRect() { return { height: nativeRow }; } };
        return null;
      },
    },
    WBS_COMPAT: {
      findConversationArea() {
        // 默认给一个比视口小、且四周都留边的会话区，模拟侧栏/详情面板展开。
        if ('area' in opts) return typeof opts.area === 'function' ? opts.area() : opts.area;
        return { element: null, rect: { left: 300, right: 1300, top: 120, bottom: 780 }, kind: 'main' };
      },
    },
  };
  // nativeTitlebarInset 与主 IIFE 同作用域，但离这段切片很远，测试里单独取出来前置。
  const insetStart = injectSource.indexOf('    function nativeTitlebarInset() {');
  const insetEnd = injectSource.indexOf('    // 拖拽落点统一做视口夹紧', insetStart);
  assert.ok(insetStart > 0 && insetEnd > insetStart, '原生标题栏避让函数必须可单独切片');
  vm.createContext(sandbox);
  vm.runInContext(
    injectSource.slice(insetStart, insetEnd) +
    injectSource.slice(start, end) +
    '\nthis.__fab = { fabAnchorOffsets, clampFabBottom, clampFabRight, nativeTitlebarInset };',
    sandbox,
    { filename: 'fab-position.extracted.js' }
  );
  return sandbox.__fab;
}

test('钉住的小窗必须压在宿主顶栏之上，又低于本面板与模型菜单', () => {
  const rule = cssRule('.wbs-session-usage-popover.is-pinned');
  const match = /z-index:(\d+)/.exec(rule);
  assert.ok(match, '钉住态必须显式声明层级');
  const z = Number(match[1]);
  // 宿主顶栏（#workbuddy-menubar-container）为 10000，低于它就会被窗口按钮盖住。
  assert.ok(z > 10000, `钉住层级 ${z} 必须高于宿主顶栏 10000`);
  // 滑条配置/网格 2147483001、模型菜单 2147483005，主面板根 2147483647：
  // 这些展开时要能盖住小窗，所以小窗层级必须低于它们。
  assert.ok(z < 2147483001, `钉住层级 ${z} 必须低于模型菜单等浮层，避免小窗挡住它们`);
  assert.equal(z, 2147483000, '钉住层级与小窗基础层一致，既高于宿主又不抢面板');
});

test('机器人可吸附会话区左右两缘，不进入左右侧栏', () => {
  const fab = fabPositionApi();
  // 默认贴右缘：会话区右缘 1300，视口 1707，右边距 = 407 + 22。
  const anchor = fab.fabAnchorOffsets();
  assert.equal(anchor.right, 1707 - 1300 + 22);
  assert.equal(anchor.side, 'right');
  assert.equal(anchor.bottom, 22);
  // 贴左缘：会话区左缘 300，视觉宽 41，style.right = 1707 - 300 - 22 - 41，
  // 换算回视觉左缘正好在会话区左缘内缩 22px。
  const width = 41;
  const leftAnchor = fab.fabAnchorOffsets(width, 'left');
  assert.equal(leftAnchor.side, 'left');
  assert.equal(leftAnchor.right, 1707 - 300 - 22 - width);
  assert.equal(1707 - leftAnchor.right - width, 300 + 22);
  // 上次停在左侧时，默认锚点也回到左侧。
  const parkedLeft = fabPositionApi({ side: 'left' });
  assert.equal(parkedLeft.fabAnchorOffsets(width).side, 'left');
  assert.equal(parkedLeft.fabAnchorOffsets(width).right, 1707 - 300 - 22 - width);
  // 会话区满宽时两缘各自贴视口边缘内缩 22px。
  const full = fabPositionApi({ area: { element: null, rect: { left: 0, right: 1707, top: 0, bottom: 912 } } });
  assert.equal(full.fabAnchorOffsets().right, 22);
  assert.equal(full.fabAnchorOffsets(width, 'left').right, 1707 - 22 - width);
  // 没有会话区（首页/登录页）或会话区无矩形时退化为视口边界。
  assert.equal(fabPositionApi({ area: null }).fabAnchorOffsets().right, 22);
  assert.equal(fabPositionApi({ area: { element: null, rect: null } }).fabAnchorOffsets().right, 22);
});

test('侧栏开合时会话区骨架进入锚点观察，宽度变化可触发重算', () => {
  const start = injectSource.indexOf('    var fabAnchorObserver = null;');
  const end = injectSource.indexOf('    function positionFab() {');
  assert.ok(start > 0 && end > start, '锚点观察函数必须可单独切片');
  const body = { id: 'body' };
  const app = { id: 'app', parentElement: body };
  const parent = { id: 'parent', parentElement: app };
  const panel = { id: 'panel', parentElement: parent };
  const shell = { id: 'shell', parentElement: parent };
  const observed = [];
  const sandbox = {
    Array,
    document: {
      body,
      querySelectorAll(selector) {
        return selector === '.detail-panel-container' ? [panel] : [];
      },
    },
    WBS_COMPAT: {
      findConversationArea() {
        return { element: shell, rect: { left: 0, right: 1000, top: 0, bottom: 700 } };
      },
    },
    readFabAnchorNode() { return null; },
    scheduleFabPos() {},
    registerDisposer() {},
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; }
      observe(node) { observed.push(node); }
      disconnect() {}
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    injectSource.slice(start, end) + '\nthis.__ensure = ensureFabAnchorObserver;',
    sandbox,
    { filename: 'fab-anchor-observer.extracted.js' }
  );
  sandbox.__ensure();
  assert.ok(observed.includes(shell), '会话区骨架必须被观察');
  assert.ok(observed.includes(panel), '详情面板祖先链仍被观察');
  assert.notEqual(observed.length, 0);
  const firstCount = observed.length;
  sandbox.__ensure();
  assert.equal(observed.length, firstCount, '观察对象未变化时不重复重建');
});

test('机器人水平限制在会话区内不遮挡侧栏，垂直仍可用满视口', () => {
  const fab = fabPositionApi();
  const w = 52, h = 32, gap = 22;
  // 默认会话区 left 300 / right 1300：右缘下界 1707-1300+22=429、左缘上界 1707-300-22-52=1333。
  assert.equal(fab.clampFabRight(-999, w), 429, '右边界停在会话区右缘内缩 22px');
  assert.equal(fab.clampFabRight(9999, w), 1333, '左边界停在会话区左缘内缩 22px');
  // 会话区边缘随侧栏开合变化时，夹取边界跟着变化。
  const rightSidebarOpen = fabPositionApi({ area: { element: null, rect: { left: 300, right: 1000, top: 0, bottom: 912 } } });
  assert.equal(rightSidebarOpen.clampFabRight(-999, w), 1707 - 1000 + gap);
  // 没有会话区时按视口夹取，仍能贴屏幕边缘。
  const noArea = fabPositionApi({ area: null });
  assert.equal(noArea.clampFabRight(-999, w), gap);
  assert.equal(noArea.clampFabRight(9999, w), 1707 - w - gap);
  // 垂直方向仍可用满视口，不受会话区 top 限制。
  assert.equal(fab.clampFabBottom(-999, h), gap, '能贴屏幕底缘');
  assert.equal(fab.clampFabBottom(9999, h), 912 - h - gap, '能贴屏幕顶缘');
});

test('工作台顶部菜单栏是 DOM 安全区，避让高度取菜单栏下沿', () => {
  // WorkDaddy 顶部菜单栏（#workbuddy-menubar-container）高 30px、z-index 10000。
  // 只要它存在，小窗与机器人都必须让顶部 30px，即使同时存在 DOM 窗口按钮。
  const both = fabPositionApi({ domControls: true, menubar: { bottom: 30, height: 30 } });
  assert.equal(both.nativeTitlebarInset(), 30, '菜单栏存在时避让带为其 bottom');
  assert.equal(both.clampFabBottom(9999, 32), 912 - 32 - 30, '机器人顶缘停在菜单栏下方');
  // 菜单栏高度异常（0 或贴到 200 以下之外）时不误当作安全区。
  assert.equal(fabPositionApi({ menubar: { bottom: 0, height: 0 } }).nativeTitlebarInset(), 0);
  // 顶部避让靠几何安全区；机器人点开的主面板根必须保持最高层，不能被 9999 的小窗反盖。
  const rootRule = cssRule('.wbs-root[data-wbs-profile^="workbuddy-"]');
  const popRule = cssRule('.wbs-session-usage-popover[data-wbs-profile^="workbuddy-"],.wbs-session-usage-popover.is-pinned[data-wbs-profile^="workbuddy-"]');
  const rootZ = Number((/z-index:(\d+)/.exec(rootRule) || [])[1]);
  const popZ = Number((/z-index:(\d+)/.exec(popRule) || [])[1]);
  assert.equal(rootZ, 2147483647, '机器人面板所在根节点保持最高层级，压在小窗之上');
  assert.equal(popZ, 9999, 'WorkDaddy 小窗层级低于菜单栏 10000');
  assert.ok(rootZ > popZ, '机器人面板永远不会被 daddy 小窗遮挡');
});

test('原生标题栏窗口让出顶部一条带，DOM 窗口按钮窗口不让位', () => {
  // 工作台窗口：窗口按钮是 DOM、靠 z-index 盖住，不需要几何让位。
  assert.equal(fabPositionApi({ domControls: true }).nativeTitlebarInset(), 0, 'DOM 窗口按钮窗口返回 0');
  // 工作台 Agent 新窗口：没有 DOM 窗口按钮、有原生标题栏行，按钮由系统画在网页之上。
  assert.equal(fabPositionApi({ nativeRow: 32 }).nativeTitlebarInset(), 32, '原生标题栏窗口返回标题栏高度');
  assert.equal(fabPositionApi({ nativeRow: 0 }).nativeTitlebarInset(), 32, '标题栏高度为 0 时兜底 32px');
  assert.equal(fabPositionApi({}).nativeTitlebarInset(), 0, '既无 DOM 按钮也无标题栏行时返回 0');
});

test('原生标题栏窗口里机器人与小窗都不能钻进顶部按钮带', () => {
  const fab = fabPositionApi({ nativeRow: 32 });
  const h = 32;
  // 顶缘夹取上界按原生标题栏 32px 收口，而不是视口 22px 边距。
  assert.equal(fab.clampFabBottom(9999, h), 912 - h - 32, '机器人顶部停在原生标题栏之下');
  const domFab = fabPositionApi({ domControls: true });
  assert.equal(domFab.clampFabBottom(9999, h), 912 - h - 22, 'DOM 窗口按钮窗口仍可用满视口边距');
});

test('小窗夹取与落点应用都读原生标题栏避让带', () => {
  const clampSlice = injectSource.slice(
    injectSource.indexOf('    function nativeTitlebarInset() {'),
    injectSource.indexOf('    // 默认停靠落点只有一份来源')
  );
  assert.match(clampSlice, /topMin = Math\.max\(margin, nativeTitlebarInset\(\)\)/, '夹取下界抬到标题栏带');
  const applySlice = injectSource.slice(
    injectSource.indexOf('    function applyUsagePopoverPlacement(place) {'),
    injectSource.indexOf('    function rememberUsageDockPlacement')
  );
  assert.match(applySlice, /Math\.max\(Math\.round\(place\.top\), nativeTitlebarInset\(\)\)/, '固定落点也抬到标题栏带');
  const keepSlice = injectSource.slice(
    injectSource.indexOf('    function keepUsagePopoverInView() {'),
    injectSource.indexOf('    function syncUsagePopoverWidth')
  );
  assert.match(keepSlice, /Math\.max\(8, nativeTitlebarInset\(\)\)/, '内容上移时也不越过标题栏带');
});

test('静息吸边在左侧贴边时向左镜像收出，靠近左缘可展开', () => {
  const start = injectSource.indexOf('function createFabQuietMode(options) {');
  const end = injectSource.indexOf('// Keep the decision logic independent');
  assert.ok(start > 0 && end > start, '静息吸边函数必须可单独切片');
  function makeClassList() {
    const set = new Set();
    return {
      add(...names) { names.forEach((name) => set.add(name)); },
      remove(...names) { names.forEach((name) => set.delete(name)); },
      contains(name) { return set.has(name); },
      toggle(name, force) {
        if (force === undefined) {
          if (set.has(name)) set.delete(name); else set.add(name);
        } else if (force) set.add(name); else set.delete(name);
      },
    };
  }
  function setup(side, rightStyle) {
    const styleProps = {};
    const timers = [];
    const handlers = {};
    const fab = {
      offsetWidth: 82,
      offsetHeight: 64,
      style: { right: rightStyle, bottom: '22px', setProperty(key, value) { styleProps[key] = value; } },
      classList: makeClassList(),
      contains() { return false; },
    };
    const sandbox = {
      Math,
      Number,
      parseFloat,
      setTimeout(fn) { timers.push(fn); return timers.length; },
      clearTimeout() {},
    };
    vm.createContext(sandbox);
    vm.runInContext(
      injectSource.slice(start, end) + '\nthis.__createQuiet = createFabQuietMode;',
      sandbox,
      { filename: 'fab-quiet-mode.extracted.js' }
    );
    const quiet = sandbox.__createQuiet({
      fab,
      window: { innerWidth: 1707, innerHeight: 912 },
      document: { activeElement: null },
      listen(target, type, fn) { handlers[type] = (handlers[type] || []).concat(fn); },
      storage: { getItem() { return '1'; }, setItem() {} },
      settingKey: 'wbs-fab-auto-dock-test',
      isDragging() { return false; },
      dockSide() { return side; },
      bounds() { return { left: 300, right: 1300 }; },
    });
    assert.equal(timers.length, 1, '闲置后应排入吸边定时器');
    timers.pop()();
    return { fab, styleProps, handlers, quiet };
  }
  // 左侧停靠：会话区左缘 300，视觉宽 41，style.right = 1707-300-22-41 = 1344。
  const left = setup('left', '1344px');
  assert.equal(left.fab.classList.contains('is-quiet'), true);
  assert.equal(left.fab.classList.contains('is-dock-left'), true, '左侧吸边需标记镜像样式');
  assert.equal(left.styleProps['--wbs-fab-quiet-shift'], '-54.5px', '左侧向左收出');
  // 鼠标靠近会话区左缘时展开。
  left.handlers.pointermove[0]({ pointerType: 'mouse', clientX: 302, clientY: 912 - 22 - 16 });
  assert.equal(left.fab.classList.contains('is-quiet'), false, '靠近左缘必须展开');
  // 右侧停靠：会话区右缘 1300，style.right = 1707-1300+22 = 429。
  const right = setup('right', '429px');
  assert.equal(right.fab.classList.contains('is-quiet'), true);
  assert.equal(right.fab.classList.contains('is-dock-left'), false);
  assert.equal(right.styleProps['--wbs-fab-quiet-shift'], '54.5px', '右侧向右收出');
});

test('锚点节点读取保持空实现，不依赖会话区矩形', () => {
  assert.doesNotMatch(
    injectSource.slice(
      injectSource.indexOf('    function readFabAnchorNode() {'),
      injectSource.indexOf('    function fabConversationBounds() {')
    ),
    /findConversationArea/,
    '锚点读取不得再依赖会话区'
  );
});
