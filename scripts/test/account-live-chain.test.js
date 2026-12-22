'use strict';

// 账号刷新链的回归（各产品账号池独立）：
//   官方刷新接口会轮换 refresh token，同一账号的旧值再换发会触发服务端复用检测，整链被吊销。
//   现在各产品各自登录、各自维护账号池：只认本产品自己的登录位（CodeDaddy 另外纳入官方 CLI
//   与扩展共享登录位），不再读取其它产品的登录文件/备份，也不做跨产品镜像、接回或占用拦截。
// 锁定的行为：
//   1. 换发前先看本产品自己的登录位是否正在使用该账号；是就只同步、不发请求；
//   2. 同步只允许用更新的登录态覆盖，不能把本产品刚换发的凭据退回去；
//   3. 轮换静默期内任何入口都不主动换发，同账号换发有跨进程锁；
//   4. 无感登录只写本产品账号池，不再跨产品复制或换发。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const { accountIdentity } = require('../account-identity.js');
const { normalizeTimestamp } = require('../token-refresh.js');

const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const UID = '31adf5b6-ac53-4d51-a406-53fe8dda5eb7';
const NOW = 1_800_000_000_000;
const DAY = 24 * 3600 * 1000;

function profileTable(root) {
  return {
    'workbuddy-cn': {
      id: 'workbuddy-cn', region: 'cn', appName: 'WorkDaddy', kind: 'workbuddy',
      apiHost: 'https://www.codebuddy.cn',
      authApiHost: 'https://www.workbuddy.cn',
      tokenRefreshApiHost: 'https://www.workbuddy.cn',
      hostAuthHosts: ['www.workbuddy.cn', 'www.codebuddy.cn', 'copilot.tencent.com'],
      authFile: path.join(root, 'workbuddy-cn', 'native-current.info'),
      binaryNames: ['WorkBuddy.exe', 'WorkBuddy-app.exe'],
    },
    'codebuddy-cn': {
      id: 'codebuddy-cn', region: 'cn', appName: 'CodeDaddy CN', kind: 'codebuddy',
      apiHost: 'https://www.codebuddy.cn',
      hostAuthHosts: ['www.workbuddy.cn', 'www.codebuddy.cn', 'copilot.tencent.com'],
      authFile: path.join(root, 'codebuddy-cn', 'native-current.info'),
      binaryNames: ['CodeBuddy CN.exe', 'CodeBuddy.exe'],
    },
    'workbuddy-ai': {
      id: 'workbuddy-ai', region: 'intl', appName: 'WorkDaddy AI', kind: 'workbuddy',
      apiHost: 'https://www.workbuddy.ai',
      hostAuthHosts: ['www.workbuddy.ai', 'www.codebuddy.ai'],
      authFile: path.join(root, 'workbuddy-ai', 'native-current.info'),
      binaryNames: ['WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe'],
    },
    'codebuddy-intl': {
      id: 'codebuddy-intl', region: 'intl', appName: 'CodeDaddy', kind: 'codebuddy',
      apiHost: 'https://www.codebuddy.ai',
      hostAuthHosts: ['www.workbuddy.ai', 'www.codebuddy.ai'],
      authFile: path.join(root, 'codebuddy-intl', 'native-current.info'),
      binaryNames: ['CodeBuddy.exe'],
    },
  };
}

function session(uid, overrides = {}) {
  return {
    account: { uid, nickname: overrides.nickname || '账号', uin: '330144645288', type: 'personal' },
    auth: {
      accessToken: overrides.accessToken || 'access-' + (overrides.tag || 'live'),
      refreshToken: overrides.refreshToken || 'refresh-' + (overrides.tag || 'live'),
      ...(overrides.sessionState ? { sessionState: overrides.sessionState } : {}),
      domain: overrides.domain || 'www.codebuddy.cn',
      lastRefreshTime: overrides.lastRefreshTime || NOW,
      expiresAt: overrides.expiresAt || NOW + 28 * DAY,
      refreshExpiresAt: overrides.refreshExpiresAt || NOW + 60 * DAY,
    },
  };
}

function writeSession(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function liveChainBlock() {
  const start = daemonSource.indexOf('/* [account-live-chain] begin');
  const end = daemonSource.indexOf('/* [account-live-chain] end */');
  assert.ok(start > 0 && end > start, '登录态持有者代码块必须可定位');
  return daemonSource.slice(start, end);
}

function switchGuardBlock() {
  const start = daemonSource.indexOf('/* [codebuddy-switch-guard] begin');
  const end = daemonSource.indexOf('/* [codebuddy-switch-guard] end */');
  assert.ok(start > 0 && end > start, '切号事务保护代码块必须可定位');
  return daemonSource.slice(start, end);
}

function profileRunningBlock() {
  const start = daemonSource.indexOf('/* [profile-client-running] begin');
  const end = daemonSource.indexOf('/* [profile-client-running] end */');
  assert.ok(start > 0 && end > start, '进程探测辅助代码块必须可定位');
  return daemonSource.slice(start, end);
}

function createSandbox(root, options = {}) {
  const profiles = profileTable(root);
  const selectedProfileId = options.profileId || 'workbuddy-cn';
  const logs = [];
  const state = { accounts: {} };
  // 隔离宿主环境变量（尤其 CODEBUDDY_AUTH_FILE_PATH），避免测试写到真实 CLI 登录文件。
  const sandboxProcess = Object.create(process);
  sandboxProcess.env = Object.assign({}, options.env || {});
  if (options.platform) Object.defineProperty(sandboxProcess, 'platform', { value: options.platform, configurable: true });
  const sandbox = {
    fs,
    path,
    JSON,
    String,
    Number,
    Object,
    Date,
    Promise,
    process: sandboxProcess,
    plat: options.plat || undefined,
    sharedDataDir: () => root,
    PROFILE: profiles[selectedProfileId],
    PROFILES: profiles,
    getProfile: (id) => profiles[id],
    accountIdentity,
    normalizeTokenTimestamp: normalizeTimestamp,
    wdCompatContainsEncryptedFields: () => false,
    wdCompatDecryptAuthJson: (value) => value,
    accountBackupFile: (uid) => path.join(root, (profiles[selectedProfileId] || profiles['workbuddy-cn']).id, 'accounts', uid + '.info'),
    backupAuthRuntimeCache: new Map(),
    rememberTokenRefreshSuccess: (uid, file, auth) => {
      state.accounts[uid] = { signature: 'sig:' + fs.statSync(file).size, lastRefreshTime: auth.lastRefreshTime };
    },
    clearTokenRejected: (uid) => { if (state.accounts[uid]) delete state.accounts[uid].authRejected; },
    persistedAccountRejection: (uid) => (state.accounts[uid] && state.accounts[uid].authRejected ? state.accounts[uid] : null),
    accountBackupSignature: (file) => {
      try { return 'sig:' + fs.statSync(file).size; } catch (_) { return ''; }
    },
    readCodeBuddyOfficialSharedAuth: options.readCodeBuddyOfficialSharedAuth,
    ...(options.extraGlobals && typeof options.extraGlobals === 'object' ? options.extraGlobals : {}),
    redactDiagnosticText: (value) => String(value || ''),
    log: (line) => logs.push(line),
  };
  if (typeof options.spawnSync === 'function') sandbox.spawnSync = options.spawnSync;
  vm.createContext(sandbox);
  vm.runInContext(liveChainBlock(), sandbox);
  return { sandbox, logs, state, profiles };
}

test('本产品登录位算持有者：只同步不换发，且不允许倒退', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 其它产品的登录文件即使更新也不算持有者。
  writeSession(path.join(root, 'codebuddy-cn', 'native-current.info'), session(UID, { tag: 'peer', lastRefreshTime: NOW + 5000 }));
  // 本产品自己的登录位正在使用该账号。
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(UID, { tag: 'live', lastRefreshTime: NOW + 9000 }));
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), session(UID, { tag: 'old', lastRefreshTime: NOW }));

  const { sandbox } = createSandbox(root);
  const holder = sandbox.liveAccountHolder(UID);
  assert.ok(holder, '必须能识别出本产品登录位正在使用这个账号');
  assert.equal(holder.profileId, 'workbuddy-cn');

  const adopted = sandbox.adoptLiveAccountSession(UID, holder);
  assert.equal(adopted, true, '本产品这份更旧时必须用登录态覆盖');
  const mine = JSON.parse(fs.readFileSync(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), 'utf8'));
  assert.equal(mine.auth.refreshToken, 'refresh-live', '同步的必须是登录态那份凭据');

  assert.equal(sandbox.adoptLiveAccountSession(UID, holder), false, '两边一致时不再重复写盘');
});

test('同步不允许倒退：本产品刚换发过的凭据优先', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(UID, { tag: 'live', lastRefreshTime: NOW }));
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), session(UID, { tag: 'fresh', lastRefreshTime: NOW + 60_000 }));

  const { sandbox } = createSandbox(root);
  const holder = sandbox.liveAccountHolder(UID);
  assert.ok(holder);
  assert.equal(sandbox.adoptLiveAccountSession(UID, holder), false, '更旧的登录态不能覆盖刚换发的备份');
  const mine = JSON.parse(fs.readFileSync(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), 'utf8'));
  assert.equal(mine.auth.refreshToken, 'refresh-fresh');
});

test('WorkDaddy 国内版登录签发域同时接受官方 workbuddy.cn 与旧 codebuddy.cn，跨区仍拒绝', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-domain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { sandbox } = createSandbox(root, { profileId: 'workbuddy-cn' });
  assert.equal(sandbox.sessionDomainMatchesProfile({ auth: { domain: 'www.workbuddy.cn' } }), true,
    '官方宿主 workbuddy.cn 登录态必须算本产品');
  assert.equal(sandbox.sessionDomainMatchesProfile({ auth: { domain: 'www.codebuddy.cn' } }), true,
    '旧 codebuddy.cn 备份仍要兼容');
  assert.equal(sandbox.sessionDomainMatchesProfile({ auth: { domain: 'workbuddy.cn' } }), true,
    '不带 www 的官方登录域也要接受');
  assert.equal(sandbox.sessionDomainMatchesProfile({ auth: { domain: 'https://api.workbuddy.cn' } }), true,
    '官方子域登录态也要接受');
  assert.equal(sandbox.sessionDomainMatchesProfile({ auth: { domain: 'www.workbuddy.ai' } }), false,
    '国际版登录态不能算国内产品');
  assert.equal(sandbox.sessionDomainMatchesProfile({ auth: { domain: 'evilworkbuddy.cn' } }), false,
    '相似域名不能被后缀匹配误放行');
});

test('其它产品登录位不算持有者；本产品 accessToken 过期但 refreshToken 未过期仍算持有者', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 国际版与 CodeDaddy 的登录文件都不算 WorkDaddy 这条链的持有者：各产品账号池独立。
  writeSession(path.join(root, 'workbuddy-ai', 'native-current.info'), session(UID));
  writeSession(path.join(root, 'codebuddy-cn', 'native-current.info'), session(UID));
  let ctx = createSandbox(root);
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, '其它产品的登录文件不算持有者');

  // accessToken 过期但 refreshToken 仍有效：本产品宿主手里的登录态还在这条刷新链上并会自行续期，
  // 本产品此时抢先换发会让宿主下一次刷新直接 revoked，所以仍必须视为持有者。
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(UID, { expiresAt: Date.now() - 1000 }));
  ctx = createSandbox(root);
  const holder = ctx.sandbox.liveAccountHolder(UID);
  assert.ok(holder, 'accessToken 过期但 refreshToken 未过期时仍是持有者');
  assert.equal(holder.profileId, 'workbuddy-cn');

  // refreshToken 也过期才说明这条链彻底失效，不再阻止备份续期。
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(UID, {
    expiresAt: Date.now() - 2000,
    refreshExpiresAt: Date.now() - 1000,
  }));
  ctx = createSandbox(root);
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, 'refreshToken 已过期的登录态不能阻止备份续期');
});

test('官方扩展共享登录文件只对 CodeDaddy 算持有者，WorkDaddy 不读取', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-shared-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sharedText = JSON.stringify(session(UID, { tag: 'shared', lastRefreshTime: NOW + 9000 }), null, 2);
  const sharedFile = path.join(root, 'Tencent-Cloud.genie-ide-cn@codebuddycn.info');
  fs.writeFileSync(sharedFile, sharedText);
  const readShared = () => ({ session: JSON.parse(sharedText), file: sharedFile, content: sharedText });

  const workCtx = createSandbox(root, { profileId: 'workbuddy-cn', readCodeBuddyOfficialSharedAuth: readShared });
  assert.equal(workCtx.sandbox.liveAccountHolder(UID), null, 'WorkDaddy 不读取官方扩展共享登录文件');

  const cdCtx = createSandbox(root, { profileId: 'codebuddy-cn', readCodeBuddyOfficialSharedAuth: readShared });
  const holder = cdCtx.sandbox.liveAccountHolder(UID);
  assert.ok(holder, 'CodeDaddy 必须看到 IDE 只写的共享文件');
  assert.equal(holder.profileId, 'codebuddy-cn');
  assert.equal(holder.content, sharedText);
  assert.equal(cdCtx.sandbox.adoptLiveAccountSession(UID, holder), true);
  assert.equal(fs.readFileSync(path.join(root, 'codebuddy-cn', 'accounts', UID + '.info'), 'utf8'), sharedText,
    '共享文件持有者必须能按原文复制进本产品备份');
});

