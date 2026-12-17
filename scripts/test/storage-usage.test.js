'use strict';

// 电脑页「占用清理」卡与后端统计服务：
// 布局差异、只读客户端数据统计、日志与同步备份清理、临时文件续清、
// 面板预览确认交互以及 daemon 路由校验。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const clientTemp = require('../client-temp.js');
const sessionSync = require('../session-sync.js');
const storageUsage = require('../storage-usage.js');
const { getWorkBuddyLaunchEnv } = require('../workbuddy-launch-env.js');

const ROOT = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(ROOT, 'scripts', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(ROOT, 'scripts', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const clientTempSource = fs.readFileSync(path.join(ROOT, 'scripts', 'client-temp.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const MB = 1024 * 1024;
const DAY = 86400000;
const WB_PROFILE = { id: 'workbuddy-cn', kind: 'workbuddy' };
const NOW_UI = 1764554400000;

function makeTempDir(t, prefix = 'workdaddy-storage-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  });
  return dir;
}

function touch(file, bytes, mtime) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes || 0, 1));
  if (mtime) fs.utimesSync(file, mtime, mtime);
}

function makeDirLink(target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (_) { return false; }
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('存储布局按产品区分共享模型目录、备份目录与客户端数据根', (t) => {
  const shared = makeTempDir(t, 'workdaddy-shared-');
  const clientRoot = makeTempDir(t, 'workdaddy-client-');
  const cn = storageUsage.resolveStorageLayout({
    dataDir: shared,
    profile: { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: clientRoot },
    platform: 'win32',
    sharedDataDir: () => shared,
  });
  assert.equal(cn.modelsDir, path.join(shared, 'models'));
  assert.equal(cn.syncBackupDir, path.join(shared, 'session-sync-backups'));
  assert.equal(cn.sharedPoolBackupDir, path.join(shared, 'shared-pool-backup'));
  assert.equal(cn.clientTempSupported, true, 'Windows WorkBuddy 支持临时文件清理');
  assert.deepEqual(plain(cn.clientDataRoots), [{ key: 'dataRoot', path: path.resolve(clientRoot) }]);

  const cnMac = storageUsage.resolveStorageLayout({
    dataDir: shared,
    profile: { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: clientRoot },
    platform: 'darwin',
    sharedDataDir: shared,
  });
  assert.equal(cnMac.clientTempSupported, false, '非 Windows 不提供临时文件清理');

  const codeData = path.join(shared, 'profiles', 'codebuddy-cn');
  const userData = makeTempDir(t, 'workdaddy-code-user-');
  const code = storageUsage.resolveStorageLayout({
    dataDir: codeData,
    profile: {
      id: 'codebuddy-cn', kind: 'codebuddy',
      dataRoot: clientRoot, userDataRoot: userData, historyRoot: clientRoot,
    },
    platform: 'win32',
    sharedDataDir: shared,
  });
  assert.equal(code.modelsDir, path.join(shared, 'models'), '托管 profile 共用共享模型目录，不触发模型迁移');
  assert.equal(code.syncBackupDir, path.join(codeData, 'session-sync-backups'));
  assert.equal(code.clientTempSupported, true, 'Windows CodeDaddy 也支持临时文件清理');
  assert.equal(storageUsage.resolveStorageLayout({
    dataDir: codeData,
    profile: { id: 'codebuddy-cn', kind: 'codebuddy', customTarget: true },
    platform: 'win32', sharedDataDir: shared,
  }).clientTempSupported, false, '自定义目标不接管临时目录');
  assert.equal(storageUsage.resolveStorageLayout({
    dataDir: codeData,
    profile: { id: 'codebuddy-cn', kind: 'codebuddy' },
    platform: 'darwin', sharedDataDir: shared,
  }).clientTempSupported, false, '非 Windows 不提供 CodeDaddy 临时文件清理');
  assert.deepEqual(plain(code.clientDataRoots), [
    { key: 'dataRoot', path: path.resolve(clientRoot) },
    { key: 'userDataRoot', path: path.resolve(userData) },
  ], '重复的数据根只统计一次');

  const outside = makeTempDir(t, 'workdaddy-outside-');
  const custom = storageUsage.resolveStorageLayout({
    dataDir: outside,
    profile: { id: 'workbuddy-ai', kind: 'workbuddy', dataRoot: clientRoot },
    platform: 'win32',
    sharedDataDir: shared,
  });
  assert.equal(custom.modelsDir, path.join(outside, 'models'), '非托管目录使用自己的 models 目录');
  assert.equal(custom.clientTempSupported, true);

  assert.throws(() => storageUsage.resolveStorageLayout({ dataDir: 'relative/path' }), /数据目录必须是绝对路径/);
});

test('Windows 四产品启动时隔离 TEMP/TMP 到各自的客户端临时目录', (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-launch-env-');
  const dataRoot = path.join(dataDir, 'client-root');
  const baseEnv = { Path: 'C:\\Windows', temp: 'C:\\inherit', TMP: 'C:\\inherit' };
  for (const id of ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']) {
    const profile = { id, dataRoot };
    const env = getWorkBuddyLaunchEnv(profile, dataDir, 'win32', baseEnv);
    const expected = path.join(dataDir, 'client-tmp', id);
    assert.equal(env.TEMP, expected, `${id} 的 TEMP 必须指向独立临时目录`);
    assert.equal(env.TMP, expected, `${id} 的 TMP 必须指向独立临时目录`);
    assert.equal(env.temp, undefined, 'Windows 环境变量名大小写不敏感，旧别名必须移除');
    assert.equal(fs.statSync(expected).isDirectory(), true, `${id} 的临时目录必须创建`);
    if (id.startsWith('workbuddy-')) {
      assert.match(env.WORKBUDDY_UPDATE_URL, /^https:\/\//);
      assert.equal(env.WORKBUDDY_CONFIG_DIR, dataRoot);
    } else {
      assert.equal(env.WORKBUDDY_UPDATE_URL, undefined, 'CodeDaddy 不写 WorkBuddy 更新源覆盖');
      assert.equal(env.WORKBUDDY_CONFIG_DIR, undefined, 'CodeDaddy 不写 WorkBuddy 配置目录覆盖');
    }
  }
  const darwin = getWorkBuddyLaunchEnv({ id: 'codebuddy-cn', dataRoot }, dataDir, 'darwin', baseEnv);
  assert.deepEqual(darwin, baseEnv, '非 Windows 保持原环境');
  const custom = getWorkBuddyLaunchEnv({ id: 'workbuddy-cn', dataRoot, customTarget: true }, dataDir, 'win32', baseEnv);
  assert.deepEqual(custom, baseEnv, '自定义目标保持原环境');
  assert.throws(
    () => getWorkBuddyLaunchEnv({ id: 'codebuddy-cn', dataRoot }, 'relative', 'win32', baseEnv),
    /数据目录不是绝对路径/
  );
});

test('measureTree 不跟随符号链接且对缺失目录容错', async (t) => {
  const root = makeTempDir(t, 'workdaddy-measure-');
  const data = path.join(root, 'data');
  const external = makeTempDir(t, 'workdaddy-external-');
  touch(path.join(data, 'a.txt'), 100);
  touch(path.join(data, 'sub', 'b.txt'), 50);
  touch(path.join(external, 'big.bin'), 4096);
  const linked = makeDirLink(external, path.join(data, 'link'));
  assert.equal(linked, true, '需要能创建目录链接来验证不跟随符号链接');

  const measured = await storageUsage.measureTree(data);
  assert.equal(measured.bytes, 150);
  assert.equal(measured.files, 2);
  assert.equal(measured.incomplete, false);

  const missing = await storageUsage.measureTree(path.join(root, 'missing'));
  assert.deepEqual(plain(missing), { bytes: 0, files: 0, incomplete: false });

  const file = await storageUsage.measureTree(path.join(data, 'a.txt'));
  assert.deepEqual(plain(file), { bytes: 100, files: 1, incomplete: false });
});

test('inspectClientData 只读统计并区分会话转录与附属数据', async (t) => {
  const shared = makeTempDir(t, 'workdaddy-shared-');
  const clientRoot = makeTempDir(t, 'workdaddy-client-');
  const external = makeTempDir(t, 'workdaddy-client-ext-');
  touch(path.join(clientRoot, 'projects', 'a.jsonl'), 100);
  touch(path.join(clientRoot, 'projects', 'nested', 'b.jsonl'), 50);
  touch(path.join(clientRoot, 'history', 'h.json'), 20);
  touch(path.join(clientRoot, 'workbuddy.db'), 10);
  touch(path.join(clientRoot, 'workbuddy.db-wal'), 5);
  touch(path.join(clientRoot, 'other', 'x.bin'), 30);
  touch(path.join(external, 'ignored.bin'), 999);
  const linked = makeDirLink(external, path.join(clientRoot, 'linked'));
  assert.equal(linked, true);

  const layout = storageUsage.resolveStorageLayout({
    dataDir: path.join(shared, 'profiles', 'workbuddy-cn'),
    profile: { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: clientRoot },
    platform: 'win32',
    sharedDataDir: shared,
  });
  const result = await storageUsage.inspectClientData(layout);
  assert.equal(result.readOnly, true);
  assert.equal(result.incomplete, false);
  assert.equal(result.files, 6);
  assert.equal(result.bytes, 215);
  assert.deepEqual(plain(result.transcripts), { bytes: 185, files: 5 });
  assert.deepEqual(plain(result.ancillary), { bytes: 30, files: 1 });
  assert.deepEqual(plain(result.roots), [{ key: 'dataRoot', bytes: 215, files: 6 }]);
});

test('日志预览只给匿名条目，执行时保留当前日志与近期更新日志', (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-logs-');
  const now = Date.parse('2026-12-17T12:00:00Z');
  const old = new Date(now - 8 * DAY);
  const recent = new Date(now - 1 * DAY);
  touch(path.join(dataDir, 'daemon.log'), 1000, recent);
  touch(path.join(dataDir, 'daemon.log.1'), 200, recent);
  touch(path.join(dataDir, 'daemon.log.2'), 300, recent);
  touch(path.join(dataDir, 'daemon.log.old'), 400, recent);
  touch(path.join(dataDir, 'daemon.log.bak'), 100, recent);
  touch(path.join(dataDir, 'notes.txt'), 50, old);
  touch(path.join(dataDir, 'update', 'apply.log'), 500, old);
  touch(path.join(dataDir, 'update', 'update-debug.log'), 600, recent);
  const external = makeTempDir(t, 'workdaddy-log-ext-');
  touch(path.join(external, 'keep.bin'), 70, old);
  const linkFile = path.join(dataDir, 'link.log.old');
  let linked = makeDirLink(external, linkFile);
  assert.equal(linked, true);

  const service = storageUsage.createStorageUsageService({
    dataDir, profile: WB_PROFILE, platform: 'win32', sharedDataDir: dataDir, now: () => now,
  });
  const plan = service.previewLogCleanup();
  assert.equal(plan.cleanableCount, 5);
  assert.equal(plan.cleanableBytes, 1500);
  assert.equal(plan.totalFiles, 7, '符号链接与普通文件不计入日志');
  assert.equal(plan.totalBytes, 3100);
  assert.equal(plan.auxMaxAgeDays, 7);
  for (const item of plan.items) {
    assert.deepEqual(Object.keys(plain(item)).sort(), ['bytes', 'kind', 'modifiedAt'], '预览不下发日志文件名');
  }

  const result = service.runLogCleanup();
  assert.deepEqual(plain(result), { removed: 5, removedBytes: 1500, skipped: 0 });
  for (const kept of ['daemon.log', 'notes.txt', path.join('update', 'update-debug.log')]) {
    assert.equal(fs.existsSync(path.join(dataDir, kept)), true, '应保留: ' + kept);
  }
  for (const removed of ['daemon.log.1', 'daemon.log.2', 'daemon.log.old', 'daemon.log.bak', path.join('update', 'apply.log')]) {
    assert.equal(fs.existsSync(path.join(dataDir, removed)), false, '应清理: ' + removed);
  }
  assert.equal(fs.existsSync(path.join(external, 'keep.bin')), true, '符号链接目标不能被删除');
});

test('同步备份清理按保留份数与天数执行，待恢复备份始终保留', (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-backups-');
  const backupRoot = path.join(dataDir, 'session-sync-backups');
  const now = Date.parse('2026-12-17T12:00:00Z');
  const hour = 3600000;
  const addBackup = (name, status, ageMs, bytes = 100) => {
    const dir = path.join(backupRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    if (status !== null) fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify({ status }));
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.alloc(bytes, 2));
    const time = new Date(now - ageMs);
    fs.utimesSync(dir, time, time);
    return dir;
  };
  addBackup('sync-committed', 'committed', 2 * hour, 100);
  addBackup('sync-rolled', 'rolled-back', 3 * hour, 200);
  addBackup('sync-recovery', 'recovery-needed', 4 * hour, 300);
  addBackup('sync-committing', 'committing', 5 * hour, 400);
  addBackup('sync-prepared-new', 'prepared', 1 * hour, 500);
  addBackup('sync-nostatus-new', null, 2 * hour, 600);
  addBackup('sync-prepared-old', 'prepared', 40 * DAY, 700);
  addBackup('sync-nostatus-old', null, 50 * DAY, 800);
  fs.mkdirSync(path.join(backupRoot, 'other'), { recursive: true });
  fs.writeFileSync(path.join(backupRoot, 'sync-file'), 'not a dir');

  const options = { now, keepCount: 1, maxAgeDays: 30 };
  const plan = sessionSync.planSyncBackupCleanup(backupRoot, {
    now, keepCount: 1, maxAgeDays: 30, measureBytes: true,
  });
  assert.equal(plan.totalCount, 8);
  assert.equal(plan.retainedRecovery, 2);
  assert.equal(plan.pendingCount, 4);
  assert.equal(plan.removableCount, 5, '已完成备份总可清理，过期或超出保留份数的待定备份可清理');
  const reasons = plan.items.map((item) => item.name + ':' + item.reason).sort();
  assert.deepEqual(reasons, [
    'sync-committed:completed',
    'sync-nostatus-new:over-limit',
    'sync-nostatus-old:expired',
    'sync-prepared-old:expired',
    'sync-rolled:completed',
  ]);

  const preview = storageUsage.previewSyncBackupCleanup(dataDir, options);
  assert.equal(preview.cleanableCount, 5);
  assert.equal(preview.keepCount, 1);
  assert.equal(preview.maxAgeDays, 30);
  assert.equal(preview.retainedRecovery, 2);
  assert.equal(preview.totalCount, 8);
  for (const item of preview.items) {
    assert.deepEqual(Object.keys(plain(item)).sort(), ['bytes', 'files', 'modifiedAt', 'reason'],
      '预览只回匿名占用信息，不带备份目录名');
  }
  const expectedBytes = preview.cleanableBytes;

  const run = storageUsage.runSyncBackupCleanup(dataDir, options);
  assert.equal(run.removed, 5);
  assert.equal(run.removedBytes, expectedBytes);
  assert.equal(run.skipped, 0);
  assert.equal(run.retainedRecovery, 2);
  for (const kept of ['sync-recovery', 'sync-committing', 'sync-prepared-new', 'other']) {
    assert.equal(fs.existsSync(path.join(backupRoot, kept)), true, '应保留: ' + kept);
  }
  assert.equal(fs.existsSync(path.join(backupRoot, 'sync-file')), true);
  for (const removed of ['sync-committed', 'sync-rolled', 'sync-nostatus-new', 'sync-nostatus-old', 'sync-prepared-old']) {
    assert.equal(fs.existsSync(path.join(backupRoot, removed)), false, '应清理: ' + removed);
  }

  // 缺省保留份数：仅按 30 天清理，不误删近期待定备份。
  const legacyRoot = path.join(dataDir, 'legacy-sync');
  const recentPending = path.join(legacyRoot, 'sync-recent');
  const oldPending = path.join(legacyRoot, 'sync-old');
  const completed = path.join(legacyRoot, 'sync-done');
  for (const dir of [recentPending, oldPending, completed]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(recentPending, 'journal.json'), JSON.stringify({ status: 'prepared' }));
  fs.writeFileSync(path.join(oldPending, 'journal.json'), JSON.stringify({ status: 'prepared' }));
  fs.writeFileSync(path.join(completed, 'journal.json'), JSON.stringify({ status: 'committed' }));
  fs.utimesSync(recentPending, new Date(now - DAY), new Date(now - DAY));
  fs.utimesSync(oldPending, new Date(now - 31 * DAY), new Date(now - 31 * DAY));
  const legacyPlan = sessionSync.planSyncBackupCleanup(legacyRoot, {
    now, maxAgeMs: 30 * DAY, measureBytes: false,
  });
  assert.deepEqual(legacyPlan.items.map((item) => item.name).sort(), ['sync-done', 'sync-old'],
    '缺省情况下清理已完成与超过 30 天的待定备份，近期待定备份保留');
  const legacyRun = sessionSync.pruneSyncBackups(legacyRoot, { now, maxAgeMs: 30 * DAY });
  assert.equal(legacyRun.removed, 2);
  assert.equal(fs.existsSync(recentPending), true);
  assert.equal(fs.existsSync(oldPending), false);
  assert.equal(fs.existsSync(completed), false);
  assert.equal(sessionSync.inspectSyncBackups(legacyRoot).count, 1);
});

test('客户端临时文件扫描不设条数或时长上限，并统计文件数', async (t) => {
  assert.doesNotMatch(clientTempSource, /MAX_ENTRIES|SCAN_TIMEOUT_MS|budget\.deadline/, '不能保留条目或时长截断');
  const dataDir = makeTempDir(t, 'workdaddy-temp-');
  const systemTemp = makeTempDir(t, 'workdaddy-temp-sys-');
  const root = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  const old = new Date(Date.now() - 10 * DAY);
  for (let index = 0; index < 40; index++) {
    touch(path.join(root, 'entry-' + index, 'file.bin'), 10, old);
    fs.utimesSync(path.join(root, 'entry-' + index), old, old);
  }
  const data = await clientTemp.inspectClientTemp(dataDir, WB_PROFILE, 'win32', { systemTempDir: systemTemp });
  assert.equal(data.supported, true);
  assert.equal(data.cleanableCount, 40);
  assert.equal(data.files, 40);
  assert.equal(data.cleanableFiles, 40);
  assert.equal(data.cleanableBytes, 400);
  assert.equal(data.listTruncated, false);

  const settings = clientTemp.readClientTempSettings(dataDir, WB_PROFILE, 'win32');
  assert.deepEqual(plain(settings), { supported: true, retentionDays: 7, pending: false, lastResult: null });
  const codeSettings = clientTemp.readClientTempSettings(dataDir, { id: 'codebuddy-cn' }, 'win32');
  assert.equal(codeSettings.supported, true, 'Windows CodeDaddy 也支持临时文件清理');
  assert.deepEqual(plain(clientTemp.readClientTempSettings(dataDir, { id: 'other-client' }, 'win32')), { supported: false });
  assert.deepEqual(plain(clientTemp.readClientTempSettings(dataDir, { id: 'codebuddy-cn', customTarget: true }, 'win32')), { supported: false });
  assert.deepEqual(plain(clientTemp.readClientTempSettings(dataDir, WB_PROFILE, 'darwin')), { supported: false });
  const codeRequest = clientTemp.requestClientTempCleanup(dataDir, { id: 'codebuddy-cn' }, true, 'win32');
  assert.equal(codeRequest.supported, true);
  assert.equal(codeRequest.pending, true);
  assert.throws(() => clientTemp.requestClientTempCleanup(dataDir, { id: 'codebuddy-cn', customTarget: true }, true, 'win32'),
    /仅 Windows 支持布尔值清理请求/);
});

test('客户端临时文件按产品前缀扫描系统临时目录，不混入其它产品', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-prefix-data-');
  const systemTemp = makeTempDir(t, 'workdaddy-prefix-sys-');
  const now = Date.now();
  const old = new Date(now - 10 * DAY);
  const fresh = new Date(now - DAY);
  // 系统临时目录里混放两个产品的临时项目与更新缓存。
  touch(path.join(systemTemp, 'codebuddy-old', 'cache.bin'), 1200, old);
  fs.utimesSync(path.join(systemTemp, 'codebuddy-old'), old, old);
  touch(path.join(systemTemp, 'codebuddy-update-1', 'Setup.exe'), 900, old);
  fs.utimesSync(path.join(systemTemp, 'codebuddy-update-1'), old, old);
  touch(path.join(systemTemp, 'codebuddy-fresh', 'x.bin'), 300, fresh);
  fs.utimesSync(path.join(systemTemp, 'codebuddy-fresh'), fresh, fresh);
  touch(path.join(systemTemp, 'workbuddy-old', 'cache.bin'), 700, old);
  fs.utimesSync(path.join(systemTemp, 'workbuddy-old'), old, old);
  touch(path.join(systemTemp, 'unrelated-old', 'x.bin'), 500, old);
  fs.utimesSync(path.join(systemTemp, 'unrelated-old'), old, old);
  touch(path.join(systemTemp, 'codebuddy-old-file.tmp'), 50, old);

  const code = await clientTemp.inspectClientTemp(dataDir, { id: 'codebuddy-cn', kind: 'codebuddy' }, 'win32', { systemTempDir: systemTemp });
  assert.equal(code.supported, true);
  assert.equal(code.bytes, 1200 + 900 + 300 + 50, '只统计 codebuddy- 前缀，不把 workbuddy- 与无关目录算进来');
  assert.equal(code.files, 4);
  assert.equal(code.cleanableCount, 2, '过期目录与过期普通文件可清理，更新缓存不算');
  assert.equal(code.cleanableBytes, 1250);
  assert.equal(code.cleanableFiles, 2);
  assert.doesNotMatch(JSON.stringify(code), /codebuddy-old|workbuddy-old|Setup\.exe/, '匿名清单不下发名称');

  const wb = await clientTemp.inspectClientTemp(dataDir, WB_PROFILE, 'win32', { systemTempDir: systemTemp });
  assert.equal(wb.bytes, 700, 'WorkBuddy 只统计 workbuddy- 前缀，不串到 CodeDaddy');
  assert.equal(wb.cleanableBytes, 700);
  assert.equal(wb.cleanableCount, 1);

  // 清理只删当前产品前缀且已过期的项，更新缓存与其它产品保持不动。
  clientTemp.requestClientTempCleanup(dataDir, { id: 'codebuddy-cn', kind: 'codebuddy' }, true, 'win32');
  const stateFile = path.join(dataDir, 'client-temp-cleanup-codebuddy-cn.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.requestedAt = now;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const run = await clientTemp.runPendingClientTempCleanup(dataDir, { id: 'codebuddy-cn', kind: 'codebuddy' }, {
    platform: 'win32', isStopped: () => true, systemTempDir: systemTemp,
  });
  assert.equal(run.removedEntries, 2);
  assert.equal(run.removedBytes, 1250);
  assert.equal(fs.existsSync(path.join(systemTemp, 'codebuddy-old')), false);
  assert.equal(fs.existsSync(path.join(systemTemp, 'codebuddy-old-file.tmp')), false);
  for (const kept of ['codebuddy-update-1', 'codebuddy-fresh', 'workbuddy-old', 'unrelated-old']) {
    assert.equal(fs.existsSync(path.join(systemTemp, kept)), true, '必须保留: ' + kept);
  }
});

