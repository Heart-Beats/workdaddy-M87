'use strict';

// Issue #104：官方 WorkBuddy 5.13 在 Windows 上由启动桩 WorkBuddy.exe 拉起
// versions/<版本>/WorkBuddy-app.exe（Electron 实体进程）。安装器把 WorkBuddy-app.exe
// 传进来时曾被当成通用客户端，按 exe 名推导出 ~/.workbuddy-app 的 enterprise target，
// 导致账号列表为空、会话库路径错误。这里锁住官方识别、固定数据根与旧记录自愈。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const targetLib = require('../workbuddy-target.js');

const HOST_WIN = process.platform === 'win32';
// 测试只依赖临时目录：Windows 上覆盖 win32 路径分支，其他平台走 posix 分支。
const PLATFORM = HOST_WIN ? 'win32' : 'linux';
const pathApi = PLATFORM === 'win32' ? path.win32 : path.posix;

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function touch(file, content = '{}') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function officialBinary(name) {
  return PLATFORM === 'win32'
    ? `F:\\HRSoftstore\\Install\\WorkBuddy\\versions\\5.13.2\\${name}`
    : `/opt/WorkBuddy/versions/5.13.2/${name}`;
}

function platformPaths(t) {
  const home = tempDir(t, 'wd-official-home-');
  const localAppData = PLATFORM === 'win32' ? tempDir(t, 'wd-official-local-') : undefined;
  const xdgDataHome = PLATFORM === 'linux' ? tempDir(t, 'wd-official-xdg-') : undefined;
  const legacyAuthDir = PLATFORM === 'win32'
    ? pathApi.join(localAppData, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    : PLATFORM === 'darwin'
      ? pathApi.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
      : pathApi.join(xdgDataHome, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  return { home, localAppData, xdgDataHome, legacyAuthDir };
}

test('configureFromInstaller 把 WorkBuddy-app.exe 写成官方客户端且不推导 .workbuddy-app', {
  skip: HOST_WIN ? false : 'Windows 安装器的官方识别分支只在 win32 平台生效',
}, (t) => {
  const { home, localAppData } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-install-');
  const binary = 'F:\\HRSoftstore\\Install\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe';
  const output = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = (chunk) => { output.push(String(chunk)); return true; };
  let saved;
  try {
    saved = targetLib.configureFromInstaller([
      '--configure', '--profile', 'workbuddy-cn',
      '--binary', binary, '--version', '5.13.2',
      '--data-dir', dataDir, '--platform', 'win32',
    ], { home, localAppData, env: {} });
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(saved.clientType, 'official');
  assert.equal(saved.binary, binary);
  assert.deepEqual(saved.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']);
  assert.equal(saved.dataRoot, path.win32.join(home, '.workbuddy'));
  assert.equal(saved.sessionDb, path.win32.join(home, '.workbuddy', 'workbuddy.db'));

  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'workbuddy-target.json'), 'utf8'));
  assert.equal(stored.clientType, 'official');
  assert.equal(stored.binary, binary);
  assert.equal(stored.dataRoot, path.win32.join(home, '.workbuddy'));
  assert.equal(stored.dataRoot.toLowerCase().includes('.workbuddy-app'), false,
    '不能写出由 exe 文件名推导的 ~/.workbuddy-app enterprise dataRoot');
  assert.ok(output.join('').includes('"clientType":"official"'));

  // 原有启动桩名仍然识别为官方客户端。
  let stub;
  process.stdout.write = (chunk) => { output.push(String(chunk)); return true; };
  try {
    stub = targetLib.configureFromInstaller([
      '--configure', '--profile', 'workbuddy-cn',
      '--binary', 'F:\\HRSoftstore\\Install\\WorkBuddy\\WorkBuddy.exe',
      '--version', '5.13.2', '--data-dir', dataDir, '--platform', 'win32',
    ], { home, localAppData, env: {} });
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(stub.clientType, 'official');
  assert.deepEqual(stub.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']);
});

test('buildOfficialTargetFromBinary 接受 WorkBuddy-app.exe / WorkBuddy.exe 并固定 profile 数据根', (t) => {
  const { home, localAppData, xdgDataHome, legacyAuthDir } = platformPaths(t);
  const options = {
    platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
  };
  for (const name of ['WorkBuddy.exe', 'WorkBuddy-app.exe']) {
    const binary = officialBinary(name);
    const official = targetLib.buildOfficialTargetFromBinary({
      ...options, binary, profileId: 'workbuddy-cn', version: '5.13.2',
    });
    assert.equal(official.clientType, 'official');
    assert.equal(official.profileId, 'workbuddy-cn');
    assert.equal(official.binary, binary);
    assert.equal(official.version, '5.13.2');
    assert.ok(official.processNames.includes(name), 'processNames 必须包含实际 exe 文件名');
    assert.equal(official.dataRoot, pathApi.join(home, '.workbuddy'));
    assert.equal(official.sessionDb, pathApi.join(home, '.workbuddy', 'workbuddy.db'));
    assert.equal(official.modelsFile, pathApi.join(home, '.workbuddy', 'models.json'));
    assert.equal(official.authFile, pathApi.join(legacyAuthDir, 'workbuddy-desktop.info'),
      '新位置不存在且没有 .migrated 标记时沿用旧认证目录');
    assert.equal(official.apiHost, 'https://www.codebuddy.cn');
    assert.deepEqual(official.targetHints, ['workbuddy']);
    assert.deepEqual(official.cdp, { mode: 'argument', port: 9222 });
    assert.equal(official.capabilities.accounts, false, '认证文件不存在时不能声称账号能力可用');
  }

  // 5.13 迁移后的新位置：存在文件或 .migrated 标记都优先。
  const dataRoot = pathApi.join(home, '.workbuddy');
  const migratedAuth = pathApi.join(dataRoot, 'auth', 'workbuddy-desktop.info');
  touch(migratedAuth + '.migrated');
  const migratedByMarker = targetLib.buildOfficialTargetFromBinary({
    ...options, binary: officialBinary('WorkBuddy-app.exe'), profileId: 'workbuddy-cn',
  });
  assert.equal(migratedByMarker.authFile, migratedAuth, '.migrated 标记表示凭据已迁到新位置');
  assert.equal(migratedByMarker.capabilities.accounts, false, '只有迁移标记没有凭据文件时 accounts 仍为 false');
  touch(migratedAuth);
  const migratedByFile = targetLib.buildOfficialTargetFromBinary({
    ...options, binary: officialBinary('WorkBuddy-app.exe'), profileId: 'workbuddy-cn',
  });
  assert.equal(migratedByFile.authFile, migratedAuth, '新位置有文件时优先新位置');
  assert.equal(migratedByFile.capabilities.accounts, true, '认证文件存在时账号能力必须为 true');

  // 国际版：WorkBuddyAI.exe / WorkBuddyAI-app.exe / 复用的 WorkBuddy-app.exe 都接受，
  // 数据根固定为 ~/.workbuddy-ai。
  for (const name of ['WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe']) {
    const binary = officialBinary(name);
    const official = targetLib.buildOfficialTargetFromBinary({
      ...options, binary, profileId: 'workbuddy-ai', version: '5.13.2',
    });
    assert.equal(official.clientType, 'official');
    assert.equal(official.profileId, 'workbuddy-ai');
    assert.equal(official.binary, binary);
    assert.ok(official.processNames.includes(name));
    assert.equal(official.dataRoot, pathApi.join(home, '.workbuddy-ai'));
    assert.equal(official.authFile, pathApi.join(legacyAuthDir, 'workbuddy-desktop-ai.info'));
    assert.equal(official.apiHost, 'https://www.workbuddy.ai');
    assert.deepEqual(official.targetHints, ['workbuddy ai', 'workbuddy']);
    assert.deepEqual(official.cdp, { mode: 'argument', port: 9223 });
    assert.equal(official.capabilities.accounts, false, '国际版认证文件不存在时 accounts 为 false');
  }

  // 错误文件名仍按原逻辑抛错：国内版不接受国际版专属名，国际版不接受国内版启动桩。
  assert.throws(() => targetLib.buildOfficialTargetFromBinary({
    ...options, binary: officialBinary('WorkBuddyAI.exe'), profileId: 'workbuddy-cn',
  }), /官方客户端必须是/);
  assert.throws(() => targetLib.buildOfficialTargetFromBinary({
    ...options, binary: officialBinary('WorkBuddy.exe'), profileId: 'workbuddy-ai',
  }), /官方客户端必须是/);
  assert.throws(() => targetLib.buildOfficialTargetFromBinary({
    ...options, binary: officialBinary('WorkBuddyHelper.exe'), profileId: 'workbuddy-cn',
  }), /官方客户端必须是/);
});

test('readWorkBuddyTarget 修复写坏的 enterprise target 并写回 target 文件', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-heal-');
  const defaultRoot = pathApi.join(home, '.workbuddy');
  touch(pathApi.join(defaultRoot, 'workbuddy.db'), 'sqlite');
  const newAuth = pathApi.join(defaultRoot, 'auth', 'workbuddy-desktop.info');
  touch(newAuth);
  const wrongRoot = pathApi.join(home, '.workbuddy-app');
  const binary = officialBinary('WorkBuddy-app.exe');
  const broken = {
    schemaVersion: 1,
    clientType: 'enterprise',
    profileId: 'workbuddy-cn',
    binary,
    version: '5.13.2',
    processNames: ['WorkBuddy-app.exe', 'WorkBuddyApp.exe'],
    dataRoot: wrongRoot,
    sessionDb: pathApi.join(wrongRoot, 'workbuddy.db'),
    modelsFile: pathApi.join(wrongRoot, 'models.json'),
    targetHints: ['workbuddy-app'],
    cdp: { mode: 'environment', port: 9226 },
    capabilities: { accounts: false, sessions: true, models: true, stashPrompt: true, theme: true, checkin: false },
  };
  fs.writeFileSync(path.join(dataDir, 'workbuddy-target.json'), JSON.stringify(broken, null, 2) + '\n');

  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
  });
  assert.equal(read.configured, true);
  assert.equal(read.clientType, 'official', '修复后必须回到官方目标，不能继续走 customTarget 分支');
  assert.equal(read.dataRoot, defaultRoot);
  assert.equal(read.authFile, newAuth);
  assert.equal(read.sessionDb, pathApi.join(defaultRoot, 'workbuddy.db'));
  assert.equal(read.modelsFile, pathApi.join(defaultRoot, 'models.json'));
  assert.equal(read.capabilities.accounts, true, '修复后存在 authFile，账号能力必须打开');
  assert.equal(read.apiHost, 'https://www.codebuddy.cn');
  assert.deepEqual(read.targetHints, ['workbuddy']);
  assert.equal(read.binary, binary);
  assert.equal(read.version, '5.13.2');
  assert.deepEqual(read.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe', 'WorkBuddyApp.exe']);
  assert.deepEqual(read.cdp, { mode: 'argument', port: 9222 });

  const written = JSON.parse(fs.readFileSync(path.join(dataDir, 'workbuddy-target.json'), 'utf8'));
  assert.equal(written.clientType, 'official');
  assert.equal(written.dataRoot, defaultRoot, '修复结果必须写回 target 文件');
  assert.equal(written.authFile, newAuth);
  assert.equal(written.sessionDb, pathApi.join(defaultRoot, 'workbuddy.db'));
  assert.equal(written.modelsFile, pathApi.join(defaultRoot, 'models.json'));
  assert.equal(written.capabilities.accounts, true);
  assert.equal(written.apiHost, 'https://www.codebuddy.cn');
  assert.deepEqual(written.targetHints, ['workbuddy']);
  assert.deepEqual(written.cdp, { mode: 'argument', port: 9222 });
});

test('readWorkBuddyTarget 同样修复被写坏的国际版 enterprise target', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-heal-ai-');
  const defaultRoot = pathApi.join(home, '.workbuddy-ai');
  touch(pathApi.join(defaultRoot, 'workbuddy.db'), 'sqlite');
  const newAuth = pathApi.join(defaultRoot, 'auth', 'workbuddy-desktop-ai.info');
  touch(newAuth);
  const binary = officialBinary('WorkBuddyAI-app.exe');
  const wrongRoot = pathApi.join(home, '.workbuddyai-app');
  fs.writeFileSync(path.join(dataDir, 'workbuddy-target.json'), JSON.stringify({
    schemaVersion: 1,
    clientType: 'enterprise',
    profileId: 'workbuddy-ai',
    binary,
    processNames: ['WorkBuddyAI-app.exe'],
    dataRoot: wrongRoot,
    sessionDb: pathApi.join(wrongRoot, 'workbuddy.db'),
    cdp: { mode: 'environment', port: 9233 },
    capabilities: { accounts: false },
  }, null, 2));
  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-ai', platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
  });
  assert.equal(read.clientType, 'official');
  assert.equal(read.dataRoot, defaultRoot);
  assert.equal(read.sessionDb, pathApi.join(defaultRoot, 'workbuddy.db'));
  assert.equal(read.modelsFile, pathApi.join(defaultRoot, 'models.json'));
  assert.equal(read.capabilities.accounts, true);
  assert.equal(read.apiHost, 'https://www.workbuddy.ai');
  assert.deepEqual(read.targetHints, ['workbuddy ai', 'workbuddy']);
  assert.deepEqual(read.cdp, { mode: 'argument', port: 9223 });
  const written = JSON.parse(fs.readFileSync(path.join(dataDir, 'workbuddy-target.json'), 'utf8'));
  assert.equal(written.clientType, 'official');
  assert.equal(written.dataRoot, defaultRoot);
  assert.equal(written.apiHost, 'https://www.workbuddy.ai');
});