test('凭据可用判定：沿用登录态视为可用，被服务端拒绝则不算', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain4-'));
  const { sandbox } = createSandbox(root);
  try {
    assert.equal(sandbox.accountCredentialAccepted({ live: true, adopted: true, rejected: false }), true);
    assert.equal(sandbox.accountCredentialAccepted({ live: true, rejected: true }), false);
    assert.equal(sandbox.accountCredentialAccepted({ live: true }), true);
    assert.equal(sandbox.accountCredentialAccepted({ refreshed: true, persisted: true }), true);
    assert.equal(sandbox.accountCredentialAccepted({ refreshed: true, persisted: false }), false);
    assert.equal(sandbox.accountCredentialAccepted(null), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('换发锁：同一账号同一时刻只允许一个换发者，过期锁可接管', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { sandbox } = createSandbox(root);

  const first = sandbox.acquireAccountChainLock(UID);
  assert.ok(first, '第一次必须拿到锁');
  assert.equal(sandbox.acquireAccountChainLock(UID), '', '并发换发同一条链的第二个请求必须被锁拦下');

  sandbox.releaseAccountChainLock(first);
  const again = sandbox.acquireAccountChainLock(UID);
  assert.ok(again, '释放后可以重新获取');
  sandbox.releaseAccountChainLock(again);

  // 进程崩溃留下的锁不能永久锁死换发：超过 TTL 直接接管。
  const stuck = sandbox.acquireAccountChainLock(UID);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(stuck, old, old);
  const takeover = sandbox.acquireAccountChainLock(UID);
  assert.equal(takeover, stuck, '过期锁必须被接管，否则这个账号再也不会续期');
  sandbox.releaseAccountChainLock(takeover);
});

test('daemon 接线：换发前查持有者与静默期，不再跨产品镜像或接回', () => {
  const refreshBlock = daemonSource.slice(
    daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {'),
    daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {'),
  );
  assert.match(refreshBlock, /const holder = liveAccountHolder\(uid\);[\s\S]{0,900}reason: 'live-session'/,
    '换发前必须先确认这条链有没有被本产品自己的登录态使用');
  assert.ok(
    refreshBlock.indexOf('liveAccountHolder(uid)') < refreshBlock.indexOf('await refreshAuthToken('),
    '持有者检查必须在刷新请求之前',
  );
  assert.doesNotMatch(refreshBlock, /mirrorAccountToPeers|reseedAccountFromBridge|accountBridge/,
    '换发后不得再镜像到其它产品或跨产品接回');

  assert.doesNotMatch(daemonSource, /function syncSeamlessAccountToPeers|syncSeamlessAccountToPeers\(|syncBridgeAccountToPeers|accountBridge\.importBridgeAccount/,
    '无感登录只写本产品账号池，不再跨产品复制或换发');
  assert.doesNotMatch(daemonSource, /mirrorAccountToPeers|syncMirroredPeerCredential|syncPeerLiveSessionFile|recordMirroredPeerState/,
    '跨产品镜像逻辑必须全部删除');
  assert.doesNotMatch(daemonSource, /reseedAccountFromBridge|reseedRejectedAccount|allowOlderSource|accountProfileDataDir|accountCredentialFingerprint/,
    '跨产品接回逻辑必须全部删除');

  const switchBlock = daemonSource.slice(
    daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {'),
    daemonSource.indexOf('if (!codeBuddyNative) {', daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {')),
  );
  assert.doesNotMatch(switchBlock, /ACCOUNT_IN_USE_ELSEWHERE|liveAccountHolderElsewhere|reseedAccountFromBridge/,
    '切号不再因其它产品占用而拦截，也不跨产品接回');
  assert.doesNotMatch(switchBlock, /const prepared = await refreshAccountBackupToken/,
    '切号不许无条件换发：宿主自己会在切号后刷新，抢先换发会让它拿旧值触发复用检测');
  assert.match(switchBlock, /if \(rejectedNow\) \{[\s\S]{0,600}error\.code = 'ACCOUNT_CREDENTIAL_REVOKED'/,
    '服务端已拒绝过的死链必须在切号前直接拦下，让用户重新登录新建一条链');
  assert.doesNotMatch(switchBlock, /refreshAccountBackupToken\(uid, \{ force: true \}\)/,
    '已吊销的凭据绝不能在切号时再换发一次：重放死 refresh token 会触发账号级复用检测，连坐吊销其它产品的活跃会话');

  const recoveryBlock = daemonSource.slice(
    daemonSource.indexOf('async function recoverCodeBuddyNativeSession() {'),
    daemonSource.indexOf('function syncCodeBuddyAuth() {'),
  );
  assert.doesNotMatch(recoveryBlock, /adoptLiveAccountSession/,
    '宿主掉线时不能把别的产品正在使用的登录态复制回来，否则制造第二个持有者');
  assert.doesNotMatch(recoveryBlock, /liveAccountHolderElsewhere|ACCOUNT_IN_USE_ELSEWHERE|正在 \$\{holderName\} 使用/,
    '账号恢复不再做跨产品占用拦截/提示');
});

test('其它产品的登录文件永远不算本产品持有者；本产品自身文件永远算', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-proc-holder-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const peerLive = path.join(root, 'codebuddy-cn', 'native-current.info');
  writeSession(peerLive, session(UID, { tag: 'leftover' }));

  // 其它产品的登录文件（无论其客户端是否在运行）都不再算持有者。
  let ctx = createSandbox(root);
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, '其它产品的登录文件不算持有者');
  assert.equal(typeof ctx.sandbox.liveAccountHolderElsewhere, 'undefined', '跨产品占用拦截已删除');
  assert.equal(typeof ctx.sandbox.profileClientRunning, 'undefined', '跨产品进程探测已删除');
  const profileBlock = profileRunningBlock();
  assert.doesNotMatch(profileBlock, /profileClientRunning|probeProfileBinaryRunning/,
    '进程探测只保留给残留清理复用，不再用于跨产品持有者判定');

  // 本产品自己的登录文件永远算持有者（宿主就拿着这条链，daemon 绝不能抢先换发）。
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(UID, { tag: 'self' }));
  ctx = createSandbox(root);
  const holder = ctx.sandbox.liveAccountHolder(UID);
  assert.ok(holder);
  assert.equal(holder.profileId, 'workbuddy-cn');

  // 本产品登录文件里是别的账号时不算持有者。
  const OTHER = '52a9d6c7-be64-4e62-b517-64ff9eeb6fc8';
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(OTHER, { tag: 'other' }));
  ctx = createSandbox(root);
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, '只认同账号的登录态');
});

test('轮换静默期：刚换发过的凭据 120 秒内禁止任何入口再换发', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-grace-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { sandbox } = createSandbox(root);
  const auth = session(UID).auth;
  assert.equal(sandbox.refreshWithinGracePeriod(auth, NOW + 1000), true);
  assert.equal(sandbox.refreshWithinGracePeriod(auth, NOW + 119_000), true, '静默期内（含 force 自愈）一律跳过');
  assert.equal(sandbox.refreshWithinGracePeriod(auth, NOW + 120_000), false, '满 120 秒后允许按需刷新');
  assert.equal(sandbox.refreshWithinGracePeriod({}, NOW + 1000), false, '没有刷新时间不能误判为静默期');
  assert.equal(sandbox.refreshWithinGracePeriod(auth, NOW - 1000), false, '时间戳异常时不进入静默期');
});

test('daemon 接线：静默期约束强制换发、持有者只认本产品与 CodeDaddy 官方登录位', () => {
  const refreshBlock = daemonSource.slice(
    daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {'),
    daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {'),
  );
  assert.match(refreshBlock, /refreshWithinGracePeriod\(auth, now\)[\s\S]{0,400}reason: 'rotation-grace'/,
    '默认换发入口必须受轮换静默期约束');
  assert.doesNotMatch(daemonSource, /graceBypass/,
    '静默期不能有任何绕过开关：刚换过的 refresh token 可能已被宿主轮换，强刷旧值会触发账号级复用检测');
  assert.match(daemonSource, /function refreshRejectedAccountToken\(uid\)[\s\S]{0,600}refreshAccountBackupToken\(uid, \{ force: true \}\)/,
    '401 自愈只传 force，不绕过轮换静默期');
  assert.ok(
    refreshBlock.indexOf('refreshWithinGracePeriod(auth, now)') < refreshBlock.indexOf('await refreshAuthToken('),
    '静默期检查必须在发出刷新请求之前',
  );
  assert.match(refreshBlock, /foreignChainOwner\(root, uid\)[\s\S]{0,300}reason: 'foreign-chain'/,
    '同链遗留副本落败时必须在换发前拦下（不发请求）');
  assert.ok(
    refreshBlock.indexOf('foreignChainOwner(root, uid)') < refreshBlock.indexOf('await refreshAuthToken('),
    '同链副本归属检查必须在刷新请求之前',
  );
  assert.match(refreshBlock, /ownLiveSessionUnreadable\(\)[\s\S]{0,300}reason: 'live-unreadable'/,
    '宿主登录位写盘瞬间读不出时不能当作无持有者去抢跑换发');
  assert.match(refreshBlock, /currentSignature !== sourceSignature[\s\S]{0,200}reason: 'source-changed'/,
    '等锁期间备份被改写（宿主刚轮换）时必须放弃这次换发');
  assert.doesNotMatch(daemonSource, /function probeProfileBinaryRunning|function profileClientRunning|function liveAccountHolderElsewhere/,
    '跨产品进程探测与占用拦截已删除');
  assert.doesNotMatch(daemonSource, /function syncMirroredPeerCredential|syncMirroredPeerCredential\(/,
    '镜像后同步对方状态已删除');
  const liveBlock = liveChainBlock();
  assert.match(liveBlock, /function liveAccountHolders\(uid\)[\s\S]{0,4000}if \(PROFILE\.kind !== 'codebuddy'\) return holders;/,
    'WorkDaddy 等非 CodeDaddy 产品只读本产品登录位');
  assert.match(liveBlock, /if \(PROFILE\.kind !== 'codebuddy'\) return holders;[\s\S]{0,600}readCodeBuddyCliAuthSession\(\)/,
    '只有 CodeDaddy 才把官方 CLI 登录位算作持有者');
  assert.match(daemonSource, /tokenRefreshStateMtimeMs/,
    'token-refresh-state 变更后，内存状态要按文件变化重读');
  assert.match(daemonSource, /tokenRefreshStateBaseline/,
    '写盘时要合入并发写入的 token-refresh-state 条目');
  assert.match(daemonSource, /'\/api\/cli\/challenge'[\s\S]{0,600}createHmac\('sha256', API_TOKEN\)/,
    '桥接先用 HMAC 挑战确认对端身份，再发送 API token');
});

function cliAuthDir(root) {
  return path.join(root, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
}
function cliAuthFile(root) {
  return path.join(cliAuthDir(root), 'Tencent-Cloud.coding-copilot.info');
}
/** 模拟进程表：active 时输出一行官方 CLI 进程，否则只有 IDE/无关进程。 */
function cliProcessSpawn(active) {
  return (cmd) => {
    if (cmd !== 'ps') return { status: 1, stdout: '' };
    const lines = [
      '/opt/CodeBuddy CN/codebuddy --type=renderer',
      'node /home/user/WorkDaddy/scripts/daemon.js',
    ];
    if (active) lines.push('/usr/local/bin/codebuddy chat');
    return { status: 0, stdout: lines.join('\n') + '\n' };
  };
}
function cliProcessOpts(active) {
  return { platform: 'darwin', spawnSync: cliProcessSpawn(active) };
}
/** 官方 CLI 登录文件：account/auth/accounts/allAccounts + 顶层扁平 token 副本（id/converted 标记）。 */
function cliSession(uid, overrides = {}) {
  const base = session(uid, overrides);
  const meta = Object.assign({}, base.account);
  return Object.assign(base, {
    id: 'Tencent-Cloud.genie-ide-cn',
    converted: true,
    token: base.auth.accessToken,
    accessToken: base.auth.accessToken,
    refreshToken: base.auth.refreshToken,
    expiresAt: base.auth.expiresAt,
    domain: base.auth.domain,
    accounts: [meta],
    allAccounts: [meta],
  });
}

test('官方 CodeBuddy CLI 登录文件只对 CodeDaddy 算持有者，WorkDaddy 不读取', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-cli-holder-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plat = { extensionAuth: cliAuthDir(root), home: root };
  const file = cliAuthFile(root);
  writeSession(file, cliSession(UID, { tag: 'cli', lastRefreshTime: NOW + 2000 }));

  // WorkDaddy：不再读取官方 CLI 登录文件，各产品各自登录。
  let ctx = createSandbox(root, Object.assign({ plat }, cliProcessOpts(true)));
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, 'WorkDaddy 不读取官方 CLI 登录文件');
  assert.equal(typeof ctx.sandbox.liveAccountHolderElsewhere, 'undefined');

  // CodeDaddy：CLI 登录文件与 CLI 进程都在时算持有者。
  ctx = createSandbox(root, Object.assign({ plat, profileId: 'codebuddy-cn' }, cliProcessOpts(true)));
  const holder = ctx.sandbox.liveAccountHolder(UID);
  assert.ok(holder, 'CodeDaddy 必须把官方 CLI 登录位算作持有者');
  assert.equal(holder.profileId, 'codebuddy-cli', 'CLI 登录文件里的有效凭据要算这条链的持有者');

  // 区域不同的 CLI 登录文件（国际版域）不能当成国内产品的持有者。
  const intl = cliSession(UID, { tag: 'intl', lastRefreshTime: NOW + 3000 });
  intl.auth.domain = 'www.codebuddy.ai';
  writeSession(file, intl);
  ctx = createSandbox(root, Object.assign({ plat, profileId: 'codebuddy-cn' }, cliProcessOpts(true)));
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, '签发域不同的 CLI 登录文件不算这条链的持有者');

  // IDE 在跑（进程表只有 CodeDaddy IDE 与 daemon）但 CLI 进程不在：残留登录文件不算持有者。
  writeSession(file, cliSession(UID, { tag: 'leftover', lastRefreshTime: NOW }));
  ctx = createSandbox(root, Object.assign({ plat, profileId: 'codebuddy-cn' }, cliProcessOpts(false)));
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, 'IDE 写日志不能被误判成 CLI 在运行');
});

test('CodeDaddy 同步官方 CLI 登录文件：切号强制对齐账号、扁平字段不漏旧凭据、CLI 更新时不倒退', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-cli-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plat = { extensionAuth: cliAuthDir(root) };
  const file = cliAuthFile(root);
  const OTHER = '52a9d6c7-be64-4e62-b517-64ff9eeb6fc8';
  const old = cliSession(OTHER, { tag: 'old', lastRefreshTime: NOW });
  old.auth.expiresAt = NOW + 5 * DAY;
  writeSession(file, old);
  fs.writeFileSync(file + '.logged-out', '');

  const ctx = createSandbox(root, { plat, profileId: 'codebuddy-cn' });
  const target = session(UID, { tag: 'switched', lastRefreshTime: NOW + 5000 });
  const switched = ctx.sandbox.reconcileCodeBuddyCliAuth(target);
  assert.equal(switched.synced, true, 'CodeDaddy 切换账号后必须把 CLI 登录文件强制切到同一账号');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.account.uid, UID);
  assert.equal(after.auth.refreshToken, 'refresh-switched');
  assert.equal(after.refreshToken, 'refresh-switched', '顶层扁平 refreshToken 必须跟 auth 对齐，不能留旧值');
  assert.equal(after.accessToken, 'access-switched');
  assert.equal(after.token, 'access-switched');
  assert.equal(after.expiresAt, target.auth.expiresAt);
  assert.equal(after.id, 'Tencent-Cloud.genie-ide-cn', '保留 CLI 文件原有的 id/converted 结构');
  assert.equal(after.converted, true);
  assert.deepEqual(after.accounts.map((a) => a.uid), [UID]);
  assert.deepEqual(after.allAccounts.map((a) => a.uid), [UID]);
  assert.equal(fs.existsSync(file + '.logged-out'), false, '写入新账号后必须清掉 CLI 主动登出标记');

  const again = ctx.sandbox.reconcileCodeBuddyCliAuth(target);
  assert.equal(again.synced, false);
  assert.equal(again.reason, 'already-synced', '账号与凭据一致时不重复写盘');

  // CLI 自己刷新过（凭据更新）：CodeDaddy 旧会话不能把它倒退，并且 syncCodeBuddyAuth 要采用 CLI 的新凭据。
  writeSession(file, cliSession(UID, { tag: 'cli-newer', lastRefreshTime: NOW + 20_000 }));
  const older = session(UID, { tag: 'cd-older', lastRefreshTime: NOW + 6000 });
  const result = ctx.sandbox.reconcileCodeBuddyCliAuth(older);
  assert.equal(result.synced, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auth.refreshToken, 'refresh-cli-newer',
    'CLI 凭据更新时不能被 CodeDaddy 的旧会话覆盖');
  const adopted = ctx.sandbox.adoptCodeBuddyCliSession(older);
  assert.equal(adopted.auth.refreshToken, 'refresh-cli-newer', '同账号 CLI 凭据更新时要采用 CLI 的凭据');

  // WorkDaddy 等其它产品不会读取也不会改写官方 CLI 登录文件（各产品独立登录）。
  const wctx = createSandbox(root, { plat });
  assert.equal(wctx.sandbox.reconcileCodeBuddyCliAuth(older).synced, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auth.refreshToken, 'refresh-cli-newer');
});

test('CodeDaddy 换发后对齐官方 CLI 登录文件的最新凭据；其它账号与其它产品不碰', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-cli-mirror-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plat = { extensionAuth: cliAuthDir(root) };
  const source = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  writeSession(source, session(UID, { tag: 'fresh', lastRefreshTime: NOW + 10_000 }));
  const file = cliAuthFile(root);
  writeSession(file, cliSession(UID, { tag: 'stale', lastRefreshTime: NOW }));

  // WorkDaddy 不改官方 CLI 登录文件。
  let ctx = createSandbox(root, { plat, profileId: 'workbuddy-cn' });
  assert.equal(ctx.sandbox.syncCodeBuddyCliAuthForUid(UID, source), false, 'WorkDaddy 不改官方 CLI 登录文件');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auth.refreshToken, 'refresh-stale');

  ctx = createSandbox(root, { plat, profileId: 'codebuddy-cn' });
  assert.equal(ctx.sandbox.syncCodeBuddyCliAuthForUid(UID, source), true);
  const cli = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cli.auth.refreshToken, 'refresh-fresh', '同账号旧凭据必须同步成最新');
  assert.equal(cli.refreshToken, 'refresh-fresh', 'CLI 顶层扁平副本也要同步');

  // CLI 里本来就更新时不能倒退。
  writeSession(file, cliSession(UID, { tag: 'newer', lastRefreshTime: NOW + 50_000 }));
  assert.equal(ctx.sandbox.syncCodeBuddyCliAuthForUid(UID, source), false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auth.refreshToken, 'refresh-newer');

  // CLI 里是别的账号时不碰（账号不同由切号流程对齐，不走镜像偷换）。
  const OTHER = '52a9d6c7-be64-4e62-b517-64ff9eeb6fc8';
  writeSession(file, cliSession(OTHER, { tag: 'other', lastRefreshTime: NOW }));
  assert.equal(ctx.sandbox.syncCodeBuddyCliAuthForUid(UID, source), false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).account.uid, OTHER,
    '不能改掉 CLI 正在使用的其它账号');
});

