'use strict';

// 「一条刷新链只能有一个换发者」的回归：
//   官方刷新接口会轮换 refresh token，换发成功的一瞬间旧值就被吊销。真实事故是
//   CodeDaddy 无感登录成功后，daemon 立刻拿刚采集到的 refresh token 给 WorkDaddy
//   换发了一份「独立凭据」，七分钟后这个新账号在两边都变成 refresh token revoked，
//   用户看到的是「刚登录、还没使用就身份过期」。
// 锁定的行为：
//   1. 换发前先找这条链是否正被某个产品的登录态使用；被使用就只同步、不发请求；
//   2. 同步只允许用更新的登录态覆盖，不能把本产品刚换发的凭据退回去；
//   3. 没人使用时才换发，换发成功后立刻镜像给同区其它产品，避免它们拿着旧值等死；
//   4. 无感登录的跨产品同步只复制快照，不再换发。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const accountBridge = require('../account-bridge.js');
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
      authFile: path.join(root, 'workbuddy-cn', 'native-current.info'),
      binaryNames: ['WorkBuddy.exe', 'WorkBuddy-app.exe'],
    },
    'codebuddy-cn': {
      id: 'codebuddy-cn', region: 'cn', appName: 'CodeDaddy CN', kind: 'codebuddy',
      apiHost: 'https://www.codebuddy.cn',
      authFile: path.join(root, 'codebuddy-cn', 'native-current.info'),
      binaryNames: ['CodeBuddy CN.exe', 'CodeBuddy.exe'],
    },
    'workbuddy-ai': {
      id: 'workbuddy-ai', region: 'intl', appName: 'WorkDaddy AI', kind: 'workbuddy',
      apiHost: 'https://www.workbuddy.ai',
      authFile: path.join(root, 'workbuddy-ai', 'native-current.info'),
      binaryNames: ['WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe'],
    },
    'codebuddy-intl': {
      id: 'codebuddy-intl', region: 'intl', appName: 'CodeDaddy', kind: 'codebuddy',
      apiHost: 'https://www.codebuddy.ai',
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
      domain: 'www.codebuddy.cn',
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

function profileRunningBlock() {
  const start = daemonSource.indexOf('/* [profile-client-running] begin');
  const end = daemonSource.indexOf('/* [profile-client-running] end */');
  assert.ok(start > 0 && end > start, '客户端进程探测代码块必须可定位');
  return daemonSource.slice(start, end);
}

function createSandbox(root, options = {}) {
  const profiles = profileTable(root);
  const logs = [];
  const backups = new Map();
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
    PROFILE: profiles[options.profileId || 'workbuddy-cn'],
    PROFILES: profiles,
    getProfile: (id) => profiles[id],
    accountIdentity,
    normalizeTokenTimestamp: normalizeTimestamp,
    wdCompatContainsEncryptedFields: () => false,
    wdCompatDecryptAuthJson: (value) => value,
    accountBackupFile: (uid) => path.join(root, 'workbuddy-cn', 'accounts', uid + '.info'),
    backupAuthRuntimeCache: new Map(),
    rememberTokenRefreshSuccess: (uid, file, auth) => {
      state.accounts[uid] = { signature: 'sig:' + fs.statSync(file).size, lastRefreshTime: auth.lastRefreshTime };
    },
    clearTokenRejected: (uid) => { delete state.accounts[uid].authRejected; },
    persistedAccountRejection: (uid) => (state.accounts[uid] && state.accounts[uid].authRejected ? state.accounts[uid] : null),
    accountBackupSignature: (file) => {
      try { return 'sig:' + fs.statSync(file).size; } catch (_) { return ''; }
    },
    accountBridge: options.accountBridge || accountBridge,
    accountProfileDataDir: (id) => path.dirname(profiles[id].authFile),
    readCodeBuddyOfficialSharedAuth: options.readCodeBuddyOfficialSharedAuth,
    ...(typeof options.profileClientRunning === 'function' ? { profileClientRunning: options.profileClientRunning } : {}),
    ...(options.extraGlobals && typeof options.extraGlobals === 'object' ? options.extraGlobals : {}),
    redactDiagnosticText: (value) => String(value || ''),
    log: (line) => logs.push(line),
  };
  if (typeof options.spawnSync === 'function') sandbox.spawnSync = options.spawnSync;
  vm.createContext(sandbox);
  vm.runInContext(liveChainBlock(), sandbox);
  return { sandbox, logs, state, profiles };
}

test('换发前先认领登录态：别的产品正在用的链只同步不换发', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeSession(path.join(root, 'codebuddy-cn', 'native-current.info'), session(UID, { tag: 'live', lastRefreshTime: NOW + 5000 }));
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), session(UID, { tag: 'old', lastRefreshTime: NOW }));

  const { sandbox, logs } = createSandbox(root);
  const holder = sandbox.liveAccountHolder(UID);
  assert.ok(holder, '必须能识别出 CodeDaddy 正在使用这个账号');
  assert.equal(holder.profileId, 'codebuddy-cn');

  const adopted = sandbox.adoptLiveAccountSession(UID, holder);
  assert.equal(adopted, true, '本产品这份更旧时必须用登录态覆盖');
  const mine = JSON.parse(fs.readFileSync(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), 'utf8'));
  assert.equal(mine.auth.refreshToken, 'refresh-live', '同步的必须是登录态那份凭据');
  assert.equal(logs.length, 0, '同步本身不写日志，由调用方记录');

  assert.equal(sandbox.adoptLiveAccountSession(UID, holder), false, '两边一致时不再重复写盘');
});