test('自愈时认证文件缺失不会虚报 accounts 能力', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-noauth-');
  const defaultRoot = pathApi.join(home, '.workbuddy');
  touch(pathApi.join(defaultRoot, 'workbuddy.db'), 'sqlite');
  const wrongRoot = pathApi.join(home, '.workbuddy-app');
  const binary = officialBinary('WorkBuddy-app.exe');
  fs.writeFileSync(path.join(dataDir, 'workbuddy-target.json'), JSON.stringify({
    schemaVersion: 1,
    clientType: 'enterprise',
    profileId: 'workbuddy-cn',
    binary,
    processNames: ['WorkBuddy-app.exe'],
    dataRoot: wrongRoot,
    sessionDb: pathApi.join(wrongRoot, 'workbuddy.db'),
    capabilities: { accounts: true },
  }, null, 2));
  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
  });
  assert.equal(read.clientType, 'official');
  assert.equal(read.dataRoot, defaultRoot);
  assert.equal(read.capabilities.accounts, false, '默认数据根没有认证文件时不能把 accounts 设为 true');
  const written = JSON.parse(fs.readFileSync(path.join(dataDir, 'workbuddy-target.json'), 'utf8'));
  assert.equal(written.capabilities.accounts, false);
});

test('非官方进程名的 enterprise target 即使默认数据根有库也不自愈', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-custom-bin-');
  touch(pathApi.join(home, '.workbuddy', 'workbuddy.db'), 'official');
  const customRoot = pathApi.join(home, 'CustomWorkBuddy');
  const binary = officialBinary('WorkBuddy-custom.exe');
  const original = {
    schemaVersion: 1,
    clientType: 'enterprise',
    profileId: 'workbuddy-cn',
    binary,
    processNames: ['WorkBuddy-custom.exe'],
    dataRoot: customRoot,
    sessionDb: pathApi.join(customRoot, 'workbuddy.db'),
    cdp: { mode: 'environment', port: 9226 },
    capabilities: { accounts: false },
  };
  const file = path.join(dataDir, 'workbuddy-target.json');
  const content = JSON.stringify(original, null, 2) + '\n';
  fs.writeFileSync(file, content);
  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
  });
  assert.equal(read.clientType, 'enterprise');
  assert.equal(read.dataRoot, customRoot);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('自定义 enterprise target 自带 workbuddy.db 时保持原样', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-custom-');
  // 默认数据根也放一份 workbuddy.db，证明不会被默认根抢走。
  touch(pathApi.join(home, '.workbuddy', 'workbuddy.db'), 'official');
  const customRoot = pathApi.join(home, 'CustomWorkBuddy');
  const customAuth = pathApi.join(customRoot, 'auth', 'workbuddy-desktop.info');
  touch(customAuth);
  const binary = officialBinary('WorkBuddy.exe');
  const original = {
    schemaVersion: 1,
    clientType: 'enterprise',
    profileId: 'workbuddy-cn',
    binary,
    version: '5.13.2',
    processNames: ['WorkBuddy.exe'],
    dataRoot: customRoot,
    authFile: customAuth,
    sessionDb: pathApi.join(customRoot, 'workbuddy.db'),
    modelsFile: pathApi.join(customRoot, 'models.json'),
    apiHost: 'https://enterprise.example.com',
    cdp: { mode: 'argument', port: 9226 },
    capabilities: { accounts: false },
  };
  touch(pathApi.join(customRoot, 'workbuddy.db'), 'custom');
  const file = path.join(dataDir, 'workbuddy-target.json');
  const content = JSON.stringify(original, null, 2) + '\n';
  fs.writeFileSync(file, content);

  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
  });
  assert.equal(read.dataRoot, customRoot);
  assert.equal(read.authFile, customAuth);
  assert.equal(read.sessionDb, pathApi.join(customRoot, 'workbuddy.db'));
  assert.equal(read.modelsFile, pathApi.join(customRoot, 'models.json'));
  assert.equal(read.apiHost, 'https://enterprise.example.com');
  assert.equal(read.capabilities.accounts, false);
  assert.equal(fs.readFileSync(file, 'utf8'), content, '自带会话库的自定义目标不能被改写或写回');
});

