'use strict';

// 无感登录多产品隔离回归：
//   各产品账号池互相独立，WorkDaddy 与 CodeDaddy 各自登录一次形成独立刷新链。
//   无感登录只写入本产品账号池，绝不复制到其它产品目录、也不发任何刷新请求；
//   面板在无感登录成功后只刷新账号列表，不自动切换到新账号。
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

function profileTable() {
  return {
    'workbuddy-cn': { id: 'workbuddy-cn', region: 'cn', appName: 'WorkDaddy', apiHost: 'https://www.codebuddy.cn' },
    'codebuddy-cn': { id: 'codebuddy-cn', region: 'cn', appName: 'CodeDaddy CN', apiHost: 'https://www.codebuddy.cn' },
    'workbuddy-ai': { id: 'workbuddy-ai', region: 'intl', appName: 'WorkDaddy AI', apiHost: 'https://www.workbuddy.ai' },
    'codebuddy-intl': { id: 'codebuddy-intl', region: 'intl', appName: 'CodeDaddy', apiHost: 'https://www.codebuddy.ai' },
  };
}

function loadSeamlessSandbox(root, refreshImpl) {
  const start = daemonSource.indexOf('function normTs(v) {');
  const end = daemonSource.indexOf('// 轮询一次授权结果：未完成返回 {done:false}；完成则入库并返回账号信息');
  assert.ok(start > 0 && end > start, '无感登录入库代码块必须可定位');
  const block = daemonSource.slice(start, end);
  const localDir = path.join(root, 'workbuddy-cn');
  const profiles = profileTable();
  const logs = [];
  const refreshCalls = [];
  const sandbox = {
    fs,
    path,
    URL,
    Buffer,
    Date,
    Number,
    String,
    Object,
    Array,
    Math,
    JSON,
    Promise,
    PROFILE: profiles['workbuddy-cn'],
    PROFILES: profiles,
    DATA_DIR: localDir,
    DAEMON_VERSION: 'test',
    WB_API_ENDPOINT: 'https://www.codebuddy.cn',
    WB_API_PREFIX: '/v2/plugin',
    OAUTH_TIMEOUT_SECONDS: 600,
    OAUTH_RESULT_RETENTION_SECONDS: 300,
    oauthStates: new Map(),
    accountIdentity: (value) => String((value && value.uid) || ''),
    getProfile: (id) => profiles[id],
    backupPath: (dir, uid) => path.join(dir, 'accounts', uid + '.info'),
    ensureDirs: (dir) => fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true }),
    migrateAccountIdentities: () => {},
    updateMeta: () => {},
    currentAuthFile: () => null,
    wdCompatDecryptAuthJson: (value) => value,
    redactDiagnosticText: (value) => String(value || ''),
    refreshAuthToken: async (auth, options) => {
      refreshCalls.push({ auth, options });
      return refreshImpl(auth, options);
    },
    log: (line) => logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext(block, sandbox);
  return { sandbox, logs, refreshCalls, localDir };
}

test('daemon 无感登录入库：只写本产品账号池，不复制到其它产品也不换发', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-seamless-daemon-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctx = loadSeamlessSandbox(root, async () => {
    throw new Error('无感登录不允许换发凭据');
  });
  const tokenData = {
    accessToken: 'fresh-login-access-token-1234567890',
    refreshToken: 'fresh-login-refresh-token-1234567890',
    expiresAt: NOW + 28 * 24 * 3600 * 1000,
    refreshExpiresAt: NOW + 29 * 24 * 3600 * 1000,
    domain: 'www.codebuddy.cn',
    sessionState: 'state-1',
  };
  const accData = { uid: UID, nickname: '新登录号', phoneNumber: '138****0000', uin: '123456789', type: 'personal' };

  const saved = ctx.sandbox.saveSeamlessAccount(tokenData, accData);
  assert.equal(saved.uid, UID);
  assert.deepEqual(Object.keys(saved).sort(), ['email', 'nickname', 'uid'], '返回给面板的结果不能带出任何 token');
  assert.equal(JSON.stringify(saved).includes('token'), false);

  const localFile = path.join(ctx.localDir, 'accounts', UID + '.info');
  assert.equal(fs.existsSync(localFile), true, '本产品备份必须写入');
  const local = JSON.parse(fs.readFileSync(localFile, 'utf8'));
  assert.equal(local.auth.accessToken, 'fresh-login-access-token-1234567890', '当前产品保留原始登录凭据');
  assert.equal(ctx.refreshCalls.length, 0, '无感登录同步不发任何刷新请求');
  for (const peer of ['codebuddy-cn', 'workbuddy-ai', 'codebuddy-intl']) {
    assert.equal(fs.existsSync(path.join(root, peer, 'accounts', UID + '.info')), false,
      `新账号不能写入其它产品 ${peer} 的账号池`);
  }
  assert.equal(ctx.logs.some((line) => line.includes('无感登录已入库账号')), true);
});

test('面板：无感登录成功后只刷新账号列表，不自动切换到新账号', () => {
  const start = injectSource.indexOf('function startSeamlessLogin(mask, body) {');
  const end = injectSource.indexOf('// ===== 主题系统', start);
  assert.ok(start > 0 && end > start, '无感登录流程必须可定位');
  const body = injectSource.slice(start, end);
  assert.doesNotMatch(body, /\/api\/switch/, '登录新账号后不得自动切换到新账号');
  assert.match(
    body,
    /已加入账号列表[\s\S]{0,300}setBuildTimeout\(refresh/,
    '新账号入库后要提示并刷新账号列表'
  );
});