test('临时文件清理按请求时间判断过期并跨启动续清直到全部完成', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-temp-run-');
  const systemTemp = makeTempDir(t, 'workdaddy-temp-run-sys-');
  const root = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  const now = Date.now();
  const old30 = new Date(now - 30 * DAY);
  const old25 = new Date(now - 25 * DAY);
  touch(path.join(root, 'old30.bin'), 30, old30);
  touch(path.join(root, 'old25.bin'), 20, old25);

  clientTemp.requestClientTempCleanup(dataDir, WB_PROFILE, true, 'win32');
  const stateFile = path.join(dataDir, 'client-temp-cleanup-workbuddy-cn.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.requestedAt = now - 20 * DAY;
  fs.writeFileSync(stateFile, JSON.stringify(state));

  const pendingView = await clientTemp.inspectClientTemp(dataDir, WB_PROFILE, 'win32', { systemTempDir: systemTemp });
  assert.equal(pendingView.pending, true);
  assert.equal(pendingView.cleanableCount, 1, '已安排清理后按请求时间减 7 天作为截止时间');
  assert.equal(pendingView.cleanableBytes, 30);

  clientTemp.requestClientTempCleanup(dataDir, WB_PROFILE, false, 'win32');
  const normalView = await clientTemp.inspectClientTemp(dataDir, WB_PROFILE, 'win32', { systemTempDir: systemTemp });
  assert.equal(normalView.pending, false);
  assert.equal(normalView.cleanableCount, 2, '未安排清理时按当前时间减 7 天判断');
  assert.equal(normalView.cleanableBytes, 50);

  clientTemp.requestClientTempCleanup(dataDir, WB_PROFILE, true, 'win32');
  const requested = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  for (const name of ['second-a.bin', 'second-b.bin', 'second-c.bin']) {
    touch(path.join(root, name), 100, new Date(requested.requestedAt - 9 * DAY));
  }
  const lockFile = path.join(dataDir, '.client-temp-cleanup-workbuddy-cn.lock');

  // 第一次启动：删除预算已耗尽，一项都不删但保留同一请求等待下次续清。
  const expired = await clientTemp.runPendingClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', isStopped: () => true, deleteBudgetMs: 100, systemTempDir: systemTemp,
    clock: (() => { const values = [1000, 2000]; let index = 0; return () => values[Math.min(index++, values.length - 1)]; })(),
  });
  assert.equal(expired.remaining, 5);
  assert.equal(expired.removedEntries, 0);
  assert.equal(expired.incomplete, true);
  assert.equal(fs.existsSync(lockFile), false, '到期退出也要释放锁');
  const afterFirst = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterFirst.pending, true);
  assert.equal(afterFirst.id, requested.id, '续清沿用同一个请求标识');
  assert.equal(afterFirst.requestedAt, requested.requestedAt, '续清沿用原请求时间');
  assert.equal(afterFirst.lastResult.remaining, 5);
  assert.equal(afterFirst.lastResult.finishedAt, 0);

  // 第二次启动：只来得及删一项，剩余项继续保持待清理。
  const partial = await clientTemp.runPendingClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', isStopped: () => true, deleteBudgetMs: 100, systemTempDir: systemTemp,
    clock: (() => { const values = [1000, 1050, 1200]; let index = 0; return () => values[Math.min(index++, values.length - 1)]; })(),
  });
  assert.equal(partial.removedEntries, 1);
  assert.equal(partial.remaining, 4);
  assert.equal(partial.incomplete, true);
  const afterSecond = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterSecond.pending, true);
  assert.equal(afterSecond.id, requested.id);
  assert.equal(afterSecond.lastResult.remaining, 4);
  assert.equal(fs.existsSync(lockFile), false);
  const remainingOnDisk = fs.readdirSync(root);
  assert.equal(remainingOnDisk.length, 4);

  // 第三次启动：剩余项全部清理完成，状态解除待清理并记录完成时间。
  const finished = await clientTemp.runPendingClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', isStopped: () => true, systemTempDir: systemTemp,
  });
  assert.equal(finished.removedEntries, 4);
  assert.equal(finished.remaining, undefined);
  assert.equal(fs.existsSync(lockFile), false);
  const afterThird = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterThird.pending, false);
  assert.equal(afterThird.lastResult.remaining, 0);
  assert.ok(afterThird.lastResult.finishedAt > 0);
  assert.deepEqual(fs.readdirSync(root), []);
  const finalSettings = clientTemp.readClientTempSettings(dataDir, WB_PROFILE, 'win32');
  assert.equal(finalSettings.pending, false);
  assert.equal(finalSettings.lastResult.removedEntries, 4);
  const notRequested = await clientTemp.runPendingClientTempCleanup(dataDir, WB_PROFILE, { platform: 'win32', systemTempDir: systemTemp });
  assert.equal(notRequested.skipped, 'not-requested');

  const corruptDir = makeTempDir(t, 'workdaddy-temp-corrupt-');
  fs.writeFileSync(path.join(corruptDir, 'client-temp-cleanup-workbuddy-cn.json'), '{bad');
  assert.throws(() => clientTemp.readClientTempSettings(corruptDir, WB_PROFILE, 'win32'),
    /临时文件清理设置无法读取 请检查数据目录/);
});