test('默认数据根没有 workbuddy.db 时不改写 enterprise target', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-nodb-');
  const wrongRoot = pathApi.join(home, '.workbuddy-app');
  const binary = officialBinary('WorkBuddy-app.exe');
  const original = {
    schemaVersion: 1,
    clientType: 'enterprise',
    profileId: 'workbuddy-cn',
    binary,
    processNames: ['WorkBuddy-app.exe'],
    dataRoot: wrongRoot,
    sessionDb: pathApi.join(wrongRoot, 'workbuddy.db'),
    modelsFile: pathApi.join(wrongRoot, 'models.json'),
    cdp: { mode: 'environment', port: 9226 },
    capabilities: { accounts: false },
  };
  const file = path.join(dataDir, 'workbuddy-target.json');
  const content = JSON.stringify(original, null, 2) + '\n';
  fs.writeFileSync(file, content);
  // 默认数据根不存在 workbuddy.db，不能凭猜测改写。
  fs.mkdirSync(pathApi.join(home, '.workbuddy'), { recursive: true });

  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
  });
  assert.equal(read.dataRoot, wrongRoot);
  assert.equal(read.sessionDb, pathApi.join(wrongRoot, 'workbuddy.db'));
  assert.equal(read.capabilities.accounts, false);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

function fakeOfficialInstall(t, { manifestVersion = '', versionDirs = ['5.13.2'] } = {}) {
  const installRoot = tempDir(t, 'wd-official-install-root-');
  for (const version of versionDirs) {
    const versionDir = pathApi.join(installRoot, 'versions', version);
    if (manifestVersion) {
      touch(pathApi.join(versionDir, 'resources', 'install-manifest.json'),
        JSON.stringify({ appVersion: manifestVersion === version ? version : manifestVersion }));
    }
    touch(pathApi.join(versionDir, 'WorkBuddy-app.exe'));
  }
  const stub = pathApi.join(installRoot, 'WorkBuddy.exe');
  touch(stub);
  return { installRoot, stub };
}

