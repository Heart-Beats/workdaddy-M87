'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  createSessionDeleteCleanupQueue,
  cleanupOrphanEditorSdkDirs,
  CLEANUP_FILE,
  ORPHAN_WORKSPACE_BACKUP_DIR,
} = require('../session-delete-cleanup.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-cleanup-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('队列：入队落盘、去重、非法 id 拒绝、重新加载可恢复', (t) => {
  const dir = tempDir(t);
  const q = createSessionDeleteCleanupQueue({ dataDir: dir, retryDelayMs: 60000 });
  t.after(() => q.stop());
  assert.equal(q.enqueue('sess-1234'), true);
  assert.equal(q.enqueue('sess-1234'), false, '重复入队不重复记');
  assert.equal(q.enqueue('../evil'), false, '拒绝路径穿越');
  assert.equal(q.enqueue(''), false);
  const file = path.join(dir, CLEANUP_FILE);
  assert.equal(fs.existsSync(file), true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.entries.map((entry) => entry.id), ['sess-1234']);

  const q2 = createSessionDeleteCleanupQueue({ dataDir: dir, retryDelayMs: 60000 });
  t.after(() => q2.stop());
  assert.deepEqual(q2.pendingIds(), ['sess-1234'], '重启后从落盘文件恢复');
});

test('队列：清理失败保留重试，成功后才移除条目并更新文件', async (t) => {
  const dir = tempDir(t);
  const attempts = [];
  let locked = true;
  const q = createSessionDeleteCleanupQueue({
    dataDir: dir,
    retryDelayMs: 60000,
    isAlive: async () => false,
    removeFiles: async (id) => {
      attempts.push(id);
      if (id === 'sess-locked' && locked) {
        const error = new Error('file busy');
        error.code = 'EBUSY';
        throw error;
      }
    },
    log: () => {},
  });
  t.after(() => q.stop());
  q.enqueue('sess-locked');
  q.enqueue('sess-free');
  const first = await q.flush();
  assert.equal(first.cleaned, 1);
  assert.equal(first.remaining, 1);
  assert.deepEqual(q.pendingIds(), ['sess-locked'], '失败项留在队列里');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, CLEANUP_FILE), 'utf8')).entries.map((e) => e.id), ['sess-locked']);
  assert.deepEqual(attempts, ['sess-locked', 'sess-free']);

  locked = false;
  const second = await q.flush();
  assert.equal(second.cleaned, 1);
  assert.equal(second.remaining, 0);
  assert.deepEqual(q.pendingIds(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, CLEANUP_FILE), 'utf8')).entries, []);
});

test('队列：会话仍存在（恢复/同名导入）时放弃清理，绝不调用删除', async (t) => {
  const dir = tempDir(t);
  let removed = 0;
  const q = createSessionDeleteCleanupQueue({
    dataDir: dir,
    retryDelayMs: 60000,
    isAlive: async (id) => id === 'sess-restored',
    removeFiles: async () => { removed += 1; },
    log: () => {},
  });
  t.after(() => q.stop());
  q.enqueue('sess-restored');
  const result = await q.flush();
  assert.equal(result.cleaned, 0);
  assert.equal(result.remaining, 0);
  assert.equal(removed, 0, '会话活着时不能删正文');
  assert.deepEqual(q.pendingIds(), []);
});

test('队列：isAlive 查询失败按存在处理，不误删；start() 恢复上次残留', async (t) => {
  const dir = tempDir(t);
  const q = createSessionDeleteCleanupQueue({
    dataDir: dir,
    retryDelayMs: 60000,
    isAlive: async () => { throw new Error('db locked'); },
    removeFiles: async () => { throw new Error('不该调用'); },
    log: () => {},
  });
  t.after(() => q.stop());
  q.enqueue('sess-keep');
  const result = await q.flush();
  assert.equal(result.remaining, 1);
  assert.deepEqual(q.pendingIds(), ['sess-keep']);

  const dir2 = tempDir(t);
  const seed = createSessionDeleteCleanupQueue({ dataDir: dir2, retryDelayMs: 60000 });
  seed.enqueue('sess-restart');
  seed.stop();
  const removed = [];
  const q2 = createSessionDeleteCleanupQueue({
    dataDir: dir2,
    retryDelayMs: 60000,
    isAlive: async () => false,
    removeFiles: async (id) => { removed.push(id); },
    log: () => {},
  });
  t.after(() => q2.stop());
  const started = await q2.start();
  assert.equal(started.cleaned, 1);
  assert.deepEqual(removed, ['sess-restart']);
  assert.deepEqual(q2.pendingIds(), []);
});

