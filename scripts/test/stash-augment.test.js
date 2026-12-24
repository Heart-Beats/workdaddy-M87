'use strict';
// 暂存提示词增强：列表请求竞态、队列关联解除、失败不误删，以及保存接口只改内容或队列字段。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = read('inject.js');
const daemonSource = read('daemon.js');

function slice(source, from, to, label) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, `${label} 切片失败`);
  return source.slice(start, end);
}

test('暂存列表旧请求失败不会隐藏新请求刚画出的卡片', async () => {
  const loadSrc = slice(injectSource, '    function loadStashRecords() {', '    function stashRecordByKey(key) {', 'loadStashRecords');
  const deferreds = [];
  const card = { hidden: true };
  const sandbox = {
    Promise,
    sessionsPane: { querySelector: (selector) => (selector === '#wbs-stash-card' ? card : null) },
    sessState: { stash: true },
    stashUi: { loadSeq: 0, scope: 'current', data: null },
    syncStashQueueMirror: () => Promise.resolve(false),
    renderStashRecords(data) { card.hidden = !(data && data.records && data.records.length); },
    api() {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      deferreds.push({ resolve, reject });
      return promise;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(loadSrc + '\nthis.load = loadStashRecords;', sandbox);
  const first = sandbox.load();
  const second = sandbox.load();
  deferreds[1].resolve({ records: [{ key: 'new' }] });
  await second;
  assert.equal(card.hidden, false, '新请求成功画出列表');
  deferreds[0].reject(new Error('network'));
  await first;
  assert.equal(card.hidden, false, '旧请求失败不隐藏新列表');
  const third = sandbox.load();
  deferreds[2].reject(new Error('network'));
  await third;
  assert.equal(card.hidden, true, '当前请求失败隐藏卡片');
  card.hidden = false;
  const fourth = sandbox.load();
  sandbox.sessState.stash = false;
  deferreds[3].reject(new Error('network'));
  await fourth;
  assert.equal(card.hidden, false, '暂存已关闭时失败分支不额外隐藏卡片');
});

test('保存与发送先解除队列关联，失败不误删本地记录', () => {
  const save = slice(injectSource, "var saveBtn = target.closest('[data-stash-save]');", "var sendBtn = target.closest('[data-stash-send]');", 'save flow');
  assert.match(save, /removeStashQueueItem\(srec\)\.then\(function \(\) \{ return unlinkStashQueueRecord\(srec\); \}\)/);
  assert.match(save, /api\('\/api\/stash-update', \{[\s\S]{0,220}?queueItemId: null/);
  assert.doesNotMatch(save, /\/api\/stash-delete/, '保存失败不会删记录');
  const flow = slice(injectSource, "var sendBtn = target.closest('[data-stash-send]');", '    function buildSessionsPane() {', 'send/delete flow');
  assert.match(flow, /removeStashQueueItem\(rec\)\.then\(function \(\) \{ return unlinkStashQueueRecord\(rec\); \}\)/);
  assert.match(flow, /api\(sending \? '\/api\/stash-send' : '\/api\/stash-delete', \{/);
  assert.doesNotMatch(flow.slice(flow.indexOf('.catch(function (error) {')), /delete stashUi\.contents/, '失败分支不得删记录');
  assert.match(injectSource, /function unlinkStashQueueRecord\(record\) \{[\s\S]{0,620}?queueItemId: null[\s\S]{0,180}?record\.queueItemId = null;/);
});

test('/api/stash-update 只改内容或队列关联，不改 uid/会话与来源方向', async (t) => {
  const block = slice(daemonSource, "  if (req.method === 'POST' && p === '/api/stash-update') {", '\n\n  // 删除单条暂存记录', 'stash-update handler');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-stash-update-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const initial = () => ({
    uid: 'U1', conversationId: 'S1', savedAt: '2026-12-16T00:00:00.000Z', source: 'queue', queueItemId: 'q1', sessionId: 'S1',
    content: { text: 'old', textLen: 3, items: [], orderedBlocks: [] },
    summary: { textLen: 3, itemCount: 0, itemTypes: [] },
  });
  const call = async (body) => {
    const records = { k1: initial() };
    fs.writeFileSync(path.join(temp, 'stash-index.json'), JSON.stringify([{ key: 'k1', summary: { textLen: 3, itemCount: 0, itemTypes: [] } }]));
    const sandbox = {
      req: { method: 'POST' }, res: {}, p: '/api/stash-update', DATA_DIR: temp, fs, path,
      log() {}, redactDiagnosticText: (value) => String(value == null ? '' : value),
      readBody: () => Promise.resolve(body),
      json: (_res, status, out) => ({ status, body: out }),
      stashRecordByKey: (key) => records[key] || null,
      stashFilePath: (key) => path.join(temp, key + '.json'),
    };
    vm.createContext(sandbox);
    vm.runInContext('function __handle() {\n' + block + '\n}\nthis.__handle = __handle;', sandbox);
    return { out: await sandbox.__handle(), records };
  };

  const clear = await call({ key: 'k1', queueItemId: null });
  assert.equal(clear.out.body.ok, true, JSON.stringify(clear.out.body));
  assert.deepEqual(
    { queueItemId: clear.records.k1.queueItemId, source: clear.records.k1.source, uid: clear.records.k1.uid, conversationId: clear.records.k1.conversationId, text: clear.records.k1.content.text },
    { queueItemId: null, source: 'local', uid: 'U1', conversationId: 'S1', text: 'old' }
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(temp, 'k1.json'), 'utf8')).queueItemId, null);

  const edited = await call({ key: 'k1', content: { text: '  new text  ', items: [{ type: 'image' }] } });
  assert.equal(edited.out.body.ok, true);
  assert.equal(edited.records.k1.content.text, '  new text  ');
  assert.equal(edited.records.k1.content.textLen, 8);
  assert.deepEqual(Array.from(edited.records.k1.content.orderedBlocks), []);
  assert.deepEqual(
    { textLen: edited.records.k1.summary.textLen, itemCount: edited.records.k1.summary.itemCount, itemTypes: Array.from(edited.records.k1.summary.itemTypes) },
    { textLen: 8, itemCount: 1, itemTypes: ['image'] }
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(temp, 'stash-index.json'), 'utf8'))[0].summary.textLen, 8);

  const missing = await call({ key: 'k1' });
  assert.equal(missing.out.status, 400);
  assert.equal(missing.out.body.ok, false);
  const blank = await call({ key: 'k1', content: { text: '   ', items: [] } });
  assert.equal(blank.out.status, 400);
  assert.equal(blank.records.k1.content.text, 'old');
});