test('存储统计服务后台扫描并缓存，清理接口同步刷新对应分类', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-service-');
  const clientRoot = makeTempDir(t, 'workdaddy-service-client-');
  const systemTemp = makeTempDir(t, 'workdaddy-service-sys-');
  const now = Date.parse('2026-12-17T12:00:00Z');
  const old = new Date(Date.now() - 10 * DAY);

  touch(path.join(dataDir, 'daemon.log'), 3);
  touch(path.join(dataDir, 'daemon.log.1'), 9);
  const backupRoot = path.join(dataDir, 'session-sync-backups');
  const committed = path.join(backupRoot, 'sync-committed');
  fs.mkdirSync(committed, { recursive: true });
  fs.writeFileSync(path.join(committed, 'journal.json'), JSON.stringify({ status: 'committed' }));
  fs.writeFileSync(path.join(committed, 'blob.bin'), Buffer.alloc(100, 3));
  const recovery = path.join(backupRoot, 'sync-recovery');
  fs.mkdirSync(recovery, { recursive: true });
  fs.writeFileSync(path.join(recovery, 'journal.json'), JSON.stringify({ status: 'recovery-needed' }));
  touch(path.join(dataDir, 'models', 'm1.bin'), 40);
  touch(path.join(dataDir, 'shared-pool-backup', 'p.bin'), 60);
  touch(path.join(clientRoot, 'projects', 'a.jsonl'), 80);
  touch(path.join(clientRoot, 'other', 'o.bin'), 20);
  const tempRoot = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  touch(path.join(tempRoot, 'old.tmp'), 50, old);
  touch(path.join(tempRoot, 'fresh.tmp'), 7);

  const service = storageUsage.createStorageUsageService({
    dataDir,
    profile: { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: clientRoot, capabilities: { clientTempCleanup: true } },
    platform: 'win32',
    systemTempDir: systemTemp,
    sharedDataDir: () => dataDir,
    now: () => now,
  });
  const initial = service.getOverview({});
  assert.equal(initial.refreshing, true, '首次请求立即返回后台扫描状态，不阻塞 UI');
  assert.equal(initial.categories.logs.scanning, true);
  assert.equal(initial.categories.clientTemp.scanning, true);
  await service.refresh();
  const overview = plain(service.getOverview({}));
  assert.equal(overview.refreshing, false);
  assert.equal(overview.profile.id, 'workbuddy-cn');
  assert.equal(overview.profile.kind, 'workbuddy');
  assert.ok(overview.updatedAt > 0);
  assert.equal(overview.categories.logs.cleanableCount, 1);
  assert.equal(overview.categories.logs.cleanableBytes, 9);
  assert.equal(overview.categories.logs.bytes, 12);
  assert.equal(overview.categories.logs.files, 2);
  assert.equal(overview.categories.backups.cleanableCount, 1);
  assert.equal(overview.categories.backups.sync.count, 2);
  assert.equal(overview.categories.backups.sync.recoveryCount, 1);
  assert.equal(overview.categories.backups.models.bytes, 40);
  assert.equal(overview.categories.backups.pool.bytes, 60);
  assert.equal(overview.categories.clientData.readOnly, true);
  assert.equal(overview.categories.clientData.bytes, 100);
  assert.deepEqual(overview.categories.clientData.transcripts, { bytes: 80, files: 1 });
  assert.deepEqual(overview.categories.clientData.ancillary, { bytes: 20, files: 1 });
  assert.equal(overview.categories.clientTemp.supported, true);
  assert.equal(overview.categories.clientTemp.cleanableCount, 1);
  assert.equal(overview.categories.clientTemp.cleanableBytes, 50);
  assert.equal(overview.categories.clientTemp.files, 2);
  assert.equal(overview.categories.clientTemp.retentionDays, 7);

  const tempView = plain(service.getClientTemp());
  assert.equal(tempView.scanning, false);
  assert.equal(tempView.pending, false);
  assert.equal(tempView.cleanableBytes, 50);

  // 缓存期内不重新扫描；强制刷新后才更新统计。
  touch(path.join(tempRoot, 'second.tmp'), 30, old);
  assert.equal(service.getOverview({}).categories.clientTemp.cleanableBytes, 50);
  await flush();
  assert.equal(service.getOverview({}).categories.clientTemp.cleanableBytes, 50);
  const forced = service.getClientTemp({ refresh: true });
  assert.equal(forced.scanning, true);
  await service.refresh('clientTemp');
  const refreshed = plain(service.getOverview({ refresh: true }));
  assert.equal(refreshed.refreshing, true);
  await service.refresh();
  assert.equal(plain(service.getClientTemp()).cleanableBytes, 80);

  // 服务方法名与模块级函数同名时仍必须调用模块函数，而不是递归自身。
  const logPreview = plain(service.previewLogCleanup());
  assert.equal(logPreview.cleanableCount, 1);
  assert.equal(logPreview.cleanableBytes, 9);
  const backupPreview = plain(service.previewSyncBackupCleanup());
  assert.equal(backupPreview.keepCount, 1);
  assert.equal(backupPreview.maxAgeDays, 30);
  assert.equal(backupPreview.cleanableCount, 1);
  assert.equal(backupPreview.retainedRecovery, 1);
  const logRun = plain(service.runLogCleanup());
  assert.deepEqual(logRun, { removed: 1, removedBytes: 9, skipped: 0 });
  const backupRun = plain(service.runSyncBackupCleanup());
  assert.equal(backupRun.removed, 1);
  assert.equal(backupRun.retainedRecovery, 1);
  await service.refresh();
  const after = plain(service.getOverview({}));
  assert.equal(after.categories.logs.cleanableCount, 0);
  assert.equal(after.categories.logs.files, 1);
  assert.equal(after.categories.backups.sync.count, 1);
  assert.equal(after.categories.backups.sync.recoveryCount, 1);
  assert.equal(after.categories.backups.cleanableCount, 0);
  assert.equal(after.categories.backups.models.bytes, 40);
  assert.equal(after.categories.backups.pool.bytes, 60);
});