test('官方目标版本取实际安装目录与 install-manifest.json，不沿用启动桩旧版本', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const { installRoot, stub } = fakeOfficialInstall(t, {
    manifestVersion: '5.13.2',
    versionDirs: ['5.13.1', '5.13.2'],
  });
  const options = { platform: PLATFORM, home, localAppData, xdgDataHome, env: {} };

  // 安装根启动桩自身文件版本仍是 5.13.1.0，但实际安装是 versions/5.13.2。
  const fromStub = targetLib.buildOfficialTargetFromBinary({
    ...options, binary: stub, profileId: 'workbuddy-cn', version: '5.13.1.0',
  });
  assert.equal(fromStub.binary, stub, 'binary 仍保持安装根启动桩');
  assert.equal(fromStub.version, '5.13.2', '版本必须跟随实际安装而不是启动桩旧版本');
  assert.deepEqual(fromStub.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']);

  // 没有 install-manifest.json 时按目录修改时间取最新；时间相同再按版本号大者优先。
  const { stub: stubNoManifest } = fakeOfficialInstall(t, { versionDirs: ['5.12.9', '5.13.2'] });
  const byDirName = targetLib.buildOfficialTargetFromBinary({
    ...options, binary: stubNoManifest, profileId: 'workbuddy-cn', version: '5.12.9',
  });
  assert.equal(byDirName.version, '5.13.2');

  // 传入的 binary 本身位于 versions/<版本>/ 时直接取路径段。
  const versionedBinary = pathApi.join(installRoot, 'versions', '5.13.2', 'WorkBuddy-app.exe');
  const fromVersioned = targetLib.buildOfficialTargetFromBinary({
    ...options, binary: versionedBinary, profileId: 'workbuddy-cn', version: '5.13.1.0',
  });
  assert.equal(fromVersioned.binary, versionedBinary);
  assert.equal(fromVersioned.version, '5.13.2');
  assert.deepEqual(fromVersioned.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']);

  // 取不到实际安装版本时才退回传入版本。
  const isolated = tempDir(t, 'wd-official-isolated-');
  const isolatedBinary = pathApi.join(isolated, 'WorkBuddy.exe');
  touch(isolatedBinary);
  const fallback = targetLib.buildOfficialTargetFromBinary({
    ...options, binary: isolatedBinary, profileId: 'workbuddy-cn', version: '5.13.1.0',
  });
  assert.equal(fallback.version, '5.13.1.0');
});

test('官方目标进程名合并启动桩与 Electron 实体进程名', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const { installRoot } = fakeOfficialInstall(t, { manifestVersion: '5.13.2' });
  const options = { platform: PLATFORM, home, localAppData, xdgDataHome, env: {} };
  const ai = targetLib.buildOfficialTargetFromBinary({
    ...options,
    binary: pathApi.join(installRoot, 'versions', '5.13.2', 'WorkBuddyAI-app.exe'),
    profileId: 'workbuddy-ai',
    version: '5.13.2',
  });
  assert.deepEqual(ai.processNames, ['WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe']);
});

