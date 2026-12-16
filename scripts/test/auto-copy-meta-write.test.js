'use strict';

// 复制成功时「挂成员 + 写映射」必须一次落盘。原来是两个独立函数各读改写一次
// meta.json：中间被杀会留下「有成员无映射」的持久态，面板把这条会话显示成
// 未同步，直到下一次同步计划重算才自愈。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const lib = require('../lib.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-meta-write-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  lib.ensureDirs(root);
  const lineageId = lib.ensureAutoCopySession(root, 'uid-a', 'session-1', { enabled: true });
  assert.ok(lineageId, 'lineage 必须建出来');
  return { root, lineageId };
}

function countRenames(run) {
  const original = fs.renameSync;
  let renames = 0;
  fs.renameSync = (...args) => { renames++; return original.apply(fs, args); };
  try {
    const value = run();
    if (value && typeof value.then === 'function') {
      return value.finally(() => { fs.renameSync = original; }).then((result) => ({ result, renames }));
    }
    return Promise.resolve({ result: value, renames });
  } finally {
    // 同步路径在 finally 里恢复；异步路径由上面的 finally 恢复。
    if (!(run && run.constructor && run.constructor.name === 'AsyncFunction')) fs.renameSync = original;
  }
}

test('挂成员与写映射只落一次盘', async (t) => {
  const { root, lineageId } = fixture(t);
  const { renames, result } = await countRenames(() => lib.setAutoCopySessionMemberAndMapping(
    root, lineageId, 'uid-b', 'copy-1',
    { targetId: 'copy-1', status: 'copied', failedFiles: 0 }
  ));
  assert.equal(renames, 1, '一次调用只能替换 meta.json 一次');
  assert.equal(result.memberAdded, true);
  assert.ok(lib.getAutoCopySessionMembers(root, lineageId, 'uid-b').includes('copy-1'), '成员要挂上');
  const mapping = lib.getAutoCopyMapping(root, lineageId, 'uid-b');
  assert.equal(mapping && mapping.status, 'copied', '映射要一起写进去');
  assert.equal(mapping.targetId, 'copy-1');
});

test('写盘失败时成员与映射都不落盘，重试一次同时出现', async (t) => {
  const { root, lineageId } = fixture(t);
  const original = fs.renameSync;
  fs.renameSync = () => { const error = new Error('EACCES'); error.code = 'EACCES'; throw error; };
  try {
    assert.throws(() => lib.setAutoCopySessionMemberAndMapping(
      root, lineageId, 'uid-b', 'copy-2', { targetId: 'copy-2', status: 'copied' }
    ), /EACCES/);
  } finally {
    fs.renameSync = original;
  }
  // 磁盘停在上一份完整快照：不能出现「成员在、映射不在」的半套。
  assert.deepEqual(lib.getAutoCopySessionMembers(root, lineageId, 'uid-b'), []);
  assert.equal(lib.getAutoCopyMapping(root, lineageId, 'uid-b'), null);
  lib.setAutoCopySessionMemberAndMapping(root, lineageId, 'uid-b', 'copy-2', { targetId: 'copy-2', status: 'copied' });
  assert.ok(lib.getAutoCopySessionMembers(root, lineageId, 'uid-b').includes('copy-2'));
  assert.equal(lib.getAutoCopyMapping(root, lineageId, 'uid-b').status, 'copied');
});

test('重复写同一条会话不产生重复成员', async (t) => {
  const { root, lineageId } = fixture(t);
  for (let index = 0; index < 3; index++) {
    lib.setAutoCopySessionMemberAndMapping(root, lineageId, 'uid-b', 'copy-3', { targetId: 'copy-3', status: 'copied' });
  }
  const members = lib.getAutoCopySessionMembers(root, lineageId, 'uid-b');
  assert.deepEqual(members, ['copy-3'], '同一账号同一条会话只能有一个成员');
});

test('lineage 不存在时仍然写映射，与原两个函数串联的行为一致', async (t) => {
  const { root } = fixture(t);
  const result = lib.setAutoCopySessionMemberAndMapping(
    root, 'missing-lineage', 'uid-b', 'copy-4', { targetId: 'copy-4', status: 'copied' }
  );
  assert.equal(result.memberAdded, false, '没有 lineage 就挂不上成员');
  const mapping = lib.getAutoCopyMapping(root, 'missing-lineage', 'uid-b');
  assert.equal(mapping && mapping.targetId, 'copy-4', '映射照写，否则面板永远显示未同步');
});