test('队列：损坏文件不阻塞启动', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, CLEANUP_FILE), '{broken');
  const logs = [];
  const q = createSessionDeleteCleanupQueue({
    dataDir: dir,
    retryDelayMs: 60000,
    isAlive: async () => false,
    removeFiles: async () => {},
    log: (line) => logs.push(line),
  });
  t.after(() => q.stop());
  const result = await q.flush();
  assert.equal(result.remaining, 0);
  assert.ok(logs.some((line) => /损坏/.test(line)));
});

function writeEditorSdkDir(sessionsRoot, name, files = {}, mtime) {
  const dir = path.join(sessionsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    fs.writeFileSync(target, content);
    if (mtime) fs.utimesSync(target, mtime, mtime);
  }
  if (mtime) fs.utimesSync(dir, mtime, mtime);
  return dir;
}

function seedWorkspace(t) {
  const wbHome = tempDir(t);
  const dataDir = tempDir(t);
  const sessionsRoot = path.join(wbHome, 'workspace', 'sessions');
  fs.mkdirSync(sessionsRoot, { recursive: true });
  return { wbHome, dataDir, sessionsRoot };
}

test('孤儿目录：只回收不在会话库且超过保留天数的 editor-sdk 目录', (t) => {
  const { wbHome, dataDir, sessionsRoot } = seedWorkspace(t);
  const now = Date.now();
  const old = new Date(now - 8 * 86400000);
  const recent = new Date(now - 60 * 1000);
  writeEditorSdkDir(sessionsRoot, 'editor-sdk-100-abcdef12', {}, old);
  writeEditorSdkDir(sessionsRoot, 'editor-sdk-200-abcdef12', { 'state.json': '{}' }, old);
  writeEditorSdkDir(sessionsRoot, 'editor-sdk-300-abcdef12', { 'state.json': '{}' }, recent);
  writeEditorSdkDir(sessionsRoot, 'editor-sdk-400-abcdef12', {}, old);
  writeEditorSdkDir(sessionsRoot, 'sess-regular', {}, old);
  writeEditorSdkDir(sessionsRoot, 'editor-sdk-bad-name', {}, old);
  const result = cleanupOrphanEditorSdkDirs({
    wbHome,
    dataDir,
    now,
    liveSessionIds: new Set(['editor-sdk-400-abcdef12']),
    isProcessAlive: () => false,
    log: () => {},
  });
  assert.equal(result.scanned, 4);
  assert.equal(result.removed, 1, '旧空目录直接删除');
  assert.equal(result.archived, 1, '旧非空目录移入备份区');
  assert.equal(result.skipped, 2, '近期目录与会话库内目录跳过');
  assert.equal(fs.existsSync(path.join(sessionsRoot, 'editor-sdk-100-abcdef12')), false);
  assert.equal(fs.existsSync(path.join(sessionsRoot, 'editor-sdk-200-abcdef12')), false);
  const runs = fs.readdirSync(path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR));
  assert.equal(runs.length, 1);
  assert.equal(
    fs.existsSync(path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR, runs[0], 'editor-sdk-200-abcdef12', 'state.json')),
    true,
    '非空目录回收后可在备份区回放'
  );
  for (const kept of ['editor-sdk-300-abcdef12', 'editor-sdk-400-abcdef12', 'sess-regular', 'editor-sdk-bad-name']) {
    assert.equal(fs.existsSync(path.join(sessionsRoot, kept)), true, kept + ' 必须保留');
  }
});

test('孤儿目录：拿不到会话库内容或工作区不存在时绝不删除', (t) => {
  const { wbHome, dataDir, sessionsRoot } = seedWorkspace(t);
  const old = new Date(Date.now() - 8 * 86400000);
  const target = writeEditorSdkDir(sessionsRoot, 'editor-sdk-123-abcdef12', {}, old);
  const noLive = cleanupOrphanEditorSdkDirs({ wbHome, dataDir, now: Date.now(), log: () => {} });
  assert.equal(noLive.removed, 0);
  const stringLive = cleanupOrphanEditorSdkDirs({
    wbHome, dataDir, now: Date.now(), liveSessionIds: 'sess-1', isProcessAlive: () => false, log: () => {},
  });
  assert.equal(stringLive.removed, 0);
  assert.equal(fs.existsSync(target), true, '无法确认会话库时必须保持原样');
  const missingRoot = cleanupOrphanEditorSdkDirs({
    wbHome: path.join(wbHome, 'missing-home'), dataDir, now: Date.now(),
    liveSessionIds: new Set(['x']), isProcessAlive: () => false, log: () => {},
  });
  assert.equal(missingRoot.removed, 0);
});

