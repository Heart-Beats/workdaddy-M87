'use strict';

const fs = require('node:fs');
const path = require('node:path');
const clientTemp = require('./client-temp.js');
const sessionSync = require('./session-sync.js');

const LOG_AUX_MAX_AGE_DAYS = 7;
const SYNC_BACKUP_KEEP_DEFAULT = 1;
const SYNC_BACKUP_MAX_AGE_DAYS = 30;
const OVERVIEW_STALE_MS = 5 * 60 * 1000;
const CLIENT_TEMP_STALE_MS = 5 * 60 * 1000;
const ANY_LOG_RE = /\.log(?:\.\d+|\.old|\.bak)?$/i;
const ROTATED_LOG_RE = /\.log(?:\.\d+|\.old|\.bak)$/i;
const TRANSCRIPT_NAMES = new Set(['projects', 'sessions', 'history']);
const SESSION_DB_RE = /^(?:workbuddy|codebuddy)\.db(?:-(?:wal|shm))?$/i;

function absolutePath(value) {
  return typeof value === 'string' && value && path.isAbsolute(value) ? path.resolve(value) : '';
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isManagedDataDir(dataDir, sharedRoot) {
  if (samePath(dataDir, sharedRoot)) return true;
  const prefix = path.resolve(sharedRoot) + path.sep + 'profiles' + path.sep;
  const current = path.resolve(dataDir);
  return process.platform === 'win32'
    ? current.toLowerCase().startsWith(prefix.toLowerCase())
    : current.startsWith(prefix);
}

function resolveStorageLayout({ dataDir, profile, platform = process.platform, sharedDataDir } = {}) {
  const root = absolutePath(dataDir);
  if (!root) throw new Error('数据目录必须是绝对路径');
  const info = profile || {};
  const shared = absolutePath(typeof sharedDataDir === 'function' ? sharedDataDir() : sharedDataDir);
  const managed = shared ? isManagedDataDir(root, shared) : false;
  const modelsDir = managed ? path.join(shared, 'models') : path.join(root, 'models');
  const specs = [];
  const add = (key, value) => {
    const resolved = absolutePath(value);
    if (!resolved) return;
    if (specs.some((item) => samePath(item.path, resolved))) return;
    specs.push({ key, path: resolved });
  };
  add('dataRoot', info.dataRoot);
  if (info.kind === 'codebuddy') {
    add('userDataRoot', info.userDataRoot);
    add('historyRoot', info.historyRoot);
  }
  const clientTempSupported = clientTemp.isClientTempSupported(info, platform);
  return {
    dataDir: root,
    logsDir: root,
    updateLogsDir: path.join(root, 'update'),
    syncBackupDir: path.join(root, 'session-sync-backups'),
    sharedPoolBackupDir: path.join(root, 'shared-pool-backup'),
    modelsDir,
    clientDataRoots: specs,
    clientTempSupported,
  };
}

// Read-only recursive size measurement. Symlinks are never followed; missing or
// unreadable entries contribute zero and mark the result incomplete.
async function measureTree(rootPath, options = {}) {
  const result = { bytes: 0, files: 0, incomplete: false };
  if (!rootPath) return result;
  let rootStat;
  try { rootStat = await fs.promises.stat(rootPath); }
  catch (error) {
    if (!error || error.code !== 'ENOENT') result.incomplete = true;
    return result;
  }
  if (rootStat.isFile()) { result.bytes = rootStat.size; result.files = 1; return result; }
  if (!rootStat.isDirectory()) return result;
  const concurrency = Math.max(1, Math.min(32, Number(options.concurrency) || 16));
  const pending = [rootPath];
  while (pending.length) {
    const batch = pending.splice(0, concurrency);
    const inspected = await Promise.all(batch.map(async (file) => {
      let info;
      try { info = await fs.promises.lstat(file); }
      catch (_) { return { error: true }; }
      if (info.isSymbolicLink()) return { skipped: true };
      if (info.isFile()) return { file: true, bytes: info.size };
      if (!info.isDirectory()) return { skipped: true };
      let names;
      try { names = await fs.promises.readdir(file); }
      catch (_) { return { error: true }; }
      return { dir: true, names, base: file };
    }));
    for (const item of inspected) {
      if (!item || item.skipped) continue;
      if (item.error) { result.incomplete = true; continue; }
      if (item.file) { result.bytes += item.bytes; result.files += 1; continue; }
      if (item.dir) {
        for (const name of item.names) pending.push(path.join(item.base, name));
      }
    }
  }
  return result;
}

function classifyClientEntry(name) {
  if (TRANSCRIPT_NAMES.has(name)) return 'transcripts';
  if (SESSION_DB_RE.test(name)) return 'transcripts';
  return 'ancillary';
}

async function inspectClientData(layout) {
  const result = {
    readOnly: true, bytes: 0, files: 0, incomplete: false,
    transcripts: { bytes: 0, files: 0 }, ancillary: { bytes: 0, files: 0 },
    roots: [],
  };
  const concurrency = 16;
  for (const spec of layout.clientDataRoots || []) {
    const rootResult = { key: spec.key, bytes: 0, files: 0 };
    let stat;
    try { stat = await fs.promises.stat(spec.path); }
    catch (error) {
      if (!error || error.code !== 'ENOENT') result.incomplete = true;
      result.roots.push(rootResult);
      continue;
    }
    if (stat.isFile()) {
      rootResult.bytes += stat.size;
      rootResult.files += 1;
      result.bytes += stat.size;
      result.files += 1;
      result.ancillary.bytes += stat.size;
      result.ancillary.files += 1;
      result.roots.push(rootResult);
      continue;
    }
    if (!stat.isDirectory()) { result.roots.push(rootResult); continue; }
    let names = [];
    try { names = await fs.promises.readdir(spec.path); }
    catch (_) { result.incomplete = true; result.roots.push(rootResult); continue; }
    const pending = names.map((name) => ({
      file: path.join(spec.path, name),
      kind: classifyClientEntry(name),
    }));
    while (pending.length) {
      const batch = pending.splice(0, concurrency);
      const inspected = await Promise.all(batch.map(async (item) => {
        let info;
        try { info = await fs.promises.lstat(item.file); }
        catch (_) { return { error: true }; }
        if (info.isSymbolicLink()) return { skipped: true };
        if (info.isFile()) return { file: true, bytes: info.size, kind: item.kind };
        if (!info.isDirectory()) return { skipped: true };
        let children;
        try { children = await fs.promises.readdir(item.file); }
        catch (_) { return { error: true }; }
        return { dir: true, children, base: item.file, kind: item.kind };
      }));
      for (const item of inspected) {
        if (!item || item.skipped) continue;
        if (item.error) { result.incomplete = true; continue; }
        if (item.file) {
          rootResult.bytes += item.bytes;
          rootResult.files += 1;
          result.bytes += item.bytes;
          result.files += 1;
          result[item.kind].bytes += item.bytes;
          result[item.kind].files += 1;
          continue;
        }
        if (item.dir) {
          for (const name of item.children) pending.push({ file: path.join(item.base, name), kind: item.kind });
        }
      }
    }
    result.roots.push(rootResult);
  }
  return result;
}

function scanLogFiles(dataDir, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const auxMaxAgeDays = Number.isFinite(options.auxMaxAgeDays) && options.auxMaxAgeDays >= 0
    ? options.auxMaxAgeDays : LOG_AUX_MAX_AGE_DAYS;
  const auxMaxAgeMs = auxMaxAgeDays * 86400000;
  const items = [];
  let totalBytes = 0;
  let totalFiles = 0;
  const inspectFile = (dir, name, kind) => {
    const file = path.join(dir, name);
    let stat;
    try { stat = fs.lstatSync(file); } catch (_) { return null; }
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return { name, path: file, bytes: stat.size, modifiedAt: Math.round(Number(stat.mtimeMs) || 0), kind, file };
  };
  let entries = [];
  try { entries = fs.readdirSync(dataDir, { withFileTypes: true }); } catch (_) {}
  for (const entry of entries) {
    if (!ANY_LOG_RE.test(entry.name)) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const rotated = ROTATED_LOG_RE.test(entry.name);
    const item = inspectFile(dataDir, entry.name, rotated ? 'rotated' : 'current');
    if (!item) continue;
    totalBytes += item.bytes;
    totalFiles++;
    if (rotated) items.push(item);
  }
  const updateDir = path.join(dataDir, 'update');
  let updateEntries = [];
  try { updateEntries = fs.readdirSync(updateDir, { withFileTypes: true }); } catch (_) {}
  for (const entry of updateEntries) {
    if (!ANY_LOG_RE.test(entry.name)) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const item = inspectFile(updateDir, entry.name, 'expired');
    if (!item) continue;
    totalBytes += item.bytes;
    totalFiles++;
    if (now - item.modifiedAt >= auxMaxAgeMs) items.push(item);
  }
  const cleanableBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  return {
    items, totalBytes, totalFiles, cleanableBytes, cleanableFiles: items.length,
    cleanableCount: items.length, auxMaxAgeDays,
  };
}

function planLogCleanup(dataDir, options = {}) {
  return scanLogFiles(dataDir, options);
}

function runLogCleanup(dataDir, options = {}) {
  const plan = planLogCleanup(dataDir, options);
  const result = { removed: 0, removedBytes: 0, skipped: 0 };
  for (const item of plan.items) {
    try {
      const stat = fs.lstatSync(item.file);
      if (!stat.isFile() || stat.isSymbolicLink()) { result.skipped++; continue; }
      fs.unlinkSync(item.file);
      result.removed++;
      result.removedBytes += item.bytes;
    } catch (_) { result.skipped++; }
  }
  return result;
}

function resolveSyncBackupOptions(options = {}) {
  const keepCount = Number.isInteger(options.keepCount)
    ? Math.min(100, Math.max(0, options.keepCount)) : SYNC_BACKUP_KEEP_DEFAULT;
  const maxAgeDays = Number.isFinite(options.maxAgeDays)
    ? Math.min(365, Math.max(1, options.maxAgeDays)) : SYNC_BACKUP_MAX_AGE_DAYS;
  return { keepCount, maxAgeDays, maxAgeMs: maxAgeDays * 86400000 };
}

function previewSyncBackupCleanup(dataDir, options = {}) {
  const resolved = resolveSyncBackupOptions(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const backupRoot = path.join(dataDir, 'session-sync-backups');
  const plan = sessionSync.planSyncBackupCleanup(backupRoot, {
    now, maxAgeMs: resolved.maxAgeMs, keepCount: resolved.keepCount, measureBytes: true,
  });
  return {
    items: plan.items.map((item) => ({
      bytes: item.bytes, files: item.files, modifiedAt: item.modifiedAt, reason: item.reason,
    })),
    cleanableCount: plan.removableCount,
    cleanableBytes: plan.removableBytes,
    retainedRecovery: plan.retainedRecovery,
    totalCount: plan.totalCount,
    totalBytes: plan.totalBytes,
    keepCount: resolved.keepCount,
    maxAgeDays: resolved.maxAgeDays,
  };
}

function runSyncBackupCleanup(dataDir, options = {}) {
  const resolved = resolveSyncBackupOptions(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const backupRoot = path.join(dataDir, 'session-sync-backups');
  const plan = sessionSync.planSyncBackupCleanup(backupRoot, {
    now, maxAgeMs: resolved.maxAgeMs, keepCount: resolved.keepCount, measureBytes: true,
  });
  const result = { removed: 0, removedBytes: 0, skipped: 0, retainedRecovery: plan.retainedRecovery };
  for (const item of plan.items) {
    try {
      if (!samePath(path.dirname(item.dir), backupRoot)) { result.skipped++; continue; }
      const stat = fs.lstatSync(item.dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) { result.skipped++; continue; }
      fs.rmSync(item.dir, { recursive: true, force: true });
      result.removed++;
      result.removedBytes += item.bytes;
    } catch (_) { result.skipped++; }
  }
  return result;
}

async function inspectBackups(layout, options = {}) {
  const resolved = resolveSyncBackupOptions(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const plan = sessionSync.planSyncBackupCleanup(layout.syncBackupDir, {
    now, maxAgeMs: resolved.maxAgeMs, keepCount: resolved.keepCount, measureBytes: true,
  });
  const [models, pool] = await Promise.all([
    measureTree(layout.modelsDir),
    measureTree(layout.sharedPoolBackupDir),
  ]);
  return {
    bytes: plan.totalBytes + models.bytes + pool.bytes,
    files: plan.totalFiles + models.files + pool.files,
    incomplete: models.incomplete || pool.incomplete,
    cleanableCount: plan.removableCount,
    cleanableBytes: plan.removableBytes,
    cleanableFiles: plan.removableFiles,
    sync: {
      count: plan.totalCount, bytes: plan.totalBytes, files: plan.totalFiles,
      recoveryCount: plan.retainedRecovery, recoveryBytes: plan.retainedRecoveryBytes,
      pendingCount: plan.pendingCount,
      cleanableCount: plan.removableCount, cleanableBytes: plan.removableBytes,
    },
    models: { bytes: models.bytes, files: models.files },
    pool: { bytes: pool.bytes, files: pool.files },
    keepCount: resolved.keepCount,
    maxAgeDays: resolved.maxAgeDays,
  };
}

function createStorageUsageService(options = {}) {
  const dataDir = absolutePath(options.dataDir);
  if (!dataDir) throw new Error('数据目录必须是绝对路径');
  const profile = options.profile || {};
  const platform = options.platform || process.platform;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const systemTempDir = typeof options.systemTempDir === 'string' ? options.systemTempDir : undefined;
  const layout = resolveStorageLayout({
    dataDir, profile, platform,
    sharedDataDir: typeof options.sharedDataDir === 'function' ? options.sharedDataDir() : options.sharedDataDir,
  });
  const states = {
    clientTemp: { data: null, updatedAt: 0, scanning: false, error: null, inFlight: null },
    logs: { data: null, updatedAt: 0, scanning: false, error: null, inFlight: null },
    backups: { data: null, updatedAt: 0, scanning: false, error: null, inFlight: null },
    clientData: { data: null, updatedAt: 0, scanning: false, error: null, inFlight: null },
  };
  const scanners = {
    clientTemp: async () => {
      try { return await clientTemp.inspectClientTemp(dataDir, profile, platform, { systemTempDir }); }
      catch (error) {
        if (!profile.capabilities || profile.capabilities.clientTempCleanup !== false) throw error;
        return { supported: false };
      }
    },
    logs: async () => {
      const plan = scanLogFiles(dataDir, { now: now() });
      return {
        bytes: plan.totalBytes, files: plan.totalFiles,
        cleanableBytes: plan.cleanableBytes, cleanableFiles: plan.cleanableFiles,
        cleanableCount: plan.cleanableCount,
      };
    },
    backups: async () => inspectBackups(layout, { now: now() }),
    clientData: async () => inspectClientData(layout),
  };
  function startScan(key) {
    const state = states[key];
    if (state.inFlight) return state.inFlight;
    state.scanning = true;
    state.error = null;
    const promise = Promise.resolve()
      .then(() => scanners[key]())
      .then((data) => {
        state.data = data;
        state.updatedAt = Date.now();
        state.error = null;
        return data;
      })
      .catch((error) => {
        state.error = error && error.message ? error.message : String(error || '统计失败');
      })
      .then(() => {
        state.scanning = false;
        state.inFlight = null;
      });
    state.inFlight = promise;
    return promise;
  }
  function ensure(key, { refresh = false, staleMs = OVERVIEW_STALE_MS } = {}) {
    const state = states[key];
    if (refresh || !state.data || Date.now() - state.updatedAt > staleMs) startScan(key);
  }
  function clientTempSettings() {
    try { return { settings: clientTemp.readClientTempSettings(dataDir, profile, platform), settingsError: null }; }
    catch (error) { return { settings: null, settingsError: error && error.message ? error.message : '统计失败 请重试' }; }
  }
  function clientTempView() {
    const state = states.clientTemp;
    const { settings, settingsError } = clientTempSettings();
    if (settings && !settings.supported) {
      return { supported: false, scanning: false, updatedAt: state.updatedAt || 0, error: null };
    }
    if (!settings) {
      return { supported: profile.capabilities && profile.capabilities.clientTempCleanup !== false,
        scanning: state.scanning, updatedAt: state.updatedAt || 0, error: settingsError };
    }
    const cached = state.data && state.data.supported ? state.data : {};
    return {
      supported: true,
      retentionDays: settings.retentionDays,
      pending: settings.pending,
      lastResult: settings.lastResult,
      bytes: 0, files: 0, cleanableBytes: 0, cleanableFiles: 0, cleanableCount: 0, cleanableItems: [],
      listTruncated: false, incomplete: false,
      ...cached,
      pending: settings.pending,
      lastResult: settings.lastResult,
      retentionDays: settings.retentionDays,
      scanning: !!state.scanning,
      updatedAt: state.updatedAt || 0,
      error: state.error || null,
    };
  }
  function categoryView(key) {
    const state = states[key];
    return {
      ...(state.data || {}),
      scanning: !!state.scanning,
      updatedAt: state.updatedAt || 0,
      error: state.error || null,
    };
  }
  return {
    layout,
    getClientTemp({ refresh = false } = {}) {
      ensure('clientTemp', { refresh, staleMs: CLIENT_TEMP_STALE_MS });
      return clientTempView();
    },
    getOverview({ refresh = false } = {}) {
      for (const key of ['clientTemp', 'logs', 'backups', 'clientData']) ensure(key, { refresh });
      const categories = {
        clientTemp: clientTempView(),
        logs: categoryView('logs'),
        backups: categoryView('backups'),
        clientData: categoryView('clientData'),
      };
      const refreshing = Object.values(states).some((state) => state.scanning);
      const updatedAt = Math.max(...Object.values(states).map((state) => state.updatedAt || 0));
      return { profile: { id: profile.id || '', kind: profile.kind || '' }, updatedAt, refreshing, categories };
    },
    previewLogCleanup() {
      const plan = planLogCleanup(dataDir, { now: now() });
      return {
        items: plan.items.map((item) => ({ bytes: item.bytes, modifiedAt: item.modifiedAt, kind: item.kind })),
        cleanableCount: plan.cleanableCount,
        cleanableBytes: plan.cleanableBytes,
        totalFiles: plan.totalFiles,
        totalBytes: plan.totalBytes,
        auxMaxAgeDays: plan.auxMaxAgeDays,
      };
    },
    runLogCleanup() {
      const result = runLogCleanup(dataDir, { now: now() });
      startScan('logs');
      return result;
    },
    previewSyncBackupCleanup(cleanupOptions = {}) {
      return previewSyncBackupCleanup(dataDir, { ...cleanupOptions, now: now() });
    },
    runSyncBackupCleanup(cleanupOptions = {}) {
      const result = runSyncBackupCleanup(dataDir, { ...cleanupOptions, now: now() });
      startScan('backups');
      return result;
    },
    refresh(key) {
      if (key && states[key]) return startScan(key);
      return Promise.all(Object.keys(states).map((name) => startScan(name)));
    },
  };
}

module.exports = {
  LOG_AUX_MAX_AGE_DAYS, SYNC_BACKUP_KEEP_DEFAULT, SYNC_BACKUP_MAX_AGE_DAYS,
  resolveStorageLayout, measureTree, inspectClientData, inspectBackups,
  planLogCleanup, runLogCleanup, previewSyncBackupCleanup, runSyncBackupCleanup,
  createStorageUsageService,
};