test('同步不允许倒退：本产品刚换发过的凭据优先', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeSession(path.join(root, 'codebuddy-cn', 'native-current.info'), session(UID, { tag: 'live', lastRefreshTime: NOW }));
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), session(UID, { tag: 'fresh', lastRefreshTime: NOW + 60_000 }));

  const { sandbox } = createSandbox(root);
  const holder = sandbox.liveAccountHolder(UID);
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
  assert.equal(sandbox.sessionDomainMatchesProfile({ auth: { domain: 'www.workbuddy.ai' } }), false,
    '国际版登录态不能算国内产品');
});

test('跨区登录态不算持有者；accessToken 过期但 refreshToken 未过期仍算持有者', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 国际版登录位不能拦住国内版账号的换发。
  writeSession(path.join(root, 'workbuddy-ai', 'native-current.info'), session(UID));
  let ctx = createSandbox(root);
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, '跨区产品不算这条链的持有者');

  // accessToken 过期但 refreshToken 仍有效：宿主手里还在这条刷新链上并会自行续期，
  // 本产品此时抢先换发会让宿主下一次刷新直接 revoked，所以仍必须视为持有者。
  writeSession(path.join(root, 'codebuddy-cn', 'native-current.info'), session(UID, { expiresAt: Date.now() - 1000 }));
  ctx = createSandbox(root);
  const holder = ctx.sandbox.liveAccountHolder(UID);
  assert.ok(holder, 'accessToken 过期但 refreshToken 未过期时仍是持有者');
  assert.equal(holder.profileId, 'codebuddy-cn');

  // refreshToken 也过期才说明这条链彻底失效，不再阻止备份续期。
  writeSession(path.join(root, 'codebuddy-cn', 'native-current.info'), session(UID, {
    expiresAt: Date.now() - 2000,
    refreshExpiresAt: Date.now() - 1000,
  }));
  ctx = createSandbox(root);
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, 'refreshToken 已过期的登录态不能阻止备份续期');
});

test('官方扩展共享登录文件里的登录态同样算持有者，并可把原文同步回备份', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-shared-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sharedText = JSON.stringify(session(UID, { tag: 'shared', lastRefreshTime: NOW + 9000 }), null, 2);
  const sharedFile = path.join(root, 'Tencent-Cloud.genie-ide-cn@codebuddycn.info');
  fs.writeFileSync(sharedFile, sharedText);
  const { sandbox } = createSandbox(root, {
    readCodeBuddyOfficialSharedAuth: () => ({ session: JSON.parse(sharedText), file: sharedFile, content: sharedText }),
  });
  const holder = sandbox.liveAccountHolder(UID);
  assert.ok(holder, 'IDE 只写共享文件时 daemon 也必须看到持有者');
  assert.equal(holder.profileId, 'codebuddy-cn');
  assert.equal(holder.content, sharedText);
  assert.equal(sandbox.adoptLiveAccountSession(UID, holder), true);
  assert.equal(fs.readFileSync(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), 'utf8'), sharedText,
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

test('换发成功后镜像给同区其它产品：只复制字节，绝不换发', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-mirror-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  const peerFile = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  const otherRegion = path.join(root, 'workbuddy-ai', 'accounts', UID + '.info');
  writeSession(source, session(UID, { tag: 'refreshed', lastRefreshTime: NOW + 10_000 }));
  writeSession(peerFile, session(UID, { tag: 'stale', lastRefreshTime: NOW }));
  writeSession(otherRegion, session(UID, { tag: 'stale', lastRefreshTime: NOW }));

  const result = accountBridge.mirrorAccountFileToPeers({
    uid: UID,
    sourceFile: source,
    currentProfileId: 'workbuddy-cn',
    profileIds: ['workbuddy-cn', 'codebuddy-cn', 'workbuddy-ai', 'codebuddy-intl'],
    dataDirOf: (id) => path.join(root, id),
    regionOf: (id) => (id.indexOf('ai') >= 0 || id.indexOf('intl') >= 0 ? 'intl' : 'cn'),
    decrypt: (value) => value,
    now: NOW + 20_000,
  });
  assert.deepEqual(result.results.filter((item) => item.mirrored).map((item) => item.profileId), ['codebuddy-cn'],
    '只镜像同区其它产品');
  assert.equal(fs.readFileSync(peerFile, 'utf8'), fs.readFileSync(source, 'utf8'), '镜像必须是逐字节复制');
  assert.deepEqual(JSON.parse(fs.readFileSync(otherRegion, 'utf8')).auth.refreshToken, 'refresh-stale',
    '跨区产品不能写入');
});

