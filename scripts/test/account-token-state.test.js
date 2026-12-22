'use strict';

// CodeDaddy 切号后「账号过期 → 自动恢复 → 再被拒」死循环的守卫：
//   1. 服务端已拒绝（refresh 返回 401/revoked）的备份不再用于自动恢复；
//   2. 同一 uid 在窗口内恢复 2 次即熔断，等用户重新登录，不再每 15 秒写回死凭据；
//   3. 拒绝结论随备份签名变化自动失效，成功刷新会覆盖它。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { chooseRecoveryUid, recoveryBlockedUid, recordRecoveryAttempt, RECOVERY_WINDOW_MS } = require('../codebuddy-native-recovery.js');
const { isAuthRejectedError } = require('../token-refresh.js');

const scriptsDir = path.join(__dirname, '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function account(uid, extra) {
  return Object.assign({ uid, authValid: true, lastRefreshTime: 1000 }, extra || {});
}

test('换发期间备份被改写时合并写回，不丢弃刚换到的凭据', () => {
  const start = daemonSource.indexOf('function persistRefreshedAccount');
  const end = daemonSource.indexOf('async function performAccountTokenRefresh');
  assert.ok(start > 0 && end > start, '找不到换发落盘函数');
  const block = daemonSource.slice(start, end);
  // 旧实现遇到文件被改写就丢弃这次换发结果；服务端此时已把旧 refresh token 作废，
  // 丢掉等于让账号下次刷新触发复用检测、整条链被吊销。
  assert.doesNotMatch(block, /account-changed-during-refresh/,
    '换发结果绝不能因为备份被宿主改写就丢弃');
  assert.match(block, /已把新凭据合并写回/,
    '备份被改写时要合并写回新凭据');
  assert.match(block, /宿主在我们之后换发过/,
    '宿主已经换发过时保留宿主的凭据，不能覆盖');
});

test('自动恢复只选可用备份：绝不换成另一个账号', () => {
  const accounts = [
    account('dead-account', { authRejected: true, lastRefreshTime: 9000 }),
    account('live-account', { lastRefreshTime: 1000 }),
  ];
  assert.equal(chooseRecoveryUid(accounts, { uid: 'dead-account' }, 'dead-account'), '',
    '过期账号不能自动切到另一个账号：会话归属留在原账号，用户会看到对话没了');
  assert.equal(chooseRecoveryUid(accounts, { uid: 'live-account' }, 'live-account'), 'live-account',
    '只恢复登录位上原本那个账号');
});

test('自动恢复尊重显式退出与只读凭据', () => {
  assert.equal(chooseRecoveryUid([account('user-a')], { explicitLogout: true }, 'user-a'), '');
  assert.equal(chooseRecoveryUid([account('user-a', { authValid: false })], {}, 'user-a'), '');
  assert.equal(chooseRecoveryUid([account('user-a')], {}, 'user-a'), 'user-a');
});

test('同一 uid 窗口内恢复两次后熔断，窗口外重新计数', () => {
  const start = 1_000_000;
  const first = recordRecoveryAttempt({}, 'user-a', start);
  assert.deepEqual({ uid: first.uid, attempts: first.attempts, blockedAt: first.blockedAt }, { uid: 'user-a', attempts: 1, blockedAt: 0 });

  const second = recordRecoveryAttempt({ recovery: first }, 'user-a', start + 15_000);
  assert.equal(second.attempts, 2);
  assert.equal(second.blockedAt, start + 15_000, '第二次恢复后必须熔断');

  const state = { recovery: second };
  assert.equal(recoveryBlockedUid(state, start + 20_000), 'user-a');
  assert.equal(chooseRecoveryUid([account('user-a')], state, 'user-a', start + 20_000), '',
    '熔断期间不能再自动恢复同一 uid');
  assert.equal(recoveryBlockedUid(state, start + 20_000 + RECOVERY_WINDOW_MS + 1), '',
    '窗口结束后自动解除熔断');

  const later = recordRecoveryAttempt(state, 'user-a', start + 20_000 + RECOVERY_WINDOW_MS + 1);
  assert.equal(later.attempts, 1, '窗口外的恢复重新计数');
  assert.equal(later.blockedAt, 0);

  const switched = recordRecoveryAttempt(state, 'user-b', start + 20_000);
  assert.equal(switched.attempts, 1, '换账号重新计数');
});