test('存储统计服务对不支持的临时文件平台与损坏设置给出明确状态', async (t) => {
  assert.throws(() => storageUsage.createStorageUsageService({ dataDir: '' }), /数据目录必须是绝对路径/);
  const dataDir = makeTempDir(t, 'workdaddy-service-unsupported-');
  const systemTemp = makeTempDir(t, 'workdaddy-service-unsupported-sys-');
  const codeSupportedView = plain(storageUsage.createStorageUsageService({
    dataDir, profile: { id: 'codebuddy-cn', kind: 'codebuddy', capabilities: { clientTempCleanup: true } },
    platform: 'win32', systemTempDir: systemTemp, sharedDataDir: dataDir,
  }).getClientTemp());
  assert.equal(codeSupportedView.supported, true, 'Windows CodeDaddy 使用自己的临时目录统计');
  const codeService = storageUsage.createStorageUsageService({
    dataDir, profile: { id: 'codebuddy-cn', kind: 'codebuddy', capabilities: { clientTempCleanup: false } },
    platform: 'win32', systemTempDir: systemTemp, sharedDataDir: dataDir,
  });
  const unsupported = plain(codeService.getClientTemp());
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.scanning, false);
  assert.equal(unsupported.cleanableItems, undefined);

  const macService = storageUsage.createStorageUsageService({
    dataDir, profile: { id: 'workbuddy-cn', kind: 'workbuddy', capabilities: { clientTempCleanup: true } },
    platform: 'darwin', sharedDataDir: dataDir,
  });
  assert.equal(plain(macService.getClientTemp()).supported, false);

  fs.writeFileSync(path.join(dataDir, 'client-temp-cleanup-workbuddy-cn.json'), '{bad');
  const brokenService = storageUsage.createStorageUsageService({
    dataDir, profile: { id: 'workbuddy-cn', kind: 'workbuddy', capabilities: { clientTempCleanup: true } },
    platform: 'win32', systemTempDir: systemTemp, sharedDataDir: dataDir,
  });
  const broken = plain(brokenService.getClientTemp());
  assert.equal(broken.supported, true);
  assert.match(broken.error, /临时文件清理设置无法读取/);
  await brokenService.refresh('clientTemp');
  const after = plain(brokenService.getClientTemp());
  assert.equal(after.updatedAt, 0);
  assert.match(after.error, /临时文件清理设置无法读取/);
});