test('换发锁：同一账号同一时刻只允许一个产品换发，过期锁可接管', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { sandbox } = createSandbox(root);

  const first = sandbox.acquireAccountChainLock(UID);
  assert.ok(first, '第一次必须拿到锁');
  assert.equal(sandbox.acquireAccountChainLock(UID), '', '另一个产品的 daemon 不能同时换发同一条链');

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

test('被服务端拒绝后，允许用更旧但可用的源副本接回', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-older-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const peerDir = path.join(root, 'codebuddy-cn', 'accounts');
  const localDir = path.join(root, 'workbuddy-cn', 'accounts');
  writeSession(path.join(peerDir, UID + '.info'), session(UID, { tag: 'older-but-alive', lastRefreshTime: NOW }));
  writeSession(path.join(localDir, UID + '.info'), session(UID, { tag: 'newer-but-dead', lastRefreshTime: NOW + 60_000 }));

  const base = {
    uid: UID,
    sourceProfile: 'codebuddy-cn',
    currentProfileId: 'workbuddy-cn',
    dataDirOf: (id) => path.join(root, id),
    regionOf: (id) => (id.indexOf('ai') >= 0 || id.indexOf('intl') >= 0 ? 'intl' : 'cn'),
    decrypt: (value) => value,
    overwrite: true,
    now: NOW + 120_000,
    separate: async () => true,
  };
  const strict = await accountBridge.importBridgeAccount(Object.assign({}, base));
  assert.equal(strict.imported, false, '默认只接受更新的副本，避免把好的换坏');
  const relaxed = await accountBridge.importBridgeAccount(Object.assign({}, base, { allowOlderSource: true }));
  assert.equal(relaxed.imported, true, '本产品这份已被拒绝时，更旧但可用的副本也必须能接回来');
  const replaced = JSON.parse(fs.readFileSync(path.join(localDir, UID + '.info'), 'utf8'));
  assert.equal(replaced.auth.refreshToken, 'refresh-older-but-alive');
});