test('readWorkBuddyTarget 校正官方目标旧版本与进程名并只写回一次', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-refresh-');
  const { stub } = fakeOfficialInstall(t, { manifestVersion: '5.13.2' });
  const file = path.join(dataDir, 'workbuddy-target.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    clientType: 'official',
    profileId: 'workbuddy-cn',
    binary: stub,
    version: '5.13.1.0',
    processNames: ['WorkBuddy.exe'],
    dataRoot: pathApi.join(home, '.workbuddy'),
    cdp: { mode: 'argument', port: 9222 },
    capabilities: { accounts: false },
  }, null, 2) + '\n');

  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
  });
  assert.equal(read.binary, stub);
  assert.equal(read.version, '5.13.2');
  assert.deepEqual(read.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.version, '5.13.2');
  assert.deepEqual(written.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']);

  // 内容已一致后再读不得反复写盘。
  const old = new Date(Date.now() - 60 * 1000);
  fs.utimesSync(file, old, old);
  const before = fs.statSync(file).mtimeMs;
  const second = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
  });
  assert.equal(second.version, '5.13.2');
  assert.deepEqual(second.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']);
  assert.ok(Math.abs(fs.statSync(file).mtimeMs - before) < 1000, '一致时不应重复写回 target 文件');
});

test('readWorkBuddyTarget 校正国际版官方目标旧进程名', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-refresh-ai-');
  const { stub } = fakeOfficialInstall(t, { manifestVersion: '5.13.2' });
  const aiStub = pathApi.join(pathApi.dirname(stub), 'WorkBuddyAI.exe');
  touch(aiStub);
  const file = path.join(dataDir, 'workbuddy-target.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    clientType: 'official',
    profileId: 'workbuddy-ai',
    binary: aiStub,
    version: '5.13.1.0',
    processNames: ['WorkBuddyAI.exe'],
    dataRoot: pathApi.join(home, '.workbuddy-ai'),
    cdp: { mode: 'argument', port: 9223 },
    capabilities: { accounts: false },
  }, null, 2) + '\n');
  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-ai', platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
  });
  assert.equal(read.version, '5.13.2');
  assert.deepEqual(read.processNames, ['WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe']);
});