function makeUiElement() {
  return {
    textContent: '',
    disabled: false,
    style: {},
    handlers: {},
    addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); },
    removeEventListener() {},
    click() {
      for (const fn of this.handlers.click || []) fn({ stopPropagation() {} });
    },
  };
}

function overviewFixture(overrides = {}) {
  const baseClientTemp = {
    supported: true, scanning: false, updatedAt: NOW_UI, pending: false,
    bytes: 4 * MB, cleanableBytes: 1 * MB, cleanableCount: 1, cleanableItems: [],
    listTruncated: false, lastResult: null, retentionDays: 7, files: 3, error: null,
  };
  const baseLogs = {
    bytes: 5 * MB, files: 10, cleanableBytes: 2 * MB, cleanableCount: 2,
    scanning: false, updatedAt: NOW_UI, error: null,
  };
  const baseBackups = {
    bytes: 7 * MB, files: 20, cleanableBytes: 3 * MB, cleanableCount: 3,
    scanning: false, updatedAt: NOW_UI, error: null,
  };
  const baseClientData = {
    bytes: 9 * MB, files: 30, transcripts: { bytes: 6 * MB, files: 20 },
    ancillary: { bytes: 3 * MB, files: 10 }, readOnly: true, incomplete: false,
    scanning: false, updatedAt: NOW_UI, error: null,
  };
  return {
    ok: true,
    profile: { id: 'workbuddy-cn', kind: 'workbuddy' },
    updatedAt: overrides.updatedAt === undefined ? NOW_UI : overrides.updatedAt,
    refreshing: overrides.refreshing === true,
    categories: {
      clientTemp: { ...baseClientTemp, ...(overrides.clientTemp || {}) },
      logs: { ...baseLogs, ...(overrides.logs || {}) },
      backups: { ...baseBackups, ...(overrides.backups || {}) },
      clientData: { ...baseClientData, ...(overrides.clientData || {}) },
    },
  };
}

