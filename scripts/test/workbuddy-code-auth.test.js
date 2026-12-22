'use strict';

// WorkBuddy Code（原 CodeBuddy CN / CodeBuddy）升级适配守卫：
//   1. 四个产品名仍然只有 profiles.js 一处事实源，包名与实际安装目录/可执行文件名不随品牌变更；
//   2. 新版刷新接口要求带 X-Auth-Refresh-Source 与 X-Domain；
//   3. 新版 IDE UA（CodeBuddyCN/1.122.1 … codebuddy/5.1.0 WorkBuddy/5.1.0）仍能解析客户端版本；
//   4. 新版扩展共享登录文件 Tencent-Cloud.genie-ide-*.info 可作为原生服务读空时的只读兜底。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { PROFILES, PACKAGE_NAMES, BUILD_PRODUCTS } = require('../profiles.js');
const { refreshAuthToken } = require('../token-refresh.js');

const scriptsDir = path.join(__dirname, '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

test('官方更名只改宿主显示名，产品包名与安装目录保持不变', () => {
  assert.equal(PROFILES['codebuddy-cn'].name, 'WorkBuddy Code CN');
  assert.equal(PROFILES['codebuddy-intl'].name, 'WorkBuddy Code');
  assert.equal(PROFILES['codebuddy-cn'].capabilities.clientName, 'WorkBuddy Code CN');
  assert.equal(PROFILES['codebuddy-intl'].capabilities.clientName, 'WorkBuddy Code');
  assert.equal(PROFILES['codebuddy-cn'].appName, 'CodeDaddy CN');
  assert.equal(PROFILES['codebuddy-intl'].appName, 'CodeDaddy');
  assert.deepEqual(PACKAGE_NAMES, {
    'workbuddy-cn': 'workdaddy-cn',
    'workbuddy-ai': 'workdaddy-ai',
    'codebuddy-cn': 'codedaddy-cn',
    'codebuddy-intl': 'codedaddy-ai',
  });
  assert.deepEqual(PROFILES['codebuddy-cn'].binaryNames, ['CodeBuddy CN.exe', 'CodeBuddy.exe']);
  assert.deepEqual(PROFILES['codebuddy-intl'].binaryNames, ['CodeBuddy.exe']);
  assert.ok(PROFILES['codebuddy-cn'].appPath.includes('CodeBuddy'));
  assert.ok(PROFILES['codebuddy-intl'].appPath.includes('CodeBuddy'));
  assert.ok(BUILD_PRODUCTS['codebuddy-cn']);
  assert.deepEqual(PROFILES['codebuddy-cn'].targetHints.includes('workbuddy code cn'), true);
  assert.deepEqual(PROFILES['codebuddy-intl'].targetHints.includes('workbuddy code'), true);
});

test('WorkDaddy 国内版无感登录与换发走官方 workbuddy.cn 登录域', () => {
  const cn = PROFILES['workbuddy-cn'];
  assert.equal(cn.authApiHost, 'https://www.workbuddy.cn', '无感登录认证接口必须发往 workbuddy.cn');
  assert.equal(cn.tokenRefreshApiHost, 'https://www.workbuddy.cn', 'token 换发必须发往 workbuddy.cn');
  assert.equal(cn.apiHost, 'https://www.codebuddy.cn', '计费与成长接口仍走原 host');
  assert.equal(PROFILES['workbuddy-ai'].tokenRefreshApiHost, undefined, '国际版仍走 workbuddy.ai');
  assert.ok(
    daemonSource.indexOf("const WB_API_ENDPOINT = PROFILE.authApiHost || PROFILE.apiHost") > 0,
    '无感登录端点必须优先使用 authApiHost',
  );
  assert.match(
    daemonSource,
    /refreshAuthToken\(auth, \{\s*apiHost: PROFILE\.tokenRefreshApiHost \|\| PROFILE\.apiHost/,
    'token 换发必须优先使用 tokenRefreshApiHost',
  );
});

test('新版刷新请求带来源与域标识，域缺省时由 apiHost 推导', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { accessToken: 'access-new', refreshToken: 'refresh-new', expiresAt: Date.now() + 86400000 } }),
    };
  };
  const result = await refreshAuthToken({
    accessToken: 'access-old',
    refreshToken: 'refresh-old',
    domain: 'www.codebuddy.cn',
  }, { apiHost: 'https://www.codebuddy.cn', fetchImpl, userAgent: 'WorkDaddy/5.2.0.14', now: 1_800_000_000_000 });
  assert.equal(result.ok, true);
  assert.equal(result.auth.accessToken, 'access-new');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v2\/plugin\/auth\/token\/refresh$/);
  assert.equal(calls[0].options.headers['X-Refresh-Token'], 'refresh-old');
  assert.equal(calls[0].options.headers.authorization, 'Bearer access-old');
  assert.equal(calls[0].options.headers['X-Auth-Refresh-Source'], 'plugin');
  assert.equal(calls[0].options.headers['X-Domain'], 'www.codebuddy.cn');
  assert.equal(calls[0].options.headers['user-agent'], 'WorkDaddy/5.2.0.14');

  const fallback = await refreshAuthToken({ accessToken: 'a', refreshToken: 'r' }, {
    apiHost: 'https://www.codebuddy.ai/', fetchImpl, refreshSource: 'ide-main',
  });
  assert.equal(fallback.ok, true);
  assert.equal(calls[1].options.headers['X-Auth-Refresh-Source'], 'ide-main');
  assert.equal(calls[1].options.headers['X-Domain'], 'www.codebuddy.ai');
});