test('daemon 接线：CLI 登录文件只对 CodeDaddy 纳入持有者与切号同步', () => {
  const liveBlock = liveChainBlock();
  assert.match(liveBlock, /CODEBUDDY_AUTH_FILE_PATH/,
    'CLI 登录文件路径要和官方 CLI 一致，优先 CODEBUDDY_AUTH_FILE_PATH');
  assert.match(liveBlock, /function liveAccountHolders\(uid\)[\s\S]{0,5000}readCodeBuddyCliAuthSession\(\)/,
    'CodeDaddy 收集持有者时必须把官方 CLI 登录文件算进去');
  assert.match(liveBlock, /if \(PROFILE\.kind !== 'codebuddy'\) return holders;/,
    '除 CodeDaddy 外的产品不读取官方共享/CLI 登录位');
  assert.match(liveBlock, /function syncCodeBuddyCliAuthForUid\(uid, sourceFile\) \{\n  if \(PROFILE\.kind !== 'codebuddy'\) return false;/,
    'WorkDaddy 等产品不修改官方 CLI 登录文件');
  assert.match(liveBlock, /syncCodeBuddyCliAuthForUid\(uid, dest\)/,
    '认领登录态后要把同账号官方 CLI 登录文件对齐');

  const switchBlock = daemonSource.slice(
    daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {'),
    daemonSource.indexOf('function scheduleBackup(reason) {'),
  );
  assert.match(switchBlock, /reconcileCodeBuddyCliAuth\(targetSession\)/,
    'CodeDaddy 切号复核完成后必须强制把官方 CLI 登录文件对齐到目标账号');
  assert.doesNotMatch(switchBlock, /liveAccountHolderElsewhere|ACCOUNT_IN_USE_ELSEWHERE|liveHolderAppName/,
    '切号冲突提示与跨产品占用拦截已删除');
  const offlineBlock = daemonSource.slice(
    daemonSource.indexOf('async function writeOfflineCodeBuddySwitch(uid) {'),
    daemonSource.indexOf('function codeBuddyClientConnected() {'),
  );
  assert.match(offlineBlock, /reconcileCodeBuddyCliAuth\(session, \{ force: true \}\)/,
    'CLI 离线切号（CodeDaddy 未打开）也必须同时切官方 CLI 登录文件');
  const syncBlock = daemonSource.slice(
    daemonSource.indexOf('function syncCodeBuddyAuth() {'),
    daemonSource.indexOf('// renderer 里的账号由官方 SDK 提供'),
  );
  assert.match(syncBlock, /adoptCodeBuddyCliSession\(session\)/,
    'syncCodeBuddyAuth 要采用同账号 CLI 里更新的凭据，避免拿旧值续期');
  assert.match(syncBlock, /reconcileCodeBuddyCliAuth\(session\)/,
    'CodeDaddy 宿主账号变化时要强制把 CLI 登录文件对齐到当前账号');
  assert.match(daemonSource, /cliAuthSynced/,
    '切号接口要把 CLI 登录文件同步结果返回给调用方/桥接');
});

test('扁平凭据副本同步：包装格式 accessToken 保持 uid+token，残留登录文件重写不再漏顶层副本', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-flat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plat = { extensionAuth: cliAuthDir(root) };
  const file = cliAuthFile(root);
  const source = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  const fresh = session(UID, { tag: 'fresh', lastRefreshTime: NOW + 10_000 });
  writeSession(source, fresh);

  // 1) 真实 CLI 文件格式：顶层 accessToken 是 `<账号 uid>+<raw accessToken>` 的包装格式。
  const oldCli = cliSession(UID, { tag: 'old', lastRefreshTime: NOW });
  oldCli.token = oldCli.auth.accessToken;
  oldCli.accessToken = UID + '+' + oldCli.auth.accessToken;
  writeSession(file, oldCli);
  const ctx = createSandbox(root, { plat, profileId: 'codebuddy-cn' });
  const synced = ctx.sandbox.reconcileCodeBuddyCliAuth(fresh, { force: true });
  assert.equal(synced.synced, true);
  const cli = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cli.account.uid, UID);
  assert.equal(cli.token, 'access-fresh');
  assert.equal(cli.accessToken, UID + '+access-fresh', '包装格式 accessToken 必须保持 uid+token');
  assert.equal(cli.refreshToken, 'refresh-fresh');
  assert.equal(cli.expiresAt, fresh.auth.expiresAt);
  assert.equal(cli.domain, 'www.codebuddy.cn');
  assert.equal(cli.id, 'Tencent-Cloud.genie-ide-cn');

  // 2) 其它产品的残留登录文件（含 accounts/allAccounts + 顶层扁平副本）被镜像重写时，
  //    顶层 token/accessToken/refreshToken/expiresAt 也必须一起更新，不能只改 auth 留旧副本。
  const peer = path.join(root, 'workbuddy-cn', 'native-current.info');
  const oldHost = cliSession(UID, { tag: 'oldhost', lastRefreshTime: NOW });
  oldHost.token = oldHost.auth.accessToken;
  oldHost.accessToken = UID + '+' + oldHost.auth.accessToken;
  writeSession(peer, oldHost);
  assert.equal(ctx.sandbox.rewritePeerSessionFile(peer, UID, source), true);
  const host = JSON.parse(fs.readFileSync(peer, 'utf8'));
  assert.equal(host.auth.refreshToken, 'refresh-fresh');
  assert.equal(host.token, 'access-fresh', '顶层扁平 token 必须同步');
  assert.equal(host.accessToken, UID + '+access-fresh', '顶层包装 accessToken 必须同步');
  assert.equal(host.refreshToken, 'refresh-fresh', '顶层扁平 refreshToken 必须同步');
  assert.equal(host.expiresAt, fresh.auth.expiresAt);
  assert.equal(host.id, 'Tencent-Cloud.genie-ide-cn');
  assert.deepEqual(host.accounts.map((a) => a.uid), [UID]);
});

