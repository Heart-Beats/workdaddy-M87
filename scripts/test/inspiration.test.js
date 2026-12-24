'use strict';

// 灵感暂存的真实存储读写、双态迁移、发送后自动删除与新版 composer store 填入链路。
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scriptsDir = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemonSource = read('daemon.js');
const injectSource = read('inject.js');
function slice(source, from, to, label) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, `${label} 边界不存在`);
  return source.slice(start, end);
}
function makeStore(temp) {
  const src = slice(daemonSource, 'function inspirationIndexPath() {', '/**\n * 检测 WorkBuddy 当前是否在回复中', 'inspiration store');
  const sandbox = {
    DATA_DIR: temp, fs, path, MAX_INSPIRATIONS_PER_CONV: 5, log: () => {},
    safeKey: (s) => String(s || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80),
  };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.API = { readInspirations, writeInspirations, normalizeInspirationContent, inspirationSummary, validateInspirationKey, listInspirationRecords, deleteInspirationsForConversations, migrateInspirationRecords, readInspirationRecord, persistInspirationRecord, displayInspirationContent };', sandbox);
  return sandbox.API;
}
function withTemp(t, prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fn(dir);
}
function makeRecord(api, key, conv, text, createdAt) {
  const content = api.normalizeInspirationContent({ text, items: [] });
  return { key, conversationId: conv, createdAt, updatedAt: createdAt, original: content, enhanced: null, display: 'original', enhancedAt: null, summary: api.inspirationSummary(content) };
}

