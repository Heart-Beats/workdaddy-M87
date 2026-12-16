'use strict';

// 自动化会话保留与空壳会话判定。
//
// 自动化任务里的 session.create 每跑一次就在客户端新建一个会话；定时任务按小时
// 轮询时，几百个「任务名 + 一行提示词」的会话会在会话页堆成一片。这里做两件事：
//   1. 记录每次自动化新建的会话，按任务保留最近 N 次（N 由面板设置，0-5）；
//   2. 判定「空壳会话」：没有标题、也没有任何正文的会话记录。
// 只做纯逻辑与文件读写；软删除、索引清理仍由 daemon 的执行流负责（那里才有
// 会话库连接、账号归属校验与同步排除记录）。

const fs = require('fs');
const path = require('path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const SETTINGS_FILE = 'automation-session-retention.json';
const TRACKING_FILE = 'automation-sessions.json';
const MAX_KEEP = 5;
const DEFAULT_KEEP = 1;
// 单任务最多记 60 条、最多记 40 个任务：超过保留档位的历史没必要记住，
// 但也不能让一个跑了半年的任务把文件撑大。
const MAX_TRACKED_PER_TASK = 60;
const MAX_TRACKED_TASKS = 40;
// 新建不到一分钟的空会话可能正是用户/自动化正在用的那条，不参与清理。
const SHELL_MIN_AGE_MS = 60 * 1000;
// 软删只是移进回收站，行和消息文件仍占本机空间。自动化清理量级大（每小时一次
// 任务就是一天几十条），所以在回收站留 7 天后由后台永久删除；用户想找回，
// 这个窗口足够覆盖「昨天那条会话想再看一眼」的场景。
const RETIRED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RETIRED = 2000;

function text(value) {
  return value == null ? '' : String(value).trim();
}

// 档位只接受 0-5 的整数；越界按最近边界收，缺省 1。
// null/undefined/空串/布尔值都不是「清理 0 次」的明确意图，必须回落到缺省值，
// 否则 JSON 里漏写或写 null 会被 Number() 静默变成 0，等于全部清理。
function normalizeKeep(value) {
  if (typeof value === 'boolean' || value == null) return DEFAULT_KEEP;
  if (typeof value === 'string' && !value.trim()) return DEFAULT_KEEP;
  if (typeof value !== 'number' && typeof value !== 'string') return DEFAULT_KEEP;
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_KEEP;
  return Math.min(MAX_KEEP, Math.max(0, Math.round(number)));
}

function normalizeSettings(value) {
  const raw = value && typeof value === 'object' ? value : {};
  return { enabled: raw.enabled === true, keep: normalizeKeep(raw.keep) };
}

function readSettings(dataDir) {
  try {
    return normalizeSettings(JSON.parse(fs.readFileSync(path.join(dataDir, SETTINGS_FILE), 'utf8')));
  } catch (_) {
    return normalizeSettings(null);
  }
}

function writeSettings(dataDir, value) {
  const settings = normalizeSettings(value);
  fs.mkdirSync(dataDir, { recursive: true });
  replaceFileWithRetry(
    path.join(dataDir, SETTINGS_FILE),
    JSON.stringify(settings, null, 2) + '\n',
    0o600
  );
  return settings;
}

function emptyTracking() {
  return { version: 1, sessions: {}, retired: [] };
}

function sanitizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const sessionId = text(entry.sessionId);
  if (!sessionId) return null;
  const at = Number(entry.at);
  return {
    sessionId,
    accountUid: text(entry.accountUid),
    runId: text(entry.runId),
    at: Number.isFinite(at) && at > 0 ? at : 0,
  };
}

function readTracking(dataDir) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dataDir, TRACKING_FILE), 'utf8'));
  } catch (_) {
    return emptyTracking();
  }
  if (!raw || typeof raw !== 'object' || raw.version !== 1 || !raw.sessions || typeof raw.sessions !== 'object') {
    return emptyTracking();
  }
  const tracking = emptyTracking();
  for (const [taskId, entries] of Object.entries(raw.sessions)) {
    const key = text(taskId);
    if (!key || !Array.isArray(entries)) continue;
    const list = entries.map(sanitizeEntry).filter(Boolean);
    if (list.length) tracking.sessions[key] = list;
  }
  if (Array.isArray(raw.retired)) {
    tracking.retired = raw.retired
      .map((item) => {
        const sessionId = text(item && item.sessionId);
        if (!sessionId) return null;
        const at = Number(item && item.at);
        return { sessionId, at: Number.isFinite(at) && at > 0 ? at : 0 };
      })
      .filter(Boolean)
      .slice(-MAX_RETIRED);
  }
  return tracking;
}

function writeTracking(dataDir, tracking) {
  fs.mkdirSync(dataDir, { recursive: true });
  replaceFileWithRetry(
    path.join(dataDir, TRACKING_FILE),
    JSON.stringify(tracking, null, 2) + '\n',
    0o600
  );
}

// 任务数超上限时丢「最久没有新记录」的任务，保留最近还在跑的。
function trimTasks(tracking) {
  const taskIds = Object.keys(tracking.sessions);
  if (taskIds.length <= MAX_TRACKED_TASKS) return;
  const latest = (id) => tracking.sessions[id].reduce((max, item) => Math.max(max, item.at), 0);
  taskIds.sort((left, right) => latest(left) - latest(right));
  for (const id of taskIds.slice(0, taskIds.length - MAX_TRACKED_TASKS)) delete tracking.sessions[id];
}