test('孤儿目录：符号链接目录不回收，避免沿链接清到数据根外', (t) => {
  const { wbHome, dataDir, sessionsRoot } = seedWorkspace(t);
  const outside = tempDir(t);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'do not touch');
  const link = path.join(sessionsRoot, 'editor-sdk-500-abcdef12');
  try {
    fs.symlinkSync(outside, link, 'junction');
  } catch (error) {
    t.skip('当前环境无法创建目录链接: ' + (error && error.message || error));
    return;
  }
  const old = new Date(Date.now() - 8 * 86400000);
  try { fs.utimesSync(link, old, old); } catch (_) {}
  const result = cleanupOrphanEditorSdkDirs({
    wbHome, dataDir, now: Date.now(), liveSessionIds: new Set(['sess-1']),
    isProcessAlive: () => false, log: () => {},
  });
  assert.equal(result.removed, 0);
  assert.equal(result.archived, 0);
  assert.equal(fs.existsSync(link), true);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'do not touch');
});

test('孤儿目录：过期备份批次自动清理，未过期保留', (t) => {
  const { wbHome, dataDir } = seedWorkspace(t);
  const now = Date.now();
  const backupRoot = path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR);
  const expiredRun = path.join(backupRoot, '2026-01-01T00-00-00-000Z');
  const freshRun = path.join(backupRoot, '2026-12-22T00-00-00-000Z');
  fs.mkdirSync(expiredRun, { recursive: true });
  fs.mkdirSync(freshRun, { recursive: true });
  const expired = new Date(now - 8 * 86400000);
  const fresh = new Date(now - 86400000);
  fs.utimesSync(expiredRun, expired, expired);
  fs.utimesSync(freshRun, fresh, fresh);
  cleanupOrphanEditorSdkDirs({
    wbHome, dataDir, now, liveSessionIds: new Set(['sess-1']),
    isProcessAlive: () => false, log: () => {},
  });
  assert.equal(fs.existsSync(expiredRun), false);
  assert.equal(fs.existsSync(freshRun), true);
});

test('孤儿目录：pid 仍存活的目录跳过，仅含空子目录的目录走备份而不是报错', (t) => {
  const { wbHome, dataDir, sessionsRoot } = seedWorkspace(t);
  const now = Date.now();
  const old = new Date(now - 8 * 86400000);
  const aliveDir = writeEditorSdkDir(sessionsRoot, 'editor-sdk-777-abcdef12', {}, old);
  const nestedEmpty = path.join(sessionsRoot, 'editor-sdk-888-abcdef12');
  fs.mkdirSync(path.join(nestedEmpty, 'nested'), { recursive: true });
  fs.utimesSync(path.join(nestedEmpty, 'nested'), old, old);
  fs.utimesSync(nestedEmpty, old, old);
  const result = cleanupOrphanEditorSdkDirs({
    wbHome,
    dataDir,
    now,
    liveSessionIds: new Set(['sess-1']),
    isProcessAlive: (pid) => pid === 777,
    log: () => {},
  });
  assert.equal(result.removed, 0);
  assert.equal(result.archived, 1, '只含空子目录不能按空目录删，应移入备份区');
  assert.equal(result.errors, 0);
  assert.equal(result.skipped, 1);
  assert.equal(fs.existsSync(aliveDir), true, 'pid 仍存活的目录必须保留');
  assert.equal(fs.existsSync(nestedEmpty), false);
  const runs = fs.readdirSync(path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR));
  assert.equal(fs.existsSync(path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR, runs[0], 'editor-sdk-888-abcdef12', 'nested')), true);
});

test('孤儿目录：备份区是符号链接时拒绝写入也不删除非空目录', (t) => {
  const { wbHome, dataDir, sessionsRoot } = seedWorkspace(t);
  const outside = tempDir(t);
  const backupRoot = path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR);
  try {
    fs.symlinkSync(outside, backupRoot, 'junction');
  } catch (error) {
    t.skip('当前环境无法创建目录链接: ' + (error && error.message || error));
    return;
  }
  const old = new Date(Date.now() - 8 * 86400000);
  const target = writeEditorSdkDir(sessionsRoot, 'editor-sdk-900-abcdef12', { 'state.json': '{}' }, old);
  const result = cleanupOrphanEditorSdkDirs({
    wbHome, dataDir, now: Date.now(), liveSessionIds: new Set(['sess-1']),
    isProcessAlive: () => false, log: () => {},
  });
  assert.equal(result.archived, 0);
  assert.equal(result.errors, 1);
  assert.equal(fs.existsSync(target), true, '备份区不安全时源目录必须保留');
  assert.deepEqual(fs.readdirSync(outside), [], '不能透过链接写入外部目录');
});