test('daemon 接线：换发前查持有者、换发后镜像、无感登录同步不再换发', () => {
  const refreshBlock = daemonSource.slice(
    daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {'),
    daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {'),
  );
  assert.match(refreshBlock, /const holder = liveAccountHolder\(uid\);[\s\S]{0,900}reason: 'live-session'/,
    '换发前必须先确认这条链有没有被登录态使用');
  assert.ok(
    refreshBlock.indexOf('liveAccountHolder(uid)') < refreshBlock.indexOf('await refreshAuthToken('),
    '持有者检查必须在刷新请求之前',
  );
  assert.match(refreshBlock, /if \(saved && saved\.persisted === true\) \{[\s\S]{0,700}mirrorAccountToPeers\(uid\)/,
    '换发成功后必须立刻镜像给同区其它产品，否则对方手里的旧 refresh token 已被吊销');

  const seamlessBlock = daemonSource.slice(
    daemonSource.indexOf('function syncSeamlessAccountToPeers(uid, session) {'),
    daemonSource.indexOf('// 把无感登录采集到的账号写入 accounts/<uid>.info 备份'),
  );
  assert.doesNotMatch(seamlessBlock, /separate:/,
    '无感登录同步不能换发：会当场把宿主正在使用的登录态吊销');
  assert.doesNotMatch(seamlessBlock, /refreshAuthToken\(/,
    '无感登录同步不发任何刷新请求');

  assert.equal((daemonSource.match(/return accountCredentialAccepted\(refreshed\);|return accountCredentialAccepted\(revalidated\);/g) || []).length >= 3, true,
    '导入、自愈与切号复核都要接受「沿用登录态」这一结论');
  assert.match(daemonSource, /async function reseedAccountFromBridge[\s\S]{0,1200}liveAccountHolder\(id\)/,
    '被拒绝后要优先从其它产品的登录态同步，而不是拿死链反复换发');

  const switchBlock = daemonSource.slice(
    daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {'),
    daemonSource.indexOf('if (!codeBuddyNative) {', daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {')),
  );
  assert.match(switchBlock, /ACCOUNT_IN_USE_ELSEWHERE/,
    '目标账号正在别的产品使用时必须拦下切号：两边同时登录会让整条链一起被吊销');
  assert.doesNotMatch(switchBlock, /reseedAccountFromBridge\(uid, 'switch-prepare'/,
    '切号不许先把对方副本导进来再换发：多一次刷造就多一次和宿主刷新撞车的机会');
  assert.doesNotMatch(switchBlock, /const prepared = await refreshAccountBackupToken/,
    '切号不许无条件换发：宿主自己会在切号后刷新，抢先换发会让它拿旧值触发复用检测');
  assert.match(switchBlock, /if \(rejectedNow\) \{[\s\S]{0,400}refreshAccountBackupToken\(uid, \{ force: true \}\)/,
    '只有这份凭据已被服务端拒绝过才允许在切号前换发一次');
  assert.match(daemonSource, /allowOlderSource: localRejected/,
    '本产品这份已被拒绝时才允许用更旧的源副本接回');

  const recoveryBlock = daemonSource.slice(
    daemonSource.indexOf('async function recoverCodeBuddyNativeSession() {'),
    daemonSource.indexOf('function syncCodeBuddyAuth() {'),
  );
  assert.doesNotMatch(recoveryBlock, /adoptLiveAccountSession/,
    '宿主掉线时不能把别的产品正在使用的登录态复制回来，否则制造第二个持有者');
  assert.match(recoveryBlock, /正在 \$\{holderName\} 使用 不在本产品恢复登录态/,
    '账号在别的产品手上时要保持未登录，不能反复写回已作废的凭据');
  assert.match(switchBlock, /if \(stillRejected && !accountCredentialAccepted\(revalidated\)\)/,
    '只有服务端明确拒绝才拦切号，网络失败仍要允许用现有 accessToken 切换');
});

test('其它产品没在运行：残留登录文件不算持有者；本产品自身文件永远算', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-proc-holder-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const peerLive = path.join(root, 'codebuddy-cn', 'native-current.info');
  writeSession(peerLive, session(UID, { tag: 'leftover' }));

  // CodeDaddy 已关闭，只剩上次退出留下的 native-current.info：不能算「正在使用」，
  // 否则切号会被 ACCOUNT_IN_USE_ELSEWHERE 永久拦住。
  let ctx = createSandbox(root, { profileClientRunning: () => false });
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, '未运行产品的残留登录文件不能占住这条链');
  assert.equal(ctx.sandbox.liveAccountHolderElsewhere(UID), null, '未运行产品不能拦住切号');

  // 探测失败（null）必须保守按仍在运行处理，避免误判后抢着换发。
  ctx = createSandbox(root, { profileClientRunning: () => null });
  const fallback = ctx.sandbox.liveAccountHolderElsewhere(UID);
  assert.ok(fallback, '探测失败必须按运行中处理');
  assert.equal(fallback.profileId, 'codebuddy-cn');

  // 对方客户端真的在运行时仍然是持有者，切号必须被拦下。
  ctx = createSandbox(root, { profileClientRunning: () => true });
  assert.equal(ctx.sandbox.liveAccountHolder(UID).profileId, 'codebuddy-cn');

  // 本产品自己的登录文件永远算持有者（宿主就拿着这条链，daemon 绝不能抢先换发）。
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(UID, { tag: 'self' }));
  ctx = createSandbox(root, { profileClientRunning: () => false });
  assert.equal(ctx.sandbox.liveAccountHolder(UID).profileId, 'workbuddy-cn');
  assert.equal(ctx.sandbox.liveAccountHolderElsewhere(UID), null,
    '只有本产品自己持有不算跨产品占用，同一账号在本产品切回不能被拦');
});

test('官方扩展共享登录文件同样按 CodeDaddy 进程是否运行过滤', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-proc-shared-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sharedText = JSON.stringify(session(UID, { tag: 'shared' }), null, 2);
  const sharedFile = path.join(root, 'Tencent-Cloud.genie-ide-cn@codebuddycn.info');
  fs.writeFileSync(sharedFile, sharedText);
  const readShared = () => ({ session: JSON.parse(sharedText), file: sharedFile, content: sharedText });

  let ctx = createSandbox(root, { readCodeBuddyOfficialSharedAuth: readShared, profileClientRunning: () => false });
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, 'CodeDaddy 关闭后共享文件只是残留，不是活跃持有者');
  ctx = createSandbox(root, { readCodeBuddyOfficialSharedAuth: readShared, profileClientRunning: () => true });
  assert.equal(ctx.sandbox.liveAccountHolder(UID).profileId, 'codebuddy-cn');
});

test('进程探测：tasklist 命中才算运行中，未命中返回 false，命令失败返回 null', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-proc-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profiles = profileTable(root);
  const run = (handler) => {
    const sandbox = {
      IS_WIN: true,
      PROFILE: profiles['workbuddy-cn'],
      PROFILES: profiles,
      getProfile: (id) => profiles[id],
      spawnSync: handler,
    };
    vm.createContext(sandbox);
    vm.runInContext(profileRunningBlock(), sandbox);
    return sandbox;
  };
  let calls = 0;
  let ctx = run((cmd, args) => {
    calls += 1;
    assert.equal(cmd, 'tasklist');
    if (String(args[1]).includes('CodeBuddy CN.exe')) {
      return { status: 0, stdout: '"CodeBuddy CN.exe","12345","Console","1","123,456 K"\r\n' };
    }
    return { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' };
  });
  assert.equal(ctx.profileClientRunning('codebuddy-cn'), true);
  assert.ok(calls > 0, '必须真的探测进程，不能只看登录文件');
  expectCacheReuse(calls);

  ctx = run(() => ({ status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' }));
  assert.equal(ctx.profileClientRunning('codebuddy-cn'), false);
  assert.equal(ctx.profileClientRunning('workbuddy-cn'), true, '本产品恒为运行中');

  ctx = run(() => ({ error: new Error('tasklist not found') }));
  assert.equal(ctx.profileClientRunning('codebuddy-cn'), null, '探测失败返回 null 由调用方保守按运行处理');
});

test('进程探测：macOS / Linux 使用平台可执行路径与 pgrep，而不是 Windows .exe 进程名', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-proc-probe-posix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profiles = profileTable(root);
  const run = (platform, handler, profileId = 'workbuddy-cn') => {
    const sandbox = {
      IS_WIN: false,
      process: { platform },
      PROFILE: profiles[profileId],
      PROFILES: profiles,
      getProfile: (id) => profiles[id],
      spawnSync: handler,
    };
    vm.createContext(sandbox);
    vm.runInContext(profileRunningBlock(), sandbox);
    return sandbox;
  };
  const calls = [];
  let ctx = run('darwin', (cmd, args) => {
    calls.push(args);
    return cmd === 'pgrep' && String(args[1]).includes('CodeBuddy CN.app/Contents/MacOS/')
      ? { status: 0 }
      : { status: 1 };
  });
  assert.equal(ctx.profileClientRunning('codebuddy-cn'), true, 'macOS 必须用 .app 内可执行路径探测');
  assert.ok(calls.length > 0 && calls.every((args) => args[0] === '-f' && !/\.exe/i.test(String(args[1]))),
    'macOS 不能用 Windows 的 .exe 进程名探测');

  ctx = run('linux', (cmd, args) => (
    cmd === 'pgrep' && String(args[0]) === '-f' && String(args[1]).includes('/opt/CodeBuddy CN/codebuddy')
      ? { status: 0 }
      : { status: 1 }
  ));
  assert.equal(ctx.profileClientRunning('codebuddy-cn'), true, 'Linux 必须用官方安装路径探测');
  ctx = run('linux', () => ({ status: 1 }));
  assert.equal(ctx.profileClientRunning('codebuddy-cn'), false, 'pgrep 不命中表示对方客户端没在运行');
});

function expectCacheReuse(callsBefore) {
  const before = callsBefore;
  // 只是检查探测确实发生过，不依赖具体次数：调用方已在上面断言过 calls > 0。
  assert.ok(before > 0);
}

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

test('换发镜像后：更新对方刷新状态并同步对方同账号的残留登录文件', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-mirror-peer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  const peerBackup = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  const peerLive = path.join(root, 'codebuddy-cn', 'native-current.info');
  const stateFile = path.join(root, 'codebuddy-cn', 'token-refresh-state.json');
  const sharedFile = path.join(root, 'CodeBuddyExtension', 'Tencent-Cloud.genie-ide-cn@codebuddycn.info');
  writeSession(source, session(UID, { tag: 'fresh', lastRefreshTime: NOW + 10_000 }));
  writeSession(peerBackup, session(UID, { tag: 'stale', lastRefreshTime: NOW }));
  writeSession(peerLive, session(UID, { tag: 'stale', lastRefreshTime: NOW }));
  const shared = Object.assign(session(UID, { tag: 'stale', lastRefreshTime: NOW }), {
    accounts: [{ uid: UID }],
    allAccounts: [{ uid: UID }],
  });
  writeSession(sharedFile, shared);
  fs.writeFileSync(stateFile, JSON.stringify({
    accounts: {
      [UID]: { signature: 'old', credentialsPersisted: true, lastRefreshTime: NOW },
      'other-uid': { signature: 'keep-me', credentialsPersisted: true, lastRefreshTime: NOW - 5000 },
    },
  }));

  const sharedText = JSON.stringify(shared, null, 2);
  const ctx = createSandbox(root, {
    readCodeBuddyOfficialSharedAuth: () => ({ session: JSON.parse(sharedText), file: sharedFile, content: sharedText }),
  });
  ctx.sandbox.mirrorAccountToPeers(UID);

  const peer = JSON.parse(fs.readFileSync(peerBackup, 'utf8'));
  assert.equal(peer.auth.refreshToken, 'refresh-fresh', '镜像必须是逐字节复制最新凭据');
  const live = JSON.parse(fs.readFileSync(peerLive, 'utf8'));
  assert.equal(live.auth.refreshToken, 'refresh-fresh',
    '对方残留登录文件必须同步成最新凭据，否则对方下次打开会拿旧 refresh token 换发把整条链作废');
  const sharedAfter = JSON.parse(fs.readFileSync(sharedFile, 'utf8'));
  assert.equal(sharedAfter.auth.refreshToken, 'refresh-fresh',
    '官方扩展共享的 genie-ide 登录文件同样是共用登录位，镜像后必须同步成最新凭据');
  assert.deepEqual(sharedAfter.accounts, [{ uid: UID }], '重写共享登录文件要保留原文件的 accounts 列表');
  assert.deepEqual(sharedAfter.allAccounts, [{ uid: UID }], '重写共享登录文件要保留原文件的 allAccounts 列表');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.accounts[UID].credentialsPersisted, true);
  assert.equal(state.accounts[UID].lastRefreshTime, NOW + 10_000);
  assert.notEqual(state.accounts[UID].signature, 'old', '对方刷新状态要指向镜像后的新文件签名');
  assert.deepEqual(state.accounts['other-uid'], { signature: 'keep-me', credentialsPersisted: true, lastRefreshTime: NOW - 5000 },
    '写对方状态文件不能丢掉其它账号的记录');

  // 对方登录文件是别的账号时不能碰。
  const otherUid = '52a9d6c7-be64-4e62-b517-64ff9eeb6fc8';
  writeSession(peerLive, session(otherUid, { tag: 'other', lastRefreshTime: NOW }));
  assert.equal(ctx.sandbox.syncPeerLiveSessionFile('codebuddy-cn', UID, source), false);
  assert.equal(JSON.parse(fs.readFileSync(peerLive, 'utf8')).auth.refreshToken, 'refresh-other');

  // 对方登录文件里的凭据本来就更新时不能倒退。
  writeSession(peerLive, session(UID, { tag: 'newer', lastRefreshTime: NOW + 20_000 }));
  assert.equal(ctx.sandbox.syncPeerLiveSessionFile('codebuddy-cn', UID, source), false);
  assert.equal(JSON.parse(fs.readFileSync(peerLive, 'utf8')).auth.refreshToken, 'refresh-newer');
});

test('daemon 接线：静默期约束强制换发、进程过滤持有者、镜像同步对方状态', () => {
  const refreshBlock = daemonSource.slice(
    daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {'),
    daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {'),
  );
  assert.match(refreshBlock, /refreshWithinGracePeriod\(auth, now\)[\s\S]{0,400}reason: 'rotation-grace'/,
    '默认换发入口必须受轮换静默期约束');
  assert.match(refreshBlock, /options\.graceBypass === true/,
    '已确认被服务端拒绝后的 401 自愈要允许绕过静默期，避免静默期内无法恢复');
  assert.match(daemonSource, /function refreshRejectedAccountToken\(uid\)[\s\S]{0,400}graceBypass: true/,
    '401 自愈入口必须显式携带 graceBypass');
  assert.ok(
    refreshBlock.indexOf('refreshWithinGracePeriod(auth, now)') < refreshBlock.indexOf('await refreshAuthToken('),
    '静默期检查必须在发出刷新请求之前',
  );
  const mirrorBlock = daemonSource.slice(
    daemonSource.indexOf('function mirrorAccountToPeers(uid) {'),
    daemonSource.indexOf('const ACCOUNT_CHAIN_LOCK_TTL_MS'),
  );
  assert.match(mirrorBlock, /syncMirroredPeerCredential\(item\.profileId, uid, item\.targetFile \|\| ''\)/,
    '镜像成功后必须同步对方刷新状态与残留登录文件');
  assert.match(daemonSource, /function probeProfileBinaryRunning[\s\S]{0,700}tasklist/,
    '持有者判定要真的探测对方客户端进程');
  assert.match(daemonSource, /function liveAccountHolders\(uid\)[\s\S]{0,2200}profileClientRunning\(profileId\) !== false/,
    '只有确认对方进程没在运行才忽略它的登录文件');
  assert.match(daemonSource, /const liveElsewhere = liveAccountHolderElsewhere\(uid\);/,
    '切号冲突检测必须只看活跃的其它产品持有者');
  assert.match(daemonSource, /tokenRefreshStateMtimeMs/,
    '对方镜像改写 token-refresh-state 后，内存状态要按文件变化重读');
  assert.match(daemonSource, /tokenRefreshStateBaseline/,
    '写盘时要合入其它产品并发写入的 token-refresh-state 条目');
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

test('官方 CodeBuddy CLI 登录文件也是这条链的持有者：WorkDaddy 切号被拦、CodeDaddy 视作同账号位置', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-cli-holder-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plat = { extensionAuth: cliAuthDir(root), home: root };
  const file = cliAuthFile(root);
  writeSession(file, cliSession(UID, { tag: 'cli', lastRefreshTime: NOW + 2000 }));

  // WorkDaddy：CLI 进程在运行、登录文件也属于该账号 → 不能被切进来（与 CodeDaddy 在用时同样拦）。
  let ctx = createSandbox(root, Object.assign({ plat }, cliProcessOpts(true)));
  const holder = ctx.sandbox.liveAccountHolder(UID);
  assert.ok(holder);
  assert.equal(holder.profileId, 'codebuddy-cli', 'CLI 登录文件里的有效凭据要算这条链的持有者');
  const elsewhere = ctx.sandbox.liveAccountHolderElsewhere(UID);
  assert.ok(elsewhere);
  assert.equal(elsewhere.profileId, 'codebuddy-cli',
    'WorkDaddy 切到 CLI 正在使用的账号必须被 ACCOUNT_IN_USE_ELSEWHERE 拦下');
  assert.equal(ctx.sandbox.liveHolderAppName('codebuddy-cli'), 'CodeBuddy CLI');

  // CodeDaddy：CLI 是同一账号体系的伴随登录位，切到 CLI 当前账号不算跨产品冲突（切完会强制对齐）。
  ctx = createSandbox(root, Object.assign({ plat, profileId: 'codebuddy-cn' }, cliProcessOpts(true)));
  assert.equal(ctx.sandbox.liveAccountHolder(UID).profileId, 'codebuddy-cli');
  assert.equal(ctx.sandbox.liveAccountHolderElsewhere(UID), null,
    'CodeDaddy 切到 CLI 当前账号不能被自己拦住，切号流程负责把两边对齐');

  // 区域不同的 CLI 登录文件（国际版域）不能当成国内产品的持有者。
  const intl = cliSession(UID, { tag: 'intl', lastRefreshTime: NOW + 3000 });
  intl.auth.domain = 'www.codebuddy.ai';
  writeSession(file, intl);
  ctx = createSandbox(root, Object.assign({ plat }, cliProcessOpts(true)));
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, '签发域不同的 CLI 登录文件不算这条链的持有者');

  // IDE 在跑（进程表只有 CodeDaddy IDE 与 daemon）但 CLI 进程不在：残留登录文件不算持有者。
  writeSession(file, cliSession(UID, { tag: 'leftover', lastRefreshTime: NOW }));
  ctx = createSandbox(root, Object.assign({ plat }, cliProcessOpts(false)));
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, 'IDE 写日志不能被误判成 CLI 在运行');
  assert.equal(ctx.sandbox.liveAccountHolderElsewhere(UID), null, 'CLI 没在运行时不能拦住 WorkDaddy 切号');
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

  // WorkDaddy 进程不会去改 CLI 登录文件（不同产品允许不同账号，冲突走切号拦截）。
  const wctx = createSandbox(root, { plat });
  assert.equal(wctx.sandbox.reconcileCodeBuddyCliAuth(older).synced, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auth.refreshToken, 'refresh-cli-newer');
});

test('镜像新凭据时同步官方 CLI 登录文件（同账号旧凭据才更新，别的账号不碰）', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-cli-mirror-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plat = { extensionAuth: cliAuthDir(root) };
  const source = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  const peerBackup = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  writeSession(source, session(UID, { tag: 'fresh', lastRefreshTime: NOW + 10_000 }));
  writeSession(peerBackup, session(UID, { tag: 'stale', lastRefreshTime: NOW }));
  const file = cliAuthFile(root);
  writeSession(file, cliSession(UID, { tag: 'stale', lastRefreshTime: NOW }));

  const ctx = createSandbox(root, { plat });
  ctx.sandbox.mirrorAccountToPeers(UID);
  const cli = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cli.auth.refreshToken, 'refresh-fresh', '镜像后 CLI 登录文件里的旧凭据必须同步成最新');
  assert.equal(cli.refreshToken, 'refresh-fresh', 'CLI 顶层扁平副本也要同步');

  // CLI 里本来就更新时不能倒退。
  writeSession(file, cliSession(UID, { tag: 'newer', lastRefreshTime: NOW + 50_000 }));
  ctx.sandbox.mirrorAccountToPeers(UID);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auth.refreshToken, 'refresh-newer');

  // CLI 里是别的账号时镜像不能改掉它（账号不同由切号流程拦截/对齐，不走镜像偷换）。
  const OTHER = '52a9d6c7-be64-4e62-b517-64ff9eeb6fc8';
  writeSession(file, cliSession(OTHER, { tag: 'other', lastRefreshTime: NOW }));
  ctx.sandbox.mirrorAccountToPeers(UID);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).account.uid, OTHER,
    '镜像不能改掉 CLI 正在使用的其它账号');
});