test('环境变量覆盖读取官方目标时不改写 target 文件', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-env-');
  const { installRoot, stub } = fakeOfficialInstall(t, { manifestVersion: '5.13.2' });
  const override = pathApi.join(installRoot, 'versions', '5.13.2', 'WorkBuddy-app.exe');
  const file = path.join(dataDir, 'workbuddy-target.json');
  const contents = JSON.stringify({
    schemaVersion: 1,
    clientType: 'official',
    profileId: 'workbuddy-cn',
    binary: stub,
    version: '5.13.1.0',
    processNames: ['WorkBuddy.exe'],
    dataRoot: pathApi.join(home, '.workbuddy'),
    cdp: { mode: 'argument', port: 9222 },
    capabilities: { accounts: false },
  }, null, 2) + '\n';
  fs.writeFileSync(file, contents);
  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: PLATFORM, home, localAppData, xdgDataHome,
    env: { WBSWITCH_WORKBUDDY_BIN: override },
  });
  assert.equal(read.binary, override);
  assert.equal(read.source, 'environment');
  assert.equal(fs.readFileSync(file, 'utf8'), contents, '临时环境变量覆盖不能持久化进 target 文件');
});

test('环境变量覆盖叠加自愈写回时只写文件自身的修复结果', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-env-heal-');
  const defaultRoot = pathApi.join(home, '.workbuddy');
  touch(pathApi.join(defaultRoot, 'workbuddy.db'), 'sqlite');
  const { installRoot, stub } = fakeOfficialInstall(t, { manifestVersion: '5.13.2' });
  const storedBinary = pathApi.join(installRoot, 'versions', '5.13.2', 'WorkBuddy-app.exe');
  const wrongRoot = pathApi.join(home, '.workbuddy-app');
  const file = path.join(dataDir, 'workbuddy-target.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    clientType: 'enterprise',
    profileId: 'workbuddy-cn',
    binary: storedBinary,
    processNames: ['WorkBuddy-app.exe'],
    dataRoot: wrongRoot,
    sessionDb: pathApi.join(wrongRoot, 'workbuddy.db'),
    cdp: { mode: 'environment', port: 9226 },
    capabilities: { accounts: false },
  }, null, 2) + '\n');
  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: PLATFORM, home, localAppData, xdgDataHome,
    env: { WBSWITCH_WORKBUDDY_BIN: stub },
  });
  assert.equal(read.binary, stub, '本次读取按环境变量覆盖');
  assert.equal(read.clientType, 'official', '自愈结果仍要体现在读取结果上');
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.clientType, 'official', '自愈要写回文件');
  assert.equal(written.dataRoot, defaultRoot);
  assert.equal(written.binary, storedBinary, '写回不能用环境变量里的二进制覆盖文件记录');
});