test('同账号官方 CLI / 扩展共享登录文件更新时 CodeDaddy 采用最新凭据（不倒退、不跨区、不跨账号）', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-peer-newer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plat = { extensionAuth: cliAuthDir(root), home: root };
  const file = cliAuthFile(root);
  const backupAuth = session(UID, { tag: 'backup', lastRefreshTime: NOW }).auth;
  writeSession(file, cliSession(UID, { tag: 'cli-new', lastRefreshTime: NOW + 20_000 }));

  // WorkDaddy 不读取官方 CLI / 扩展共享登录文件。
  const workCtx = createSandbox(root, { plat, profileId: 'workbuddy-cn' });
  assert.equal(workCtx.sandbox.newerPeerSessionForUid(UID, backupAuth), null, 'WorkDaddy 不读取官方 CLI 登录文件');
  assert.equal(workCtx.sandbox.adoptNewerPeerSession(session(UID, { tag: 'backup', lastRefreshTime: NOW })).auth.refreshToken, 'refresh-backup');

  const ctx = createSandbox(root, { plat, profileId: 'codebuddy-cn' });
  const newer = ctx.sandbox.newerPeerSessionForUid(UID, backupAuth);
  assert.ok(newer, 'CLI 登录文件同账号且凭据更新时必须能被发现');
  assert.equal(newer.source, 'codebuddy-cli');
  assert.equal(newer.session.auth.refreshToken, 'refresh-cli-new');
  const adopted = ctx.sandbox.adoptNewerPeerSession(session(UID, { tag: 'backup', lastRefreshTime: NOW }));
  assert.equal(adopted.auth.refreshToken, 'refresh-cli-new', '切号/换发前应采用 CLI 里更新的凭据');
  assert.equal(adopted.account.uid, UID);
  assert.equal(ctx.sandbox.newerPeerSessionForUid(UID, session(UID, { tag: 'even-newer', lastRefreshTime: NOW + 99_000 }).auth), null,
    '本产品凭据更新时不能采用更旧的 CLI 凭据');
  assert.equal(ctx.sandbox.adoptNewerPeerSession(session(UID, { tag: 'even-newer', lastRefreshTime: NOW + 99_000 })).auth.refreshToken, 'refresh-even-newer');

  // 别的账号的 CLI 登录文件不能改本产品账号的凭据。
  const OTHER = '52a9d6c7-be64-4e62-b517-64ff9eeb6fc8';
  writeSession(file, cliSession(OTHER, { tag: 'other', lastRefreshTime: NOW + 50_000 }));
  assert.equal(ctx.sandbox.newerPeerSessionForUid(UID, backupAuth), null);

  // 国际版 CodeDaddy（apiHost www.codebuddy.ai）与国内域 CLI 登录文件不是同一条链。
  writeSession(file, cliSession(UID, { tag: 'cli-new', lastRefreshTime: NOW + 20_000 }));
  const intlCtx = createSandbox(root, { plat, profileId: 'codebuddy-intl' });
  assert.equal(intlCtx.sandbox.newerPeerSessionForUid(UID, backupAuth), null, '签发域不同的官方登录文件不算同一条链');

  // 扩展共享登录文件（genie-ide）更新时同样能发现并采用。
  const sharedFile = path.join(root, 'Tencent-Cloud.genie-ide-cn@codebuddycn.info');
  const shared = session(UID, { tag: 'shared-new', lastRefreshTime: NOW + 30_000 });
  writeSession(sharedFile, shared);
  fs.rmSync(file, { force: true });
  const sharedCtx = createSandbox(root, {
    plat,
    profileId: 'codebuddy-cn',
    readCodeBuddyOfficialSharedAuth: () => ({ session: shared, file: sharedFile, content: JSON.stringify(shared) }),
  });
  const sharedNewer = sharedCtx.sandbox.newerPeerSessionForUid(UID, backupAuth);
  assert.equal(sharedNewer && sharedNewer.source, 'official-shared');
  assert.equal(sharedCtx.sandbox.adoptNewerPeerSession(session(UID, { tag: 'backup', lastRefreshTime: NOW })).auth.refreshToken, 'refresh-shared-new');
});

test('CodeDaddy 换发/切号前把同账号官方登录文件里更新的凭据写回备份，其它产品不采用', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-peer-adopt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plat = { extensionAuth: cliAuthDir(root) };
  const backup = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  writeSession(backup, session(UID, { tag: 'old', lastRefreshTime: NOW }));
  writeSession(cliAuthFile(root), cliSession(UID, { tag: 'cli-new', lastRefreshTime: NOW + 9000 }));
  const calls = [];
  const { sandbox } = createSandbox(root, {
    plat,
    profileId: 'codebuddy-cn',
    extraGlobals: {
      persistRefreshedAccount: (uid, file, nextRoot, stored, signature, text) => {
        calls.push({ uid, refresh: nextRoot.auth.refreshToken, signature: !!signature, text: !!text });
        fs.writeFileSync(file, JSON.stringify(nextRoot, null, 2));
        return { root: nextRoot, refreshed: true, persisted: true };
      },
    },
  });
  assert.equal(sandbox.adoptNewerPeerSessionIntoBackup(UID), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].uid, UID);
  assert.equal(calls[0].refresh, 'refresh-cli-new');
  assert.equal(JSON.parse(fs.readFileSync(backup, 'utf8')).auth.refreshToken, 'refresh-cli-new');
  assert.equal(sandbox.adoptNewerPeerSessionIntoBackup(UID), false, '备份已是最新时不再重复写盘');
  assert.equal(calls.length, 1);

  // WorkDaddy 备份即使存在也不采用官方 CLI 登录位里的凭据。
  const workBackup = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  writeSession(workBackup, session(UID, { tag: 'old', lastRefreshTime: NOW }));
  const workCalls = [];
  const workCtx = createSandbox(root, {
    plat,
    profileId: 'workbuddy-cn',
    extraGlobals: {
      persistRefreshedAccount: (uid, file, nextRoot) => {
        workCalls.push(uid);
        fs.writeFileSync(file, JSON.stringify(nextRoot, null, 2));
        return { root: nextRoot, refreshed: true, persisted: true };
      },
    },
  });
  assert.equal(workCtx.sandbox.adoptNewerPeerSessionIntoBackup(UID), false, 'WorkDaddy 不采用官方 CLI 登录位');
  assert.equal(workCalls.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(workBackup, 'utf8')).auth.refreshToken, 'refresh-old');
});

