'use strict';

// 官方 CodeBuddy CLI 插件守卫：
//   1. 插件清单、目录与 hooks 沙箱约束（hooks 模块只能用 $ host API，不能 import Node 模块）；
//   2. 安装器在隔离 CLI 配置目录写入缓存 / 注册表 / enabledPlugins，且保留其它插件与设置，可完整卸载；
//   3. 桥接脚本的展示格式化、Markdown 表格、账号查询与离线切号后同步 CLI 登录文件；
//   4. 三平台打包脚本都携带插件目录与桥接脚本，且不再包含旧的自建命令行工具。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const scriptsDir = path.join(__dirname, '..');
const rootDir = path.join(scriptsDir, '..');
const pluginDir = path.join(scriptsDir, 'codebuddy-cli-plugin');

const installer = require('../codebuddy-cli-plugin-install.js');
const bridge = require('../codebuddy-cli-bridge.js');
const profiles = require('../profiles.js');

function readPluginJson(relative) {
  return JSON.parse(fs.readFileSync(path.join(pluginDir, relative), 'utf8'));
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });
  return dir;
}

function sampleAccount(overrides = {}) {
  return Object.assign({
    uid: 'u1',
    nickname: '小明',
    phone: '13800000001',
    credits: 15.75,
    creditUnlimited: false,
    creditsStale: false,
    creditSegments: [],
    modelRateLimits: [],
    authRejected: false,
  }, overrides);
}

test('插件清单齐全：package.json / plugin.json / hooks.json 版本一致且指向 hooks/index.js', () => {
  const pkg = readPluginJson('package.json');
  const manifest = readPluginJson('.codebuddy-plugin/plugin.json');
  const hooks = readPluginJson('hooks/hooks.json');
  assert.equal(pkg.name, 'workdaddy');
  assert.equal(pkg.type, 'module');
  assert.ok(pkg.files.includes('.codebuddy-plugin'));
  assert.ok(pkg.files.includes('hooks'));
  assert.equal(manifest.name, 'workdaddy');
  assert.equal(manifest.version, pkg.version);
  assert.ok(typeof manifest.description === 'string' && manifest.description.length > 0);
  assert.deepEqual(hooks.modules, ['./index.js']);
  assert.ok(fs.statSync(path.join(pluginDir, 'hooks', 'index.js')).size > 0);
  assert.equal(profiles.BUILD_PLUGIN_FILES.length, 4);
  for (const file of profiles.BUILD_PLUGIN_FILES) {
    assert.ok(fs.existsSync(path.join(scriptsDir, file)), `缺少插件构建文件 scripts/${file}`);
  }
  const hooksSource = fs.readFileSync(path.join(pluginDir, 'hooks', 'index.js'), 'utf8');
  assert.ok(hooksSource.includes("const PLUGIN_VERSION = '" + pkg.version + "'"), 'hooks 内的版本常量需与清单一致');
});