function fakeMultiVersionInstall(t, specs) {
  const installRoot = tempDir(t, 'wd-official-multi-');
  for (const spec of specs) {
    const versionDir = pathApi.join(installRoot, 'versions', spec.version);
    const manifestFile = pathApi.join(versionDir, 'resources', 'install-manifest.json');
    if (spec.manifest) touch(manifestFile, JSON.stringify(spec.manifest));
    touch(pathApi.join(versionDir, 'WorkBuddy-app.exe'));
    if (Number.isFinite(spec.mtime)) {
      const when = new Date(spec.mtime);
      for (const target of [manifestFile, pathApi.join(versionDir, 'WorkBuddy-app.exe'), versionDir]) {
        if (!fs.existsSync(target)) continue;
        try { fs.utimesSync(target, when, when); } catch (_) {}
      }
    }
  }
  const stub = pathApi.join(installRoot, 'WorkBuddy.exe');
  touch(stub);
  return { installRoot, stub };
}

test('多版本并存时按安装清单 generatedAt 取最新安装，不取版本号最大', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const { stub } = fakeMultiVersionInstall(t, [
    { version: '5.13.3', manifest: { appVersion: '5.13.3', generatedAt: '2026-12-01T00:00:00.000Z' } },
    { version: '5.13.2', manifest: { appVersion: '5.13.2', generatedAt: '2026-12-20T00:00:00.000Z' } },
  ]);
  const target = targetLib.buildOfficialTargetFromBinary({
    platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
    binary: stub, profileId: 'workbuddy-cn', version: '5.13.0',
  });
  assert.equal(target.version, '5.13.2', '降级或回滚后实际安装是清单时间最新的那份，不是版本号最大的残留目录');
});

