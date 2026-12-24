'use strict';

// 无感登录只写入本产品账号池，不复制到其它产品、不换发；面板不自动切号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const UID = 'aaaa1111-2222-3333-4444-555566667777';
const NOW = 1_800_000_000_000;

function loadSeamlessSandbox(root) {
  const start = daemonSource.indexOf('function normTs(v) {');
  const end = daemonSource.indexOf('// 轮询一次授权结果：未完成返回 {done:false}；完成则入库并返回账号信息');
  assert.ok(start > 0 && end > start, '无感登录入库代码块必须可定位');
  const localDir = path.join(root, 'workbuddy-cn');
  const profile = { id: 'workbuddy-cn', region: 'cn', appName: 'WorkDaddy', apiHost: 'https://www.codebuddy.cn' };
  const logs = [];
  const refreshCalls = [];
  const sandbox = {
    fs, path, PROFILE: profile, DATA_DIR: localDir, WB_API_ENDPOINT: 'https://www.codebuddy.cn',
    accountIdentity: (value) => String((value && value.uid) || ''),
    backupPath: (dir, uid) => path.join(dir, 'accounts', uid + '.info'),
    ensureDirs: (dir) => fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true }),
    migrateAccountIdentities: () => {}, updateMeta: () => {}, currentAuthFile: () => null,
    refreshAuthToken: async () => { refreshCalls.push(1); return null; },
    log: (line) => logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return { sandbox, logs, refreshCalls, localDir };
}

test('daemon 无感登录入库：只写本产品账号池，不复制也不换发', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-seamless-daemon-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctx = loadSeamlessSandbox(root);
  const tokenData = {
    accessToken: 'fresh-login-access-token-1234567890', refreshToken: 'fresh-login-refresh-token-1234567890',
    expiresAt: NOW + 28 * 24 * 3600 * 1000, refreshExpiresAt: NOW + 29 * 24 * 3600 * 1000,
    domain: 'www.codebuddy.cn', sessionState: 'state-1',
  };
  const accData = { uid: UID, nickname: '新登录号', phoneNumber: '138****0000', uin: '123456789', type: 'personal' };
  const saved = ctx.sandbox.saveSeamlessAccount(tokenData, accData);
  assert.equal(saved.uid, UID);
  assert.deepEqual(Object.keys(saved).sort(), ['email', 'nickname', 'uid']);
  assert.equal(JSON.stringify(saved).includes('token'), false);
  const localFile = path.join(ctx.localDir, 'accounts', UID + '.info');
  assert.equal(JSON.parse(fs.readFileSync(localFile, 'utf8')).auth.accessToken, 'fresh-login-access-token-1234567890');
  assert.equal(ctx.refreshCalls.length, 0);
  for (const peer of ['codebuddy-cn', 'workbuddy-ai', 'codebuddy-intl']) {
    assert.equal(fs.existsSync(path.join(root, peer, 'accounts', UID + '.info')), false);
  }
});

test('面板：无感登录成功后只刷新账号列表，不自动切换', () => {
  const start = injectSource.indexOf('function startSeamlessLogin(mask, body) {');
  const end = injectSource.indexOf('// ===== 主题系统', start);
  assert.ok(start > 0 && end > start, '无感登录流程必须可定位');
  const body = injectSource.slice(start, end);
  assert.doesNotMatch(body, /\/api\/switch/);
  assert.match(body, /已加入账号列表[\s\S]{0,300}setBuildTimeout\(refresh/);
});

test('凭据入口防线：不重放、不覆盖正在使用的登录位', () => {
  const slice = (from, to) => {
    const start = daemonSource.indexOf(from);
    const end = daemonSource.indexOf(to, start + from.length);
    assert.ok(start >= 0 && end > start, `无法定位代码块: ${from}`);
    return daemonSource.slice(start, end);
  };
  const logout = slice("if (req.method === 'POST' && p === '/api/logout')", "if (req.method === 'POST' && p === '/api/oauth/start')");
  assert.match(logout, /assertAccountSwitchIdle\(\)[\s\S]{0,400}accountTokenRefreshes[\s\S]{0,240}await pending/);
  assert.match(logout, /fs\.unlinkSync\(targetAuthFile\)[\s\S]{0,500}writeLogoutMarkerForAuth\(targetAuthFile, log\)/);
  const switchRoute = slice("p === '/api/switch'", 'const sharedPool =');
  assert.match(switchRoute, /sourceUid && sourceUid === uid[\s\S]{0,260}unchanged: true/, '同账号切号直接返回无操作');
  const del = slice("if (req.method === 'POST' && p === '/api/delete')", "if (req.method === 'POST' && p === '/api/logout')");
  assert.match(del, /String\(active\.uid \|\| ''\) === uid[\s\S]{0,180}ACCOUNT_ACTIVE/, '当前账号不可删除');
  const imp = slice("if (req.method === 'POST' && p === '/api/accounts/import')", '// 清空输入框');
  assert.match(imp, /const holder = liveAccountHolder\(uid\)[\s\S]{0,500}sameSessionCredential\(holder\.session\.auth/, '导入不得覆盖本地持有的不同链');
  const cli = slice("if (req.method === 'POST' && p === '/api/cli/switch')", "if (req.method === 'GET' && p === '/api/accounts')");
  assert.match(cli, /releaseCliSwitch = await assertAccountSwitchIdle\(\)/);
  const restore = slice('async function restoreScheduledScopedAuth() {', 'function enqueueScheduledScopedRun(');
  assert.match(restore, /persistedAccountRejection\(originalUid[\s\S]{0,260}跳过恢复旧登录快照[\s\S]{0,300}restoreAuthSnapshot\(snapshot/, '被吊销原账号不得恢复旧快照');
  assert.match(restore, /releaseRestoreSwitch = await assertAccountSwitchIdle\(\)/);
  assert.match(fs.readFileSync(path.join(scriptsDir, 'lib.js'), 'utf8'), /function parseAuthFile\(file, options = \{\}\) \{[\s\S]{0,300}isLogoutMarkerActive\(file\)[\s\S]{0,80}return null/, '解析登录文件必须尊重 .logged-out 标记');
});