function storageUiHarness(options = {}) {
  const ids = [
    'wbs-storage-card', 'wbs-storage-refresh', 'wbs-storage-updated',
    'wbs-storage-logs-status', 'wbs-storage-logs-clean',
    'wbs-storage-backups-status', 'wbs-storage-backups-clean',
    'wbs-storage-client-status', 'wbs-storage-client-detail',
  ];
  const elements = {};
  for (const id of ids) elements[id] = makeUiElement();
  elements['wbs-storage-logs-clean'].disabled = true;
  elements['wbs-storage-logs-clean'].textContent = '清理旧日志';
  elements['wbs-storage-logs-status'].textContent = '正在统计运行日志';
  elements['wbs-storage-backups-clean'].disabled = true;
  elements['wbs-storage-backups-clean'].textContent = '清理旧备份';
  elements['wbs-storage-backups-status'].textContent = '正在统计备份';
  elements['wbs-storage-client-status'].textContent = '正在统计客户端数据';
  elements['wbs-storage-updated'].textContent = '正在统计';
  const card = {
    querySelector(selector) { return elements[selector.replace(/^#/, '')] || null; },
  };
  const pcPane = {
    querySelector(selector) { return selector === '#wbs-storage-card' ? card : null; },
  };
  const calls = { api: [], toasts: [], confirms: [], disposers: [], tempRenders: [], timers: [], cleared: [] };
  const sandbox = {
    pcPane,
    root: {},
    wbsCleanupTr: (value) => value,
    wbsFormatListTime: (ms) => (ms ? '2026/12/01 10:00' : ''),
    wbsConfirm: (opts) => calls.confirms.push(opts),
    toast: (msg, isError) => calls.toasts.push({ msg, isError }),
    registerDisposer: (fn) => calls.disposers.push(fn),
    setTimeout: (fn, ms) => {
      const timer = { id: calls.timers.length + 1, fn, ms, cleared: false };
      calls.timers.push(timer);
      return timer.id;
    },
    clearTimeout: (id) => {
      calls.cleared.push(id);
      const timer = calls.timers.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
    api: (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      const request = { url, method: (opts && opts.method) || 'GET', body };
      calls.api.push(request);
      try {
        const result = options.onApi ? options.onApi(request, calls) : overviewFixture();
        return Promise.resolve(result);
      } catch (error) {
        return Promise.reject(error);
      }
    },
    Promise, JSON, Number, String, Array, Object, Error, Math,
  };
  vm.createContext(sandbox);
  const start = injectSource.indexOf('function wireStorageUsage(tempUi) {');
  const end = injectSource.indexOf('function wireClientLaunchSettings() {', start);
  assert.ok(start > 0 && end > start, 'wireStorageUsage 源码必须可定位');
  vm.runInContext(injectSource.slice(start, end), sandbox, { filename: 'inject-storage-usage.js' });
  const tempUi = { render: (data) => calls.tempRenders.push(data) };
  return { sandbox, calls, elements, tempUi, card };
}

test('占用清理卡渲染四类统计并在后台刷新时轮询，销毁时清理定时器', async () => {
  const h = storageUiHarness({ onApi: () => overviewFixture({ clientData: { incomplete: true } }) });
  h.sandbox.wireStorageUsage(h.tempUi);
  await flush();
  assert.equal(h.calls.api[0].url, '/api/storage/overview');
  assert.equal(h.calls.tempRenders.length, 1);
  assert.equal(h.calls.tempRenders[0].supported, true);
  assert.equal(h.elements['wbs-storage-logs-status'].textContent, '占用 5.0 MB 共 10 个文件 可清理 2.0 MB 共 2 个旧文件');
  assert.equal(h.elements['wbs-storage-logs-clean'].disabled, false);
  assert.equal(h.elements['wbs-storage-backups-status'].textContent, '占用 7.0 MB 共 20 个文件 可清理 3.0 MB 共 3 项');
  assert.equal(h.elements['wbs-storage-backups-clean'].disabled, false);
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '占用 9.0 MB 共 30 个文件 仅展示 不提供清理 统计不完整');
  assert.equal(h.elements['wbs-storage-client-detail'].textContent, '会话转录 6.0 MB 附属数据 3.0 MB');
  assert.equal(h.elements['wbs-storage-updated'].textContent, '统计于 2026/12/01 10:00');
  assert.equal(h.calls.disposers.length, 1);

  h.elements['wbs-storage-refresh'].click();
  await flush();
  assert.equal(h.calls.api[1].url, '/api/storage/overview?refresh=1');
  assert.equal(h.calls.api[1].method, 'GET');

  const scanning = storageUiHarness({
    onApi: () => overviewFixture({
      refreshing: true, updatedAt: 0,
      logs: { scanning: true, updatedAt: 0 },
      backups: { scanning: true, updatedAt: 0 },
      clientData: { scanning: true, updatedAt: 0 },
      clientTemp: { scanning: true, updatedAt: 0 },
    }),
  });
  scanning.sandbox.wireStorageUsage(scanning.tempUi);
  await flush();
  assert.equal(scanning.elements['wbs-storage-updated'].textContent, '正在统计');
  assert.equal(scanning.elements['wbs-storage-logs-status'].textContent, '正在统计运行日志');
  assert.equal(scanning.elements['wbs-storage-logs-clean'].disabled, true);
  assert.equal(scanning.elements['wbs-storage-backups-status'].textContent, '正在统计备份');
  assert.equal(scanning.elements['wbs-storage-client-status'].textContent, '正在统计客户端数据');
  assert.equal(scanning.calls.timers.length, 1, '后台扫描中安排一次轮询');
  assert.equal(scanning.calls.timers[0].ms, 1200);
  scanning.calls.disposers[0]();
  assert.deepEqual(scanning.calls.cleared, [1], '销毁时清理轮询定时器');
  const apiCount = scanning.calls.api.length;
  scanning.calls.timers[0].fn();
  await flush();
  assert.equal(scanning.calls.api.length, apiCount, '销毁后轮询不再继续请求');
});

test('旧日志清理先预览再确认，取消不提交清理', async () => {
  const h = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      if (request.body && request.body.preview) {
        return {
          ok: true, preview: true,
          items: [
            { bytes: 1536, modifiedAt: 1764554400000 },
            { bytes: 512, modifiedAt: 1764554400000 },
          ],
          cleanableCount: 12,
          cleanableBytes: 2 * MB,
        };
      }
      return { ok: true, removed: 2, removedBytes: 2 * MB, skipped: 0 };
    },
  });
  h.sandbox.wireStorageUsage(h.tempUi);
  await flush();
  const button = h.elements['wbs-storage-logs-clean'];
  assert.equal(button.disabled, false);

  button.click();
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '核对中');
  await flush();
  assert.equal(h.calls.api[1].url, '/api/storage/logs/cleanup');
  assert.deepEqual(h.calls.api[1].body, { preview: true });
  assert.equal(h.calls.confirms.length, 1);
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '清理旧日志');
  assert.equal(confirm.okText, '清理');
  assert.deepEqual(Array.from(confirm.lines), [
    '保留当前日志 只清理旧的轮转日志和过期更新日志',
    '本次可清理 12 项 共 2.0 MB',
  ]);
  assert.equal(confirm.list.length, 2);
  assert.equal(confirm.list[0].title, '旧日志 1');
  assert.equal(confirm.list[0].sub, '1.5 KB 修改于 2026/12/01 10:00');
  assert.equal(confirm.list[1].title, '旧日志 2');
  assert.equal(confirm.list[1].sub, '512 B 修改于 2026/12/01 10:00');
  assert.equal(confirm.listMore, '仅列出前 2 个 共 12 个');
  assert.equal(button.disabled, true, '确认框打开期间按钮保持禁用');
  assert.equal(h.calls.api.length, 2, '确认前不能提交清理');

  confirm.onCancel();
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '清理旧日志');
  assert.equal(h.calls.api.length, 2);

  button.click();
  await flush();
  const second = h.calls.confirms[1];
  second.onConfirm();
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '清理中');
  await flush();
  assert.equal(h.calls.api[3].url, '/api/storage/logs/cleanup');
  assert.deepEqual(h.calls.api[3].body, { confirm: true });
  assert.deepEqual(h.calls.toasts[0], { msg: '已清理 2 个旧日志 释放 2.0 MB', isError: false });
  assert.equal(h.calls.api[4].url, '/api/storage/overview?refresh=1');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '清理旧日志');
});

test('旧备份清理固定保留最近一份与 30 天，空清单与失败不降级清理', async () => {
  const h = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      if (request.body && request.body.preview) {
        return {
          ok: true, preview: true,
          items: [{ bytes: MB, modifiedAt: 1764554400000 }],
          cleanableCount: 1,
          cleanableBytes: MB,
        };
      }
      return { ok: true, removed: 1, removedBytes: MB, skipped: 0 };
    },
  });
  h.sandbox.wireStorageUsage(h.tempUi);
  await flush();
  const button = h.elements['wbs-storage-backups-clean'];
  button.click();
  await flush();
  assert.deepEqual(h.calls.api[1].body, { preview: true, keepCount: 1, maxAgeDays: 30 });
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '清理旧备份');
  assert.equal(confirm.lines[0], '保留待恢复的备份和最近一份同步备份 其余已结束或超过 30 天的旧备份会被清理');
  assert.equal(confirm.lines[1], '本次可清理 1 项 共 1.0 MB');
  assert.equal(confirm.list[0].title, '旧备份 1');
  assert.equal(confirm.listMore, '');
  confirm.onConfirm();
  await flush();
  assert.deepEqual(h.calls.api[2].body, { confirm: true, keepCount: 1, maxAgeDays: 30 });
  assert.deepEqual(h.calls.toasts[0], { msg: '已清理 1 个旧备份 释放 1.0 MB', isError: false });

  const empty = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      return { ok: true, items: [], cleanableCount: 0, cleanableBytes: 0 };
    },
  });
  empty.sandbox.wireStorageUsage(empty.tempUi);
  await flush();
  empty.elements['wbs-storage-backups-clean'].click();
  await flush();
  assert.equal(empty.calls.confirms.length, 0, '空清单不弹确认');
  assert.equal(empty.calls.api.length, 2, '空清单不发起清理');
  assert.deepEqual(empty.calls.toasts[0], {
    msg: '没有可清理的旧备份 共享池备份和模型备份保留不清理', isError: false,
  });
  assert.equal(empty.elements['wbs-storage-backups-clean'].disabled, false);

  const logsEmpty = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      return { ok: true, items: [], cleanableCount: 0, cleanableBytes: 0 };
    },
  });
  logsEmpty.sandbox.wireStorageUsage(logsEmpty.tempUi);
  await flush();
  logsEmpty.elements['wbs-storage-logs-clean'].click();
  await flush();
  assert.equal(logsEmpty.calls.toasts[0].msg, '没有可清理的旧日志');

  const previewFailed = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      throw new Error('网络断开');
    },
  });
  previewFailed.sandbox.wireStorageUsage(previewFailed.tempUi);
  await flush();
  previewFailed.elements['wbs-storage-logs-clean'].click();
  await flush();
  assert.equal(previewFailed.calls.confirms.length, 0, '预览失败不弹确认');
  assert.equal(previewFailed.calls.api.length, 2, '预览失败不能降级确认清理');
  assert.equal(previewFailed.calls.toasts[0].isError, true);
  assert.match(previewFailed.calls.toasts[0].msg, /^读取清理清单失败 /);
  assert.equal(previewFailed.elements['wbs-storage-logs-clean'].disabled, false);
  assert.equal(previewFailed.elements['wbs-storage-logs-clean'].textContent, '清理旧日志');

  const confirmFailed = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      if (request.body && request.body.preview) {
        return { ok: true, items: [{ bytes: 10, modifiedAt: 1764554400000 }], cleanableCount: 1, cleanableBytes: 10 };
      }
      return Promise.reject(new Error(''));
    },
  });
  confirmFailed.sandbox.wireStorageUsage(confirmFailed.tempUi);
  await flush();
  confirmFailed.elements['wbs-storage-backups-clean'].click();
  await flush();
  confirmFailed.calls.confirms[0].onConfirm();
  await flush();
  assert.deepEqual(confirmFailed.calls.toasts[0], { msg: '清理旧备份失败 请重试', isError: true });
  assert.equal(confirmFailed.elements['wbs-storage-backups-clean'].disabled, false);
  assert.equal(confirmFailed.elements['wbs-storage-backups-clean'].textContent, '清理旧备份');
});