test('刷新接口的 401 与吊销响应归类为需要重新登录', () => {
  assert.equal(isAuthRejectedError('12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)'), true);
  assert.equal(isAuthRejectedError('HTTP 401'), true);
  assert.equal(isAuthRejectedError('请求失败 401 Unauthorized'), true);
  assert.equal(isAuthRejectedError('fetch failed'), false);
  assert.equal(isAuthRejectedError('HTTP 500'), false);
  assert.equal(isAuthRejectedError(''), false);
  assert.equal(isAuthRejectedError(undefined), false);
});

function loadTokenStateBlock() {
  const start = daemonSource.indexOf('/* [account-token-state] begin');
  const end = daemonSource.indexOf('/* [account-token-state] end */');
  assert.ok(start > 0 && end > start, '拒绝标记代码块必须可定位');
  return daemonSource.slice(start, end);
}

function tokenStateSandbox() {
  const state = { accounts: {} };
  const logs = [];
  const signatures = new Map();
  const sandbox = {
    Date,
    JSON,
    String,
    loadTokenRefreshState: () => state,
    saveTokenRefreshState: () => {},
    accountBackupFile: (uid) => path.join('C:/backups', uid + '.info'),
    accountBackupSignature: (file) => signatures.get(path.basename(file, '.info')) || '',
    redactDiagnosticText: (value) => String(value || ''),
    log: (line) => logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext(loadTokenStateBlock(), sandbox);
  return { sandbox, state, logs, signatures };
}

test('拒绝标记只在同一份备份上生效，备份被新登录态替换后自动失效', () => {
  const { sandbox, state, signatures } = tokenStateSandbox();
  signatures.set('user-a', 'mtime-1:100');
  sandbox.markAccountAuthRejected('user-a', 'mtime-1:100', 'refresh token revoked (http 401)');
  assert.equal(state.accounts['user-a'].authRejected, true);
  assert.equal(sandbox.persistedAccountRejection('user-a', 'mtime-1:100').rejectedAt > 0, true);
  assert.equal(sandbox.persistedAccountRejection('user-a', 'mtime-2:120'), null,
    '备份被新的登录态替换后不能再沿用已拒绝结论');

  // 成功刷新会整条覆盖记录，拒绝标记随之消失。
  state.accounts['user-a'] = { signature: 'mtime-1:100', credentialsPersisted: true, lastRefreshTime: 1 };
  assert.equal(sandbox.persistedAccountRejection('user-a', 'mtime-1:100'), null);
});

test('daemon 接线：拒绝的凭据不再自动恢复，也不再重复刷新；不跨产品接回', () => {
  assert.match(daemonSource, /const accounts = listAccountsWithRuntimeTokenCache\(\);[\s\S]{0,400}recoverNativeSession\(/,
    '自动恢复必须基于带拒绝标记的账号列表');
  assert.match(daemonSource, /lastUid: nativeLoginFileUid\(\)/,
    '自动恢复只许恢复登录位上原本那个账号，不能换成别的账号');
  assert.match(daemonSource, /authRejected: true, authRejectedAt: rejected\.rejectedAt \|\| null, authValid: false/,
    '已拒绝的账号必须让卡片走「切换并重新登录」，而不是继续写死凭据');
  assert.match(daemonSource, /writeCodeBuddyNativeState\(recovered\.uid, false, recordRecoveryAttempt\(state, recovered\.uid\)\)/,
    '每次恢复都要记账，否则熔断永远不会触发');
  assert.match(daemonSource, /const rejection = persistedAccountRejection\(uid, sourceSignature\);[\s\S]{0,400}reason: 'auth-rejected'/,
    '已拒绝的账号任何入口都不能再换发重放');
  assert.match(daemonSource, /if \(isAuthRejectedError\(result\.error\)\) \{[\s\S]{0,160}markAccountAuthRejected\(uid, sourceSignature, result\.error\)/,
    '刷新返回 401/revoked 必须持久标记为需要重新登录');
  assert.doesNotMatch(daemonSource, /reseedAccountFromBridge|reseedRejectedAccount|accountBridge|mirrorAccountToPeers/,
    '各产品账号池独立，被拒绝后不得再从其它产品导入或接回快照');
  assert.doesNotMatch(daemonSource, /rejectionRetry|rejectedToday/,
    '已吊销凭据不得按天/按次特例重试保活：服务端吊销是账号级的，重放死 refresh token 会连坐吊销其它产品会话');
  assert.doesNotMatch(daemonSource, /if \(rejectedNow\) \{[\s\S]{0,400}refreshAccountBackupToken\(uid, \{ force: true \}\)/,
    '切号复核不得对已吊销凭据再换发');
  assert.match(daemonSource, /if \(rejectedNow\) \{[\s\S]{0,600}error\.code = 'ACCOUNT_CREDENTIAL_REVOKED'/,
    '服务端已拒绝过的凭据切号时直接拦下，让用户重新登录新建一条链');
  assert.match(daemonSource, /function credentialRejectionPersisted\(uid\)[\s\S]{0,200}persistedAccountRejection\(uid, accountBackupSignature\(accountBackupFile\(uid\)\)\)/,
    '401 自愈只能看同签名的持久化拒绝记录（签名变化即新登录态）');
  assert.match(daemonSource, /function refreshRejectedAccountToken\(uid\)[\s\S]{0,400}credentialRejectionPersisted\(uid\)\) return ''/,
    '401 自愈入口必须先拦下已持久化吊销的备份，不能再换发');
});

function refreshSandbox(initialRejection, extraGlobals) {
  const start = daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {');
  const end = daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {');
  assert.ok(start > 0 && end > start, '找不到换发函数');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-revoked-refresh-'));
  const file = path.join(dir, 'account.info');
  const auth = {
    accessToken: 'dead-access',
    refreshToken: 'dead-refresh',
    expiresAt: Date.now() + 24 * 3600 * 1000,
    lastRefreshTime: Date.now(),
  };
  fs.writeFileSync(file, JSON.stringify({ account: { uid: 'revoked-account' }, auth }, null, 2));
  const refreshCalls = [];
  const marked = [];
  const sandbox = {
    fs,
    JSON,
    String,
    Object,
    Date,
    Map,
    Promise,
    DAEMON_VERSION: 'test',
    PROFILE: { id: 'workbuddy-cn', apiHost: 'https://www.codebuddy.cn', tokenRefreshApiHost: 'https://www.workbuddy.cn' },
    accountBackupFile: () => file,
    accountBackupSignature: (target) => {
      const stat = fs.statSync(target);
      return `${stat.mtimeMs}:${stat.size}`;
    },
    backupAuthRuntimeCache: new Map(),
    wdCompatContainsEncryptedFields: () => false,
    wdCompatDecryptAuthJson: (value) => value,
    wdCompatEncryptAuthJson: () => ({}),
    persistRefreshedAccount: () => ({ root: null, refreshed: true, persisted: true }),
    liveAccountHolder: () => null,
    adoptLiveAccountSession: () => false,
    adoptNewerPeerSessionIntoBackup: () => false,
    persistedAccountRejection: (_uid, signature) => {
      if (!initialRejection) return null;
      return signature === sandbox.accountBackupSignature(file) ? initialRejection : null;
    },
    shouldRefreshAccessToken: () => true,
    refreshWithinGracePeriod: () => false,
    refreshAuthToken: async (_auth, opts) => {
      refreshCalls.push(opts);
      return { ok: false, error: 'refresh token revoked (http 401)' };
    },
    isAuthRejectedError: (error) => /401/.test(String(error || '')),
    markAccountAuthRejected: (uid, signature, reason) => { marked.push({ uid, signature, reason }); },
    acquireAccountChainLock: () => 'lock',
    releaseAccountChainLock: () => {},
    redactDiagnosticText: (value) => String(value || ''),
    log: () => {},
    syncCodeBuddyCliAuthForUid: () => {},
    syncOfficialSharedPeerSession: () => {},
    ...(extraGlobals && typeof extraGlobals === 'object' ? extraGlobals : {}),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return { sandbox, file, refreshCalls, marked, dir };
}

test('已吊销凭据：每日保活/面板刷新/force/自愈任何入口都绝不再发刷新请求', async (t) => {
  const yesterday = Date.now() - 36 * 3600 * 1000;
  for (const options of [{ dailyKeepalive: true }, {}, { force: true }]) {
    const ctx = refreshSandbox({ authRejected: true, rejectedAt: yesterday });
    t.after(() => fs.rmSync(ctx.dir, { recursive: true, force: true }));
    const result = await ctx.sandbox.performAccountTokenRefresh('revoked-account', options);
    assert.equal(result.rejected, true, `已吊销凭据在 ${JSON.stringify(options)} 下必须标记 rejected`);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'auth-rejected');
    assert.equal(ctx.refreshCalls.length, 0,
      `已吊销凭据在 ${JSON.stringify(options)} 下绝不能调用刷新接口（重放死 refresh token 会触发账号级连坐吊销）`);
  }
});

test('新登录态（签名变化）解除拒绝：允许刷新一次，返回 401/revoked 时重新持久标记', async (t) => {
  const ctx = refreshSandbox(null);
  t.after(() => fs.rmSync(ctx.dir, { recursive: true, force: true }));
  const result = await ctx.sandbox.performAccountTokenRefresh('revoked-account', { dailyKeepalive: true });
  assert.equal(ctx.refreshCalls.length, 1, '新签名（新登录链）必须允许正常刷新');
  assert.equal(result.error, 'refresh token revoked (http 401)');
  assert.equal(ctx.marked.length, 1, '刷新返回 401/revoked 后必须持久标记为需要重新登录');
});

test('401 自愈的强制换发也受轮换静默期约束：刚轮换过的 refresh token 不能重放', async (t) => {
  const ctx = refreshSandbox(null, { refreshWithinGracePeriod: () => true });
  t.after(() => fs.rmSync(ctx.dir, { recursive: true, force: true }));
  const result = await ctx.sandbox.performAccountTokenRefresh('revoked-account', { force: true });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'rotation-grace');
  assert.equal(ctx.refreshCalls.length, 0, '静默期内任何入口（含 force 自愈）都不能发刷新请求');
});

test('宿主登录位写盘瞬间读不出时本轮不换发：不能当作无持有者去抢跑', async (t) => {
  const ctx = refreshSandbox(null, { ownLiveSessionUnreadable: () => true });
  t.after(() => fs.rmSync(ctx.dir, { recursive: true, force: true }));
  const result = await ctx.sandbox.performAccountTokenRefresh('revoked-account', { force: true });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'live-unreadable');
  assert.equal(ctx.refreshCalls.length, 0, '登录位读不出时不能发出刷新请求');
});

test('同链遗留副本由其它产品优先持有时不发刷新请求', async (t) => {
  const ctx = refreshSandbox(null, { foreignChainOwner: () => ({ profileId: 'codebuddy-cn' }) });
  t.after(() => fs.rmSync(ctx.dir, { recursive: true, force: true }));
  const result = await ctx.sandbox.performAccountTokenRefresh('revoked-account', { force: true });
  assert.equal(result.skipped, true);
  assert.equal(result.rejected, false);
  assert.equal(result.foreignChain, true);
  assert.equal(result.foreignOwner, 'codebuddy-cn');
  assert.equal(result.reason, 'foreign-chain');
  assert.equal(ctx.refreshCalls.length, 0, '落败的同链副本一个刷新请求都不能发');
});

test('等锁期间备份被宿主改写或出现同链副本归属时放弃本次换发', async (t) => {
  // 1) 宿主在等锁期间刷新并写回备份：旧的 refresh token 已被轮换，必须放弃。
  const changed = refreshSandbox(null, {
    acquireAccountChainLock: () => {
      fs.appendFileSync(changed.file, ' ');
      return 'lock';
    },
  });
  t.after(() => fs.rmSync(changed.dir, { recursive: true, force: true }));
  const changedResult = await changed.sandbox.performAccountTokenRefresh('revoked-account', { force: true });
  assert.equal(changedResult.skipped, true);
  assert.equal(changedResult.reason, 'source-changed');
  assert.equal(changed.refreshCalls.length, 0, '备份签名变了就不能再拿手里的旧值换发');

  // 2) 等锁期间宿主切到同链的另一份副本：拿到锁后复查归属，落败同样放弃。
  let checks = 0;
  const foreign = refreshSandbox(null, {
    foreignChainOwner: () => (++checks >= 2 ? { profileId: 'codebuddy-cn' } : null),
  });
  t.after(() => fs.rmSync(foreign.dir, { recursive: true, force: true }));
  const foreignResult = await foreign.sandbox.performAccountTokenRefresh('revoked-account', { force: true });
  assert.equal(foreignResult.skipped, true);
  assert.equal(foreignResult.reason, 'foreign-chain');
  assert.equal(foreign.refreshCalls.length, 0, '拿锁后复查发现归属变化也要放弃换发');
});

function keepaliveSandbox(refreshImpl) {
  const start = daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {');
  const end = daemonSource.indexOf('async function dailyCheckin(', start);
  assert.ok(start > 0 && end > start, '找不到每日保活函数');
  const timers = [];
  const logs = [];
  const sandbox = {
    Date,
    Promise,
    Number,
    JSON,
    String,
    Object,
    accountTokenRefreshInFlight: null,
    DATA_DIR: 'C:/data',
    PROFILE: { capabilities: { accounts: true } },
    listAccounts: () => [{ uid: 'dead-a' }, { uid: 'dead-b' }],
    refreshAccountBackupToken: refreshImpl,
    log: (line) => logs.push(line),
    setTimeout: (_fn, delay) => { timers.push(delay); return { unref() {} }; },
    clearTimeout: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return {
    sandbox,
    timers,
    logs,
    getState: () => vm.runInContext('accountTokenKeepaliveState', sandbox),
  };
}

test('每日保活：已吊销账号计入 skipped，不计 failed、不安排退避重试', async () => {
  let refreshes = 0;
  const { sandbox, timers, getState } = keepaliveSandbox(async () => {
    refreshes += 1;
    return { skipped: true, rejected: true, reason: 'auth-rejected' };
  });
  const result = await sandbox.runAccountTokenKeepalive('startup');
  assert.equal(refreshes, 2);
  assert.equal(result.total, 2);
  assert.equal(result.rejected, 2);
  assert.equal(result.skipped, 2);
  assert.equal(result.failed, 0, '已吊销不是失败，不能计入 failed 触发 retry');
  assert.equal(getState().failures, 0);
  assert.equal(timers.length, 0, '绝不能为已吊销账号安排退避重试');
});

test('每日保活：真实失败仍计入 failed 并按退避重试', async () => {
  const { sandbox, timers, getState } = keepaliveSandbox(async () => ({ error: 'network down' }));
  const result = await sandbox.runAccountTokenKeepalive('startup');
  assert.equal(result.failed, 2);
  assert.ok(getState().failures >= 1);
  assert.equal(timers.length, 1, '真实失败仍要安排退避重试');
});