test('daemon 接线：切号/换发/定时恢复/幂等切号不漏同步官方登录位', () => {
  const switchBlock = daemonSource.slice(
    daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {'),
    daemonSource.indexOf('function scheduleBackup(reason) {'),
  );
  assert.match(switchBlock, /adoptNewerPeerSessionIntoBackup\(uid\)/,
    'WorkDaddy 切号前要采用同账号官方登录文件里更新的凭据');
  assert.match(switchBlock, /adoptNewerPeerSession\(session\)/,
    'CodeDaddy 切号前要采用同账号官方 CLI / 共享登录文件里更新的凭据');
  assert.match(switchBlock, /syncCodeBuddyCliAuthForUid\(uid, result\.authFile \|\| AUTH_FILE\)/,
    'WorkDaddy 切号完成后同账号 CLI 登录文件若更旧要顺手对齐');

  const restoreBlock = daemonSource.slice(
    daemonSource.indexOf('async function restoreScheduledScopedAuth() {'),
    daemonSource.indexOf('function enqueueScheduledScopedRun(task, event, targetUid) {'),
  );
  assert.match(restoreBlock, /PROFILE\.kind === 'codebuddy' && originalUid[\s\S]{0,400}switchAccountForProfile\(originalUid, \{ skipSessionMigration: true \}\)/,
    'CodeDaddy 临时切号任务结束必须经原生服务切回原账号（不能只恢复磁盘快照）');
  assert.match(restoreBlock, /restoreAuthSnapshot\(snapshot/,
    'WorkDaddy / 降级路径仍按登录文件快照恢复');
  assert.match(restoreBlock, /reconcileCodeBuddyCliAuth\(session\)/,
    '临时切号期间用户自己换了账号时也要把 CLI 登录文件对齐到当前账号');

  const cliSwitchBlock = daemonSource.slice(
    daemonSource.indexOf("if (req.method === 'POST' && p === '/api/cli/switch') {"),
    daemonSource.indexOf("if (req.method === 'GET' && p === '/api/accounts') {"),
  );
  assert.match(cliSwitchBlock, /PROFILE\.kind === 'codebuddy' && current && String\(current\.uid\) === uid[\s\S]{0,1200}unchanged: true/,
    '/api/cli/switch 对已是当前账号的请求要幂等对齐 CLI 登录文件而不是重放完整切号');
  assert.match(cliSwitchBlock, /reconcileCodeBuddyCliAuth\(session\)/);

  const refreshBlock = daemonSource.slice(
    daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {'),
    daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {'),
  );
  assert.match(refreshBlock, /adoptNewerPeerSessionIntoBackup\(uid\)/,
    '换发前若同账号官方登录位有更新凭据要先采用');
  assert.match(refreshBlock, /if \(saved && saved\.persisted === true\) \{[\s\S]{0,700}syncCodeBuddyCliAuthForUid\(uid, file\)/,
    '换发成功后即使没有其它产品可镜像也要同步同账号的官方 CLI 登录文件');
  assert.match(refreshBlock, /syncOfficialSharedPeerSession\(uid, file\)/,
    '换发成功后也要同步同账号的扩展共享登录文件');

  const offlineBlock = daemonSource.slice(
    daemonSource.indexOf('async function writeOfflineCodeBuddySwitch(uid) {'),
    daemonSource.indexOf('function codeBuddyClientConnected() {'),
  );
  assert.match(offlineBlock, /adoptNewerPeerSession\(session\)/);
  assert.match(offlineBlock, /let cliAuthSynced = !!\(cliSync && cliSync\.synced === true\);/,
    'CLI 登录文件已一致时也要回报已同步，避免桥接退回原始字节覆盖');

  const rewriteBlock = daemonSource.slice(
    daemonSource.indexOf('function rewritePeerSessionFile(file, uid, sourceFile) {'),
    daemonSource.indexOf('function syncOfficialSharedPeerSession(uid, sourceFile) {'),
  );
  assert.match(rewriteBlock, /syncFlatCredentialFields\(merged, liveRaw, source\.auth, merged\.account\)/,
    '重写残留登录文件时顶层扁平凭据副本也要一起更新');
  assert.match(daemonSource, /function syncFlatCredentialFields\(output, template, auth, account\)/);
  assert.match(daemonSource, /function adoptLiveAccountSession\(uid, holder\)[\s\S]{0,2200}syncCodeBuddyCliAuthForUid\(uid, dest\)/,
    '认领更新的登录态后要把同账号的官方 CLI 登录文件一起对齐');

  const scheduleBlock = daemonSource.slice(
    daemonSource.indexOf('function scheduleBackup(reason) {'),
    daemonSource.indexOf('// 兜底：登录文件本身变化'),
  );
  assert.match(scheduleBlock, /repairFlatCredentialFile\(AUTH_FILE\)[\s\S]{0,300}backupCurrent\(DATA_DIR, log\)/,
    '宿主文件变化/定时备份时要先把顶层扁平凭据副本对齐到 auth 再备份');
  assert.match(switchBlock, /repairFlatCredentialFile\(switchBackupFile\)/,
    'WorkDaddy 切号写入宿主前要把备份里的扁平副本对齐，避免把旧 refresh token 写回宿主');
  assert.match(switchBlock, /freshenBackupRefreshTimestamp\(switchBackupFile\)/,
    '切号写入宿主前要把备份 lastRefreshTime 刷成当前时间，让宿主与 hosted CLI 的立即刷新被 30s success-cooldown 跳过');
  assert.match(switchBlock, /repairFlatCredentialFile\(result\.authFile \|\| AUTH_FILE\)/,
    '切号写入宿主后再兜底对齐一次扁平副本');
  const persistBlock = daemonSource.slice(
    daemonSource.indexOf('function persistRefreshedAccount(uid, file, root, stored, sourceSignature, sourceText) {'),
    daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {'),
  );
  assert.match(persistBlock, /syncFlatCredentialFields\(output, targetStored, persistedAuth, persistedAccount\)/,
    '换发落盘必须同步备份里的顶层扁平凭据副本，否则切号会把旧 refresh token 写回宿主');
  assert.match(persistBlock, /repairFlatCredentialFile\(file\)/,
    '换发期间宿主先刷新（raced）时也要对齐备份里的扁平副本');
  assert.match(restoreBlock, /restoreAuthSnapshot\(snapshot, \{ removeUids: targetUids \}\)[\s\S]{0,400}repairFlatCredentialFile\(AUTH_FILE\)/,
    '快照恢复后也要对齐扁平副本');
  assert.match(daemonSource, /function repairFlatCredentialFile\(file\)/);
});

test('明文登录位顶层扁平凭据副本落后于 auth 时对齐；加密信封宿主文件移除旧格式扁平残留', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-flat-repair-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hostFile = path.join(root, 'workbuddy-cn', 'native-current.info');
  const fresh = session(UID, { tag: 'host-new', lastRefreshTime: NOW + 7000 });
  const host = JSON.parse(JSON.stringify(fresh));
  host.id = 'Tencent-Cloud.genie-ide-cn';
  host.converted = true;
  host.token = 'old-access';
  host.accessToken = UID + '+old-access';
  host.refreshToken = 'old-refresh';
  host.expiresAt = NOW - 1000;
  host.accounts = [host.account];
  host.allAccounts = [host.account];
  writeSession(hostFile, host);

  const ctx = createSandbox(root, {});
  assert.equal(ctx.sandbox.repairFlatCredentialFile(hostFile), true, '扁平副本旧于 auth 时必须修复');
  const fixed = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
  assert.equal(fixed.auth.refreshToken, 'refresh-host-new', '不能改动 auth 本身');
  assert.equal(fixed.token, 'access-host-new');
  assert.equal(fixed.accessToken, UID + '+access-host-new', '包装格式 accessToken 必须保持 uid+token');
  assert.equal(fixed.refreshToken, 'refresh-host-new');
  assert.equal(fixed.expiresAt, fresh.auth.expiresAt);
  assert.equal(fixed.domain, fresh.auth.domain);
  assert.equal(fixed.id, 'Tencent-Cloud.genie-ide-cn');
  assert.equal(fixed.converted, true);
  assert.deepEqual(fixed.account, host.account);
  assert.deepEqual(fixed.accounts.map((a) => a.uid), [UID]);
  assert.equal(ctx.sandbox.repairFlatCredentialFile(hostFile), false, '已一致时不再写盘');

  // 密文信封（WorkBuddy 宿主会话文件）：宿主和 hosted CLI 都只读 auth 信封，顶层扁平副本是
  // 旧格式残留——宿主每次刷新只更新 auth，扁平副本会停在刷新前的旧 refresh token；而任何
  // 对齐写盘又会让宿主 watcher 把整个 session 当作外部变更再触发一次立即刷新（重复刷新）。
  // 修复时直接移除，信封与骨架字段原样保留；移除后宿主自己的写盘也不会再带出它们。
  const encFile = path.join(root, 'workbuddy-cn', 'encrypted.info');
  const encRaw = {
    account: host.account,
    $authEnvelope: { envelope: 'cipher-auth' },
    id: 'Tencent-Cloud.genie-ide-cn',
    converted: true,
    token: 'stale-access',
    accessToken: UID + '+stale-access',
    refreshToken: 'stale-refresh',
    expiresAt: NOW - 1,
    domain: 'www.codebuddy.cn',
  };
  writeSession(encFile, encRaw);
  const encCtx = createSandbox(root, {
    extraGlobals: {
      wdCompatContainsEncryptedFields: (value) => !!(value && typeof value === 'object' && value.$authEnvelope),
      wdCompatDecryptAuthJson: (value) => ({ account: value.account, auth: fresh.auth, id: value.id }),
    },
  });
  assert.equal(encCtx.sandbox.repairFlatCredentialFile(encFile), true);
  const encOut = JSON.parse(fs.readFileSync(encFile, 'utf8'));
  assert.deepEqual(encOut.$authEnvelope, { envelope: 'cipher-auth' }, '密文信封必须原样保留');
  for (const key of ['token', 'accessToken', 'refreshToken', 'expiresAt', 'domain', 'converted']) {
    assert.equal(Object.prototype.hasOwnProperty.call(encOut, key), false, `加密宿主文件不能保留顶层扁平残留 ${key}`);
  }
  assert.equal(encOut.account.uid, UID, '账号骨架必须原样保留');
  assert.equal(encOut.id, 'Tencent-Cloud.genie-ide-cn');
  assert.equal(encCtx.sandbox.repairFlatCredentialFile(encFile), false, '已清理后不再写盘');

  // 不含扁平副本的普通文件不做任何事。
  const plainFile = path.join(root, 'workbuddy-cn', 'plain.info');
  writeSession(plainFile, session(UID, { tag: 'plain' }));
  assert.equal(ctx.sandbox.repairFlatCredentialFile(plainFile), false);
});

test('换发落盘同步备份顶层扁平副本：switchTo 逐字节复制备份时不再把旧 refresh token 写回宿主', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-persist-flat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backup = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  const old = session(UID, { tag: 'old', lastRefreshTime: NOW });
  old.token = 'old-access';
  old.accessToken = UID + '+old-access';
  old.refreshToken = 'old-refresh';
  old.expiresAt = NOW - 5000;
  old.converted = true;
  old.id = 'Tencent-Cloud.genie-ide-cn';
  writeSession(backup, old);
  const text = fs.readFileSync(backup, 'utf8');
  const stored = JSON.parse(text);
  const signature = 'sig:' + fs.statSync(backup).size;
  const freshRoot = Object.assign({}, stored, { auth: session(UID, { tag: 'rotated', lastRefreshTime: NOW + 30_000 }).auth });

  const ctx = createSandbox(root, {});
  // persistRefreshedAccount 在 [account-live-chain] 块之外，单独注入同一沙箱验证真实落盘逻辑。
  const persistSource = daemonSource.slice(
    daemonSource.indexOf('function persistRefreshedAccount(uid, file, root, stored, sourceSignature, sourceText) {'),
    daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {'),
  );
  vm.runInContext(persistSource, ctx.sandbox);
  const saved = ctx.sandbox.persistRefreshedAccount(UID, backup, freshRoot, stored, signature, text);
  assert.equal(saved.persisted, true);
  const out = JSON.parse(fs.readFileSync(backup, 'utf8'));
  assert.equal(out.auth.refreshToken, 'refresh-rotated');
  assert.equal(out.token, 'access-rotated', '换发后顶层 token 必须跟 auth 对齐');
  assert.equal(out.accessToken, UID + '+access-rotated', '包装格式 accessToken 必须保持 uid+token');
  assert.equal(out.refreshToken, 'refresh-rotated', '换发后顶层 refreshToken 不能留旧值');
  assert.equal(out.expiresAt, freshRoot.auth.expiresAt);
  assert.equal(out.id, 'Tencent-Cloud.genie-ide-cn');
  assert.equal(out.converted, true);
});

test('加密信封备份换发落盘移除顶层扁平残留：宿主刷新后的旧副本不再被写回或触发重复刷新', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-persist-enc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backup = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  const encOld = {
    account: session(UID, { tag: 'old' }).account,
    $authEnvelope: { envelope: 'cipher-auth' },
    id: 'Tencent-Cloud.genie-ide-cn',
    converted: true,
    token: 'old-access',
    accessToken: UID + '+old-access',
    refreshToken: 'old-refresh',
    expiresAt: NOW - 5000,
    domain: 'www.codebuddy.cn',
  };
  writeSession(backup, encOld);
  const text = fs.readFileSync(backup, 'utf8');
  const stored = JSON.parse(text);
  const signature = 'sig:' + fs.statSync(backup).size;
  const freshAuth = session(UID, { tag: 'rotated-enc', lastRefreshTime: NOW + 30_000 }).auth;
  const freshRoot = { account: encOld.account, auth: freshAuth, $authEnvelope: encOld.$authEnvelope, id: encOld.id, converted: true,
    token: 'old-access', accessToken: UID + '+old-access', refreshToken: 'old-refresh', expiresAt: NOW - 5000, domain: 'www.codebuddy.cn' };

  const ctx = createSandbox(root, {
    extraGlobals: {
      wdCompatContainsEncryptedFields: (value) => !!(value && typeof value === 'object' && value.$authEnvelope),
      wdCompatDecryptAuthJson: (value) => ({ account: value.account, auth: oldAuthOf(value) || freshAuth, id: value.id }),
      wdCompatEncryptAuthJson: (rootValue, template) => {
        const out = JSON.parse(JSON.stringify(rootValue));
        out.$authEnvelope = template && template.$authEnvelope ? template.$authEnvelope : { envelope: 'cipher-auth' };
        return out;
      },
    },
  });
  function oldAuthOf(value) {
    return { accessToken: 'old-access', refreshToken: 'old-refresh', lastRefreshTime: NOW, expiresAt: NOW - 5000 };
  }
  const persistSource = daemonSource.slice(
    daemonSource.indexOf('function persistRefreshedAccount(uid, file, root, stored, sourceSignature, sourceText) {'),
    daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {'),
  );
  vm.runInContext(persistSource, ctx.sandbox);
  const saved = ctx.sandbox.persistRefreshedAccount(UID, backup, freshRoot, stored, signature, text);
  assert.equal(saved.persisted, true);
  const out = JSON.parse(fs.readFileSync(backup, 'utf8'));
  assert.deepEqual(out.$authEnvelope, { envelope: 'cipher-auth' }, '密文信封必须原样保留');
  assert.equal(out.auth.refreshToken, 'refresh-rotated-enc');
  for (const key of ['token', 'accessToken', 'refreshToken', 'expiresAt', 'domain', 'converted']) {
    assert.equal(Object.prototype.hasOwnProperty.call(out, key), false, `加密备份落盘后不能保留顶层扁平残留 ${key}`);
  }
  assert.equal(out.account.uid, UID);
  assert.equal(out.id, 'Tencent-Cloud.genie-ide-cn');
});

test('切号写宿主前刷新备份 lastRefreshTime：宿主与 hosted CLI 的立即刷新被 30s success-cooldown 跳过', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-freshen-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const plain = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  const old = session(UID, { tag: 'plain', lastRefreshTime: now - 3600_000, expiresAt: now + 10 * DAY });
  writeSession(plain, old);
  const ctx = createSandbox(root, {});
  assert.equal(ctx.sandbox.freshenBackupRefreshTimestamp(plain), true, '旧时间戳备份必须刷新');
  const out = JSON.parse(fs.readFileSync(plain, 'utf8'));
  assert.ok(out.auth.lastRefreshTime >= now - 1000 && out.auth.lastRefreshTime <= Date.now() + 1000, 'lastRefreshTime 必须刷成当前时间');
  assert.equal(out.auth.refreshToken, 'refresh-plain', '不能改 refreshToken');
  assert.equal(out.auth.accessToken, 'access-plain', '不能改 accessToken');
  assert.equal(out.auth.expiresAt, old.auth.expiresAt, '不能改 expiresAt');
  assert.equal(ctx.sandbox.freshenBackupRefreshTimestamp(plain), false, '10 秒内刚刷过的不重复写盘');

  // accessToken 剩余有效期不足 1 天：不能压掉必须发生的立即刷新。
  const soon = path.join(root, 'workbuddy-cn', 'accounts', UID + '-soon.info');
  const soonSession = session(UID, { tag: 'soon', lastRefreshTime: now - 3600_000, expiresAt: now + 3600_000 });
  writeSession(soon, soonSession);
  assert.equal(ctx.sandbox.freshenBackupRefreshTimestamp(soon), false);
  assert.equal(JSON.parse(fs.readFileSync(soon, 'utf8')).auth.lastRefreshTime, now - 3600_000);

  // 加密信封备份：按原模板重新封装，信封保留，仅更新 auth.lastRefreshTime。
  const enc = path.join(root, 'workbuddy-cn', 'accounts', UID + '-enc.info');
  const encRaw = {
    account: old.account,
    $authEnvelope: { envelope: 'cipher-auth' },
    auth: {
      accessToken: { $wbEncrypted: 1, envelope: 'cipher-access' },
      refreshToken: { $wbEncrypted: 1, envelope: 'cipher-refresh' },
      expiresAt: now + 10 * DAY,
      lastRefreshTime: now - 3600_000,
      domain: 'www.codebuddy.cn',
    },
    allAccounts: [old.account],
  };
  writeSession(enc, encRaw);
  const encCtx = createSandbox(root, {
    extraGlobals: {
      wdCompatContainsEncryptedFields: (value) => !!(value && typeof value === 'object' && value.$authEnvelope),
      wdCompatDecryptAuthJson: (value) => {
        if (value && value.auth && value.auth.accessToken && value.auth.accessToken.$wbEncrypted) value.auth.accessToken = 'plain-access';
        if (value && value.auth && value.auth.refreshToken && value.auth.refreshToken.$wbEncrypted) value.auth.refreshToken = 'plain-refresh';
        return value;
      },
      wdCompatEncryptAuthJson: (sessionValue, template) => {
        const out = JSON.parse(JSON.stringify(sessionValue));
        if (template && template.auth) {
          if (template.auth.accessToken && template.auth.accessToken.$wbEncrypted) out.auth.accessToken = template.auth.accessToken;
          if (template.auth.refreshToken && template.auth.refreshToken.$wbEncrypted) out.auth.refreshToken = template.auth.refreshToken;
        }
        if (template && template.$authEnvelope) out.$authEnvelope = template.$authEnvelope;
        return out;
      },
    },
  });
  assert.equal(encCtx.sandbox.freshenBackupRefreshTimestamp(enc), true);
  const encOut = JSON.parse(fs.readFileSync(enc, 'utf8'));
  assert.deepEqual(encOut.$authEnvelope, { envelope: 'cipher-auth' }, '密文信封必须原样保留');
  assert.deepEqual(encOut.auth.accessToken, { $wbEncrypted: 1, envelope: 'cipher-access' }, '凭据字段必须仍是信封');
  assert.deepEqual(encOut.auth.refreshToken, { $wbEncrypted: 1, envelope: 'cipher-refresh' });
  assert.ok(encOut.auth.lastRefreshTime >= now - 1000, 'lastRefreshTime 必须刷成当前时间');
  assert.equal(encOut.auth.expiresAt, encRaw.auth.expiresAt);
  assert.equal(encOut.allAccounts.length, 1, 'allAccounts 必须保留（宿主/CLI 缺它会让 success-cooldown 失效）');
});

test('CLI 登录文件与 CodeDaddy 切号写盘前刷新 lastRefreshTime：CLI/宿主立即刷新被 cooldown 跳过，同 token 时间戳不触发重写', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-cli-freshen-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const plat = { extensionAuth: cliAuthDir(root) };
  const file = cliAuthFile(root);
  const OTHER = '52a9d6c7-be64-4e62-b517-64ff9eeb6fc8';
  writeSession(file, cliSession(OTHER, { tag: 'other', lastRefreshTime: now - 3600_000 }));

  // 1) 内存版时间戳刷新只改 lastRefreshTime，token/expiresAt 不动；10 秒内或临期不动。
  const ctx = createSandbox(root, { plat, profileId: 'codebuddy-cn' });
  const memory = session(UID, { tag: 'mem', lastRefreshTime: now - 3600_000, expiresAt: now + 10 * DAY });
  const before = JSON.parse(JSON.stringify(memory));
  assert.equal(ctx.sandbox.freshenSessionRefreshTimestamp(memory), true);
  assert.ok(memory.auth.lastRefreshTime >= now - 1000 && memory.auth.lastRefreshTime <= Date.now() + 1000);
  assert.equal(memory.auth.refreshToken, before.auth.refreshToken, '不能改 refreshToken');
  assert.equal(memory.auth.accessToken, before.auth.accessToken, '不能改 accessToken');
  assert.equal(memory.auth.expiresAt, before.auth.expiresAt, '不能改 expiresAt');
  assert.equal(ctx.sandbox.freshenSessionRefreshTimestamp(memory), false, '10 秒内刚刷过的不重复写');
  const soon = session(UID, { tag: 'soon', lastRefreshTime: now - 3600_000, expiresAt: now + 3600_000 });
  assert.equal(ctx.sandbox.freshenSessionRefreshTimestamp(soon), false, 'accessToken 剩余不足 1 天不能压掉立即刷新');
  const future = session(UID, { tag: 'future', lastRefreshTime: now + 60_000, expiresAt: now + 10 * DAY });
  assert.equal(ctx.sandbox.freshenSessionRefreshTimestamp(future), false, '时间戳在未来的会话不能倒拨');

  // 2) 真正写 CLI 登录文件时（切号/对齐）把 lastRefreshTime 刷成当前：CLI 读入后 success-cooldown 跳过抢跑换发。
  const target = session(UID, { tag: 'switched', lastRefreshTime: now - 3600_000, expiresAt: now + 10 * DAY });
  const synced = ctx.sandbox.reconcileCodeBuddyCliAuth(target);
  assert.equal(synced.synced, true);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.account.uid, UID);
  assert.equal(written.auth.refreshToken, 'refresh-switched');
  assert.equal(written.refreshToken, 'refresh-switched', '顶层扁平副本仍需对齐');
  assert.ok(written.auth.lastRefreshTime >= now - 1000, '写入 CLI 文件前 lastRefreshTime 必须刷成当前时间');
  assert.ok(written.auth.lastRefreshTime <= Date.now() + 1000);

  // 同账号同 token 仅时间戳不同：不算不一致，不重复写盘（否则每次 15 秒同步都重写、反复触发 CLI 重载）。
  const again = ctx.sandbox.reconcileCodeBuddyCliAuth(target);
  assert.equal(again.synced, false);
  assert.equal(again.reason, 'already-synced');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auth.lastRefreshTime, written.auth.lastRefreshTime);

  // 3) 同一份 token 仅时间戳更高不算「更新的凭据」：不被时间戳骗去采用/覆盖；换了 token 才采用。
  writeSession(file, cliSession(UID, { tag: 'same-token', lastRefreshTime: now + 30_000 }));
  const base = session(UID, { tag: 'same-token', lastRefreshTime: now - 3600_000, expiresAt: now + 10 * DAY });
  assert.equal(ctx.sandbox.newerPeerSessionForUid(UID, base.auth), null, '同 token 仅时间戳更高不算官方登录位更新');
  const wctx = createSandbox(root, { plat, profileId: 'workbuddy-cn' });
  assert.equal(wctx.sandbox.newerPeerSessionForUid(UID, base.auth), null, 'WorkDaddy 不读取官方 CLI 登录位');
  const adoptedSame = ctx.sandbox.adoptCodeBuddyCliSession(base);
  assert.equal(adoptedSame.auth.lastRefreshTime, base.auth.lastRefreshTime, '同 token 不采用（避免时间戳漂移与多余写盘）');

  writeSession(file, cliSession(UID, { tag: 'really-new', lastRefreshTime: now + 40_000 }));
  assert.equal(wctx.sandbox.newerPeerSessionForUid(UID, base.auth), null, 'WorkDaddy 始终不采用官方 CLI 凭据');
  assert.ok(ctx.sandbox.newerPeerSessionForUid(UID, base.auth), '真正换发过的新 token 仍要采用');
  assert.equal(ctx.sandbox.adoptCodeBuddyCliSession(base).auth.refreshToken, 'refresh-really-new');

  // 4) 接线：CodeDaddy 切号分支写入原生服务前刷新时间戳；恢复调度前快照时采用更新的原账号凭据并刷新时间戳。
  const switchBlock = daemonSource.slice(
    daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {'),
    daemonSource.indexOf('function scheduleBackup(reason) {'),
  );
  assert.match(switchBlock, /freshenSessionRefreshTimestamp\(session\)[\s\S]{0,600}codeBuddyNative\.replace\(session\)/,
    'CodeDaddy 切号写原生登录态前必须刷新 lastRefreshTime，避免宿主与 CLI 双端立即刷新抢跑');
  const writeCliBlock = daemonSource.slice(
    daemonSource.indexOf('function writeCodeBuddyCliAuthSession(session, options = {}) {'),
    daemonSource.indexOf('function syncCodeBuddyCliAuthForUid(uid, sourceFile) {'),
  );
  assert.match(writeCliBlock, /freshenSessionRefreshTimestamp\(sessionToWrite\)/,
    '写 CLI 登录文件前要刷新输出副本的 lastRefreshTime');
  const equalsBlock = daemonSource.slice(
    daemonSource.indexOf('function codeBuddyCliSessionEquals(currentSession, nextSession) {'),
    daemonSource.indexOf('function writeCodeBuddyCliAuthSession(session, options = {}) {'),
  );
  const equalsCode = equalsBlock.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.equal(/lastRefresh/.test(equalsCode), false, 'CLI 会话一致性只比较账号与 token，时间戳差异不能导致反复写盘');
  const restoreBlock = daemonSource.slice(
    daemonSource.indexOf('async function restoreScheduledScopedAuth() {'),
    daemonSource.indexOf('function enqueueScheduledScopedRun(task, event, targetUid) {'),
  );
  assert.match(restoreBlock, /adoptNewerPeerSessionIntoBackup\(originalUid\)/,
    '恢复快照前要采用临时切号期间官方登录位更新的原账号凭据');
  assert.match(restoreBlock, /rewritePeerSessionFile\(AUTH_FILE, originalUid, accountBackupFile\(originalUid\)\)/,
    '快照旧于备份时要用更新凭据重写宿主登录文件');
  assert.match(restoreBlock, /freshenBackupRefreshTimestamp\(AUTH_FILE\)/,
    '快照恢复写回宿主后要把 lastRefreshTime 刷成当前，避免宿主/hosted CLI 立即刷新抢跑');
  assert.match(daemonSource, /function freshenSessionRefreshTimestamp\(session, nowMs\)/);
  assert.match(daemonSource, /function sameSessionCredential\(a, b\)/);
  const recoverBlock = daemonSource.slice(
    daemonSource.indexOf('async function recoverCodeBuddyNativeSession() {'),
    daemonSource.indexOf('function readCodeBuddyOfficialSharedAuth('),
  );
  assert.match(recoverBlock, /adoptNewerPeerSession\(session\)[\s\S]{0,300}freshenSessionRefreshTimestamp\(session\)/,
    '自动恢复原生登录态前要采用同账号更新的官方凭据并刷新时间戳，避免写回旧 refresh token');
  const offlineBlock = daemonSource.slice(
    daemonSource.indexOf('async function writeOfflineCodeBuddySwitch(uid) {'),
    daemonSource.indexOf('function codeBuddyClientConnected() {'),
  );
  assert.match(offlineBlock, /freshenSessionRefreshTimestamp\(session\)[\s\S]{0,300}writeCodeBuddySessionFile\(session\)/,
    'CLI 离线切号写登录文件前也要刷新时间戳');
  const syncBlock = daemonSource.slice(
    daemonSource.indexOf('function syncCodeBuddyAuth() {'),
    daemonSource.indexOf('// renderer 里的账号由官方 SDK 提供'),
  );
  assert.match(syncBlock, /freshenSessionRefreshTimestamp\(pendingSession\)[\s\S]{0,200}writeCodeBuddySessionFile\(pendingSession\)/,
    '待生效切号写登录文件前也要刷新时间戳');
});

test('WorkBuddy 与 CodeDaddy 可同时使用：同账号各自登录互不拦截，也不再清理其它产品进程', () => {
  assert.doesNotMatch(daemonSource, /account-chain-guard|accountChainGuard|findCrossProductDuplicateChain|runAccountDuplicateQuarantine/,
    '跨产品账号池同链守卫必须删除，否则同账号无法在两个产品同时使用');
  assert.doesNotMatch(daemonSource, /ACCOUNT_DUPLICATE_PEER_CHAIN|duplicate-peer-chain|cross-profile-duplicate-chain/,
    '不得再因其它产品账号池同链而拦下切号或标记账号失效');
  assert.doesNotMatch(daemonSource, /codebuddy-residual|residual-cleanup|scheduleResidualCodeBuddyCleanup|scheduleOwnClientLeftoverCleanup/,
    '不得在启动或重连时清理 CodeDaddy / 官方 CLI 进程，否则会打断同时使用');
  const { PROFILES } = require('../profiles.js');
  for (const id of ['workbuddy-cn', 'codebuddy-cn']) {
    const hosts = PROFILES[id].hostAuthHosts || [];
    assert.ok(hosts.includes('www.workbuddy.cn') && hosts.includes('www.codebuddy.cn'),
      `${id} 必须同时兼容 workbuddy.cn 与 codebuddy.cn 登录域`);
  }
});

test('同链遗留副本仲裁：同一 sessionState 只留一个换发者，同账号不同链互不干扰', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-chain-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ownFile = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  const peerPool = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  const peerLive = path.join(root, 'codebuddy-cn', 'native-current.info');
  const ownLive = path.join(root, 'workbuddy-cn', 'native-current.info');

  // 1) 同账号各自登录（sessionState 不同）：不算遗留副本，WorkBuddy 与 CodeDaddy 仍可同时使用。
  const ownIndependent = session(UID, { tag: 'wb', sessionState: 'st-wb', lastRefreshTime: NOW });
  writeSession(ownFile, ownIndependent);
  writeSession(peerPool, session(UID, { tag: 'cd', sessionState: 'st-cd', lastRefreshTime: NOW + 60_000 }));
  assert.equal(createSandbox(root).sandbox.foreignChainOwner(ownIndependent, UID), null,
    '同账号不同链（各自登录新建 sessionState）不算遗留副本，互不拦截');

  // 2) 同一条链留在 CodeDaddy 账号池且时间戳更新：本产品这份落败。
  const legacyOwn = session(UID, { tag: 'legacy-wb', sessionState: 'st-shared', lastRefreshTime: NOW });
  writeSession(ownFile, legacyOwn);
  writeSession(peerPool, session(UID, { tag: 'legacy-cd', sessionState: 'st-shared', lastRefreshTime: NOW + 5000 }));
  const loser = createSandbox(root).sandbox.foreignChainOwner(legacyOwn, UID);
  assert.ok(loser, '同链遗留副本在对方时间戳更新时必须判为对方持有');
  assert.equal(loser.profileId, 'codebuddy-cn');

  // 3) 对方宿主登录位正在使用这条链：即使本产品备份时间戳更新也要让对方。
  writeSession(peerLive, session(UID, { tag: 'legacy-cd', sessionState: 'st-shared', lastRefreshTime: NOW + 5000 }));
  const freshOwn = session(UID, { tag: 'legacy-wb', sessionState: 'st-shared', lastRefreshTime: NOW + 60_000 });
  writeSession(ownFile, freshOwn);
  const liveLoser = createSandbox(root).sandbox.foreignChainOwner(freshOwn, UID);
  assert.ok(liveLoser, '对方宿主登录位在用的同链副本优先');
  assert.equal(liveLoser.live, true);

  // 4) 本产品宿主自己持有这条链：本产品胜出，即使对方账号池时间戳更新。
  writeSession(peerLive, session(UID, { tag: 'other', sessionState: 'st-other', lastRefreshTime: NOW }));
  const ownLiveSession = session(UID, { tag: 'legacy-wb', sessionState: 'st-shared', lastRefreshTime: NOW + 100 });
  writeSession(ownLive, ownLiveSession);
  writeSession(ownFile, ownLiveSession);
  writeSession(peerPool, session(UID, { tag: 'legacy-cd', sessionState: 'st-shared', lastRefreshTime: NOW + 9000 }));
  assert.equal(createSandbox(root).sandbox.foreignChainOwner(ownLiveSession, UID), null,
    '本产品宿主登录位在用的链永远由本产品持有');
});

test('同链遗留副本时间戳一致时按固定产品顺序仲裁：WorkDaddy 胜出，CodeDaddy 侧同样让出', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-chain-tie-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = 'st-tie';
  const wbFile = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  const cdFile = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  writeSession(wbFile, session(UID, { tag: 'wb', sessionState: shared, lastRefreshTime: NOW }));
  writeSession(cdFile, session(UID, { tag: 'cd', sessionState: shared, lastRefreshTime: NOW }));

  const wb = createSandbox(root, { profileId: 'workbuddy-cn' });
  assert.equal(wb.sandbox.foreignChainOwner(session(UID, { tag: 'wb', sessionState: shared, lastRefreshTime: NOW }), UID), null,
    '完全一致时 WorkDaddy 侧胜出');
  const cd = createSandbox(root, { profileId: 'codebuddy-cn' });
  const owner = cd.sandbox.foreignChainOwner(session(UID, { tag: 'cd', sessionState: shared, lastRefreshTime: NOW }), UID);
  assert.ok(owner, 'CodeDaddy 侧必须让出同链遗留副本');
  assert.equal(owner.profileId, 'workbuddy-cn');
});