test('灵感存储：按会话隔离、增强与撤回双态、跨进程持久化、拒绝非法 key', (t) => {
  withTemp(t, 'wbs-inspiration-', (dir) => {
    const api = makeStore(dir);
    api.writeInspirations([
      makeRecord(api, 'i__A__1', 'S1', 'a1', '2026-12-16T00:00:00.000Z'),
      makeRecord(api, 'i__A__2', 'S1', 'a2', '2026-12-17T00:00:00.000Z'),
      makeRecord(api, 'i__B__1', 'S2', 'b1', '2026-12-17T00:00:00.000Z'),
    ]);
    assert.equal(api.listInspirationRecords('S1').map((r) => String(r.key)).join(','), 'i__A__2,i__A__1');
    assert.equal(api.listInspirationRecords('S2').map((r) => String(r.key)).join(','), 'i__B__1');
    const rec = api.readInspirationRecord('i__A__1');
    rec.enhanced = api.normalizeInspirationContent({ text: 'a1-enhanced', items: [] }); rec.display = 'enhanced';
    api.persistInspirationRecord(rec);
    const enhanced = api.readInspirationRecord('i__A__1');
    assert.equal(enhanced.original.text, 'a1'); assert.equal(api.displayInspirationContent(enhanced).text, 'a1-enhanced');
    enhanced.display = 'original'; api.persistInspirationRecord(enhanced);
    assert.equal(api.displayInspirationContent(api.readInspirationRecord('i__A__1')).text, 'a1'); assert.ok(enhanced.enhanced);
    assert.equal(makeStore(dir).readInspirationRecord('i__A__1').enhanced.text, 'a1-enhanced');
    assert.throws(() => api.validateInspirationKey('../evil'), /非法灵感 key/);
  });
});
test('灵感迁移与清理：重签 key 保留双态，目标满额余下留桶，按会话幂等清理', (t) => {
  withTemp(t, 'wbs-inspiration-move-', (dir) => {
    const api = makeStore(dir);
    const draft = 'wbs-new-session';
    api.writeInspirations([
      makeRecord(api, 'i__wbs-new-session__1_a', draft, '草稿一', '2026-12-20T00:00:00.000Z'),
      makeRecord(api, 'i__wbs-new-session__2_b', draft, '草稿二', '2026-12-20T00:01:00.000Z'),
      makeRecord(api, 'i__other__1_c', 'other', '别的会话', '2026-12-20T00:02:00.000Z'),
    ]);
    const enhanced = api.readInspirationRecord('i__wbs-new-session__2_b');
    enhanced.enhanced = api.normalizeInspirationContent({ text: '草稿二-增强', items: [] });
    enhanced.display = 'enhanced'; enhanced.enhancedAt = '2026-12-20T00:03:00.000Z';
    api.persistInspirationRecord(enhanced);
    assert.deepEqual(JSON.parse(JSON.stringify(api.migrateInspirationRecords(draft, 'sess-new'))), { moved: 2, remaining: 0 });
    const target = api.listInspirationRecords('sess-new');
    assert.ok(target.every((r) => /^i__sess-new__/.test(r.key)));
    assert.equal(api.listInspirationRecords(draft).length, 0); assert.equal(api.listInspirationRecords('other').length, 1);
    const kept = target.find((r) => r.original.text === '草稿二');
    assert.equal(kept.display, 'enhanced'); assert.equal(kept.enhanced.text, '草稿二-增强');
    assert.equal(kept.enhancedAt, '2026-12-20T00:03:00.000Z');
    api.writeInspirations([
      makeRecord(api, 'i__wbs-new-session__3_a', draft, '待迁一', '2026-12-20T00:04:00.000Z'),
      makeRecord(api, 'i__wbs-new-session__4_b', draft, '待迁二', '2026-12-20T00:05:00.000Z'),
      ...Array.from({ length: 4 }, (_, i) => makeRecord(api, 'i__sess-new__e' + i, 'sess-new', '已有' + i, '2026-12-20T00:06:00.000Z')),
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(api.migrateInspirationRecords(draft, 'sess-new'))), { moved: 1, remaining: 1 });
    assert.equal(api.listInspirationRecords('sess-new').length, 5); assert.equal(api.listInspirationRecords(draft).length, 1);
    api.writeInspirations([
      makeRecord(api, 'i__X__1', 'conv-A', 'x1', '2026-12-20T00:00:00.000Z'),
      makeRecord(api, 'i__X__2', 'conv-A', 'x2', '2026-12-20T00:00:00.000Z'),
      makeRecord(api, 'i__Y__1', 'conv-B', 'y1', '2026-12-20T00:00:00.000Z'),
    ]);
    assert.equal(api.deleteInspirationsForConversations(['conv-A']), 2);
    assert.equal(api.readInspirations().map((r) => r.key).join(','), 'i__Y__1');
    assert.equal(api.deleteInspirationsForConversations(['conv-A']), 0); assert.equal(api.deleteInspirationsForConversations([]), 0);
    assert.equal(api.deleteInspirationsForConversations(['conv-B', 'conv-A']), 1);
  });
});
test('daemon 灵感路由：容量与空内容校验、双态保存、仅填入发送、迁移复用存储层', () => {
  const add = slice(daemonSource, "p === '/api/inspiration-add'", '// 编辑：POST /api/inspiration-update', 'inspiration-add');
  assert.match(add, /existing\.length >= MAX_INSPIRATIONS_PER_CONV/); assert.match(add, /json\(res, 409/);
  assert.match(add, /if \(!content\.text\.trim\(\) && !content\.items\.length\) return json\(res, 400/);
  assert.doesNotMatch(add, /safeKey\(uid\)|body\.uid|current\(\)\.uid/);
  const update = slice(daemonSource, "p === '/api/inspiration-update'", '// 删除：POST /api/inspiration-delete', 'update');
  assert.match(update, /if \(rec\.display === 'enhanced' && rec\.enhanced\) rec\.enhanced = content;\s*else rec\.original = content;/);
  assert.doesNotMatch(update, /rec\.conversationId\s*=|rec\.createdAt\s*=|rec\.uid\s*=/);
  const revert = slice(daemonSource, "p === '/api/inspiration-revert'", '// 发送：POST /api/inspiration-send', 'revert');
  assert.match(revert, /rec\.display = 'original'/); assert.doesNotMatch(revert, /rec\.enhanced = null/);
  const send = slice(daemonSource, "p === '/api/inspiration-send'", '// 增强：POST /api/inspiration-enhance', 'send');
  assert.match(send, /const wantSend = !!\(body && body\.send\);/);
  assert.match(send, /sendStashToComposer\(\{ content, noSend: true \}\)/); assert.match(send, /sent\.sent[\s\S]*?writeInspirations\(next\)/);
  const migrate = slice(daemonSource, "p === '/api/inspiration-migrate'", '// 编辑：POST /api/inspiration-update', 'migrate');
  assert.match(migrate, /migrateInspirationRecords\(from, to\)/); assert.match(migrate, /缺少会话 id/);
});
test('前端灵感接线：新会话草稿桶迁移、发送后自动删除、浮层仅列表与图标态', () => {
  assert.match(injectSource, /var INSP_NEW_SESSION_CONV = 'wbs-new-session';/);
  const inspId = slice(injectSource, 'function inspCurrentSessionId() {', 'function inspRecordByKey(key) {', 'inspCurrentSessionId');
  assert.match(inspId, /if \(inspIsNewSessionSurface\(\)\)[\s\S]*?return INSP_NEW_SESSION_CONV;[\s\S]*?return currentStashSessionId\(\);/);
  const migrator = slice(injectSource, 'function maybeMigrateInspDraft() {', 'function inspCurrentSessionId() {', 'maybeMigrateInspDraft');
  assert.match(migrator, /api\('\/api\/inspiration-migrate'/); assert.match(migrator, /known\.indexOf\(real\) >= 0/);
  assert.match(injectSource, /document\.addEventListener\('click', onInspSendClickCapture, true\)/);
  assert.match(injectSource, /document\.addEventListener\('keydown', onInspSendKeydownCapture, true\)/);
  assert.match(injectSource, /function deleteInspirationAfterSend\(key, conv\)/);
  const pen = slice(injectSource, 'function noteInspSendAttempt() {', 'function onInspSendClickCapture(event) {', 'noteInspSendAttempt');
  assert.match(pen, /if \(!now\.text && !now\.items\) \{[\s\S]*?deleteInspirationAfterSend\(key, conv\)/);
  assert.match(injectSource, /id="wbs-insp-pop-list"/);
  const rows = slice(injectSource, 'function inspRowsHtml(records) {', 'function renderInspRecords(data) {', 'inspRowsHtml');
  assert.doesNotMatch(rows, /data-insp-(toggle|edit|enhance|revert|send|done)="/); assert.match(rows, /data-insp-direct-send=/);
  const click = slice(injectSource, 'function onInspCardClick(event) {', 'function buildSessionsPane() {', 'onInspCardClick');
  assert.match(click, /var delBtn = target\.closest\('\[data-insp-del\]'\);/); assert.match(click, /if \(inspUi\.delArmedKey !== key\)/);
  assert.match(injectSource, /stashBtn\.setAttribute\('aria-label', '灵感暂存'\)/); assert.doesNotMatch(injectSource, /stashBtn\.title\s*=/);
});

function composerPage(options = {}) {
  const state = {
    blocks: (options.blocks || []).map((b) => ({ ...b })),
    activeSessionId: options.activeSessionId === undefined ? 'conv-1' : options.activeSessionId,
    storeFound: options.storeFound !== false, staleSameText: !!options.staleSameText,
    domText: options.domText === undefined ? (options.blocks || []).map((b) => b.text || '').join('') : options.domText,
    calls: { setText: [], clear: 0, send: 0, focusAtEnd: 0, focus: 0 }, sendHandler: options.sendHandler || null,
  };
  const store = {
    getSnapshot: () => ({ activeSessionId: state.activeSessionId, draft: { content: { blocks: state.blocks } } }),
    api: {
      getDraft: () => ({ content: { blocks: state.blocks.map((b) => ({ ...b })) } }),
      isEmpty: () => !state.blocks.some((b) => b && b.type === 'text' && String(b.text || '').trim()),
      setText(text) {
        state.calls.setText.push(text);
        const prevText = state.blocks.map((b) => b.text || '').join('');
        state.blocks = text ? [{ type: 'text', text }] : [];
        if (state.staleSameText && text === prevText) return;
        state.domText = text;
      },
      clear() { state.calls.clear += 1; state.blocks = []; state.domText = ''; },
      focusAtEnd() { state.calls.focusAtEnd += 1; }, focus() { state.calls.focus += 1; },
      async send() {
        state.calls.send += 1;
        if (state.sendHandler) return state.sendHandler(state);
        state.blocks = []; state.domText = '';
        return { ok: true };
      },
    },
  };
  const editor = {
    tagName: 'DIV',
    getBoundingClientRect: () => ({ width: 600, height: 48, top: 400, left: 100, bottom: 448, right: 700 }),
    closest: () => null, parentElement: null,
    cloneNode: () => ({ innerText: state.domText, textContent: state.domText, querySelectorAll: () => [] }),
  };
  if (state.storeFound) editor.__reactFiber$test = { memoizedProps: { store }, return: null };
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    document: { querySelector: () => null, querySelectorAll: (sel) => (/contenteditable/.test(sel) ? [editor] : []) },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }), setTimeout(fn) { fn(); return 0; },
  };
  vm.createContext(sandbox);
  return { state, sandbox, window: windowObj, store };
}
function composerExpr() {
  const fnSrc = slice(daemonSource, 'function composerStoreTransferExpr(mode, text, options) {', '/**\n * 通过 CDP 把暂存内容发送到 WorkBuddy 输入框：', 'composerStoreTransferExpr');
  const box = { COMPOSER_SUBMIT_CONFIRM_ATTEMPTS: 60, COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS: 250 };
  vm.createContext(box);
  vm.runInContext(fnSrc + '\nthis.expr = composerStoreTransferExpr;', box);
  return box.expr;
}
function composerSender(page) {
  const exprFn = composerExpr();
  const fnSrc = slice(daemonSource, 'async function sendStashToComposer(record) {', '// 读取当前会话输入框纯文本', 'sendStashToComposer');
  const calls = { evaluate: 0, insertText: 0, mouseClick: 0, beforeSubmit: 0 };
  const box = {
    cdp: { connected: true, targetUrl: 'sandbox' }, PROFILE: { id: 'workbuddy-cn' },
    COMPOSER_SUBMIT_CONFIRM_ATTEMPTS: 60, COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS: 250,
    log: () => {}, waitAiIdle: async () => true,
    cdpMouseClick: async () => { calls.mouseClick += 1; throw new Error('旧链路鼠标点击不应执行'); },
    cdpSend: async (method, params) => {
      if (method !== 'Runtime.evaluate') { calls.insertText += 1; throw new Error('旧链路 CDP 指令不应执行: ' + method); }
      calls.evaluate += 1;
      return { result: { value: await vm.runInContext(params.expression, page.sandbox) } };
    },
  };
  vm.createContext(box);
  box.composerStoreTransferExpr = exprFn;
  vm.runInContext(fnSrc + '\nthis.sendStashToComposer = sendStashToComposer;', box);
  return {
    calls,
    send(record) {
      if (record && typeof record.beforeSubmit === 'function') {
        const userBefore = record.beforeSubmit;
        record = { ...record, beforeSubmit: async () => { calls.beforeSubmit += 1; return userBefore(); } };
      }
      return box.sendStashToComposer(record);
    },
  };
}

test('新版输入框：填入写官方 store，立即发送调用官方 send，同文本 DOM 未同步时对账', async () => {
  const page = composerPage();
  const sender = composerSender(page);
  const filled = await sender.send({ content: { text: '第一行\n第二行', items: [] }, noSend: true });
  assert.equal(filled.filled, true); assert.equal(filled.sent, false);
  assert.deepEqual(page.state.calls.setText, ['第一行\n第二行']);
  assert.equal(page.state.calls.focusAtEnd, 1); assert.equal(page.state.calls.send, 0);
  assert.equal(sender.calls.insertText + sender.calls.mouseClick, 0);
  const sentPage = composerPage();
  const sent = await composerSender(sentPage).send({ content: { text: '立即发送测试', items: [] } });
  assert.equal(sent.sent, true); assert.equal(sentPage.state.calls.setText[0], '立即发送测试');
  assert.equal(sentPage.state.calls.send, 1); assert.equal(sentPage.state.blocks.length, 0);
  assert.equal(sentPage.window.__wbsComposerTransfer, undefined);
  const stale = composerPage({ blocks: [{ type: 'text', text: '同一段灵感' }], staleSameText: true, domText: '' });
  const reconciled = await composerSender(stale).send({ content: { text: '同一段灵感', items: [] }, noSend: true });
  assert.equal(reconciled.filled, true); assert.equal(stale.state.domText, '同一段灵感');
  assert.ok(stale.state.calls.clear >= 1);
  assert.deepEqual(stale.state.calls.setText, ['同一段灵感', '同一段灵感']);
});
test('新版输入框：提交钩子与草稿保护、失败不报发送成功、无 store 标记回退', async () => {
  const page = composerPage();
  const sender = composerSender(page);
  let flag = false;
  await sender.send({
    content: { text: '发送顺序', items: [] },
    beforeSubmit: () => { flag = true; assert.equal(page.state.calls.send, 0); },
  });
  assert.equal(flag, true); assert.equal(sender.calls.beforeSubmit, 1); assert.equal(page.state.calls.send, 1);
  const mutated = composerPage();
  await assert.rejects(
    () => composerSender(mutated).send({
      content: { text: '原始内容', items: [] },
      beforeSubmit: () => { mutated.state.blocks = [{ type: 'text', text: '被用户改写' }]; },
    }),
    /输入框内容已变化 未发送/,
  );
  assert.equal(mutated.state.calls.send, 0);
  const occupied = composerPage({ blocks: [{ type: 'text', text: '用户草稿' }] });
  await assert.rejects(
    () => composerSender(occupied).send({ content: { text: '新内容', items: [] }, requireEmpty: true }),
    /会话输入框非空 未覆盖草稿 未发送/,
  );
  assert.equal(occupied.state.calls.setText.length, 0);
  const cleared = composerPage({ blocks: [{ type: 'text', text: '旧草稿' }] });
  const result = await composerSender(cleared).send({ content: { text: '', items: [] }, noSend: true, allowEmpty: true });
  assert.equal(result.filled, true); assert.equal(cleared.state.calls.clear, 1); assert.equal(cleared.state.blocks.length, 0);
  for (const [label, sendHandler, pattern] of [
    ['reject', async () => { throw new Error('host-rejected'); }, /host-rejected/],
    ['ok:false', async () => ({ ok: false, reason: 'before-send-rejected' }), /before-send-rejected/],
    ['未清空', async () => ({ ok: true }), /输入框仍有内容 未确认发送 不会自动重发/],
  ]) {
    const failed = composerPage({ sendHandler });
    await assert.rejects(() => composerSender(failed).send({ content: { text: '会失败的内容', items: [] } }), pattern, label);
    assert.equal(failed.state.calls.send, 1, label); assert.ok(failed.state.blocks.length > 0, label);
  }
  const noStore = composerPage({ storeFound: false });
  assert.equal((await vm.runInContext(composerExpr()('fill', '文本', {}), noStore.sandbox)).unavailable, true);
});