test('多版本并存时运行中的可执行文件版本优先于安装清单时间', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const { installRoot, stub } = fakeMultiVersionInstall(t, [
    { version: '5.13.3', manifest: { appVersion: '5.13.3', generatedAt: '2026-12-01T00:00:00.000Z' } },
    { version: '5.13.2', manifest: { appVersion: '5.13.2', generatedAt: '2026-12-20T00:00:00.000Z' } },
  ]);
  const running = pathApi.join(installRoot, 'versions', '5.13.3', 'WorkBuddy-app.exe');
  const target = targetLib.buildOfficialTargetFromBinary({
    platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
    binary: stub, profileId: 'workbuddy-cn', version: '5.13.0', runningBinary: running,
  });
  assert.equal(target.version, '5.13.3');

  const dataDir = tempDir(t, 'wd-official-multi-read-');
  const file = path.join(dataDir, 'workbuddy-target.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    clientType: 'official',
    profileId: 'workbuddy-cn',
    binary: stub,
    version: '5.13.0',
    processNames: ['WorkBuddy.exe'],
    dataRoot: pathApi.join(home, '.workbuddy'),
    cdp: { mode: 'argument', port: 9222 },
    capabilities: { accounts: false },
  }, null, 2) + '\n');
  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
    runningBinary: running,
  });
  assert.equal(read.version, '5.13.3', '读取校正也要优先认运行中的版本');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, '5.13.3');
});

test('没有清单时间时取修改时间最新的版本目录，不取版本号最大', (t) => {
  const { home, localAppData, xdgDataHome } = platformPaths(t);
  const { stub } = fakeMultiVersionInstall(t, [
    { version: '5.13.9', mtime: Date.parse('2026-12-01T00:00:00.000Z') },
    { version: '5.13.2', mtime: Date.parse('2026-12-20T00:00:00.000Z') },
  ]);
  const target = targetLib.buildOfficialTargetFromBinary({
    platform: PLATFORM, home, localAppData, xdgDataHome, env: {},
    binary: stub, profileId: 'workbuddy-cn', version: '5.13.0',
  });
  assert.equal(target.version, '5.13.2');
});

test('没有任何时间信息时回退版本号最大', () => {
  const fakeFs = {
    readdirSync: () => ['5.12.9', '5.13.2'].map((name) => ({ name, isDirectory: () => true })),
    readFileSync: () => { throw new Error('missing'); },
  };
  const version = targetLib.resolveOfficialInstallVersion('C:\\WorkBuddy\\WorkBuddy.exe', {
    platform: 'win32', fs: fakeFs,
  });
  assert.equal(version, '5.13.2');
});
