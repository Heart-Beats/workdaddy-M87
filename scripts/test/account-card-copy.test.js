'use strict';

// 账号卡片与账号设置弹窗：连登/签到/有效期状态、个人版徽标、今日消耗、
// 积分分段提示与归属、汇总到期分布、吊销提示与英文译文。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function slice(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  assert.notEqual(start, -1, `找不到 ${startMarker}`);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(end > start, `找不到 ${endMarker}`);
  return injectSource.slice(start, end);
}

function runInSandbox(code, globals) {
  const sandbox = Object.assign({ Date, Math, Number, String, Object, Array, RegExp, console }, globals || {});
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox;
}

const TAG_SOURCE = slice('var CHECKIN_STATES = {', 'function el(tag, cls, text) {');
const RINGS_SOURCE = slice('function dailyProgressLabel(progress) {', 'function formatDailyTravelCountdown(');
const REVOKED_DETAIL = '刷新凭据已被服务端吊销 可能另一台设备正在使用同一份导出备份 请在各设备分别官方登录 当前设备需要重新登录该账号';

function cardSandbox(overrides) {
  return runInSandbox(TAG_SOURCE + '\n' + RINGS_SOURCE, Object.assign({
    CAPS: { checkin: true, growthDaily: true },
    WBS_PROFILE_IS_AI: false,
    WORKBUDDY_CAT_MARK: '__WBS_BUDDY_MARK__',
    CHECKIN_OK_SVG: '<svg data-icon="ok"></svg>',
    CHECKIN_NO_SVG: '<svg data-icon="no"></svg>',
    CHECKIN_LOADING_SVG: '<svg data-icon="loading"></svg>',
    CHECKIN_FAIL_SVG: '<svg data-icon="fail"></svg>',
    escAttr: (value) => String(value == null ? '' : value).replace(/"/g, '&quot;'),
  }, overrides || {}));
}

test('连登入口只显示文字：连登 N 天 / 读取中 / 读取失败，0 天弱化，无图标', () => {
  const box = cardSandbox();
  const ready = box.activityStreakHtml({ activityStreak: { status: 'ready', days: 3 } });
  assert.match(ready, /wbs-streak-label">连登 3 天</);
  assert.match(ready, /wbs-streak-ghost" aria-hidden="true">连登 99 天</, '占位保证宽度不跳');
  assert.match(box.activityStreakHtml({ activityStreak: { status: 'ready', days: 0 } }), /wbs-daily-streak-label is-ready is-zero/);
  assert.match(box.activityStreakHtml({ activityStreak: { status: 'loading' } }), /wbs-streak-label">读取中</);
  assert.match(box.activityStreakHtml({ activityStreak: { status: 'unavailable' } }), /wbs-streak-label">读取失败</);
  assert.match(box.activityStreakHtml({ dailyProgress: { streak: { status: 'ready', days: 5 } } }), /连登 5 天/);
  const html = box.dailyRingsHtml({ uid: 'u1', dailyProgress: null, activityStreak: { status: 'ready', days: 2 } });
  assert.match(html, /连登 2 天/);
  assert.doesNotMatch(html, /wbs-daily-vessel/, '连登文字前不能再有成长图标');
  assert.equal(cardSandbox({ CAPS: { checkin: true, growthDaily: false } })
    .activityStreakHtml({ activityStreak: { status: 'ready', days: 3 } }), '', '没有成长能力的产品不输出');
});

test('签到标签三态与失败态：带图标、占位文案、吊销给出可诊断提示', () => {
  const box = cardSandbox();
  const checked = box.checkinHtml({ checkin: { ok: true } });
  assert.match(checked, /wbs-checkin-tag ok/);
  assert.match(checked, /data-icon="ok"/);
  assert.match(checked, /wbs-checkin-label">已签到</);
  assert.match(checked, /title="今日已签到"/);

  const pending = box.checkinHtml({ checkin: null });
  assert.match(pending, /wbs-checkin-tag pending/);
  assert.match(pending, /wbs-checkin-label">未签到</);
  assert.match(pending, /title="今日未签到"/);
  assert.match(box.checkinHtml({ checkin: { ok: false } }), /wbs-checkin-label">未签到</);

  const loading = box.checkinHtml({});
  assert.match(loading, /wbs-checkin-tag loading/);
  assert.match(loading, /wbs-checkin-label">读取中</);
  for (const html of [checked, pending, loading]) {
    for (const label of ['已签到', '未签到', '读取中']) {
      assert.match(html, new RegExp('wbs-checkin-ghost" aria-hidden="true">' + label + '<'));
    }
  }

  for (const account of [{ checkinUnavailable: true }, { authRejected: true }, { checkinUnavailable: true, checkin: null }]) {
    const html = box.checkinHtml(account);
    assert.match(html, /wbs-checkin-tag fail/);
    assert.match(html, /data-icon="fail"/);
    assert.match(html, /wbs-checkin-label">读取失败</);
    assert.doesNotMatch(html, /wbs-checkin-label">读取中</);
    assert.match(html, account.authRejected === true
      ? new RegExp(`title="${REVOKED_DETAIL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`)
      : /title="账号凭据不可读 请重新登录"/);
  }
  assert.match(box.checkinHtml({ checkin: { ok: true }, authRejected: false }), /wbs-checkin-tag ok/);
  assert.equal(cardSandbox({ CAPS: { checkin: false, growthDaily: true } }).checkinHtml({ checkin: { ok: true } }), '');
});

test('有效期 7 天后只显示日期，7 天内到分钟，过期标注已过期', () => {
  const timeSource = slice('function fmtDateTime(ts) {', 'function fmtCredits(');
  const tokenSource = slice('function tokenState(expiresAt, account) {', 'function accountHealth(a) {');
  const box = runInSandbox(timeSource + '\n' + tokenSource, { isIdentityExpired: () => false });
  const day = 24 * 3600 * 1000;
  const far = box.tokenState(Date.now() + 30 * day, null);
  assert.equal(far.warn, false);
  assert.match(far.label, /^\d{4}-\d{2}-\d{2}$/);
  const near = box.tokenState(Date.now() + 3 * day, null);
  assert.equal(near.warn, true);
  assert.match(near.label, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.match(box.tokenState(Date.now() + 3600 * 1000, null).label, /^即将过期 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  const gone = box.tokenState(Date.now() - day, null);
  assert.equal(gone.expired, true);
  assert.match(gone.label, /^已过期 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(box.tokenState(0, null).label, '-');
});

test('个人账号不再输出「个人版」徽标，企业名照常显示', () => {
  const line = /var editionBadge = [^\n]+/.exec(injectSource);
  assert.ok(line, '找不到版本标签生成逻辑');
  const editionBadge = vm.runInNewContext('(function (a) {' + line[0] + ' return editionBadge; })');
  assert.equal(editionBadge({ type: 'personal' }), '');
  assert.equal(editionBadge({ type: 'personal', enterpriseName: '星海科技' }), '');
  assert.equal(editionBadge({ type: 'enterprise', enterpriseName: '星海科技' }), '星海科技');
  assert.equal(editionBadge({ type: 'enterprise' }), '企业');
});

test('今日消耗只在已同步且非零时显示，口径不变', () => {
  const creditsSource = slice('function fmtCredits(value) {', 'function fmtCreditExpiry(');
  const usageSource = slice('function todayUsageHtml(a) {', 'function accountStatusTagsHtml(a) {');
  const box = runInSandbox(creditsSource + '\n' + usageSource, { CREDIT_ICON: '<svg data-icon="credit"></svg>' });
  const html = box.todayUsageHtml({ todayUsage: { synced: true, used: 12.5 } });
  assert.match(html, /今日消耗/);
  assert.doesNotMatch(html, /今日已使用/);
  assert.match(html, /12\.50/);
  assert.equal(box.todayUsageHtml({ todayUsage: { synced: false, used: 5 } }), '');
  assert.equal(box.todayUsageHtml({ todayUsage: { synced: true, used: 0 } }), '');
});

test('积分分段提示：每个积分块显示自己的内容，已固定浮层不被抢占', () => {
  const start = injectSource.indexOf('function creditPopoverHtml(segment) {');
  const end = injectSource.indexOf('function hideCreditTooltip()');
  assert.ok(start > 0 && end > start, '找不到分段提示生成函数');
  const helper = runInSandbox(injectSource.slice(start, end), { esc: (value) => String(value) });
  const html = helper.creditPopoverHtml({
    getAttribute: () => '赠送与加量包\n10.00 积分\n到期时间 2026-12-20（剩余 3 天）\n测试账号',
  });
  assert.match(html, /赠送与加量包/);
  assert.match(html, /10\.00 积分/);
  assert.match(html, /剩余 3 天/);
  assert.doesNotMatch(html, /合计/);

  const fn = /function creditDetailHoverEnabled\(\) \{[\s\S]*?\n    \}/.exec(injectSource);
  assert.ok(fn, '找不到积分明细悬浮开关');
  const key = 'workdaddy.account.creditDetailHover.p';
  assert.equal(runInSandbox(fn[0], { WBS_CREDIT_DETAIL_HOVER_KEY: key, localStorage: { getItem: (k) => (k === key ? '0' : null) } })
    .creditDetailHoverEnabled(), false);
  assert.equal(runInSandbox(fn[0], { WBS_CREDIT_DETAIL_HOVER_KEY: key, localStorage: { getItem: () => null } })
    .creditDetailHoverEnabled(), true);

  const node = () => ({
    id: '', className: '', hidden: true, innerHTML: '', style: {},
    setAttribute() {},
    getAttribute: (name) => (name === 'data-tip' ? '赠送与加量包\n10.00 积分' : name === 'data-id' ? 'u1' : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }),
  });
  const statusSource = slice('var statusPopover = null;', 'function creditPopoverHtml(segment) {');
  const tooltipSource = slice('var creditTooltipSegment = null;', '\n    if (accountsPane) {');
  const box = runInSandbox(statusSource + '\n' + tooltipSource, {
    document: { createElement: node },
    mountPersistentOverlay: () => {},
    applyI18n: () => {},
    window: { innerWidth: 1000, innerHeight: 800 },
    accountsPane: {},
    creditDetailHoverEnabled: () => true,
    esc: (value) => String(value),
  });
  const pinned = node();
  const popup = box.showStatusPopover(pinned, '<div>成长计划</div>', 'daily', 'side');
  box.showCreditTooltip(node());
  assert.equal(popup.innerHTML, '<div>成长计划</div>', '已固定的浮层不能被分段提示换掉');
  assert.equal(box.statusPopoverOwner, pinned);
  box.hideCreditTooltip();
  assert.equal(popup.hidden, false, '没有自己的属主时不能收起别人的浮层');
});

test('积分汇总按到期日聚合，缺失到期字段不猜测余额，账号名走统一解析', () => {
  const start = injectSource.indexOf('function summarizeCreditDays(');
  const end = injectSource.indexOf('function creditOpacity(');
  assert.ok(start > 0 && end > start, '找不到积分汇总函数');
  const box = runInSandbox(injectSource.slice(start, end), { isIdentityExpired: () => false });
  const now = Date.now();
  const DAY = 24 * 3600 * 1000;
  const summary = box.summarizeCreditDays([
    { uid: 'u1', credits: 30, creditSegments: [
      { remaining: 10, expiresAt: now + DAY, source: 'package' },
      { remaining: 20, expiresAt: now + 3 * DAY, source: 'meter' },
    ] },
    { uid: 'u2', credits: 5, creditSegments: [{ remaining: 5, expiresAt: now + DAY, source: 'meter' }] },
    { uid: 'u3', credits: 7, creditSegments: [{ remaining: 7, expiresAt: null }] },
    { uid: 'u4', credits: null },
  ], now, (account, fallback) => '已脱敏-' + (account.uid || fallback));
  assert.equal(summary.rows.length, 2);
  assert.equal(summary.rows[0].days, 1);
  assert.equal(summary.rows[0].credits, 15);
  assert.equal(summary.rows[1].days, 3);
  assert.equal(summary.rows[1].credits, 20);
  const segments = Object.getOwnPropertyDescriptor(summary.rows[0], 'segments').value;
  assert.equal(segments.map((segment) => segment.accountName).join(','), '已脱敏-u1,已脱敏-u2');
  assert.equal(summary.unavailable, 1);
  assert.equal(summary.accountCount, 4);
  assert.match(injectSource, /var summary = summarizeCreditDays\(state\.accounts, Date\.now\(\), resolveAccountLabel\)/);
});

test('账号设置二级窗口可关闭、三项开关成组并翻译，吊销详情区分外链', () => {
  const start = injectSource.indexOf('function openAccountOrderModal()');
  const end = injectSource.indexOf('function setupCreditSummary()');
  assert.ok(start > 0 && end > start, '找不到账号设置弹窗');
  const body = injectSource.slice(start, end);
  assert.match(body, /data-order-close/);
  assert.match(body, /mask\.querySelector\('\[data-order-close\]'\)\.addEventListener\('click', close\)/);
  assert.match(body, /wbs-account-settings-group/);
  assert.match(body, /鼠标悬浮显示账号备注/);
  assert.match(body, /鼠标悬浮显示成长计划/);
  assert.match(body, /鼠标悬浮显示积分明细/);
  assert.match(body, /applyI18n\(mask\)/);

  const detailStart = injectSource.indexOf('function accountRevokedDetail(a) {');
  const detailEnd = injectSource.indexOf('function accountHealth(a) {', detailStart);
  const detail = runInSandbox(injectSource.slice(detailStart, detailEnd), {});
  assert.equal(detail.accountRevokedDetail({ authRejected: true, authRejectedReason: '' }), REVOKED_DETAIL);
  assert.equal(detail.accountRevokedDetail({ authRejected: true, authRejectedReason: 'foreign-chain' }),
    '同一登录态已在其它产品使用 请在本产品重新登录该账号');
  assert.equal(detail.accountRevokedDetail({ authRejected: false }), '');
});

test('账号卡片与导出导入新增文案都有英文译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '词典与翻译函数必须在同一段');
  const box = runInSandbox(injectSource.slice(start, end), { navigator: { language: 'en' } });
  const en = (value) => box.wbsTranslateString(value, 'en');
  for (const value of ['连登 3 天', '已签到', '未签到', '读取中', '读取失败', '正在读取签到状态', '今日已签到', '今日未签到',
    '今日消耗', '积分明细', '合计', '鼠标悬浮显示积分明细', '鼠标悬浮在账号卡片上时显示的内容', '保存失败',
    '多设备使用请各自官方登录 不要共用迁移导出', '导出方式', '含登录凭据', '可多设备导入', '迁移导出',
    '导出设置', '不含登录凭据 导入不会改变登录状态', '账号备注', '自动续期', '语言与悬浮偏好', '账号脱敏', '背景外观',
    '导入设置', '只合并账号备注与常用设置 不会写入登录凭据 本机没有的账号会自动跳过',
    REVOKED_DETAIL, '已导出 3 个账号设置 已加密', '已应用 1 个账号设置',
    '成功导入 2 个账号', '成功导入 2 个账号 其中 1 个登录态已过期 请在当前设备重新登录',
    '成功导入 2 个账号 请在旧设备停用这些账号']) {
    assert.doesNotMatch(en(value), /[\u4e00-\u9fff]/, `${value} 必须有英文译文`);
  }
  assert.equal(en('连登 3 天'), 'Streak 3 days');
  assert.equal(en('保存失败'), 'Save failed');
});
