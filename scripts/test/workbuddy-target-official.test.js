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
  assert.deepEqual(saved.processNames, ['WorkBuddy-app.exe']);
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
  assert.deepEqual(stub.processNames, ['WorkBuddy.exe']);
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
  assert.deepEqual(read.processNames, ['WorkBuddy-app.exe', 'WorkBuddyApp.exe']);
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