test('刷新请求自带超时：挂起的网络请求被中止，不会拖过跨进程换发锁 TTL', async () => {
  const fetchImpl = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      const error = new Error('This operation was aborted');
      error.name = 'AbortError';
      reject(error);
    });
  });
  const result = await refreshAuthToken({ accessToken: 'a', refreshToken: 'r' }, {
    apiHost: 'https://www.workbuddy.cn',
    fetchImpl,
    timeoutMs: 30,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, '刷新请求超时');
});

test('新版 IDE UA 仍能解析客户端版本', () => {
  const start = injectSource.indexOf('  function wbsClientVersion(userAgent) {');
  const end = injectSource.indexOf('  var WBS_LANGUAGE =', start);
  assert.ok(start > 0 && end > start, '找不到 wbsClientVersion');
  const sandbox = { CAPS: { clientName: 'WorkBuddy Code CN' }, WBS_PROFILE_IS_AI: false, String };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.version = wbsClientVersion;', sandbox);
  assert.equal(sandbox.version('Mozilla/5.0 (Windows NT 10.0) CodeBuddyCN/1.122.1 Electron/37 codebuddy/5.1.0 WorkBuddy/5.1.0'), '1.122.1');
  assert.equal(sandbox.version('Mozilla/5.0 CodeBuddy CN/1.2.23 Chrome/130'), '1.2.23');
  assert.equal(sandbox.version('Mozilla/5.0 WorkBuddy AI/1.5.0'), '1.5.0');
  assert.equal(sandbox.version('Mozilla/5.0 WorkBuddy/1.2.23'), '1.2.23');
  assert.equal(sandbox.version('Mozilla/5.0 Chrome/151.0.0.0'), '');
});

test('新版扩展共享登录文件按区域域名兜底读取', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-shared-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const start = daemonSource.indexOf('function readCodeBuddyOfficialSharedAuth(');
  const end = daemonSource.indexOf('/* [cli-offline-switch] begin', start);
  assert.ok(start > 0 && end > start, '找不到官方共享登录文件读取函数');
  const session = (uid, domain) => JSON.stringify({ account: { uid }, auth: { accessToken: 'tok', refreshToken: 'ref', domain } });
  fs.writeFileSync(path.join(root, 'Tencent-Cloud.genie-ide-cn@codebuddycn.info'), session('uid-live', 'www.codebuddy.cn'));
  fs.writeFileSync(path.join(root, 'Tencent-Cloud.genie-ide-intl@codebuddyai.info'), session('uid-other', 'www.codebuddy.ai'));
  const sandbox = {
    fs, path, URL,
    plat: { extensionAuth: root },
    PROFILE: { apiHost: 'https://www.codebuddy.cn' },
    codeBuddyNative: {},
    parseAuthJson: (value) => !!(value && value.account && value.auth && value.auth.accessToken),
    accountIdentity: (account) => String((account && account.uid) || ''),
    wdCompatAuthToken: (auth) => String((auth && (auth.accessToken || auth.access_token)) || ''),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + '\nthis.readOfficial = readCodeBuddyOfficialSharedSession; this.readSharedAuth = readCodeBuddyOfficialSharedAuth;', sandbox);
  const found = sandbox.readOfficial();
  assert.equal(found.account.uid, 'uid-live');
  const detailed = sandbox.readSharedAuth();
  assert.equal(detailed.session.account.uid, 'uid-live');
  assert.equal(detailed.content, fs.readFileSync(detailed.file, 'utf8'), '读取函数必须同时返回原文，供持有者同步复用');
  assert.match(daemonSource, /session = readCodeBuddyOfficialSharedSession\(\)/, '原生服务读空时必须走官方共享文件兜底');
});