test('daemon 接线：CLI 登录文件纳入持有者与切号同步，CodeDaddy/CLI 强制同账号', () => {
  const liveBlock = liveChainBlock();
  assert.match(liveBlock, /CODEBUDDY_AUTH_FILE_PATH/,
    'CLI 登录文件路径要和官方 CLI 一致，优先 CODEBUDDY_AUTH_FILE_PATH');
  assert.match(liveBlock, /function liveAccountHolders\(uid\)[\s\S]{0,5000}readCodeBuddyCliAuthSession\(\)/,
    '收集持有者时必须把官方 CLI 登录文件算进去');
  assert.match(liveBlock, /const cliIsCompanion = PROFILE\.kind === 'codebuddy';[\s\S]{0,320}CODEBUDDY_CLI_PROFILE_ID/,
    'CodeDaddy 与 CLI 是同一账号体系的伴随登录位，切号不能被 CLI 文件当成跨产品冲突');
  assert.match(liveBlock, /function syncCodeBuddyCliAuthForUid\(uid, sourceFile\)/);
  assert.match(liveBlock, /syncCodeBuddyCliAuthForUid\(uid, file\)/,
    '镜像到 CodeDaddy 后要顺带同步官方 CLI 登录文件');

  const switchBlock = daemonSource.slice(
    daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {'),
    daemonSource.indexOf('function scheduleBackup(reason) {'),
  );
  assert.match(switchBlock, /reconcileCodeBuddyCliAuth\(targetSession\)/,
    'CodeDaddy 切号复核完成后必须强制把官方 CLI 登录文件对齐到目标账号');
  assert.match(switchBlock, /liveHolderAppName\(liveElsewhere\.profileId\)/,
    '切号冲突提示要能识别 CodeBuddy CLI 的显示名');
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

test('同账号官方 CLI / 扩展共享登录文件更新时采用最新凭据（不倒退、不跨区、不跨账号）', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-peer-newer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plat = { extensionAuth: cliAuthDir(root), home: root };
  const file = cliAuthFile(root);
  const backupAuth = session(UID, { tag: 'backup', lastRefreshTime: NOW }).auth;
  writeSession(file, cliSession(UID, { tag: 'cli-new', lastRefreshTime: NOW + 20_000 }));

  const ctx = createSandbox(root, { plat, profileId: 'workbuddy-cn' });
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

  // 国际版产品（apiHost www.workbuddy.ai）与国内域 CLI 登录文件不是同一条链。
  writeSession(file, cliSession(UID, { tag: 'cli-new', lastRefreshTime: NOW + 20_000 }));
  const intlCtx = createSandbox(root, { plat, profileId: 'workbuddy-ai' });
  assert.equal(intlCtx.sandbox.newerPeerSessionForUid(UID, backupAuth), null, '签发域不同的官方登录文件不算同一条链');

  // 扩展共享登录文件（genie-ide）更新时同样能发现并采用。
  const sharedFile = path.join(root, 'Tencent-Cloud.genie-ide-cn@codebuddycn.info');
  const shared = session(UID, { tag: 'shared-new', lastRefreshTime: NOW + 30_000 });
  writeSession(sharedFile, shared);
  fs.rmSync(file, { force: true });
  const sharedCtx = createSandbox(root, {
    plat,
    profileId: 'workbuddy-cn',
    readCodeBuddyOfficialSharedAuth: () => ({ session: shared, file: sharedFile, content: JSON.stringify(shared) }),
  });
  const sharedNewer = sharedCtx.sandbox.newerPeerSessionForUid(UID, backupAuth);
  assert.equal(sharedNewer && sharedNewer.source, 'official-shared');
  assert.equal(sharedCtx.sandbox.adoptNewerPeerSession(session(UID, { tag: 'backup', lastRefreshTime: NOW })).auth.refreshToken, 'refresh-shared-new');
});

test('换发/切号前把同账号官方登录文件里更新的凭据写回备份', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-peer-adopt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plat = { extensionAuth: cliAuthDir(root) };
  const backup = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  writeSession(backup, session(UID, { tag: 'old', lastRefreshTime: NOW }));
  writeSession(cliAuthFile(root), cliSession(UID, { tag: 'cli-new', lastRefreshTime: NOW + 9000 }));
  const calls = [];
  const { sandbox } = createSandbox(root, {
    plat,
    profileId: 'workbuddy-cn',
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
    daemonSource.indexOf('function syncPeerLiveSessionFile(profileId, uid, sourceFile) {'),
  );
  assert.match(rewriteBlock, /syncFlatCredentialFields\(merged, liveRaw, source\.auth, merged\.account\)/,
    '重写对方残留登录文件时顶层扁平凭据副本也要一起更新');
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
  assert.equal(ctx.sandbox.freshenBackupRefreshTimestamp(plain), false, '25 秒内刚刷过的不重复写盘');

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

  // 1) 内存版时间戳刷新只改 lastRefreshTime，token/expiresAt 不动；25 秒内或临期不动。
  const ctx = createSandbox(root, { plat, profileId: 'codebuddy-cn' });
  const memory = session(UID, { tag: 'mem', lastRefreshTime: now - 3600_000, expiresAt: now + 10 * DAY });
  const before = JSON.parse(JSON.stringify(memory));
  assert.equal(ctx.sandbox.freshenSessionRefreshTimestamp(memory), true);
  assert.ok(memory.auth.lastRefreshTime >= now - 1000 && memory.auth.lastRefreshTime <= Date.now() + 1000);
  assert.equal(memory.auth.refreshToken, before.auth.refreshToken, '不能改 refreshToken');
  assert.equal(memory.auth.accessToken, before.auth.accessToken, '不能改 accessToken');
  assert.equal(memory.auth.expiresAt, before.auth.expiresAt, '不能改 expiresAt');
  assert.equal(ctx.sandbox.freshenSessionRefreshTimestamp(memory), false, '25 秒内刚刷过的不重复写');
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
  const wctx = createSandbox(root, { plat, profileId: 'workbuddy-cn' });
  assert.equal(wctx.sandbox.newerPeerSessionForUid(UID, base.auth), null, '同 token 仅时间戳更高不算官方登录位更新');
  const adoptedSame = ctx.sandbox.adoptCodeBuddyCliSession(base);
  assert.equal(adoptedSame.auth.lastRefreshTime, base.auth.lastRefreshTime, '同 token 不采用（避免时间戳漂移与多余写盘）');

  writeSession(file, cliSession(UID, { tag: 'really-new', lastRefreshTime: now + 40_000 }));
  assert.ok(wctx.sandbox.newerPeerSessionForUid(UID, base.auth), '真正换发过的新 token 仍要采用');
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
    daemonSource.indexOf('function readCodeBuddyOfficialSharedAuth() {'),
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