test('hooks 模块只用 $ host API：不 import Node 内建模块、不依赖 process/Buffer/require', () => {
  const source = fs.readFileSync(path.join(pluginDir, 'hooks', 'index.js'), 'utf8');
  const code = source.split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
    })
    .join('\n');
  assert.doesNotMatch(code, /\brequire\s*\(/, 'hooks 模块不能 require');
  assert.doesNotMatch(code, /(^|\n)\s*import\s+/, 'hooks 模块不能 import 外部模块');
  assert.doesNotMatch(code, /\bfrom\s+['"]/, 'hooks 模块不能从外部模块导入');
  assert.doesNotMatch(code, /(^|[^.\w])process\./, 'hooks 沙箱没有 process 全局对象');
  assert.doesNotMatch(code, /(^|[^.\w])Buffer\./, 'hooks 沙箱没有 Buffer 全局对象');
  assert.doesNotMatch(code, /node:/, 'hooks 模块不能引用 node: 内建模块');
  assert.match(code, /export function register\(on\)/);
  // /check 与 /switch 都注册为原生斜杠命令；/switch 的账号下拉来自 prompt.autocomplete。
  assert.match(code, /\$\.command\.register\(/);
  assert.match(code, /name:\s*'check'/);
  assert.match(code, /name:\s*'switch'/);
  assert.match(code, /on\('command\.run',\s*\{\s*command:\s*'check'\s*\}/);
  assert.match(code, /on\('command\.run',\s*\{\s*command:\s*'switch'\s*\}/);
  assert.match(code, /on\('prompt\.autocomplete'/);
  for (const name of ['limits', 'history', 'wdd']) {
    assert.ok(code.includes("name: '" + name + "'"), `缺少 /${name} 命令定义`);
  }
  for (const name of ['status', 'accounts', 'usage', 'best', 'sync']) {
    assert.equal(code.includes("name: '" + name + "'"), false, `不应再定义 /${name} 命令`);
  }
  // 命令在 session.start 统一注册（/ 补全与 /help 的 commands 标签页显示名称与说明）；
  // 注册失败不再静默：写 $.store.commandRegistration 并在会话里提示。输入框下方常驻命令速查状态行。
  assert.match(code, /const COMMAND_SPECS = \[/);
  assert.match(code, /registerPluginCommands\(\$\)/);
  assert.match(code, /\$\.store\.set\('commandRegistration'/);
  assert.match(code, /WorkDaddy 命令注册失败/);
  assert.match(code, /const COMMAND_HINT = /);
  assert.match(code, /\$\.ui\.status\(/);
  assert.match(code, /on\('command\.run',\s*\{\s*command:\s*'wdd'\s*\}/);
  assert.match(code, /const HELP_TEXT = \[/);
  assert.match(code, /const EXTRA_COMMANDS = \[/);
  assert.match(code, /for \(const command of EXTRA_COMMANDS\)/);
  assert.match(code, /text:\s*'\/switch ' \+ account\.index/);
  assert.match(code, /'--fast'/);
  assert.doesNotMatch(code, /--profile/, 'CLI 插件只支持国内版，不再传 profile 参数');
  // 每日自动签到：定时器延迟触发 + $.store 持久化 + 桥接 check --auto。
  assert.match(code, /\$\.clock\.after\(/);
  assert.match(code, /\$\.store\.get\('autoCheckin'\)/);
  assert.match(code, /\$\.store\.set\('autoCheckin'/);
  assert.match(code, /'check', '--auto'/);
  assert.match(code, /WDD_AUTO_CHECKIN/);
  assert.match(code, /\$\.ui\.toast\(/);
  assert.doesNotMatch(code, /\$\.ui\.ask\(/, '官方 $.ui.ask 会把 label 同时当 description 渲染两遍，不能用');
  assert.match(code, /on\('prompt\.submit'/);
  assert.match(code, /\$\.process\.run\(/);
  assert.match(code, /\$\.fs\.read\(|readPluginConfig/);
  // 插件自动更新：每天一次后台调用桥接 update，状态存 $.store，可被 WDD_AUTO_UPDATE 关闭。
  assert.match(code, /\$\.clock\.after\(/);
  assert.match(code, /\$\.store\.get\('pluginUpdate'\)/);
  assert.match(code, /\$\.store\.set\('pluginUpdate'/);
  assert.match(code, /WDD_AUTO_UPDATE/);
  assert.match(code, /'update'/);
  assert.match(code, /schedulePluginUpdate\(\$\)/);
});

test('安装器：写入隔离配置目录，保留其它插件与设置，可重复安装与卸载', (t) => {
  const dir = tempDir(t, 'wdd-plugin-install-');
  const configDir = path.join(dir, 'cli-config');
  fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
  const originalSettings = {
    theme: 'dark',
    enabledPlugins: { 'other@x': true, 'workdaddy@workdaddy': false },
  };
  const originalRegistry = {
    version: 2,
    plugins: { 'other@x': [{ scope: 'user', installPath: '/tmp/other', version: '0.1.0' }] },
  };
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify(originalSettings, null, 2));
  fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify(originalRegistry, null, 2));

  const result = installer.installPlugin({ configDir, profile: 'codebuddy-cn', node: 'C:/fake/node.exe' });
  assert.equal(result.ok, true);
  assert.equal(result.pluginKey, 'workdaddy@workdaddy');
  assert.ok(fs.existsSync(path.join(result.installPath, 'hooks', 'index.js')));
  assert.ok(fs.existsSync(path.join(result.installPath, '.codebuddy-plugin', 'plugin.json')));
  assert.ok(fs.existsSync(path.join(result.installPath, 'package.json')));
  const bridgeConfig = JSON.parse(fs.readFileSync(path.join(result.installPath, 'bridge-config.json'), 'utf8'));
  assert.equal(bridgeConfig.bridge, path.join(scriptsDir, 'codebuddy-cli-bridge.js'));
  assert.equal(bridgeConfig.node, 'C:/fake/node.exe');
  assert.equal(bridgeConfig.profile, 'codebuddy-cn');

  const settings = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
  assert.equal(settings.theme, 'dark');
  assert.equal(settings.enabledPlugins['other@x'], true);
  assert.equal(settings.enabledPlugins['workdaddy@workdaddy'], true);
  const registry = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'));
  assert.deepEqual(registry.plugins['other@x'], originalRegistry.plugins['other@x']);
  assert.equal(registry.plugins['workdaddy@workdaddy'].length, 1);
  assert.equal(registry.plugins['workdaddy@workdaddy'][0].installPath, result.installPath);
  assert.equal(registry.plugins['workdaddy@workdaddy'][0].scope, 'user');
  assert.ok(fs.existsSync(path.join(configDir, 'settings.json.workdaddy.bak')));
  assert.ok(fs.existsSync(path.join(configDir, 'plugins', 'installed_plugins.json.workdaddy.bak')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json.workdaddy.bak'), 'utf8')), originalSettings);

  // 重复安装（更换 node、关闭自动签到）保留原 installedAt，不重复追加记录。
  const firstInstalledAt = registry.plugins['workdaddy@workdaddy'][0].installedAt;
  const again = installer.installPlugin({ configDir, node: 'D:/node/node.exe', noAutoCheckin: true });
  const registryAgain = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'));
  assert.equal(registryAgain.plugins['workdaddy@workdaddy'].length, 1);
  assert.equal(registryAgain.plugins['workdaddy@workdaddy'][0].installedAt, firstInstalledAt);
  const bridgeAgain = JSON.parse(fs.readFileSync(path.join(again.installPath, 'bridge-config.json'), 'utf8'));
  assert.equal(bridgeAgain.profile, 'codebuddy-cn', 'CLI 插件固定使用国内版');
  assert.equal(bridgeAgain.node, 'D:/node/node.exe');
  assert.equal(bridgeAgain.autoCheckin, false);
  assert.throws(() => installer.installPlugin({ configDir, profile: 'codebuddy-intl' }), /只支持国内版/, '不再支持国际版 CLI');
  const text = installer.formatResultText(again);
  for (const command of ['/check', '/switch', '/limits', '/history', '自动签到']) {
    assert.ok(text.includes(command), `安装完成提示缺少 ${command}`);
  }
  assert.doesNotMatch(text, /\/status|\/accounts|\/usage|\/best|\/sync/);
  assert.doesNotMatch(text, /[↑↓→←✓✕⚠○✅🔄⛔⭐★♥●◆▶◀]/, '安装提示除四芒星积分图标外不添加其它符号');

  const removed = installer.uninstallPlugin({ configDir });
  assert.equal(removed.ok, true);
  assert.equal(removed.removedRegistry, true);
  assert.equal(removed.removedEnabled, true);
  assert.equal(removed.removedCache, true);
  assert.equal(fs.existsSync(path.join(configDir, 'plugins', 'cache', 'workdaddy')), false);
  const settingsAfter = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
  const registryAfter = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'));
  assert.equal(settingsAfter.enabledPlugins['other@x'], true);
  assert.equal(Object.prototype.hasOwnProperty.call(settingsAfter.enabledPlugins, 'workdaddy@workdaddy'), false);
  assert.equal(settingsAfter.theme, 'dark');
  assert.deepEqual(registryAfter.plugins['other@x'], originalRegistry.plugins['other@x']);
  assert.equal(Object.prototype.hasOwnProperty.call(registryAfter.plugins, 'workdaddy@workdaddy'), false);

  const removedAgain = installer.uninstallPlugin({ configDir });
  assert.equal(removedAgain.ok, true);
  assert.equal(removedAgain.removedRegistry, false);
  assert.equal(removedAgain.removedCache, false);
});

test('安装器：配置目录解析、参数校验与 dry-run 不落盘', (t) => {
  const dir = tempDir(t, 'wdd-plugin-dry-');
  assert.equal(installer.resolveConfigDir('E:/x/y', {}), path.resolve('E:/x/y'));
  assert.equal(installer.resolveConfigDir('', { CODEBUDDY_CONFIG_DIR: 'E:/cli/conf' }), path.resolve('E:/cli/conf'));
  assert.equal(installer.resolveConfigDir('', {}), path.join(os.homedir(), '.codebuddy'));
  const dry = installer.installPlugin({ configDir: dir, profile: 'codebuddy-cn', node: 'C:/node.exe', dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(fs.existsSync(path.join(dir, 'settings.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'plugins')), false);
  assert.throws(() => installer.installPlugin({ configDir: dir, profile: 'workbuddy-cn' }), /只支持国内版/);
  assert.throws(() => installer.installPlugin({ configDir: dir, profile: 'codebuddy-intl' }), /只支持国内版/);
  assert.throws(() => installer.resolveBridgeScript({ bridge: path.join(dir, 'missing-bridge.js') }), /找不到指定的桥接脚本/);
  assert.equal(installer.resolveBridgeScript({ bridge: installer.BRIDGE_SCRIPT }), path.resolve(installer.BRIDGE_SCRIPT));
  const candidates = installer.installedBridgeCandidates({ LOCALAPPDATA: 'C:/Users/demo/AppData/Local', ProgramFiles: 'C:/Program Files' });
  assert.ok(candidates.some((item) => item.includes(path.join('Programs', 'WorkDaddy', 'scripts', 'codebuddy-cli-bridge.js'))));
  assert.ok(candidates.some((item) => item.includes(path.join('Programs', 'CodeDaddy CN', 'scripts', 'codebuddy-cli-bridge.js'))));
  assert.ok(candidates.some((item) => item.includes(path.join('Programs', 'WorkDaddy AI', 'scripts', 'codebuddy-cli-bridge.js'))));
  assert.ok(candidates.some((item) => item.includes(path.join('/opt', 'codedaddy-cn', 'scripts', 'codebuddy-cli-bridge.js'))));
  const portableCandidates = installer.installedBridgeCandidates({ LOCALAPPDATA: 'C:/Users/demo/AppData/Local', ProgramFiles: 'C:/Program Files' }, 'D:/portable/WorkDaddy');
  assert.ok(portableCandidates.some((item) => item === path.join('D:/portable/WorkDaddy', 'scripts', 'codebuddy-cli-bridge.js')), '便携包当前目录优先探测');
  assert.equal(installer.CLI_PROFILE, 'codebuddy-cn');
  const parsed = installer.parseArgs(['--no-auto-checkin', '--bridge', 'C:/x/bridge.js', '--dry-run']);
  assert.equal(parsed.noAutoCheckin, true);
  assert.equal(parsed.bridge, 'C:/x/bridge.js');
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'profile'), false);
  assert.throws(() => installer.parseArgs(['--profile', 'codebuddy-cn']), /未知参数/);
  assert.throws(() => installer.parseArgs(['--unknown-flag']), /未知参数/);

  // 配置文件损坏时直接报错且不覆盖原文件。
  const brokenDir = path.join(dir, 'broken');
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'settings.json'), '{not json');
  assert.throws(() => installer.installPlugin({ configDir: brokenDir, profile: 'codebuddy-cn' }), /不是有效 JSON/);
  assert.equal(fs.readFileSync(path.join(brokenDir, 'settings.json'), 'utf8'), '{not json');

  // 清单版本号会拼进缓存目录：带路径穿越的版本号必须直接拒绝。
  const evilSource = path.join(dir, 'evil-source');
  fs.mkdirSync(path.join(evilSource, '.codebuddy-plugin'), { recursive: true });
  fs.writeFileSync(path.join(evilSource, '.codebuddy-plugin', 'plugin.json'),
    JSON.stringify({ name: 'workdaddy', version: '1.0.0/../../../../escaped' }));
  assert.throws(() => installer.installPlugin({ configDir: path.join(dir, 'evil-config'), sourceDir: evilSource }),
    /版本号无效/);
  assert.equal(fs.existsSync(path.join(dir, 'escaped')), false, '非法版本号不能删除或写入任意目录');
});

test('安装器：自动更新已安装插件（只升不降、保留原桥接配置、未安装不写入）', (t) => {
  const dir = tempDir(t, 'wdd-plugin-auto-install-');
  assert.equal(installer.compareVersions('1.3.10', '1.3.9'), 1);
  assert.equal(installer.compareVersions('1.3.4', '1.3.3'), 1);
  assert.equal(installer.compareVersions('1.3.3', '1.3.3'), 0);
  assert.equal(installer.compareVersions('1.3.3', '1.3.4'), -1);
  assert.equal(installer.compareVersions('v2.0.0', '1.9.9'), 1);
  assert.equal(installer.compareVersions('1.3.4-beta.1', '1.3.4'), -1);

  const emptyDir = path.join(dir, 'empty');
  const notInstalled = installer.autoUpdateInstalledPlugin({ configDir: emptyDir });
  assert.equal(notInstalled.ok, true);
  assert.equal(notInstalled.updated, false);
  assert.equal(notInstalled.reason, 'not-installed');
  assert.equal(fs.existsSync(path.join(emptyDir, 'plugins')), false, '没装过插件不能自动写入');

  const configDir = path.join(dir, 'cli');
  const dataDir = path.join(dir, 'data');
  const installed = installer.installPlugin({
    configDir, profile: 'codebuddy-cn', node: 'C:/node.exe', dataDir, noAutoCheckin: true,
  });
  const registryFile = path.join(configDir, 'plugins', 'installed_plugins.json');
  const writeVersion = (version) => {
    const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    registry.plugins['workdaddy@workdaddy'][0].version = version;
    fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2));
  };
  const currentVersion = installer.readPluginManifest().version;

  const upToDate = installer.autoUpdateInstalledPlugin({ configDir });
  assert.equal(upToDate.updated, false);
  assert.equal(upToDate.reason, 'up-to-date');
  const installedAt = JSON.parse(fs.readFileSync(registryFile, 'utf8')).plugins['workdaddy@workdaddy'][0].installedAt;

  writeVersion('1.0.0');
  const updated = installer.autoUpdateInstalledPlugin({ configDir });
  assert.equal(updated.ok, true);
  assert.equal(updated.updated, true);
  assert.equal(updated.fromVersion, '1.0.0');
  assert.equal(updated.toVersion, currentVersion);
  assert.equal(updated.version, currentVersion);
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  assert.equal(registry.plugins['workdaddy@workdaddy'].length, 1);
  assert.equal(registry.plugins['workdaddy@workdaddy'][0].version, currentVersion);
  assert.equal(registry.plugins['workdaddy@workdaddy'][0].installedAt, installedAt, '自动更新保留首次安装时间');
  const cfg = JSON.parse(fs.readFileSync(path.join(updated.installPath, 'bridge-config.json'), 'utf8'));
  assert.equal(cfg.node, 'C:/node.exe', '自动更新保留原 node 配置');
  assert.equal(cfg.dataDir, path.resolve(dataDir), '自动更新保留原数据目录');
  assert.equal(cfg.autoCheckin, false, '自动更新保留关闭自动签到的设置');
  assert.equal(fs.readFileSync(path.join(updated.installPath, 'hooks', 'index.js'), 'utf8'),
    fs.readFileSync(path.join(pluginDir, 'hooks', 'index.js'), 'utf8'));
  assert.equal(fs.existsSync(path.join(configDir, 'plugins', 'cache', 'workdaddy', 'workdaddy', '1.0.0')), false, '旧版本缓存目录要清理');
  assert.notEqual(installed.installPath, '');

  // 已安装版本比源版本还新时不降级。
  writeVersion('99.0.0');
  const kept = installer.autoUpdateInstalledPlugin({ configDir });
  assert.equal(kept.updated, false);
  assert.equal(kept.reason, 'installed-newer');
  assert.equal(JSON.parse(fs.readFileSync(registryFile, 'utf8')).plugins['workdaddy@workdaddy'][0].version, '99.0.0');

  // 指定 sourceDir 时以该目录的插件清单与文件为准（远端更新下载的就是这种临时目录）。
  const remoteSource = path.join(dir, 'remote-src');
  for (const file of profiles.BUILD_PLUGIN_FILES) {
    const target = path.join(remoteSource, file.replace(/^codebuddy-cli-plugin\//, ''));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(scriptsDir, file), target);
  }
  const remoteManifest = JSON.parse(fs.readFileSync(path.join(remoteSource, '.codebuddy-plugin', 'plugin.json'), 'utf8'));
  remoteManifest.version = '9.9.9';
  fs.writeFileSync(path.join(remoteSource, '.codebuddy-plugin', 'plugin.json'), JSON.stringify(remoteManifest, null, 2));
  fs.writeFileSync(path.join(remoteSource, 'hooks', 'index.js'), '// remote-hook-v999\n');
  writeVersion('1.0.0');
  const fromSource = installer.autoUpdateInstalledPlugin({ configDir, sourceDir: remoteSource });
  assert.equal(fromSource.ok, true);
  assert.equal(fromSource.updated, true);
  assert.equal(fromSource.toVersion, '9.9.9');
  assert.equal(fs.readFileSync(path.join(fromSource.installPath, 'hooks', 'index.js'), 'utf8'), '// remote-hook-v999\n');
});

test('桥接脚本：先用 HMAC 挑战确认对端身份，未确认前不发送 api-token', async (t) => {
  const token = 'secret-api-token';
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, tokenHeader: req.headers['x-workdaddy-token'] || '' });
    if (String(req.url || '').startsWith('/api/cli/challenge')) {
      const nonce = new URL(req.url, 'http://127.0.0.1').searchParams.get('nonce');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, cli: 1, profile: 'codebuddy-cn', nonce, signature: '0'.repeat(64) }));
      return;
    }
    res.statusCode = 401;
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  // 不持有 token 的伪装服务返回错误签名：桥接必须拒绝，且不能把 token 发出去。
  const rejected = await bridge.verifyDaemonOnPort(port, token, 'codebuddy-cn', 500);
  assert.equal(rejected, null, 'HMAC 不匹配时不能信任对端');
  assert.equal(seen.some((item) => item.tokenHeader), false, '确认对端前不能发送 X-WorkDaddy-Token');

  // 持有同一 token 的正版 daemon：挑战通过后才带 token 调用 ping。
  const real = http.createServer((req, res) => {
    seen.push({ url: req.url, tokenHeader: req.headers['x-workdaddy-token'] || '' });
    res.setHeader('Content-Type', 'application/json');
    if (String(req.url || '').startsWith('/api/cli/challenge')) {
      const nonce = new URL(req.url, 'http://127.0.0.1').searchParams.get('nonce');
      const signature = require('node:crypto').createHmac('sha256', token).update(nonce).digest('hex');
      res.end(JSON.stringify({ ok: true, cli: 1, profile: 'codebuddy-cn', nonce, signature }));
      return;
    }
    if (String(req.url || '') === '/api/cli/ping' && req.headers['x-workdaddy-token'] === token) {
      res.end(JSON.stringify({ ok: true, cli: 1, profile: 'codebuddy-cn' }));
      return;
    }
    res.statusCode = 401;
    res.end('{}');
  });
  await new Promise((resolve) => real.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => real.close(resolve)));
  const verified = await bridge.verifyDaemonOnPort(real.address().port, token, 'codebuddy-cn', 500);
  assert.ok(verified && verified.pong && verified.pong.ok, '挑战签名匹配后应通过验证');
  const pingSeen = seen.find((item) => item.url === '/api/cli/ping');
  assert.ok(pingSeen && pingSeen.tokenHeader === token, '只有挑战通过后才在 ping 请求里携带 token');
});

test('桥接脚本：自动同步随包插件并按更新源自动升级（只升不降、校验配置保留）', async (t) => {
  const dir = tempDir(t, 'wdd-plugin-auto-bridge-');
  const bridgePath = path.join(scriptsDir, 'codebuddy-cli-bridge.js');
  const configDir = path.join(dir, 'cli');
  installer.installPlugin({ configDir, bridge: bridgePath, node: 'C:/node.exe' });
  const registryFile = path.join(configDir, 'plugins', 'installed_plugins.json');
  const writeVersion = (version) => {
    const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    registry.plugins['workdaddy@workdaddy'][0].version = version;
    fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2));
  };
  const currentVersion = installer.readPluginManifest().version;

  // 未安装插件的配置目录：本地同步直接跳过，不创建任何文件。
  const untouched = path.join(dir, 'untouched');
  const skipped = bridge.syncInstalledPluginFromLocal({ configDir: untouched, env: {} });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.updated, false);
  assert.equal(skipped.reason, 'not-installed');
  assert.equal(fs.existsSync(path.join(untouched, 'plugins')), false);

  // 客户端升级后桥接首次被旧插件调用：自动把已安装旧版本同步到随包版本。
  writeVersion('1.0.0');
  const local = bridge.syncInstalledPluginFromLocal({ configDir, bridge: bridgePath, env: {} });
  assert.equal(local.ok, true);
  assert.equal(local.updated, true);
  assert.equal(local.fromVersion, '1.0.0');
  assert.equal(local.toVersion, currentVersion);
  let registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  assert.equal(registry.plugins['workdaddy@workdaddy'][0].version, currentVersion);
  assert.equal(fs.readFileSync(path.join(local.installPath, 'hooks', 'index.js'), 'utf8'),
    fs.readFileSync(path.join(pluginDir, 'hooks', 'index.js'), 'utf8'));

  // 已是最新时重复同步不写盘（注册表 mtime 不变）。
  const registryMtime = fs.statSync(registryFile).mtimeMs;
  const noop = bridge.syncInstalledPluginFromLocal({ configDir, bridge: bridgePath, env: {} });
  assert.equal(noop.updated, false);
  assert.equal(noop.reason, 'up-to-date');
  assert.equal(fs.statSync(registryFile).mtimeMs, registryMtime);

  // 远端更新源：先把已安装注册表改回旧版本，远端提供更高版本 9.9.9 与新版 hooks。
  writeVersion('1.0.0');
  const sha256 = (text) => require('node:crypto').createHash('sha256').update(text, 'utf8').digest('hex');
  const remotePackage = JSON.stringify({ name: 'workdaddy', version: '9.9.9', type: 'module' });
  const remoteHooksJson = JSON.stringify({ modules: ['./index.js'] });
  const remoteHooksIndex = '// remote-hook-v999\n';
  const remoteManifest = {
    name: 'workdaddy',
    version: '9.9.9',
    description: 'remote',
    files: {
      'package.json': sha256(remotePackage),
      'hooks/hooks.json': sha256(remoteHooksJson),
      'hooks/index.js': sha256(remoteHooksIndex),
    },
  };
  const remoteFiles = {
    'codebuddy-cli-plugin/.codebuddy-plugin/plugin.json': JSON.stringify(remoteManifest),
    'codebuddy-cli-plugin/package.json': remotePackage,
    'codebuddy-cli-plugin/hooks/hooks.json': remoteHooksJson,
    'codebuddy-cli-plugin/hooks/index.js': remoteHooksIndex,
  };
  let requested = [];
  const server = http.createServer((req, res) => {
    const key = String(req.url || '').replace(/^\//, '');
    requested.push(key);
    if (Object.prototype.hasOwnProperty.call(remoteFiles, key)) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(remoteFiles[key]);
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const rawBase = 'http://127.0.0.1:' + server.address().port;
  const env = { WDD_RAW_BASE: rawBase };

  const remoteUpdated = await bridge.updateInstalledPlugin({
    configDir, bridge: bridgePath, node: 'C:/node.exe', env,
  });
  assert.equal(remoteUpdated.ok, true);
  assert.equal(remoteUpdated.updated, true);
  assert.equal(remoteUpdated.remoteChecked, true);
  assert.equal(remoteUpdated.source, 'remote', '本地源已同步到随包版本后，远端更高版本由远端更新源安装');
  assert.equal(requested.some((item) => item.includes('codebuddy-cli-plugin-install.js')), false, '远端更新只下载插件数据文件，不再下载并执行远端安装器');
  assert.equal(remoteUpdated.toVersion, '9.9.9');
  assert.equal(remoteUpdated.remoteVersion, '9.9.9');
  registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  assert.equal(registry.plugins['workdaddy@workdaddy'][0].version, '9.9.9');
  const remoteInstallPath = registry.plugins['workdaddy@workdaddy'][0].installPath;
  assert.equal(fs.readFileSync(path.join(remoteInstallPath, 'hooks', 'index.js'), 'utf8'), '// remote-hook-v999\n');
  const remoteCfg = JSON.parse(fs.readFileSync(path.join(remoteInstallPath, 'bridge-config.json'), 'utf8'));
  assert.equal(remoteCfg.bridge, bridgePath);
  assert.equal(remoteCfg.node, 'C:/node.exe');

  // 远端版本不高于已安装版本时不再下载安装文件，只报告已检查。
  requested = [];
  const upToDate = await bridge.updateInstalledPlugin({ configDir, bridge: bridgePath, node: 'C:/node.exe', env });
  assert.equal(upToDate.ok, true);
  assert.equal(upToDate.updated, false);
  assert.equal(upToDate.remoteChecked, true);
  assert.equal(upToDate.remoteVersion, '9.9.9');
  assert.equal(requested.some((item) => item.includes('hooks/index.js')), false, '不需要更新时不能下载插件文件');

  // 更新源不可达：返回 ok=true 且 updated=false，带 remoteError，不抛异常也不破坏已安装版本。
  const offline = await bridge.updateInstalledPlugin({
    configDir, bridge: bridgePath, node: 'C:/node.exe', env: {}, bases: ['http://127.0.0.1:1'], remoteTimeoutMs: 300,
  });
  assert.equal(offline.ok, true);
  assert.equal(offline.updated, false);
  assert.equal(offline.remoteChecked, true);
  assert.match(offline.remoteError, /127\.0\.0\.1:1/);
  assert.equal(JSON.parse(fs.readFileSync(registryFile, 'utf8')).plugins['workdaddy@workdaddy'][0].version, '9.9.9');

  // localOnly 只同步随包版本，不发远端请求。
  writeVersion('1.0.0');
  const localOnly = await bridge.updateInstalledPlugin({ configDir, bridge: bridgePath, node: 'C:/node.exe', env, localOnly: true });
  assert.equal(localOnly.ok, true);
  assert.equal(localOnly.updated, true);
  assert.equal(localOnly.remoteChecked, false);
  assert.equal(localOnly.toVersion, currentVersion);
  assert.equal(localOnly.version, currentVersion);
});

test('插件 hooks：会话启动后每天一次后台调用桥接 update，并提示重启生效', async () => {
  const { pathToFileURL } = require('node:url');
  const hooksPath = path.join(pluginDir, 'hooks', 'index.js');
  const mod = await import(pathToFileURL(hooksPath).href + '?auto-update-test=' + Date.now());
  assert.equal(typeof mod.register, 'function');

  const handlers = {};
  const makeEnv = (sharedStore) => {
    const timers = [];
    const store = sharedStore || new Map();
    const toasts = [];
    const runs = [];
    let envValues = {};
    const $ = {
      plugin: { root: pluginDir },
      command: { register: async () => {} },
      clock: {
        now: async () => Date.now(),
        after: (ms, fn) => { timers.push({ ms, fn }); },
      },
      store: {
        get: async (key) => store.get(key),
        set: async (key, value) => { store.set(key, value); },
      },
      ui: { toast: (text) => { toasts.push(String(text)); }, status: () => {}, log: async () => {} },
      fs: {
        read: async (file) => fs.readFileSync(file, 'utf8'),
        exists: async (file) => fs.existsSync(file),
      },
      env: { get: async (name) => (Object.prototype.hasOwnProperty.call(envValues, name) ? envValues[name] : undefined) },
      process: {
        run: async (argv, opts) => {
          runs.push({ argv: argv.slice(), opts });
          return { stdout: JSON.stringify({ ok: true, updated: true, toVersion: '1.3.5', version: '1.3.5' }), stderr: '', exitCode: 0 };
        },
      },
    };
    return { $, timers, store, toasts, runs, setEnv: (next) => { envValues = next; } };
  };
  const on = (name, filter, fn) => {
    const handler = typeof filter === 'function' ? filter : fn;
    const key = typeof filter === 'object' && filter && filter.command ? name + ':' + filter.command : name;
    handlers[key] = handler;
  };
  mod.register(on);
  const waitFor = async (predicate) => {
    for (let i = 0; i < 100; i += 1) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const first = makeEnv();
  await handlers['session.start'](first.$, {}, async () => ({}));
  const updateTimer = first.timers.find((timer) => timer.ms === 6000);
  assert.ok(updateTimer, 'session.start 必须调度插件更新定时器');
  updateTimer.fn();
  await waitFor(() => first.runs.length > 0 && first.toasts.length > 0);
  assert.equal(first.runs.length, 1);
  assert.equal(first.runs[0].argv.includes('update'), true);
  assert.equal(first.runs[0].argv.some((arg) => /codebuddy-cli-bridge\.js$/.test(arg)), true, '必须调用桥接脚本');
  assert.equal(first.runs[0].argv[first.runs[0].argv.length - 1], 'update');
  const state = first.store.get('pluginUpdate');
  assert.equal(state.updated, true);
  assert.equal(state.version, '1.3.5');
  assert.match(first.toasts[0], /1\.3\.5/);
  assert.match(first.toasts[0], /重启/);

  // 24 小时内再次启动会话不重复联网检查。
  const second = makeEnv(first.store);
  await handlers['session.start'](second.$, {}, async () => ({}));
  const secondTimer = second.timers.find((timer) => timer.ms === 6000);
  secondTimer.fn();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(second.runs.length, 0, '同一天内不能重复检查插件更新');

  // WDD_AUTO_UPDATE=0 关闭自动更新。
  const third = makeEnv(new Map());
  third.setEnv({ WDD_AUTO_UPDATE: '0' });
  await handlers['session.start'](third.$, {}, async () => ({}));
  const thirdTimer = third.timers.find((timer) => timer.ms === 6000);
  thirdTimer.fn();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(third.runs.length, 0, 'WDD_AUTO_UPDATE=0 时不能检查更新');
  assert.equal(third.store.has('pluginUpdate'), false);
});

test('插件 hooks：session.start 注册 5 条带说明的斜杠命令、常驻命令速查与 /wdd 说明', async () => {
  const { pathToFileURL } = require('node:url');
  const hooksPath = path.join(pluginDir, 'hooks', 'index.js');
  const mod = await import(pathToFileURL(hooksPath).href + '?command-register-test=' + Date.now());
  const handlers = {};
  const on = (name, filter, fn) => {
    const handler = typeof filter === 'function' ? filter : fn;
    const key = typeof filter === 'object' && filter && filter.command ? name + ':' + filter.command : name;
    handlers[key] = handler;
  };
  mod.register(on);

  const makeEnv = (registerImpl) => {
    const registered = [];
    const statuses = [];
    const logs = [];
    const store = new Map();
    const timers = [];
    const $ = {
      plugin: { root: pluginDir },
      command: {
        register: async (spec) => {
          if (registerImpl) return registerImpl(spec);
          registered.push(spec);
        },
      },
      clock: { now: async () => Date.now(), after: (ms, fn) => { timers.push({ ms, fn }); } },
      store: {
        get: async (key) => store.get(key),
        set: async (key, value) => { store.set(key, value); },
      },
      ui: {
        toast: () => {},
        status: (text) => { statuses.push(text); },
        log: async (text) => { logs.push(String(text)); },
      },
      env: { get: async () => undefined },
    };
    return { $, registered, statuses, logs, store, timers };
  };

  const env = makeEnv();
  const nextResult = { cwd: 'E:/WorkDaddy' };
  const started = await handlers['session.start'](env.$, {}, async () => nextResult);
  assert.equal(started, nextResult, 'session.start 必须把 next 的结果原样返回');
  assert.deepEqual(env.registered.map((spec) => spec.name), ['check', 'switch', 'limits', 'history', 'wdd']);
  for (const spec of env.registered) {
    assert.ok(typeof spec.description === 'string' && spec.description.startsWith('WorkDaddy：'), `/${spec.name} 缺少说明`);
    assert.ok(spec.description.length > 10);
  }
  assert.equal(env.registered.find((spec) => spec.name === 'check').argumentHint, '[账号]');
  assert.equal(env.registered.find((spec) => spec.name === 'switch').argumentHint, '[序号|手机号|昵称]');
  assert.equal(env.registered.find((spec) => spec.name === 'history').argumentHint, '[7|30|90]');
  assert.equal(env.registered.some((spec) => spec.name === 'limits' && spec.argumentHint), false);
  const registration = env.store.get('commandRegistration');
  assert.equal(registration.registered.length, 5);
  assert.deepEqual(registration.failed, []);
  const pinned = env.statuses[env.statuses.length - 1];
  assert.equal(typeof pinned, 'string');
  for (const piece of ['/check 签到', '/switch 切号', '/limits 限流', '/history 积分']) {
    assert.ok(pinned.includes(piece), '输入框下方常驻命令速查缺少 ' + piece);
  }
  const help = await handlers['command.run:wdd'](env.$, { args: '' });
  for (const piece of ['/check [账号]', '/switch [序号|手机号|昵称]', '/limits', '/history [7|30|90]', '/help', '?']) {
    assert.ok(help.text.includes(piece), '/wdd 说明缺少 ' + piece);
  }
  // 用户参数不允许被解析成桥接选项（--data-dir / --auth-target 等），必须在调用桥接前拒绝。
  for (const [command, args] of [['check', '--data-dir=/tmp/x'], ['switch', '--auth-target=/tmp/x'], ['history', '--data-dir=/tmp/x']]) {
    const result = await handlers['command.run:' + command](env.$, { args });
    assert.match(result.text, /命令参数不能以 - 开头/, '/' + command + ' 不能接受以 - 开头的用户参数');
  }
  // /wdd 直输兜底（命令注册失败时）走 prompt.submit，输出到会话记录。
  const fallback = await handlers['prompt.submit'](env.$, { text: '/wdd' }, async () => ({ text: 'passthrough' }));
  assert.equal(fallback.drop, '');
  assert.ok(env.logs[env.logs.length - 1].includes('WorkDaddy 插件命令'));

  // 注册失败不再静默：结果落 $.store 并在会话里提示；全部失败时不常驻命令速查。
  const failedEnv = makeEnv(async (spec) => {
    if (spec.name === 'wdd') throw new Error('/wdd is a built-in command');
  });
  await handlers['session.start'](failedEnv.$, {}, async () => ({}));
  const failedState = failedEnv.store.get('commandRegistration');
  assert.equal(failedState.registered.length, 4);
  assert.deepEqual(failedState.failed, [{ name: 'wdd', error: '/wdd is a built-in command' }]);
  assert.ok(failedEnv.logs.some((line) => line.includes('WorkDaddy 命令注册失败') && line.includes('/wdd')));
  assert.ok(failedEnv.statuses.some((text) => typeof text === 'string' && text.includes('/check 签到')));
  assert.equal(failedEnv.registered.length, 0);

  const allFailedEnv = makeEnv(async () => { throw new Error('denied'); });
  await handlers['session.start'](allFailedEnv.$, {}, async () => ({}));
  assert.equal(allFailedEnv.store.get('commandRegistration').failed.length, 5);
  assert.equal(allFailedEnv.statuses.some((text) => typeof text === 'string' && text.includes('/check 签到')), false);
});

test('桥接脚本：账号展示格式化与 Markdown 表格（积分四芒星图标、含今日消耗）', () => {
  const resetAt = Date.now() + 3600000;
  const accounts = [
    sampleAccount({ todayUsage: { date: '2026-12-21', used: 1.25, count: 3, synced: true } }),
    sampleAccount({
      uid: 'u2', nickname: '小红', note: '工作号', phone: '13900000002', credits: 6.5, creditsStale: true,
      todayUsage: { date: '2026-12-21', used: 0, count: 0, synced: true },
      modelRateLimits: [{ modelId: 'glm-4.7', modelName: 'GLM 4.7', resetAt, reasonCode: 6004 }],
    }),
    sampleAccount({ uid: 'u3', nickname: '测试 | 号', phone: '', credits: null, authRejected: true, creditsError: '登录过期' }),
    sampleAccount({ uid: 'u4', nickname: '过期限流', phone: '', modelRateLimits: [{ modelId: 'old', resetAt: Date.now() - 60000 }] }),
  ];
  assert.equal(bridge.accountCheckinStatus({ checkin: { ok: true } }).text, '已签到');
  assert.equal(bridge.accountCheckinStatus({ checkin: null }).text, '未签到');
  assert.equal(bridge.accountCheckinStatus({ authRejected: true }).text, '登录过期');
  assert.equal(bridge.CREDIT_ICON, '✦');
  assert.equal(bridge.CREDITS_LABEL, '✦ 积分');
  assert.equal(bridge.creditsCell(accounts[0]).text, '15.75');
  assert.equal(bridge.creditsCell(accounts[1], { staleMark: true }).text, '≈6.50');
  assert.equal(bridge.creditsCell(accounts[2]).text, '-');
  assert.equal(bridge.rateLimitCell(accounts[1]).text, '1 个模型');
  assert.equal(bridge.rateLimitCell(accounts[2]).text, '-');
  assert.equal(bridge.rateLimitCell(accounts[3]).text, '正常', 'resetAt 已过的限流不应继续显示');
  assert.equal(bridge.activeRateLimits(accounts[3]).length, 0);
  assert.equal(bridge.todayUsageCell(accounts[0]).text, '1.25');
  assert.equal(bridge.todayUsageCell(accounts[1]).text, '0.00');
  assert.equal(bridge.todayUsageCell(accounts[2]).text, '-');
  assert.equal(bridge.todayUsageCell(accounts[3]).text, '-', '未同步今日用量的账号显示 -');
  assert.equal(bridge.formatSwitchLabel(accounts[1], 'u1'), '工作号 · 13900000002 · ✦ 积分 ≈6.50 · 今日消耗 0.00 · 限流 1 个模型');
  const currentLabel = bridge.formatSwitchLabel(accounts[0], 'u1');
  assert.equal(currentLabel.includes('当前'), true);
  assert.equal(currentLabel.includes('今日消耗 1.25'), true);
  assert.equal(bridge.formatSwitchLabel(accounts[0], 'u2').includes('当前'), false);

  const table = bridge.renderMarkdownAccountTable(accounts, 'u1', {
    checkinResolver: (account) => (account.uid === 'u1'
      ? { text: '签到成功', style: 'good' }
      : account.uid === 'u2'
        ? { text: '已签到', style: 'good' }
        : { text: '登录过期', style: 'bad' }),
    staleMark: false,
  });
  const lines = table.split('\n');
  assert.equal(lines[0], '| # | 账号 | 手机号 | 签到 | ✦ 积分 | 今日消耗 | 限流 |');
  assert.equal(lines[1], '| :-: | --- | --- | --- | ---: | ---: | --- |');
  assert.equal(lines[2], '| 1 | 小明（当前） | 13800000001 | 签到成功 | 15.75 | 1.25 | 正常 |');
  assert.equal(lines[3], '| 2 | 工作号 | 13900000002 | 已签到 | 6.50 | 0.00 | 1 个模型 |');
  assert.equal(lines[4], '| 3 | 测试 \\| 号 | - | 登录过期 | - | - | - |', '表格单元格中的竖线必须转义');
  assert.equal(lines[5], '| 4 | 过期限流 | - | 登录过期 | 15.75 | - | 正常 |');
  assert.equal(lines.length, 6);
  assert.equal((table.match(/✦/g) || []).length, 1, '四芒星只出现在积分列表头，作为积分图标');
  assert.doesNotMatch(table, /[✓✕⚠○✅🔄⛔]/, '除积分图标外不能出现其它符号/表情图标');

  assert.deepEqual(bridge.resolveAccountQuery(accounts, '2').map((a) => a.uid), ['u2']);
  assert.deepEqual(bridge.resolveAccountQuery(accounts, '13900000002').map((a) => a.uid), ['u2']);
  assert.deepEqual(bridge.resolveAccountQuery(accounts, '工作号').map((a) => a.uid), ['u2']);
  assert.deepEqual(bridge.resolveAccountQuery(accounts, 'u1').map((a) => a.uid), ['u1']);
  assert.equal(bridge.resolveAccountQuery(accounts, '不存在').length, 0);
});

test('桥接脚本：今日消耗汇总、限流详情与历史用量报告', () => {
  const now = Date.now();
  const accounts = [
    sampleAccount({ uid: 'u1', credits: 10, todayUsage: { used: 2.5, count: 4, synced: true }, modelRateLimits: [{ modelId: 'm1', modelName: '模型一', resetAt: now + 7200000, reasonCode: 6004 }] }),
    sampleAccount({ uid: 'u2', credits: 30, todayUsage: { used: 0.5, count: 1, synced: true } }),
    sampleAccount({ uid: 'u3', credits: null, authRejected: true }),
    sampleAccount({ uid: 'u4', credits: 99, creditUnlimited: true }),
  ];
  assert.deepEqual(bridge.totalsParts(accounts), ['✦ 剩余积分 40.00 +1 个不限量', '今日消耗 3.00']);
  assert.equal(bridge.formatDuration(45 * 1000), '1 分钟');
  assert.equal(bridge.formatDuration(3 * 3600000 + 20 * 60000), '3 小时 20 分钟');
  assert.equal(bridge.formatDuration(2 * 86400000 + 3 * 3600000), '2 天 3 小时');
  assert.equal(bridge.formatDuration(-1), '');
  const recordText = bridge.rateLimitRecordText({ modelName: '模型一', resetAt: now + 7200000, reasonCode: 6004 }, now);
  assert.match(recordText, /^模型一：用量限制 · .+ 解除（剩余 2 小时）$/);
  assert.match(bridge.rateLimitRecordText({ modelId: 'm2', resetAt: null, reasonCode: 429 }, now), /m2：频率限制 · 解除时间未知$/);

  assert.equal(bridge.parseHistoryDays(''), 7);
  assert.equal(bridge.parseHistoryDays('30'), 30);
  assert.equal(bridge.parseHistoryDays('90天'), 90);
  assert.throws(() => bridge.parseHistoryDays('14'), /天数只支持 7 \/ 30 \/ 90/);

  const history = bridge.buildHistoryReport({
    from: '2026-12-15',
    to: '2026-12-21',
    accounts: [{ uid: 'u1', nickname: '小明' }, { uid: 'u2', nickname: '小红 | 工作' }],
    daily: [
      { uid: 'u1', date: '2026-12-21', used: 1.25, count: 3 },
      { uid: 'u2', date: '2026-12-21', used: 0.5, count: 2 },
      { uid: 'u1', date: '2026-12-20', used: 2, count: 4 },
      { uid: 'u2', date: '2026-12-20', used: 0, count: 0 },
    ],
    failures: [{ uid: 'u3', nickname: '过期号', error: '登录身份过期或不可用 请重新登录后重试' }],
  }, { days: 7 });
  assert.equal(history.ok, true);
  assert.equal(history.days, 7);
  assert.equal(history.totalUsed, 3.75);
  assert.equal(history.totalCalls, 9);
  assert.deepEqual(history.accounts.map((item) => [item.uid, item.used, item.count]), [['u1', 3.25, 7], ['u2', 0.5, 2]]);
  assert.match(history.text, /## WorkDaddy 积分消耗/);
  assert.match(history.text, /> 统计周期 2026-12-15 ~ 2026-12-21 · 近 7 天/);
  assert.match(history.text, /\| ✦ 总消耗 \| 日均消耗 \| 调用次数 \| 单日最高 \|/);
  assert.match(history.text, /\| 3\.75 \| 0\.54 \| 9 \| 12-20 · 2\.00 \|/);
  assert.match(history.text, /### 每日消耗/);
  assert.match(history.text, /日期\s+标注\s+✦ 积分\s+每日消耗\s+调用/);
  assert.match(history.text, /12-21\s+今天\s+1\.75\s+█+\s+5 次/);
  assert.match(history.text, /12-20\s+最高\s+2\.00\s+█+\s+4 次/);
  assert.match(history.text, /12-19\s+0\.00\s+0 次/);
  assert.match(history.text, /### 账号消耗/);
  assert.match(history.text, /小明\s+3\.25\s+█+\s+86\.7%\s+7 次/);
  assert.match(history.text, /小红 \| 工作\s+0\.50\s+█+\s+13\.3%\s+2 次/);
  assert.match(history.text, /> 查询失败 · \*\*过期号\*\*：登录身份过期/);
  assert.doesNotMatch(history.text, /[✓✕⚠○✅🔄⛔⭐★♥●◆▶◀↑↓→←]/, '除四芒星积分图标外不能出现其它符号图标');
  assert.equal((history.text.match(/✦/g) || []).length, 3, '四芒星只出现在积分标签中');

  const weekly = bridge.buildHistoryReport({
    from: '2026-09-23',
    to: '2026-12-21',
    accounts: [{ uid: 'u1', nickname: '小明' }],
    daily: [{ uid: 'u1', date: '2026-12-21', used: 1, count: 1 }],
  }, { days: 90 });
  assert.match(weekly.text, /### 每周消耗/);
  assert.match(weekly.text, /周区间\s+标注\s+✦ 积分\s+每周消耗\s+调用/);
  assert.match(weekly.text, /12-15 ~ 12-21\s+本周\s+1\.00\s+█+\s+1 次/);
  assert.match(weekly.text, /09-23 ~ 09-28\s+0\.00\s+0 次/);
  assert.doesNotMatch(weekly.text, /[✓✕⚠○✅🔄⛔⭐★♥●◆▶◀↑↓→←]/);

  const month = bridge.buildHistoryReport({
    from: '2026-11-22',
    to: '2026-12-21',
    accounts: [{ uid: 'u1', nickname: '小明' }],
    daily: [
      { uid: 'u1', date: '2026-12-17', used: 3.2, count: 5 },
      { uid: 'u1', date: '2026-12-21', used: 1.1, count: 2 },
    ],
  }, { days: 30 });
  assert.match(month.text, /### 每日消耗/);
  assert.match(month.text, /4\.00 ┤/);
  assert.match(month.text, /0\.00 ┼─+/);
  assert.match(month.text, /11-22\s+12-06\s+12-21/);
  assert.match(month.text, /█/);
  assert.doesNotMatch(month.text, /[✓✕⚠○✅🔄⛔⭐★♥●◆▶◀↑↓→←]/);

  const empty = bridge.buildHistoryReport({ from: '2026-12-15', to: '2026-12-21', daily: [] }, { days: 7 });
  assert.match(empty.text, /> 近 7 天暂无消耗记录/);
  assert.match(empty.text, /\| 0\.00 \| 0\.00 \| 0 \| - \|/);
  assert.equal(empty.text.includes(String.fromCharCode(96).repeat(3)), false, '没有消耗时不输出空图表');
});

test('桥接脚本：历史可视化图表基元（条形图 / 柱状图）', () => {
  const bars = bridge.renderBarChart({
    labelTitle: '账号',
    valueTitle: '✦ 积分',
    barTitle: '占比分布',
    suffixTitle: '调用',
    rows: [
      { label: '小明', value: 3, valueText: '3.00', share: '75.0%', suffix: '3 次' },
      { label: '小红', value: 1, valueText: '1.00', share: '25.0%', suffix: '1 次' },
    ],
    max: 3,
    barWidth: 12,
  });
  const barLines = bars.split('\n');
  assert.match(barLines[0], /账号\s+✦ 积分\s+占比分布\s+占比\s+调用/);
  assert.match(barLines[1], /小明\s+3\.00\s+█{12}\s+75\.0%\s+3 次/);
  assert.match(barLines[2], /小红\s+1\.00\s+█{4}\s+25\.0%\s+1 次/);
  assert.equal(bridge.renderBarChart({ rows: [] }), '');

  const points = [];
  for (let day = 12; day <= 23; day += 1) {
    points.push({ label: '12-' + day, value: day === 17 ? 3.2 : day === 21 ? 1.1 : 0 });
  }
  const columns = bridge.renderColumnChart(points, { height: 4 });
  assert.match(columns, /4\.00 ┤/);
  assert.match(columns, /0\.00 ┼─+/);
  assert.match(columns, /12-12\s+12-23/);
  assert.match(columns, /█/);
  assert.equal(bridge.renderColumnChart([{ label: '12-21', value: 0 }], { height: 4 }), '');
  assert.equal(bridge.renderColumnChart([], { height: 4 }), '');
  for (const text of [bars, columns]) {
    assert.doesNotMatch(text, /[✓✕⚠○✅🔄⛔⭐★♥●◆▶◀↑↓→←]/, '除四芒星积分图标外不能出现其它符号图标');
  }
});

test('桥接脚本：签到汇总与状态口径', () => {
  assert.equal(bridge.checkinResultStatus({ ok: true }).text, '签到成功');
  assert.equal(bridge.checkinResultStatus({ ok: true, already: true }).text, '已签到');
  assert.equal(bridge.checkinResultStatus({ ok: true, skipped: true, date: '2026-12-21' }).text, '已签到');
  assert.equal(bridge.checkinResultStatus({ reason: 'auth-expired', code: 401 }).text, '登录过期');
  assert.equal(bridge.checkinResultStatus({ ok: false, inactive: true }).text, '未开放');
  const failed = bridge.checkinResultStatus({ ok: false, message: '今日次数已用完' });
  assert.equal(failed.text, '失败');
  assert.equal(failed.detail, '今日次数已用完');
  const expired = bridge.checkinResultStatus({ reason: 'auth-expired', code: 401 });
  assert.equal(expired.text, '登录过期');
  assert.equal(expired.expired, true);
  assert.match(expired.detail, /重新登录/);
  const summary = bridge.checkinSummary([
    { uid: 'u1', ok: true },
    { uid: 'u2', ok: true, already: true },
    { uid: 'u3', skipped: true, date: '2026-12-21' },
    { uid: 'u4', ok: false, reason: 'auth-expired', code: 401 },
    { uid: 'u5', ok: false, inactive: true },
    { uid: 'u6', ok: false, message: 'boom' },
  ]);
  assert.deepEqual(summary, { total: 6, success: 1, already: 2, failed: 2, expired: 1, inactive: 1 });
});

test('桥接脚本：固定国内版 CLI（codebuddy-cn），不再支持国际版', () => {
  assert.equal(bridge.CLI_PROFILE, 'codebuddy-cn');
  assert.equal(typeof bridge.resolveProfileId, 'undefined');
  assert.equal(typeof bridge.inferProfileFromAuthEnv, 'undefined');
  for (const args of [
    ['check', '--profile', 'codebuddy-intl'],
    ['check', '--profile=codebuddy-intl'],
    ['check', '--profile', 'codebuddy-cn'],
  ]) {
    assert.throws(() => bridge.parseArgs(args), /未知参数/, '不再接受 --profile');
  }
});

test('桥接脚本：解析官方 CLI 登录文件路径并同步离线切号后的会话', (t) => {
  const dir = tempDir(t, 'wdd-cli-auth-');
  assert.equal(
    bridge.resolveCliAuthFile({ env: { CODEBUDDY_AUTH_FILE_PATH: 'E:/custom/my-cli.info' }, platform: 'win32' }),
    path.resolve('E:/custom/my-cli.info'),
  );
  assert.equal(
    bridge.resolveCliAuthFile({ env: { CODEBUDDY_AUTH_FILE_PATH: '"E:/quoted/cli.info"' }, platform: 'win32' }),
    path.resolve('E:/quoted/cli.info'),
  );
  assert.equal(
    bridge.resolveCliAuthFile({ env: {}, platform: 'win32', homedir: () => 'C:/Users/demo' }),
    path.join('C:/Users/demo', 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info'),
  );
  assert.equal(
    bridge.resolveCliAuthFile({ env: { HOME: '/home/demo' }, platform: 'darwin', homedir: () => '/home/demo' }),
    path.join('/home/demo', 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info'),
  );
  assert.equal(
    bridge.cliSharedAuthDir('linux', { HOME: '/home/demo' }, () => '/home/demo'),
    path.join('/home/demo', '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  );
  assert.equal(
    bridge.resolveCliAuthFile({ env: {}, platform: 'win32', authDir: dir, authId: 'Custom.Id' }),
    path.join(dir, 'Custom.Id.info'),
  );

  const source = path.join(dir, 'workdaddy', 'native-current.info');
  const target = path.join(dir, 'cli', 'Tencent-Cloud.coding-copilot.info');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const session = { account: { uid: 'u2', nickname: '小红' }, auth: { accessToken: 'a2', refreshToken: 'r2', expiresAt: Date.now() + 3600000 } };
  fs.writeFileSync(source, JSON.stringify(session));
  fs.writeFileSync(target, JSON.stringify({ account: { uid: 'old' }, auth: { refreshToken: 'old' } }));
  fs.writeFileSync(target + '.logged-out', '');

  const synced = bridge.syncCliAuthFile({ source, target });
  assert.equal(synced.synced, true);
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(source, 'utf8'));
  assert.equal(fs.existsSync(target + '.logged-out'), false, '切换后必须清除 CLI 的主动登出标记');

  const same = bridge.syncCliAuthFile({ source, target: source });
  assert.equal(same.synced, false);
  assert.equal(same.skipped, true);
  assert.equal(same.reason, 'same-file');

  const missing = bridge.syncCliAuthFile({ source: path.join(dir, 'missing.info'), target });
  assert.equal(missing.synced, false);
  assert.match(missing.error, /读取登录文件失败/);
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(source, 'utf8'), '失败时不能破坏已有登录文件');

  const badSource = path.join(dir, 'bad.info');
  fs.writeFileSync(badSource, '{"account":{}}');
  fs.writeFileSync(target, 'ORIGINAL');
  const bad = bridge.syncCliAuthFile({ source: badSource, target });
  assert.equal(bad.synced, false);
  assert.match(bad.error, /登录文件内容无效/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL');
});

test('桥接脚本：已是当前账号也请求 daemon 按官方格式对齐 CLI 登录文件；旧版 daemon 才退回原始同步', async (t) => {
  const dir = tempDir(t, 'wdd-cli-switch-sync-');
  const wddAuth = path.join(dir, 'data', 'native-current.info');
  const cliTarget = path.join(dir, 'ext', 'Tencent-Cloud.coding-copilot.info');
  fs.mkdirSync(path.dirname(wddAuth), { recursive: true });
  fs.mkdirSync(path.dirname(cliTarget), { recursive: true });
  const fresh = {
    account: { uid: 'u1', nickname: '小红' },
    auth: { accessToken: 'a-fresh', refreshToken: 'r-fresh', domain: 'www.codebuddy.cn', lastRefreshTime: 2000, expiresAt: 9999999999999 },
  };
  fs.writeFileSync(wddAuth, JSON.stringify(fresh));
  fs.writeFileSync(cliTarget, JSON.stringify({ account: { uid: 'u2' }, auth: { accessToken: 'a-old', refreshToken: 'r-old' } }));
  fs.writeFileSync(cliTarget + '.logged-out', '');

  const accountsPayload = {
    ok: true,
    current: { uid: 'u1' },
    accounts: [{ uid: 'u1', nickname: '小红' }, { uid: 'u2', nickname: '小蓝' }],
  };
  let switchResponse = null;
  let lastSwitchBody = null;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/api/accounts') {
      res.end(JSON.stringify(accountsPayload));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/cli/switch') {
      let chunk = '';
      req.on('data', (c) => { chunk += c; });
      req.on('end', () => {
        try { lastSwitchBody = JSON.parse(chunk || '{}'); } catch (_) { lastSwitchBody = null; }
        if (switchResponse) { res.end(JSON.stringify(switchResponse)); return; }
        if (lastSwitchBody && lastSwitchBody.uid === 'u1') {
          // 模拟新版 daemon 的幂等对齐：按官方格式重写 CLI 登录文件（保留 id/converted/扁平字段）。
          const session = JSON.parse(fs.readFileSync(wddAuth, 'utf8'));
          const aligned = {
            account: session.account,
            auth: session.auth,
            id: 'Tencent-Cloud.genie-ide-cn',
            converted: true,
            token: session.auth.accessToken,
            accessToken: session.account.uid + '+' + session.auth.accessToken,
            refreshToken: session.auth.refreshToken,
            expiresAt: session.auth.expiresAt,
            domain: session.auth.domain,
          };
          fs.writeFileSync(cliTarget, JSON.stringify(aligned));
          try { fs.unlinkSync(cliTarget + '.logged-out'); } catch (_) {}
          res.end(JSON.stringify({ ok: true, uid: 'u1', nickname: '小红', unchanged: true, cliAuthSynced: true, cliAuthFile: cliTarget }));
          return;
        }
        res.end(JSON.stringify({ ok: false, error: 'unexpected' }));
      });
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const ctx = {
    port: server.address().port,
    token: 'test-token',
    dataDir: dir,
    ping: { authFile: wddAuth },
    cliAuthTarget: cliTarget,
  };

  // 目标就是 CodeDaddy 当前账号：以前不请求 daemon 直接返回「无需切换」，或由桥接做原始字节
  // 复制把 CLI 文件的 id/converted/扁平字段覆盖掉。现在请求 daemon 幂等对齐，保留官方格式。
  const same = await bridge.runSwitch(ctx, { uid: 'u1' });
  assert.deepEqual(lastSwitchBody, { uid: 'u1' }, '已是当前账号也要让 daemon 做一次幂等对齐');
  assert.equal(same.unchanged, true);
  assert.equal(same.cliAuthSynced, true, '已是当前账号时必须把 CLI 登录文件补同步到同一账号');
  assert.match(same.syncLine, /已同步官方 CLI 登录文件/);
  const afterSame = JSON.parse(fs.readFileSync(cliTarget, 'utf8'));
  assert.equal(afterSame.account.uid, 'u1');
  assert.equal(afterSame.auth.refreshToken, 'r-fresh');
  assert.equal(afterSame.id, 'Tencent-Cloud.genie-ide-cn', 'daemon 对齐过的 CLI 格式不能被原始字节覆盖');
  assert.equal(afterSame.accessToken, 'u1+a-fresh', '扁平 accessToken 保持 账号uid+token 的包装格式');
  assert.equal(fs.existsSync(cliTarget + '.logged-out'), false);

  // 旧版 daemon 不回报 cliAuthSynced/unchanged 时，桥接仍按原始文件字节兜底同步。
  fs.writeFileSync(cliTarget, JSON.stringify({ account: { uid: 'u2' }, auth: { accessToken: 'a-old', refreshToken: 'r-old' } }));
  switchResponse = { ok: true, uid: 'u1', nickname: '小红' };
  const legacy = await bridge.runSwitch(ctx, { uid: 'u1' });
  assert.equal(legacy.unchanged, true);
  assert.equal(legacy.cliAuthSynced, true);
  assert.equal(JSON.parse(fs.readFileSync(cliTarget, 'utf8')).account.uid, 'u1');
  switchResponse = null;

  // 切到另一个账号：daemon 已把 CLI 登录文件按格式对齐（含 id/converted 字段），桥接不再用原始
  // 登录文件字节覆盖掉这份格式。
  const aligned = {
    account: { uid: 'u2', nickname: '小蓝' },
    auth: { accessToken: 'a-u2', refreshToken: 'r-u2', lastRefreshTime: 3000, expiresAt: 9999999999999 },
    id: 'Tencent-Cloud.genie-ide-cn',
    converted: true,
    refreshToken: 'r-u2',
  };
  fs.writeFileSync(cliTarget, JSON.stringify(aligned));
  switchResponse = { ok: true, uid: 'u2', nickname: '小蓝', cliAuthSynced: true, cliAuthFile: cliTarget };
  const switched = await bridge.runSwitch(ctx, { uid: 'u2' });
  assert.equal(switched.uid, 'u2');
  assert.equal(switched.cliAuthSynced, true);
  assert.equal(JSON.parse(fs.readFileSync(cliTarget, 'utf8')).id, 'Tencent-Cloud.genie-ide-cn',
    'daemon 已同步时必须保留 daemon 写好的 CLI 文件格式');
});

test('桥接脚本：命令行参数解析', () => {
  const parsed = bridge.parseArgs(['check', '13800000001', '--data-dir', 'E:/d', '--uid', 'u9', '--auth-target', 'E:/t.info', '--auto']);
  assert.equal(parsed.options.fast, false);
  assert.equal(parsed.options.auto, true);
  assert.equal(parsed.command, 'check');
  assert.deepEqual(parsed.rest, ['13800000001']);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed.options, 'profile'), false);
  assert.equal(parsed.options.dataDir, 'E:/d');
  assert.equal(parsed.options.uid, 'u9');
  assert.equal(parsed.options.authTarget, 'E:/t.info');
  const fast = bridge.parseArgs(['list', '--fast']);
  assert.equal(fast.command, 'list');
  assert.equal(fast.options.fast, true);
  for (const command of ['limits', 'history']) {
    assert.equal(bridge.parseArgs([command]).command, command);
  }
  assert.deepEqual(bridge.BRIDGE_COMMANDS, ['check', 'list', 'switch', 'limits', 'history', 'update']);
  assert.equal(bridge.parseArgs(['update']).command, 'update');
  assert.equal(bridge.parseArgs(['update', '--local-only']).options.localOnly, true);
  assert.equal(bridge.parseArgs(['check']).options.localOnly, false);
  const equals = bridge.parseArgs(['switch', '--data-dir=E:/x', '--uid=u1']);
  assert.equal(equals.command, 'switch');
  assert.equal(equals.options.dataDir, 'E:/x');
  assert.equal(equals.options.uid, 'u1');
  assert.throws(() => bridge.parseArgs(['check', '--unknown']), /未知参数/);
});

test('打包与文档：三平台随包携带插件目录与桥接脚本，且已移除自建 CLI', () => {
  const runtime = new Set(profiles.BUILD_RUNTIME_FILES);
  for (const file of ['codebuddy-cli-bridge.js', 'codebuddy-cli-plugin-install.js', 'daemon.js']) {
    assert.equal(runtime.has(file), true, `BUILD_RUNTIME_FILES 缺少 ${file}`);
  }
  assert.equal(runtime.has('workdaddy-cli.js'), false, '不再分发自建 CLI 脚本');
  for (const platform of ['windows', 'macos', 'linux']) {
    assert.equal(profiles.validateBuildInputs(rootDir, platform), true);
  }
  const win = fs.readFileSync(path.join(scriptsDir, 'build-win-zip.sh'), 'utf8');
  assert.match(win, /codebuddy-cli-bridge\.js/);
  assert.match(win, /codebuddy-cli-plugin\/hooks\/index\.js/);
  assert.doesNotMatch(win, /WorkDaddy-CLI\.cmd|workdaddy-cli\.js/);
  const mac = fs.readFileSync(path.join(scriptsDir, 'build-mac-dmg.sh'), 'utf8');
  assert.match(mac, /cp -R scripts\/codebuddy-cli-plugin/);
  assert.doesNotMatch(mac, /workdaddy-cli\.js/);
  const linux = fs.readFileSync(path.join(scriptsDir, 'build-linux-deb.sh'), 'utf8');
  assert.match(linux, /cp -R scripts\/codebuddy-cli-plugin/);

  const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8');
  assert.match(daemonSource, /req\.method === 'GET' && p === '\/api\/cli\/ping'/);
  assert.match(daemonSource, /req\.method === 'POST' && p === '\/api\/cli\/checkin'/);
  assert.match(daemonSource, /req\.method === 'POST' && p === '\/api\/cli\/switch'/);
  assert.match(daemonSource, /authFile: AUTH_FILE/);

  const readme = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
  assert.match(readme, /codebuddy-cli-plugin-install\.js/);
  assert.match(readme, /\/check/);
  assert.match(readme, /\/switch/);
  assert.match(readme, /\/limits/);
  assert.match(readme, /\/history/);
  assert.match(readme, /\/wdd/);
  for (const phrase of ['今日消耗', '自动签到', '自动更新', 'WDD_AUTO_UPDATE', 'Install-CodeBuddy-Plugin.cmd', 'install-codebuddy-cli-plugin.ps1', 'install-codebuddy-cli-plugin.sh', '一键安装', '便携包', 'WDD_BRIDGE', 'WDD_UNINSTALL']) {
    assert.ok(readme.includes(phrase), `README 缺少 ${phrase} 说明`);
  }
  for (const removed of ['/status', '/accounts', '/usage', '/best', '/sync', 'WDD_PROFILE', '--profile', '国际版官方 CLI']) {
    assert.equal(readme.includes(removed), false, `README 不应再出现已删除命令 ${removed}`);
  }
  assert.doesNotMatch(readme, /WorkDaddy-CLI\.cmd|workdaddy-cli\.js|内置命令行工具/);
  assert.equal(fs.existsSync(path.join(rootDir, 'WorkDaddy-CLI.cmd')), false);
  assert.equal(fs.existsSync(path.join(scriptsDir, 'workdaddy-cli.js')), false);

  // 开源一键安装入口：根目录 .cmd 必须纯 ASCII（cmd 按 OEM 代码页解析），远程脚本提供 GitHub/Gitee 双源。
  const oneClickCmd = path.join(rootDir, 'Install-CodeBuddy-Plugin.cmd');
  assert.equal(fs.existsSync(oneClickCmd), true);
  const cmdSource = fs.readFileSync(oneClickCmd, 'utf8');
  assert.doesNotMatch(cmdSource, /[^\x00-\x7F]/, '.cmd 必须保持纯 ASCII');
  assert.match(cmdSource, /scripts\\runtime\\node\\node\.exe/);
  assert.match(cmdSource, /codebuddy-cli-plugin-install\.js/);
  const psInstaller = fs.readFileSync(path.join(scriptsDir, 'install-codebuddy-cli-plugin.ps1'), 'utf8');
  assert.match(psInstaller, /raw\.githubusercontent\.com/);
  assert.match(psInstaller, /gitee\.com\/M87monster\/workdaddy-M87\/raw\/master/);
  assert.doesNotMatch(psInstaller, /WDD_PROFILE|--profile/);
  assert.match(psInstaller, /Get-Location/);
  assert.match(psInstaller, /--no-auto-checkin/);
  const shInstaller = fs.readFileSync(path.join(scriptsDir, 'install-codebuddy-cli-plugin.sh'), 'utf8');
  assert.match(shInstaller, /raw\.githubusercontent\.com/);
  assert.match(shInstaller, /gitee\.com\/M87monster\/workdaddy-M87\/raw\/master/);
  assert.match(shInstaller, /--uninstall/);
});

test('源码与文档符号守卫：除积分四芒星 ✦ 外不新增任何图标、箭头或表情', () => {
  const files = [
    path.join(scriptsDir, 'codebuddy-cli-bridge.js'),
    path.join(pluginDir, 'hooks', 'index.js'),
    path.join(scriptsDir, 'codebuddy-cli-plugin-install.js'),
    path.join(scriptsDir, 'install-codebuddy-cli-plugin.ps1'),
    path.join(scriptsDir, 'install-codebuddy-cli-plugin.sh'),
    path.join(rootDir, 'Install-CodeBuddy-Plugin.cmd'),
  ];
  const readme = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
  const pluginSection = readme.slice(readme.indexOf('## 官方 CodeBuddy CLI 插件'), readme.indexOf('## WorkBuddy Code 升级说明'));
  const allowedRange = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\u2500-\u259f]/;
  const allowedPunct = new Set(['✦', '·', '…', '×', '≈', '“', '”', '‘', '’', '—']);
  const extraSymbols = (text) => {
    const found = new Set();
    for (const ch of text) {
      if (ch.codePointAt(0) < 128 || allowedRange.test(ch) || allowedPunct.has(ch)) continue;
      found.add(ch);
    }
    return [...found];
  };
  for (const file of files) {
    const extra = extraSymbols(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(extra, [], `${path.basename(file)} 出现除四芒星外的图标/符号：${extra.join(' ')}`);
  }
  assert.ok(pluginSection.length > 0, 'README 缺少 CLI 插件章节');
  assert.deepEqual(extraSymbols(pluginSection), [], 'README 插件章节出现除四芒星外的图标/符号');
  assert.ok(pluginSection.includes('✦ 积分'), 'README 应保留积分四芒星图标说明');
});