test('旧日志与旧备份没有可清理项时按钮保持可点并提示保留原因', async () => {
  for (const kind of ['logs', 'backups']) {
    const h = storageUiHarness({
      onApi: (request) => {
        if (request.url.startsWith('/api/storage/overview')) {
          return overviewFixture({
            logs: { cleanableCount: 0, cleanableBytes: 0 },
            backups: { cleanableCount: 0, cleanableBytes: 0 },
          });
        }
        return { ok: true, items: [], cleanableCount: 0, cleanableBytes: 0 };
      },
    });
    h.sandbox.wireStorageUsage(h.tempUi);
    await flush();
    const button = h.elements[`wbs-storage-${kind}-clean`];
    assert.equal(button.disabled, false, `${kind} 统计完成后即使没有可清理项也不能置灰`);
    button.click();
    assert.equal(button.disabled, true, '核对清单期间保持防重入');
    await flush();
    assert.equal(h.calls.api[1].url, `/api/storage/${kind}/cleanup`);
    assert.deepEqual(h.calls.api[1].body, kind === 'logs'
      ? { preview: true }
      : { preview: true, keepCount: 1, maxAgeDays: 30 });
    assert.equal(h.calls.confirms.length, 0, '空清单不弹确认框');
    assert.equal(h.calls.api.length, 2, '空清单不能发起清理');
    assert.deepEqual(h.calls.toasts[0], {
      msg: kind === 'logs' ? '没有可清理的旧日志' : '没有可清理的旧备份 共享池备份和模型备份保留不清理',
      isError: false,
    });
    assert.equal(button.disabled, false, '空清单提示后按钮恢复可点');
  }
});