test('同链遗留副本：界面标记与切号入口都拦下并要求在本产品重新登录', () => {
  assert.match(daemonSource, /foreignChain: true, foreignOwner: foreignOwner\.profileId/,
    '账号列表要标出被其它产品持有的同链副本');
  const switchBlock = daemonSource.slice(
    daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {'),
    daemonSource.indexOf('function scheduleBackup(reason) {'),
  );
  assert.match(switchBlock, /error\.code = 'ACCOUNT_FOREIGN_CHAIN'/,
    '切号入口必须拦下同链遗留副本');
  const offlineBlock = daemonSource.slice(
    daemonSource.indexOf('async function writeOfflineCodeBuddySwitch(uid) {'),
    daemonSource.indexOf('function codeBuddyClientConnected() {'),
  );
  assert.match(offlineBlock, /error\.code = 'ACCOUNT_FOREIGN_CHAIN'/,
    '离线切号入口同样要拦下同链遗留副本');
  assert.match(daemonSource, /code === 'ACCOUNT_FOREIGN_CHAIN'\) \{[\s\S]{0,160}clearPendingCodeBuddySwitch\(\)/,
    '待生效切号遇到同链遗留副本要取消，不能反复自动重试');
  assert.match(daemonSource, /code === 'ACCOUNT_CREDENTIAL_REVOKED' \|\| code === 'ACCOUNT_HOST_DOMAIN_MISMATCH' \|\| code === 'ACCOUNT_FOREIGN_CHAIN' \? 409 : 500/,
    'CLI 切号接口把同链遗留副本按 409 返回');
  assert.match(daemonSource, /e\.code === 'ACCOUNT_CREDENTIAL_REVOKED' \|\| e\.code === 'ACCOUNT_HOST_DOMAIN_MISMATCH' \|\| e\.code === 'ACCOUNT_FOREIGN_CHAIN'\) \? 409 : 500/,
    '/api/switch 把同链遗留副本按 409 返回');
});