// 记录一次自动化新建的会话；同一会话重复出现只保留最新一条。
function recordSession(dataDir, entry) {
  const taskId = text(entry && entry.taskId);
  const sessionId = text(entry && entry.sessionId);
  if (!taskId || !sessionId) return { ok: false, count: 0, tracked: [] };
  const tracking = readTracking(dataDir);
  const list = (tracking.sessions[taskId] || []).filter(item => item.sessionId !== sessionId);
  list.push({
    sessionId,
    accountUid: text(entry && entry.accountUid),
    runId: text(entry && entry.runId),
    at: Number(entry && entry.at) > 0 ? Number(entry.at) : Date.now(),
  });
  list.sort((left, right) => left.at - right.at);
  tracking.sessions[taskId] = list.slice(Math.max(0, list.length - MAX_TRACKED_PER_TASK));
  trimTasks(tracking);
  writeTracking(dataDir, tracking);
  return { ok: true, count: tracking.sessions[taskId].length, tracked: tracking.sessions[taskId].slice() };
}

// 保留最近 keep 次：更早的会话 id 就是该删的。按时间升序，先删最旧的。
function planPrune(entries, keep) {
  const list = (Array.isArray(entries) ? entries : [])
    .map(sanitizeEntry)
    .filter(Boolean)
    .sort((left, right) => left.at - right.at);
  const limit = normalizeKeep(keep);
  const overflow = list.length > limit ? list.slice(0, list.length - limit) : [];
  return {
    drop: overflow.map(item => item.sessionId),
    kept: list.slice(Math.max(0, list.length - limit)).map(item => item.sessionId),
  };
}

// 每个任务各自算：任务 A 保留 3 次，不会因为任务 B 只留 1 次被连带删掉。
function planAllPrune(tracking, keep) {
  const sessions = tracking && tracking.sessions && typeof tracking.sessions === 'object'
    ? tracking.sessions
    : {};
  const plans = [];
  for (const [taskId, entries] of Object.entries(sessions)) {
    const plan = planPrune(entries, keep);
    if (plan.drop.length) plans.push({ taskId, drop: plan.drop });
  }
  return plans;
}

// 会话已经删掉（或本来就不存在）后，把记录一起摘掉，避免下次重复处理。
function forgetSessions(dataDir, taskId, sessionIds) {
  const key = text(taskId);
  const drop = new Set((Array.isArray(sessionIds) ? sessionIds : []).map(text).filter(Boolean));
  if (!key || !drop.size) return readTracking(dataDir);
  const tracking = readTracking(dataDir);
  const list = (tracking.sessions[key] || []).filter(item => !drop.has(item.sessionId));
  if (list.length) tracking.sessions[key] = list;
  else delete tracking.sessions[key];
  writeTracking(dataDir, tracking);
  return tracking;
}

// 软删成功的会话登记进「回收站账本」，满 7 天后由后台永久删除。
function recordPruned(dataDir, sessionIds, at) {
  const stamp = Number(at) > 0 ? Number(at) : Date.now();
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map(text).filter(Boolean))];
  if (!ids.length) return readTracking(dataDir);
  const tracking = readTracking(dataDir);
  const known = new Set(tracking.retired.map(item => item.sessionId));
  for (const id of ids) if (!known.has(id)) tracking.retired.push({ sessionId: id, at: stamp });
  tracking.retired = tracking.retired.slice(-MAX_RETIRED);
  writeTracking(dataDir, tracking);
  return tracking;
}

// 回收站里待永久删除的会话：只给超过保留窗口的 id。
function planRetiredPurge(tracking, now, keepMs) {
  const stamp = Number(now) > 0 ? Number(now) : Date.now();
  const window = Number(keepMs) >= 0 ? Number(keepMs) : RETIRED_KEEP_MS;
  const retired = tracking && Array.isArray(tracking.retired) ? tracking.retired : [];
  return retired
    .filter(item => item && item.sessionId && stamp - Number(item.at || 0) >= window)
    .map(item => item.sessionId);
}

// 永久删除完成后把账本条目摘掉；删失败的下次再试。
function forgetRetired(dataDir, sessionIds) {
  const drop = new Set((Array.isArray(sessionIds) ? sessionIds : []).map(text).filter(Boolean));
  if (!drop.size) return readTracking(dataDir);
  const tracking = readTracking(dataDir);
  tracking.retired = tracking.retired.filter(item => !drop.has(item.sessionId));
  writeTracking(dataDir, tracking);
  return tracking;
}

// 空壳会话：没有标题、没有自定义标题、不是后台自动化会话、未删除，
// 且正文明确读到 0 字节。体积读不出来（null）时一律不算：宁可留着，
// 也不能把「读不出来」当成「没有正文」删掉真实会话。
function isEmptyShellSession(row, bytes, now) {
  if (!row || typeof row !== 'object') return false;
  if (text(row.title) || text(row.custom_title)) return false;
  if (Number(row.is_background_automation) === 1) return false;
  if (row.deleted_at != null && text(row.deleted_at) !== '') return false;
  if (bytes !== 0) return false;
  const createdAt = Number(row.created_at) || 0;
  const updatedAt = Number(row.updated_at) || 0;
  const stamp = Number(now) > 0 ? Number(now) : Date.now();
  if (stamp - Math.max(createdAt, updatedAt) < SHELL_MIN_AGE_MS) return false;
  return true;
}

module.exports = {
  MAX_KEEP,
  DEFAULT_KEEP,
  SHELL_MIN_AGE_MS,
  RETIRED_KEEP_MS,
  normalizeKeep,
  normalizeSettings,
  readSettings,
  writeSettings,
  readTracking,
  recordSession,
  planPrune,
  planAllPrune,
  forgetSessions,
  recordPruned,
  planRetiredPurge,
  forgetRetired,
  isEmptyShellSession,
};