function clientTempUiHarness(options = {}) {
  const calls = { api: [], toasts: [], disposers: [], timers: [], cleared: [] };
  const elements = {};
  for (const id of ['wbs-client-temp-status', 'wbs-client-temp-clean']) {
    elements[id] = makeUiElement();
  }
  const card = {
    style: {},
    querySelector(selector) { return elements[selector.replace(/^#/, '')] || null; },
  };
  const sandbox = {
    pcPane: { querySelector: (selector) => (selector === '#wbs-client-temp-card' ? card : null) },
    document: { createElement: () => makeUiElement() },
    root: { appendChild() {} },
    WBS_BRAND: 'WorkDaddy',
    esc: (value) => String(value == null ? '' : value),
    wbsCleanupTr: (value) => value,
    wbsFormatListTime: (ms) => (ms ? '2026/12/01 10:00' : ''),
    applyI18n() {},
    registerDisposer: (fn) => calls.disposers.push(fn),
    toast: (msg, isError) => calls.toasts.push({ msg, isError }),
    setTimeout: (fn, ms) => {
      const timer = { id: calls.timers.length + 1, fn, ms, cleared: false };
      calls.timers.push(timer);
      return timer.id;
    },
    clearTimeout: (id) => {
      calls.cleared.push(id);
      const timer = calls.timers.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
    api: (url) => {
      calls.api.push({ url });
      return Promise.resolve(options.data ? options.data(calls.api.length, url) : {});
    },
    Promise, JSON, Number, String, Array, Object, Error, Math,
  };
  vm.createContext(sandbox);
  const start = injectSource.indexOf('function wireClientTempCleanup() {');
  const end = injectSource.indexOf('// 电脑页占用清理卡', start);
  assert.ok(start > 0 && end > start, 'wireClientTempCleanup 源码必须可定位');
  vm.runInContext(injectSource.slice(start, end), sandbox, { filename: 'inject-client-temp.js' });
  return { sandbox, calls, elements, card };
}

test('临时文件统计扫描中轮询接口直到可展示结果', async () => {
  const h = clientTempUiHarness({
    data: (count, url) => {
      if (count === 1) {
        return { supported: true, scanning: true, updatedAt: 0, pending: false, bytes: 0, cleanableBytes: 0, cleanableItems: [] };
      }
      return {
        supported: true, scanning: false, updatedAt: 1, pending: false,
        bytes: 2 * MB, files: 4, cleanableBytes: 0, cleanableCount: 0, cleanableItems: [],
      };
    },
  });
  const ui = h.sandbox.wireClientTempCleanup();
  assert.equal(ui.render !== undefined, true);
  ui.render({ supported: true, scanning: true, updatedAt: 0, pending: false });
  assert.equal(h.elements['wbs-client-temp-status'].textContent, '正在统计临时文件');
  h.elements['wbs-client-temp-clean'].click();
  await flush();
  assert.equal(h.calls.api[0].url, '/api/client-temp');
  assert.equal(h.elements['wbs-client-temp-status'].textContent, '正在统计临时文件');
  assert.equal(h.calls.timers.length, 1, '扫描中安排下一次轮询');
  assert.equal(h.calls.timers[0].ms, 1000);
  h.calls.timers[0].fn();
  await flush();
  assert.equal(h.calls.api[1].url, '/api/client-temp');
  assert.equal(h.elements['wbs-client-temp-status'].textContent, '占用 2.0 MB 可清理 0.0 MB 共 4 个文件');
  assert.equal(h.elements['wbs-client-temp-clean'].disabled, false);
});

function routeBlock() {
  const start = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/client-temp') {");
  const end = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/client-launch-settings') {", start);
  assert.ok(start > 0 && end > start, '存储与临时文件路由源码必须可定位');
  return daemonSource.slice(start, end);
}

function makeStorageStubs(overrides = {}) {
  const calls = { requestClientTempCleanup: [] };
  const storageUsage = {
    getClientTemp(opts) {
      calls.getClientTemp = opts;
      return { supported: true, bytes: 5, files: 1, cleanableBytes: 0, cleanableItems: [] };
    },
    getOverview(opts) {
      calls.getOverview = opts;
      return { profile: { id: 'workbuddy-cn', kind: 'workbuddy' }, updatedAt: 1, refreshing: false, categories: {} };
    },
    previewLogCleanup() {
      calls.previewLogCleanup = (calls.previewLogCleanup || 0) + 1;
      return { items: [{ bytes: 3, modifiedAt: 1, kind: 'rotated' }], cleanableCount: 1, cleanableBytes: 3 };
    },
    runLogCleanup() {
      calls.runLogCleanup = (calls.runLogCleanup || 0) + 1;
      return { removed: 1, removedBytes: 3, skipped: 0 };
    },
    previewSyncBackupCleanup(opts) {
      calls.previewSyncBackupCleanup = opts;
      return { items: [{ bytes: 4, modifiedAt: 1, reason: 'completed' }], cleanableCount: 1, cleanableBytes: 4 };
    },
    runSyncBackupCleanup(opts) {
      calls.runSyncBackupCleanup = opts;
      return { removed: 1, removedBytes: 4, skipped: 0, retainedRecovery: 0 };
    },
  };
  if (overrides.getClientTemp) storageUsage.getClientTemp = overrides.getClientTemp;
  if (overrides.getOverview) storageUsage.getOverview = overrides.getOverview;
  if (overrides.previewLogCleanup) storageUsage.previewLogCleanup = overrides.previewLogCleanup;
  if (overrides.runLogCleanup) storageUsage.runLogCleanup = overrides.runLogCleanup;
  if (overrides.previewSyncBackupCleanup) storageUsage.previewSyncBackupCleanup = overrides.previewSyncBackupCleanup;
  if (overrides.runSyncBackupCleanup) storageUsage.runSyncBackupCleanup = overrides.runSyncBackupCleanup;
  return { storageUsage, calls };
}

async function callRoute(context, { method, path: pathname, body, profile, platform }) {
  const url = new URL('http://127.0.0.1:47832' + pathname);
  const records = [];
  const json = (res, code, obj) => { records.push({ code, obj }); return code; };
  const readBody = () => Promise.resolve(body === undefined ? {} : body);
  const contextSandbox = { URL };
  vm.createContext(contextSandbox);
  const block = vm.runInContext(
    '(async function (p, req, res, url, json, readBody, storageUsage, PROFILE, DATA_DIR, requestClientTempCleanup, process) {\n' +
      routeBlock() + '\n})',
    contextSandbox,
    { filename: 'daemon-storage-routes.js' }
  );
  await block(
    url.pathname,
    { method, headers: {} },
    {},
    url,
    json,
    readBody,
    context.storageUsage,
    profile || { id: 'workbuddy-cn', capabilities: { clientTempCleanup: true } },
    'C:\\data',
    (dataDir, activeProfile, pending) => {
      if (context.calls) context.calls.requestClientTempCleanup.push({ dataDir, pending });
      return { supported: true, pending };
    },
    { platform: platform || 'win32' }
  );
  assert.equal(records.length, 1, '路由必须恰好返回一次响应');
  return { code: records[0].code, body: plain(records[0].obj) };
}

test('临时文件与存储清理路由校验参数并返回预期状态码', async () => {
  let stub = makeStorageStubs();
  let out = await callRoute({ ...stub }, { method: 'GET', path: '/api/client-temp?refresh=1' });
  assert.equal(out.code, 200);
  assert.deepEqual(plain(stub.calls.getClientTemp), { refresh: true });
  assert.equal(out.body.ok, true);
  assert.equal(out.body.bytes, 5);

  out = await callRoute({ ...stub }, {
    method: 'GET', path: '/api/client-temp',
    profile: { id: 'codebuddy-cn', capabilities: { clientTempCleanup: false } },
  });
  assert.equal(out.code, 400);
  assert.equal(out.body.error, '当前客户端不支持清理客户端临时文件');

  out = await callRoute({ ...makeStorageStubs() }, {
    method: 'GET', path: '/api/client-temp',
    profile: { id: 'codebuddy-cn', capabilities: { clientTempCleanup: true } },
  });
  assert.equal(out.code, 200, 'Windows CodeDaddy 的临时文件接口必须可用');
  assert.equal(out.body.ok, true);

  const errorView = makeStorageStubs({
    getClientTemp: () => ({ supported: true, error: '临时文件清理设置无法读取', updatedAt: 0 }),
  });
  out = await callRoute(errorView, { method: 'GET', path: '/api/client-temp' });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '无法统计临时文件 请检查目录权限后重试');
  assert.equal(out.body.ok, false);

  const throwView = makeStorageStubs({ getClientTemp: () => { throw new Error('boom'); } });
  out = await callRoute(throwView, { method: 'GET', path: '/api/client-temp' });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '无法统计临时文件 请检查目录权限后重试');

  stub = makeStorageStubs();
  out = await callRoute(stub, {
    method: 'POST', path: '/api/client-temp', body: { pending: true },
  });
  assert.equal(out.code, 200);
  assert.equal(out.body.pending, true);
  assert.deepEqual(stub.calls.requestClientTempCleanup, [{ dataDir: 'C:\\data', pending: true }]);

  out = await callRoute(stub, {
    method: 'POST', path: '/api/client-temp', body: { pending: true }, platform: 'darwin',
  });
  assert.equal(out.code, 400);
  assert.equal(out.body.error, '当前客户端不支持此清理请求');
  out = await callRoute(stub, {
    method: 'POST', path: '/api/client-temp', body: {},
  });
  assert.equal(out.code, 400);
  out = await callRoute(stub, {
    method: 'POST', path: '/api/client-temp', body: { pending: true },
    profile: { id: 'codebuddy-cn', capabilities: { clientTempCleanup: false } },
  });
  assert.equal(out.code, 400);
  assert.equal(stub.calls.requestClientTempCleanup.length, 1, '不支持的请求不能写入安排状态');

  const codeStub = makeStorageStubs();
  out = await callRoute(codeStub, {
    method: 'POST', path: '/api/client-temp', body: { pending: true },
    profile: { id: 'codebuddy-cn', capabilities: { clientTempCleanup: true } },
  });
  assert.equal(out.code, 200, 'Windows CodeDaddy 可以写入下次启动清理请求');
  assert.deepEqual(codeStub.calls.requestClientTempCleanup, [{ dataDir: 'C:\\data', pending: true }]);

  stub = makeStorageStubs();
  out = await callRoute(stub, { method: 'GET', path: '/api/storage/overview?refresh=1' });
  assert.equal(out.code, 200);
  assert.deepEqual(plain(stub.calls.getOverview), { refresh: true });
  assert.equal(out.body.refreshing, false);
  out = await callRoute(stub, { method: 'GET', path: '/api/storage/overview' });
  assert.deepEqual(plain(stub.calls.getOverview), { refresh: false });

  const overviewError = makeStorageStubs({ getOverview: () => { throw new Error('磁盘不可读'); } });
  out = await callRoute(overviewError, { method: 'GET', path: '/api/storage/overview' });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '磁盘不可读');

  stub = makeStorageStubs();
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: {} });
  assert.equal(out.code, 400);
  assert.equal(out.body.error, '清理请求无效');
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: { preview: false } });
  assert.equal(out.code, 400);
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: { preview: true } });
  assert.equal(out.code, 200);
  assert.equal(out.body.preview, true);
  assert.equal(out.body.cleanableCount, 1);
  assert.equal(stub.calls.previewLogCleanup, 1);
  assert.equal(stub.calls.runLogCleanup, undefined, '预览不能执行清理');
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: { confirm: true } });
  assert.equal(out.code, 200);
  assert.equal(out.body.removed, 1);
  assert.equal(stub.calls.runLogCleanup, 1);
  const logRunError = makeStorageStubs({ runLogCleanup: () => { throw new Error(''); } });
  out = await callRoute(logRunError, { method: 'POST', path: '/api/storage/logs/cleanup', body: { confirm: true } });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '清理旧日志失败 请重试');

  stub = makeStorageStubs();
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/backups/cleanup', body: {} });
  assert.equal(out.code, 400);
  assert.equal(out.body.error, '清理请求无效');
  for (const keepCount of [1.5, -1, 101, 'abc', null]) {
    out = await callRoute(stub, {
      method: 'POST', path: '/api/storage/backups/cleanup', body: { preview: true, keepCount },
    });
    assert.equal(out.code, 400, 'keepCount 非法必须拒绝: ' + keepCount);
    assert.equal(out.body.error, '保留份数必须是 0 到 100 的整数');
  }
  for (const maxAgeDays of [0, 366, -1, 'abc', null]) {
    out = await callRoute(stub, {
      method: 'POST', path: '/api/storage/backups/cleanup', body: { preview: true, maxAgeDays },
    });
    assert.equal(out.code, 400, 'maxAgeDays 非法必须拒绝: ' + maxAgeDays);
    assert.equal(out.body.error, '保留天数必须在 1 到 365 之间');
  }
  assert.equal(stub.calls.previewSyncBackupCleanup, undefined, '非法参数不能进入预览');
  assert.equal(stub.calls.runSyncBackupCleanup, undefined);

  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/backups/cleanup',
    body: { preview: true, keepCount: 2, maxAgeDays: 7 },
  });
  assert.equal(out.code, 200);
  assert.equal(out.body.preview, true);
  assert.deepEqual(plain(stub.calls.previewSyncBackupCleanup), { keepCount: 2, maxAgeDays: 7 });
  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/backups/cleanup',
    body: { preview: true, keepCount: 0, maxAgeDays: 365 },
  });
  assert.equal(out.code, 200);
  assert.deepEqual(plain(stub.calls.previewSyncBackupCleanup), { keepCount: 0, maxAgeDays: 365 });
  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/backups/cleanup', body: { confirm: true },
  });
  assert.equal(out.code, 200);
  assert.equal(out.body.removed, 1);
  assert.deepEqual(plain(stub.calls.runSyncBackupCleanup), {});
  const backupRunError = makeStorageStubs({ runSyncBackupCleanup: () => { throw new Error('清理失败原因'); } });
  out = await callRoute(backupRunError, { method: 'POST', path: '/api/storage/backups/cleanup', body: { confirm: true } });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '清理失败原因');

  const authPos = daemonSource.indexOf('if (!isApiRequestAuthorized(req, p)) {');
  assert.ok(authPos > 0);
  for (const route of [
    "req.method === 'GET' && p === '/api/client-temp'",
    "req.method === 'POST' && p === '/api/client-temp'",
    "req.method === 'GET' && p === '/api/storage/overview'",
    "req.method === 'POST' && p === '/api/storage/logs/cleanup'",
    "req.method === 'POST' && p === '/api/storage/backups/cleanup'",
  ]) {
    assert.ok(daemonSource.indexOf(route) > authPos, '路由必须位于统一鉴权之后: ' + route);
  }
  const publicList = daemonSource.match(/const PUBLIC_API_PATHS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(publicList, '公开免 token 名单必须存在');
  assert.doesNotMatch(publicList[1], /\/api\/client-temp|\/api\/storage/, '新增接口不能进入公开免 token 名单');
});