test('Official CLI 与扩展共享登录位也参与同链仲裁：CodeDaddy 自己 CLI/共享位在用的链接不能被判成其它产品持有', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-chain-cdcli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = 'st-cli-shared';
  const ownFile = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  const ownBackup = session(UID, { tag: 'cd', sessionState: shared, lastRefreshTime: NOW });
  writeSession(ownFile, ownBackup);
  // 其它产品（WorkDaddy）账号池里留着同一条链的副本，时间戳比 CodeDaddy 备份更新：
  // 若不计入 CodeDaddy 自己 CLI/共享位，仅比备份 CodeDaddy 会被误判成 foreign。
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'),
    session(UID, { tag: 'wb-legacy', sessionState: shared, lastRefreshTime: NOW + 5000 }));

  // 1) CodeDaddy 官方 CLI 登录位持有同一条链：本产品胜出，不得被标成 foreign。
  const cliFile = path.join(root, 'codebuddy-cli', 'Tencent-Cloud.coding-copilot.info');
  const cliSession = session(UID, { tag: 'cli', sessionState: shared, lastRefreshTime: NOW + 1000 });
  writeSession(cliFile, cliSession);
  const cdCli = createSandbox(root, {
    profileId: 'codebuddy-cn',
    env: { CODEBUDDY_AUTH_FILE_PATH: cliFile },
  });
  assert.equal(cdCli.sandbox.foreignChainOwner(ownBackup, UID), null,
    'CodeDaddy 自己官方 CLI 登录位在用的链由 CodeDaddy 持有');

  // 2) CodeDaddy 扩展共享登录文件持有同一条链：同样由 CodeDaddy 持有。
  const sharedFile = path.join(root, 'shared', 'Tencent-Cloud.genie-ide-cn@codebuddycn.info');
  const sharedSession = session(UID, { tag: 'shared', sessionState: shared, lastRefreshTime: NOW + 1000 });
  writeSession(sharedFile, sharedSession);
  const cdShared = createSandbox(root, {
    profileId: 'codebuddy-cn',
    readCodeBuddyOfficialSharedAuth: () => ({ session: sharedSession, file: sharedFile, content: JSON.stringify(sharedSession) }),
  });
  assert.equal(cdShared.sandbox.foreignChainOwner(ownBackup, UID), null,
    'CodeDaddy 自己扩展共享登录位在用的链由 CodeDaddy 持有');
});

test('WorkDaddy 侧把 CodeDaddy 的官方 CLI / 扩展共享登录位也算作对方正在使用', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-chain-peercli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = 'st-peer-cli';
  const ownFile = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  // 本产品备份时间戳更新（非 live），CodeDaddy 账号池副本更旧；但 CodeDaddy 的 CLI 登录位在用这条链。
  const own = session(UID, { tag: 'wb', sessionState: shared, lastRefreshTime: NOW + 60_000 });
  writeSession(ownFile, own);
  writeSession(path.join(root, 'codebuddy-cn', 'accounts', UID + '.info'),
    session(UID, { tag: 'cd', sessionState: shared, lastRefreshTime: NOW }));

  const cliFile = path.join(root, 'codebuddy-cli', 'Tencent-Cloud.coding-copilot.info');
  const cliSession = session(UID, { tag: 'cli', sessionState: shared, lastRefreshTime: NOW + 100 });
  writeSession(cliFile, cliSession);
  const viaCli = createSandbox(root, {
    profileId: 'workbuddy-cn',
    env: { CODEBUDDY_AUTH_FILE_PATH: cliFile },
  });
  const cliOwner = viaCli.sandbox.foreignChainOwner(own, UID);
  assert.ok(cliOwner, 'CodeDaddy 官方 CLI 在用的同链副本必须判为对方持有');
  assert.equal(cliOwner.profileId, 'codebuddy-cn');
  assert.equal(cliOwner.live, true);

  // 共享登录文件同理（WorkDaddy 通过 peer 读取对应区域的共享文件）。
  const sharedFile = path.join(root, 'shared', 'Tencent-Cloud.genie-ide-cn@codebuddycn.info');
  const sharedSession = session(UID, { tag: 'shared', sessionState: shared, lastRefreshTime: NOW + 100 });
  writeSession(sharedFile, sharedSession);
  const viaShared = createSandbox(root, {
    profileId: 'workbuddy-cn',
    readCodeBuddyOfficialSharedAuth: () => ({ session: sharedSession, file: sharedFile, content: JSON.stringify(sharedSession) }),
  });
  const sharedOwner = viaShared.sandbox.foreignChainOwner(own, UID);
  assert.ok(sharedOwner, 'CodeDaddy 扩展共享登录位在用的同链副本必须判为对方持有');
  assert.equal(sharedOwner.profileId, 'codebuddy-cn');
  assert.equal(sharedOwner.live, true);
});

test('CLI 登录位跨区域隔离：国际版 CLI 登录态不会被国内产品当作同链持有者', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-chain-cli-domain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = 'st-cross-region';
  const own = session(UID, { tag: 'wb', sessionState: shared, lastRefreshTime: NOW });
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), own);
  // CLI 登录位里是国际版域的会话：不能算国内 CodeDaddy 产品的持有者。
  const cliFile = path.join(root, 'codebuddy-cli', 'Tencent-Cloud.coding-copilot.info');
  writeSession(cliFile, session(UID, { tag: 'cli-intl', sessionState: shared, domain: 'www.codebuddy.ai', lastRefreshTime: NOW + 5000 }));
  const ctx = createSandbox(root, {
    profileId: 'workbuddy-cn',
    env: { CODEBUDDY_AUTH_FILE_PATH: cliFile },
  });
  assert.equal(ctx.sandbox.foreignChainOwner(own, UID), null,
    '国际版 CLI 登录文件不能算国内 CodeDaddy 持有者');
});

test('国际版两产品同样仲裁同链副本：workbuddy-ai 与 codebuddy-intl 互不误拦且只留一个换发者', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-chain-intl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = 'st-intl';
  const aiOwn = session(UID, { tag: 'ai', sessionState: shared, domain: 'www.workbuddy.ai', lastRefreshTime: NOW });
  writeSession(path.join(root, 'workbuddy-ai', 'accounts', UID + '.info'), aiOwn);
  writeSession(path.join(root, 'codebuddy-intl', 'accounts', UID + '.info'),
    session(UID, { tag: 'cd-intl', sessionState: shared, domain: 'www.codebuddy.ai', lastRefreshTime: NOW + 5000 }));
  // 国内产品即使带着同一个 sessionState 也属于不同区域，不参与国际版仲裁。
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'),
    session(UID, { tag: 'wb-cn', sessionState: shared, lastRefreshTime: NOW + 90_000 }));

  const ai = createSandbox(root, { profileId: 'workbuddy-ai' });
  const loser = ai.sandbox.foreignChainOwner(aiOwn, UID);
  assert.ok(loser, '国际版同链副本时间戳更新的 CodeDaddy 胜出');
  assert.equal(loser.profileId, 'codebuddy-intl');

  const cdIntl = createSandbox(root, { profileId: 'codebuddy-intl' });
  const cdOwn = session(UID, { tag: 'cd-intl', sessionState: shared, domain: 'www.codebuddy.ai', lastRefreshTime: NOW + 5000 });
  assert.equal(cdIntl.sandbox.foreignChainOwner(cdOwn, UID), null, 'CodeDaddy 国际版侧时间戳更新时由它持有');

  // 同账号不同链（各自登录）仍可同时使用。
  const independent = session(UID, { tag: 'ai2', sessionState: 'st-intl-2', domain: 'www.workbuddy.ai', lastRefreshTime: NOW });
  assert.equal(ai.sandbox.foreignChainOwner(independent, UID), null,
    '国际版同账号不同链不算遗留副本');
});

test('同链仲裁覆盖四个产品（含两个国际版）：固定产品顺序与 profile 覆盖齐备', () => {
  const { PROFILES } = require('../profiles.js');
  const priority = daemonSource.match(/const CHAIN_OWNER_PRIORITY = (\[[^\]]+\]);/);
  assert.ok(priority, '找不到 CHAIN_OWNER_PRIORITY');
  const list = JSON.parse(priority[1].replace(/'/g, '"'));
  assert.deepEqual(list.slice().sort(), Object.keys(PROFILES).sort(),
    '仲裁优先级必须覆盖四个产品（workbuddy-cn / codebuddy-cn / workbuddy-ai / codebuddy-intl）');
  for (const id of ['workbuddy-cn', 'codebuddy-cn', 'workbuddy-ai', 'codebuddy-intl']) {
    const hosts = PROFILES[id].hostAuthHosts || [];
    assert.ok(hosts.length > 0, `${id} 必须声明 hostAuthHosts 供跨区域隔离判断`);
  }
  assert.match(daemonSource, /function sessionDomainMatchesProfile\(session, profile = PROFILE\)/,
    '域名判断要能按 peer 产品身份校验（国际版 CLI/共享位跨区隔离）');
  assert.match(daemonSource, /function readCodeBuddyOfficialSharedAuth\(profile = PROFILE\)/,
    '共享登录文件读取要能按目标产品域筛选');
  assert.match(daemonSource, /live: true, requireDomain: true/,
    '同区 CodeDaddy 的 CLI/共享登录位按正在使用的登录位计入仲裁');
  const liveBlock = liveChainBlock();
  assert.match(liveBlock, /ownCodeBuddyLoginHolders\(key\)/,
    'CodeDaddy 自己 CLI/共享登录位要计入本产品持有者');
});

test('无感登录入库清掉旧链拒绝与运行期缓存，并发轮询不会重复换票', () => {
  const saveBlock = daemonSource.slice(
    daemonSource.indexOf('function saveSeamlessAccount(tokenData, accData) {'),
    daemonSource.indexOf('// 轮询一次授权结果'),
  );
  assert.match(saveBlock, /rememberTokenRefreshSuccess\(uid, dest, session\.auth\)/,
    '新无感登录要记下新签名，旧拒绝结论自动失效');
  assert.match(saveBlock, /clearTokenRejected\(uid\)/,
    '新无感登录要清掉内存与持久化的旧拒绝标记');
  assert.match(saveBlock, /backupAuthRuntimeCache\.delete\(uid\)/,
    '新无感登录要清掉运行期缓存，界面立刻用新凭据');
  assert.match(daemonSource, /if \(info\.polling\) return \{ done: false \};/,
    '同一 state 的换票请求同一时刻只允许一个');
  const pollBlock = daemonSource.slice(
    daemonSource.indexOf('async function oauthPollOnce(loginId) {'),
    daemonSource.indexOf('// 从 dmg 中解出 WorkDaddy.app'),
  );
  assert.match(pollBlock, /finally \{\s*info\.polling = false;\s*\}/,
    '换票结束必须释放 in-flight 标记');
});

test('切换前先停止当前账号对话：点击停止生成并等待停止按钮消失，停不下来拒绝切换', async () => {
  const block = switchGuardBlock();
  const make = (evaluate) => {
    const logs = [];
    const sandbox = {
      PROFILE: { kind: 'codebuddy' },
      fs, path, JSON, String, Number, Object, Array, Date, Promise, Math, process,
      activeIdePages: () => [{ id: 'wb-1' }],
      ideSend: async () => evaluate(),
      waitMs: async () => {},
      log: (line) => logs.push(line),
    };
    vm.createContext(sandbox);
    vm.runInContext(block, sandbox);
    return { sandbox, logs };
  };
  // 表达式只点 CodeDaddy Agents 面板里的停止生成按钮，不能误点 WorkDaddy 面板自己的按钮
  const expression = make(() => null).sandbox.codeBuddyStopGenerationExpression();
  assert.match(expression, /点击停止/);
  assert.match(expression, /cr-send-button--stop/);
  assert.match(expression, /\.agents-split-pane\[data-conversation-id\]/);
  assert.match(expression, /\.wbs-root/, '必须排除 WorkDaddy 注入面板里的停止按钮');
  assert.match(expression, /button\.click\(\)/);

  // 第一轮仍在生成（点击停止），第二轮停止按钮消失 → 通过并记录日志
  const stops = [{ busy: 1, clicked: 1 }, { busy: 0, clicked: 0 }];
  let index = 0;
  const ok = make(() => ({ result: { value: stops[Math.min(index++, stops.length - 1)] } }));
  const result = await ok.sandbox.stopActiveCodeBuddyConversations('account-switch', { intervalMs: 1, maxAttempts: 4 });
  assert.equal(result.stopped, true);
  assert.equal(result.clicked, 1);
  assert.match(ok.logs.join('\n'), /切换前已停止当前账号进行中的对话/);

  // 停止按钮一直在：重试耗尽后拒绝切换，不允许在旧账号对话还在生成时切走登录态
  const stuck = make(() => ({ result: { value: { busy: 1, clicked: 0 } } }));
  await assert.rejects(
    () => stuck.sandbox.stopActiveCodeBuddyConversations('account-switch', { intervalMs: 1, maxAttempts: 3 }),
    (error) => error && error.code === 'ACCOUNT_CONVERSATION_RUNNING' && /请先停止后再切换/.test(error.message),
  );

  // 非 CodeDaddy 产品不碰 IDE 页面（也不该调用 ideSend）
  const wb = make(() => { throw new Error('should not evaluate'); });
  wb.sandbox.PROFILE = { kind: 'workbuddy' };
  const skipped = await wb.sandbox.stopActiveCodeBuddyConversations('account-switch');
  assert.equal(skipped.stopped, true);
  assert.equal(skipped.pages, 0);
});

test('成对切换失败回滚：CLI 跟随宿主实际账号或恢复快照，文件快照可原样恢复', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-switch-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const block = switchGuardBlock();
  const cliFile = path.join(root, 'cli.info');
  const oldSession = session(UID, { tag: 'old' });
  writeSession(cliFile, oldSession);
  const make = (options = {}) => {
    const logs = [];
    const calls = [];
    const sandbox = {
      fs, path, JSON, String, Number, Object, Array, Promise, Math, process,
      accountIdentity,
      sessionDomainMatchesProfile: () => true,
      codeBuddyNative: options.host || null,
      writeCodeBuddyCliAuthSession: options.writeCli || ((target, opts) => {
        calls.push({ target, opts });
        return { synced: true, file: cliFile, uid: accountIdentity(target.account), force: !!(opts && opts.force) };
      }),
      log: (line) => logs.push(line),
    };
    vm.createContext(sandbox);
    vm.runInContext(block, sandbox);
    return { sandbox, logs, calls };
  };
  // 快照与恢复：内容原样写回，权限与临时文件清理不报错
  const ctx = make();
  const snapshot = ctx.sandbox.snapshotFileContent(cliFile);
  fs.writeFileSync(cliFile, 'changed');
  assert.equal(ctx.sandbox.restoreFileContent(snapshot), true);
  assert.equal(fs.readFileSync(cliFile, 'utf8'), JSON.stringify(oldSession, null, 2));

  // 宿主退回旧账号（replace/复核失败）：CLI 用宿主当前会话重写，回报 follow-host
  const hostOld = session(UID, { tag: 'host-old' });
  const follow = make({ host: { read: async () => hostOld } });
  const followed = await follow.sandbox.reconcileCodeBuddyCliAfterFailedSwitch(snapshot, session(UID, { tag: 'target' }));
  assert.equal(followed.action, 'follow-host');
  assert.equal(followed.aligned, true);
  assert.equal(follow.calls.length, 1);
  assert.equal(follow.calls[0].target.auth.refreshToken, 'refresh-host-old', 'CLI 必须对齐到宿主实际账号凭据');
  assert.equal(follow.calls[0].opts.force, true);

  // 宿主已在目标账号：强制把 CLI 对齐到目标账号（保持目标，不能回滚成旧账号）
  const targetSession = session(UID, { tag: 'target' });
  const keep = make({ host: { read: async () => targetSession } });
  const kept = await keep.sandbox.reconcileCodeBuddyCliAfterFailedSwitch(snapshot, targetSession);
  assert.equal(kept.action, 'keep-target');
  assert.equal(kept.aligned, true);
  assert.equal(keep.calls[0].target.auth.refreshToken, 'refresh-target');

  // 宿主读不到（原生服务不可用）：恢复切换前 CLI 快照，两边都停在原账号
  const restore = make({ host: { read: async () => { throw new Error('native unavailable'); } } });
  fs.writeFileSync(cliFile, 'target-raw');
  const restored = await restore.sandbox.reconcileCodeBuddyCliAfterFailedSwitch(snapshot, targetSession);
  assert.equal(restored.action, 'restore-cli');
  assert.equal(restored.aligned, false);
  assert.equal(fs.readFileSync(cliFile, 'utf8'), JSON.stringify(oldSession, null, 2));
});

test('CLI 与 CodeDaddy 桌面端切号事务：先停对话，再成对切登录位，失败按宿主对齐不留错位', () => {
  const switchBlock = daemonSource.slice(
    daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {'),
    daemonSource.indexOf('function scheduleBackup(reason) {'),
  );
  // 1) 账号变化时先停止当前账号对话，且排在写入任何登录文件之前
  const stopAt = switchBlock.indexOf("await stopActiveCodeBuddyConversations('account-switch')");
  const cliPreAt = switchBlock.indexOf('writeCodeBuddyCliAuthSession(session, { force: true })');
  const replaceAt = switchBlock.indexOf('await codeBuddyNative.replace(session)');
  assert.ok(stopAt > 0, '切号前必须调用 stopActiveCodeBuddyConversations');
  assert.match(switchBlock, /previousUid !== String\(uid\)[\s\S]{0,200}stopActiveCodeBuddyConversations\('account-switch'\)/,
    '切到同一个账号不应停对话，换账号必须先停');
  assert.ok(cliPreAt > stopAt, '必须先在停止对话之后再切换 CLI 登录文件');
  assert.ok(replaceAt > cliPreAt, '官方 CLI 登录文件必须与宿主原生登录态紧邻成对写入（CLI 在前、宿主在后）');
  assert.match(switchBlock, /pairedCliSnapshot[\s\S]{0,1200}writeCodeBuddyCliAuthSession\(session, \{ force: true \}\)/,
    '写 CLI 前先快照旧文件，失败时可回滚');
  assert.match(switchBlock, /CODEBUDDY_CLI_SYNC_FAILED/,
    'CLI 登录文件写失败要在宿主尚未改动时取消切换');
  assert.match(switchBlock, /await reconcileCodeBuddyCliAfterFailedSwitch\(pairedCliSnapshot, session\)/,
    '宿主写入或复核失败都必须按宿主实际登录态对齐 CLI，不能留下两边不同账号');
  const head = switchBlock.slice(switchBlock.indexOf('async function switchAccountForProfile'));
  const stopWord = head.indexOf('stopActiveCodeBuddyConversations');
  assert.ok(stopWord > 0 && switchBlock.indexOf('CODEBUDDY_CLI_SYNC_FAILED') > stopWord,
    '失败处理与写入顺序必须完整落在切号事务里');

  // 2) 离线切号（桌面端未运行）同样成对写文件，失败回滚两边
  const offlineBlock = daemonSource.slice(
    daemonSource.indexOf('async function writeOfflineCodeBuddySwitch(uid) {'),
    daemonSource.indexOf('function codeBuddyClientConnected() {'),
  );
  assert.match(offlineBlock, /snapshotFileContent\(offlineCliAuthTarget\)/);
  assert.match(offlineBlock, /snapshotFileContent\(AUTH_FILE\)/);
  assert.match(offlineBlock, /CODEBUDDY_CLI_SYNC_FAILED/);
  assert.match(offlineBlock, /restoreFileContent\(offlineCliSnapshot\)/);
  const offlineCliAt = offlineBlock.indexOf('reconcileCodeBuddyCliAuth(session, { force: true })');
  const offlineFreshenAt = offlineBlock.indexOf('freshenSessionRefreshTimestamp(session)');
  const offlineHostAt = offlineBlock.indexOf('writeCodeBuddySessionFile(session)');
  assert.ok(offlineCliAt > 0 && offlineFreshenAt > offlineCliAt && offlineHostAt > offlineFreshenAt,
    '离线切号顺序必须是 写 CLI → 刷时间戳 → 写宿主登录文件');
  // 带业务码的失败不能被当成宿主未运行去走离线兜底（否则会绕过停对话/成对切换）
  assert.match(daemonSource, /function isCodeBuddyOfflineSwitchError\(error\) \{[\s\S]{0,300}if \(error && error\.code\) return false;/,
    '对话未停止/CLI 同步失败等带 code 的错误必须直接返回，不得降级成离线切号');

  // 3) 崩溃兜底与事务标记：成对写入前先落 pending，事务中 sync 不得把 pending 当离线排队覆盖宿主
  const pendingWriteAt = switchBlock.indexOf('writePendingCodeBuddySwitch(String(uid))');
  assert.ok(pendingWriteAt > stopAt && pendingWriteAt < cliPreAt,
    '在线切号必须先落待生效标记，再写 CLI 与宿主，进程中途退出也能把两边收敛到目标账号');
  assert.match(switchBlock, /codeBuddyPairedSwitchInProgress = true;[\s\S]{0,300}writePendingCodeBuddySwitch\(String\(uid\)\)/);
  assert.match(switchBlock, /codeBuddyPairedSwitchInProgress = false;\s*const error = new Error\('官方 CLI 登录文件同步失败/,
    'CLI 预写失败路径必须复位成对切号事务标记');
  assert.ok((switchBlock.match(/codeBuddyPairedSwitchInProgress = false;/g) || []).length >= 4,
    '宿主失败、复核失败与成功收尾都必须复位成对切号事务标记');
  assert.match(offlineBlock, /writePendingCodeBuddySwitch\(id\)[\s\S]{0,1200}reconcileCodeBuddyCliAuth\(session, \{ force: true \}\)/,
    '离线切号也要先落待生效标记再写 CLI 登录文件');
  assert.match(offlineBlock, /restoreFileContent\(offlinePendingSnapshot\)/,
    '离线切号失败要恢复原待生效标记');
  assert.match(daemonSource, /else if \(!codeBuddyPairedSwitchInProgress\) \{/,
    '成对切号事务进行中，syncCodeBuddyAuth 不得把 pending 当离线排队重写登录文件');
});
